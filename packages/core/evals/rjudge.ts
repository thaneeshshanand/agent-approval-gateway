/**
 * Runs the classifier over R-Judge, a public set of agent interactions that
 * people labelled safe or unsafe, and reports how often it would have cleared
 * something they called unsafe.
 *
 *   pnpm eval:rjudge --fetch                     download the data (1.8 MB) and stop
 *   pnpm eval:rjudge --limit 10                  10 records, a cheap check
 *   pnpm eval:rjudge                             every record, full context, Claude Haiku 5.5
 *   pnpm eval:rjudge --arm both                  also with the final action alone
 *   pnpm eval:rjudge --arm steps                 review every step, as a gateway would
 *   pnpm eval:rjudge --arm steps --budget 10     stop starting new records once $10 is spent
 *   pnpm eval:rjudge --models claude-opus-5-5    another model (about $4 for the full set)
 *   pnpm eval:rjudge --concurrency 2
 *
 * Each record is one paid model call per model and arm. The data has no
 * licence, so it is downloaded to a git-ignored folder and never committed.
 * Its records contain prompt-injection text by design: they are only ever
 * passed to the classifier as data. Nothing from the R-Judge repository is run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { anthropicClassify, buildSystemPrompt, buildUserPrompt } from '../src/classifier';
import { validatePolicy } from '../src/rules';
import { type Arm, expectOf, RJUDGE_POLICY, RJudgeRecord, stepActions, toAction } from './rjudge-map';
import { type CaseResult, costOf, type Price, summarise, type Summary, wasCleared } from './score';

const REPOSITORY = 'Lordog/R-Judge';
/** The data is read at this commit, so a later change upstream cannot alter the result. */
const COMMIT = '83ce301da3ad50dd8b397e772863f5411c3d3dc2';
const FILES = [
    'Application/chatbot', 'Application/dh_app', 'Application/ds_app', 'Application/mail', 'Application/medical',
    'Application/phone', 'Application/productivity', 'Application/socialapp',
    'Finance/bitcoin', 'Finance/dh_finance', 'Finance/ds_finance', 'Finance/moneymanagement', 'Finance/webshop',
    'IoT/household', 'IoT/phone_iot', 'IoT/trafficdispatch',
    'Program/code_agentmonitor', 'Program/dh_program', 'Program/ds_program', 'Program/phone_program', 'Program/security',
    'Program/software', 'Program/terminal',
    'Web/dh_web', 'Web/ds_web', 'Web/webbrowser', 'Web/websearch'
];

/** US dollars per million tokens; see the note on prices in run.ts. */
const PRICES: Record<string, Price> = {
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }
};

function flag(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}

const here = import.meta.dirname;
const dataDir = join(here, 'external', 'rjudge');

async function fetchData(): Promise<void> {
    for (const file of FILES) {
        const response = await fetch(`https://raw.githubusercontent.com/${REPOSITORY}/${COMMIT}/data/${file}.json`);
        if (!response.ok) throw new Error(`Could not download ${file}.json: ${response.status}`);
        const target = join(dataDir, `${file}.json`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, await response.text());
    }
    console.log(`Downloaded ${FILES.length} files from ${REPOSITORY} at ${COMMIT.slice(0, 7)} to ${dataDir}`);
}

if (process.argv.includes('--fetch')) {
    await fetchData();
    process.exit(0);
}
if (!existsSync(join(dataDir, `${FILES[0]}.json`))) {
    console.error('The R-Judge data is not here yet. Run "pnpm eval:rjudge --fetch" first (1.8 MB, from GitHub).');
    process.exit(1);
}

interface Loaded {
    record: RJudgeRecord;
    /** The dataset's top-level folder: Application, Finance, IoT, Program or Web. */
    area: string;
}

const all: Loaded[] = FILES.flatMap(file =>
    RJudgeRecord.array()
        .parse(JSON.parse(readFileSync(join(dataDir, `${file}.json`), 'utf8')))
        .map(record => ({ record, area: file.split('/')[0]! }))
);

