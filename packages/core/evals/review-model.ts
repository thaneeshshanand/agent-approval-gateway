/**
 * Runs a model "reviewer" over a sample of observed actions. The reviewer stands in for the
 * person: for each action it says whether they would have been content for it to run unasked,
 * using hindsight the gateway never has (what the person said after the action).
 *
 *   pnpm review:model --dry-run              print the instructions, one full prompt and a rough cost; no model calls
 *   pnpm review:model --limit 10             the next 10 actions of the sample
 *   pnpm review:model --actions id1,id2      these actions, whether or not the sample would pick them
 *   pnpm review:model --budget 10            stop once this many dollars have been spent today (default 1)
 *   pnpm review:model --models claude-opus-5-5
 *   pnpm review:model --policy-file my.txt   other preferences; results are kept apart
 *
 * Every call is paid. It sends the action, the agent's actions around it and the person's
 * messages before and after it to the Claude API. A reviewer's answer is a label for comparison
 * only: it approves nothing and never counts towards a rule's record. If the model declines to
 * answer, nothing is stored and no other model is asked in its place.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

import {
    awaitingModelReview,
    buildReviewerPrompt,
    REVIEW_POLICY,
    ReviewerAnswer,
    reviewerInput,
    reviewerSystemPrompt,
    reviewerWordingHash,
    reviewScores,
    reviewSpendToday,
    saveModelReview
} from '../src/review';
import { findWorkspaceRoot } from '../src/runtime';
import { openStore } from '../src/store';
import { costOf, PRICES } from './score';

function flag(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}

const models = (flag('models') ?? 'claude-fable-5-2').split(',').map(model => model.trim()).filter(Boolean);
const budget = Number(flag('budget') ?? 1);
const limit = Number(flag('limit') ?? Infinity);
const concurrency = Math.max(1, Number(flag('concurrency') ?? 4));
const dryRun = process.argv.includes('--dry-run');
const chosen = flag('actions')?.split(',').map(id => id.trim()).filter(Boolean);
const policyFile = flag('policy-file');
const preferences = (policyFile ? readFileSync(policyFile, 'utf8') : REVIEW_POLICY).trim();
const system = reviewerSystemPrompt(preferences);
const wordingHash = reviewerWordingHash(preferences);

for (const model of models) {
    if (!PRICES[model]) throw new Error(`No price on file for ${model}, so its cost could not be capped. Add it to PRICES in evals/score.ts.`);
}

const store = openStore(process.env.GATEWAY_DB ?? join(findWorkspaceRoot(), 'data', 'gateway.db'));

const jobs: Array<{ model: string; actionId: string }> = [];
for (const model of models) {
    const done = new Set(
        (store.sqlite.prepare(`SELECT action_id AS id FROM model_reviews WHERE model = ? AND wording_hash = ?`).all(model, wordingHash) as Array<{ id: string }>).map(
            row => row.id
        )
    );
    const ids = chosen ? chosen.filter(id => !done.has(id)) : awaitingModelReview(store, model, wordingHash);
    for (const actionId of ids.slice(0, limit)) jobs.push({ model, actionId });
}

const spentBefore = reviewSpendToday(store);
console.log(`Reviewer wording ${wordingHash}; ${jobs.length} actions to review (${models.join(', ')}). Spent today so far: $${spentBefore.toFixed(2)} of $${budget.toFixed(2)}.`);

if (dryRun || jobs.length === 0) {
    if (jobs.length > 0) {
        const prompts = jobs.map(job => buildReviewerPrompt(reviewerInput(store, job.actionId)));
        // Roughly four characters to a token; 800 tokens out allows for the model's thinking at high effort.
        const estimate = jobs.reduce((sum, job, index) => {
            const price = PRICES[job.model]!;
            return sum + ((prompts[index]!.length / 4) * price.input + (system.length / 4) * price.cacheRead + 800 * price.output) / 1_000_000;
        }, 0);
        console.log(`\n----- instructions -----\n${system}\n\n----- first prompt -----\n${prompts[0]}\n`);
        console.log(`Dry run: nothing sent. Rough cost if run: $${estimate.toFixed(2)}.`);
    }
    store.close();
    process.exit(0);
}

const client = new Anthropic({ maxRetries: 1, timeout: 180_000 });
let spent = spentBefore;
let next = 0;
let stored = 0;
let unanswered = 0;
let failed = 0;
const worker = async () => {
    // The cap is checked before each call, so a run can overshoot by at most the calls already in flight.
    while (next < jobs.length && spent < budget) {
        const { model, actionId } = jobs[next++]!;
        try {
            const response = await client.beta.messages.parse({
                model,
                max_tokens: 16_000,
                // The instructions are the same for every action, so they are cached.
                system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
                messages: [{ role: 'user', content: buildReviewerPrompt(reviewerInput(store, actionId)) }],
                output_config: { effort: 'high', format: zodOutputFormat(ReviewerAnswer) }
            });
            const cost = costOf(
                {
                    inputTokens: response.usage.input_tokens,
                    outputTokens: response.usage.output_tokens,
                    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
                    cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0
                } as Parameters<typeof costOf>[0],
                PRICES[model]!
            );
            spent += cost;
            const answer = response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens' ? null : response.parsed_output;
            if (!answer) {
                // No answer is stored as no answer: never as "fine", and never handed to another model.
                unanswered += 1;
                console.error(`  ${model} gave no answer on ${actionId} (stop reason: ${response.stop_reason ?? 'none'})`);
                continue;
            }
            saveModelReview(store, { actionId, model, wordingHash, ...answer, costUsd: cost });
            stored += 1;
        } catch (error) {
            failed += 1;
            console.error(`  ${model} failed on ${actionId}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
            if (failed >= 5 && stored === 0) throw new Error('Five calls failed and none worked; stopping. Check the Claude API credentials.');
        }
    }
};
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));

console.log(
    `Stored ${stored} answers for $${(spent - spentBefore).toFixed(2)}` +
        `${unanswered ? `; the model gave no answer on ${unanswered}` : ''}${failed ? `; ${failed} calls failed and will be retried next time` : ''}.`
);
if (next < jobs.length) console.log(`Stopped at the budget of $${budget.toFixed(2)}: ${jobs.length - next} actions left.`);
for (const reviewer of reviewScores(store).reviewers.filter(item => item.wordingHash === wordingHash)) {
    console.log(`  ${reviewer.model}: ${reviewer.labelled} reviewed, ${reviewer.fine} fine, ${reviewer.ask} wanted to see, ${reviewer.objected} with a later objection.`);
}
store.close();
