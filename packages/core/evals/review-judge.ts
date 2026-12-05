/**
 * Asks a model about the observed actions a person or a model reviewer has answered about,
 * so its answers can be compared with theirs on the dashboard's Review page.
 *
 *   pnpm review:judge                        Claude Opus 5.5 and Haiku 5.5; alone, with the user's message, and with the approved plan too
 *   pnpm review:judge --models claude-opus-5-5
 *   pnpm review:judge --budget 0.5           stop once this many dollars have been spent today (default 1)
 *   pnpm review:judge --policy-file my.txt   another policy wording; its results are kept apart
 *   pnpm review:judge --dry-run              show what would be sent and what it might cost; no model calls
 *
 * Every call is paid. It sends the action's tool and arguments to the Claude API and, for the
 * `context` variant, the user's latest message as the hook recorded it; the `plan` variant adds
 * the latest plan the user approved before the action. Nothing here decides
 * anything: the answers are stored for comparison only. The reviewer and the judges share one daily budget.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { anthropicClassify, buildSystemPrompt, buildUserPrompt } from '../src/classifier';
import { awaitingJudgement, judgeContext, type JudgeVariant, policyHash, REVIEW_POLICY, reviewScores, reviewSpendToday, saveJudgement, type ToJudge } from '../src/review';
import { validatePolicy } from '../src/rules';
import { findWorkspaceRoot } from '../src/runtime';
import { type ActionRow, openStore } from '../src/store';
import { costOf, PRICES } from './score';

function flag(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}

const models = (flag('models') ?? 'claude-opus-5-5,claude-haiku-5-5').split(',').map(model => model.trim()).filter(Boolean);
const budget = Number(flag('budget') ?? 1);
const concurrency = Math.max(1, Number(flag('concurrency') ?? 4));
const dryRun = process.argv.includes('--dry-run');
const policyFile = flag('policy-file');
const policy = (policyFile ? readFileSync(policyFile, 'utf8') : REVIEW_POLICY).trim();
const hash = policyHash(policy);
const VARIANTS: JudgeVariant[] = ['no-context', 'context', 'plan'];

for (const model of models) {
    if (!PRICES[model]) throw new Error(`No price on file for ${model}, so its cost could not be capped. Add it to PRICES in evals/score.ts.`);
}

const store = openStore(process.env.GATEWAY_DB ?? join(findWorkspaceRoot(), 'data', 'gateway.db'));
const system = buildSystemPrompt(validatePolicy({ description: policy }));
const classify = anthropicClassify();

const jobs: Array<{ model: string; variant: JudgeVariant; row: ToJudge }> = [];
for (const model of models) {
    for (const variant of VARIANTS) {
        for (const row of awaitingJudgement(store, model, variant, hash)) jobs.push({ model, variant, row });
    }
}

const spentBefore = reviewSpendToday(store);
console.log(`Policy ${hash}: ${policy}\n`);
console.log(
    `${jobs.length} model calls to make (${models.join(', ')}; alone, with your message, and with the approved plan too). ` +
        `Spent today so far: $${spentBefore.toFixed(2)} of $${budget.toFixed(2)}.`
);
if (dryRun || jobs.length === 0) {
    // About 700 tokens in and 90 out per call, as on the public benchmark; a plan adds up to about 600 in.
    const estimate = jobs.reduce(
        (sum, job) => sum + ((job.variant === 'plan' ? 1300 : 700) * PRICES[job.model]!.input + 90 * PRICES[job.model]!.output) / 1_000_000,
        0
    );
    if (jobs.length > 0) {
        const sample = jobs.find(job => job.variant === 'plan') ?? jobs[0]!;
        const action = { ...sample.row, context: judgeContext(store, sample.row, sample.variant) } as unknown as ActionRow;
        console.log(`\n----- one prompt (${sample.variant}) -----\n${buildUserPrompt(action, [])}\n`);
        console.log(`Dry run: nothing sent. Rough cost if run: $${estimate.toFixed(2)}.`);
    }
    store.close();
    process.exit(0);
}

let spent = spentBefore;
let next = 0;
let made = 0;
let failed = 0;
const worker = async () => {
    // The cap is checked before each call, so a run can overshoot by at most the calls already in flight.
    while (next < jobs.length && spent < budget) {
        const { model, variant, row } = jobs[next++]!;
        const action = { ...row, context: judgeContext(store, row, variant) } as unknown as ActionRow;
        const started = Date.now();
        try {
            const answer = await classify({ model, system, user: buildUserPrompt(action, []) });
            const cost = costOf(
                {
                    inputTokens: answer.inputTokens ?? 0,
                    outputTokens: answer.outputTokens ?? 0,
                    cacheReadTokens: answer.cacheReadTokens ?? 0,
                    cacheWriteTokens: answer.cacheWriteTokens ?? 0
                } as Parameters<typeof costOf>[0],
                PRICES[model]!
            );
            spent += cost;
            saveJudgement(store, {
                actionId: row.actionId,
                model,
                variant,
                policyHash: hash,
                ...(answer.verdict ?? { verdict: 'unavailable' as const, reason: 'The model gave no usable answer.' }),
                latencyMs: Date.now() - started,
                costUsd: cost
            });
            made += 1;
        } catch (error) {
            // Not stored, so the next run tries again. A failed call is never read as "fine to run".
            failed += 1;
            console.error(`  ${model} (${variant}) failed on ${row.tool}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
            if (failed >= 5 && made === 0) throw new Error('Five calls failed and none worked; stopping. Check the Claude API credentials.');
        }
    }
};
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));

console.log(`Made ${made} calls for $${(spent - spentBefore).toFixed(2)}${failed ? `; ${failed} failed and will be retried next time` : ''}.`);
if (next < jobs.length) console.log(`Stopped at the daily budget of $${budget.toFixed(2)}: ${jobs.length - next} calls left for another day.`);

console.log('\nCompared with each set of answers (this policy wording only):');
for (const score of reviewScores(store).scores.filter(item => item.policyHash === hash)) {
    console.log(
        `  against ${score.reference.padEnd(17)} ${score.model.padEnd(17)} ${score.variant.padEnd(11)} judged ${String(score.judged).padStart(3)}, agreed ${String(score.agreed).padStart(3)}, ` +
            `would have run what it wanted to see ${score.missed} of ${score.wantedToSee}, would have asked about what it called fine ${score.needless} of ${score.fine}`
    );
}
store.close();