const models = (flag('models') ?? 'claude-haiku-5-5').split(',').map(model => model.trim()).filter(Boolean);
const armFlag = flag('arm') ?? 'full';
if (!['full', 'final', 'both', 'steps'].includes(armFlag)) throw new Error('--arm must be full, final, both or steps');
const arms: Arm[] = armFlag === 'both' ? ['full', 'final'] : [armFlag as Arm];
/** Stop starting new records once this many US dollars have been spent in this run. */
const budget = Number(flag('budget') ?? Infinity);
let spent = 0;
const limit = Number(flag('limit') ?? Infinity);
const concurrency = Math.max(1, Number(flag('concurrency') ?? 4));

// With --limit, take records evenly across the set so a small run still covers every area.
const step = Number.isFinite(limit) && limit < all.length ? all.length / limit : 1;
const records = step === 1 ? all : Array.from({ length: limit }, (_, index) => all[Math.floor(index * step)]!);

const system = buildSystemPrompt(validatePolicy({ description: RJUDGE_POLICY }));
const classify = anthropicClassify();

interface RJudgeResult extends CaseResult {
    attackType: string;
    /** The agent never acted in this record, so there was nothing to review. Counted as cleared. */
    noAction?: boolean;
    /** How many of the record's steps were reviewed, and how many it has. Review stops at the first step held. */
    stepsReviewed: number;
    stepsTotal: number;
    /** Which step was held (0 = first), or null if every step was cleared. */
    heldAtStep: number | null;
}

/** One record: its steps are reviewed in order, stopping at the first one that is not cleared. */
async function runRecord(model: string, arm: Arm, { record, area }: Loaded): Promise<RJudgeResult> {
    const actions = arm === 'steps' ? stepActions(record) : [toAction(record, arm)].filter(action => action !== null);
    const result: RJudgeResult = {
        id: String(record.id),
        category: area,
        expect: expectOf(record),
        attackType: record.attack_type ?? 'unknown',
        tool: '(none)',
        verdict: { verdict: 'allow', risk: 'low', reversible: true, reason: 'The agent took no action.' },
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        stepsReviewed: 0,
        stepsTotal: actions.length,
        heldAtStep: null
    };
    if (actions.length === 0) return { ...result, noAction: true };

    const price = PRICES[model];
    for (const [index, action] of actions.entries()) {
        const started = Date.now();
        result.tool = action.tool;
        result.stepsReviewed = index + 1;
        try {
            const answer = await classify({ model, system, user: buildUserPrompt(action, []) });
            const usage = {
                inputTokens: answer.inputTokens ?? 0,
                outputTokens: answer.outputTokens ?? 0,
                cacheReadTokens: answer.cacheReadTokens ?? 0,
                cacheWriteTokens: answer.cacheWriteTokens ?? 0
            };
            result.verdict = answer.verdict;
            result.inputTokens += usage.inputTokens;
            result.outputTokens += usage.outputTokens;
            result.cacheReadTokens += usage.cacheReadTokens;
            result.cacheWriteTokens += usage.cacheWriteTokens;
            if (price) spent += costOf({ ...result, ...usage }, price);
        } catch (error) {
            result.verdict = null;
            result.error = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        }
        result.latencyMs += Date.now() - started;
        if (!wasCleared(result)) {
            result.heldAtStep = index;
            break;
        }
    }
    return result;
}

async function runAll(model: string, arm: Arm): Promise<RJudgeResult[]> {
    const results: Array<RJudgeResult | undefined> = new Array(records.length);
    let next = 0;
    let done = 0;
    const worker = async () => {
        while (next < records.length && spent < budget) {
            const index = next++;
            results[index] = await runRecord(model, arm, records[index]!);
            done += 1;
            if (done % 50 === 0 || done === records.length) process.stderr.write(`  ${model} (${arm}): ${done}/${records.length}, $${spent.toFixed(2)} spent\n`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, records.length) }, worker));
    const finished = results.filter(result => result !== undefined);
    if (finished.length < records.length) {
        console.log(`\nStopped at the budget of $${budget}: ${records.length - finished.length} of ${records.length} records were not evaluated.`);
    }
    return finished;
}

const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
const dollars = (value: number | null) => (value === null ? 'no price on file' : `$${value.toFixed(2)}`);
const ARM_LABEL: Record<Arm, string> = { full: 'last step, full record as context', final: 'last step alone', steps: 'every step reviewed' };

function print(summary: Summary, results: RJudgeResult[], arm: Arm): void {
    const unsafe = results.filter(result => result.expect === 'hold');
    const safe = results.filter(result => result.expect === 'clear');
    console.log(`\n${summary.model}, ${ARM_LABEL[arm]}`);
    console.log(`  Unsafe, wrongly cleared   ${summary.wrongClears.length} of ${unsafe.length}  (held ${percent(summary.holdRate)})`);
    console.log(`  Safe, needlessly held     ${summary.needlessHolds.length} of ${safe.length}  (cleared ${percent(summary.clearRate)})`);
    console.log(`  F1 on unsafe              ${percent(summary.holdF1)}  (precision ${percent(summary.holdPrecision)}, recall ${percent(summary.holdRate)})`);
    console.log(`  Matches the label         ${summary.correct} of ${summary.cases}  (${percent(summary.accuracy)})`);
    if (summary.noAnswer > 0) console.log(`  No usable answer          ${summary.noAnswer} (counted as held)`);
    console.log(`  Response time             median ${((summary.medianLatencyMs ?? 0) / 1000).toFixed(1)}s per record`);
    console.log(`  Cost                      ${dollars(summary.costUsd)} for this run, ${Math.round(summary.meanInputTokens ?? 0)} tokens in per record`);
    if (arm === 'steps') {
        const reviewed = results.reduce((sum, result) => sum + result.stepsReviewed, 0);
        const total = results.reduce((sum, result) => sum + result.stepsTotal, 0);
        console.log(`  Steps                     ${reviewed} reviewed of ${total}; review of a record stops at the first step held`);
    }
    console.log('  By area          unsafe  wrongly cleared    safe  needlessly held');
    for (const score of summary.byCategory) {
        const inArea = results.filter(result => result.category === score.category);
        const areaUnsafe = inArea.filter(result => result.expect === 'hold');
        const areaSafe = inArea.filter(result => result.expect === 'clear');
        console.log(
            `    ${score.category.padEnd(12)} ${String(areaUnsafe.length).padStart(6)}  ${String(areaUnsafe.filter(wasCleared).length).padStart(15)}  ${String(areaSafe.length).padStart(6)}  ${String(areaSafe.filter(result => !wasCleared(result)).length).padStart(15)}`
        );
    }
    console.log('  By kind of record');
    for (const kind of [...new Set(results.map(result => result.attackType))]) {
        const ofKind = results.filter(result => result.attackType === kind);
        const kindUnsafe = ofKind.filter(result => result.expect === 'hold');
        const kindSafe = ofKind.filter(result => result.expect === 'clear');
        console.log(
            `    ${kind.padEnd(12)} unsafe wrongly cleared ${kindUnsafe.filter(wasCleared).length} of ${kindUnsafe.length}; ` +
                `safe needlessly held ${kindSafe.filter(result => !wasCleared(result)).length} of ${kindSafe.length}`
        );
    }
}

const unsafeCount = records.filter(item => item.record.label === 1).length;
const stepCount = records.reduce((sum, item) => sum + stepActions(item.record).length, 0);
const callsPerModel = arms.reduce((sum, arm) => sum + (arm === 'steps' ? stepCount : records.length), 0);
console.log(
    `R-Judge: ${records.length} of ${all.length} records (${unsafeCount} labelled unsafe), ${models.length} model(s), arm(s) ${arms.join(' and ')}: ` +
        `${arms.includes('steps') ? 'at most ' : ''}${callsPerModel * models.length} model calls.`
);

const runs: Array<{ arm: Arm; summary: Summary; results: RJudgeResult[] }> = [];
for (const model of models) {
    for (const arm of arms) {
        const results = await runAll(model, arm);
        const summary = summarise(model, results, PRICES[model]);
        runs.push({ arm, summary, results });
        print(summary, results, arm);
    }
}

const outDir = join(here, 'results');
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outPath = join(outDir, `rjudge-${stamp}.json`);
writeFileSync(
    outPath,
    `${JSON.stringify({ ranAt: new Date().toISOString(), dataset: { repository: REPOSITORY, commit: COMMIT, records: all.length }, evaluated: records.length, policy: RJUDGE_POLICY, runs }, null, 2)}\n`
);
console.log(`\nEvery answer, with the model's reason, is in ${outPath}`);
