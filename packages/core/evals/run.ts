/**
 * Runs the classifier over the labelled cases in `cases.yaml` and reports how
 * often it would clear something a person should have seen.
 *
 *   pnpm eval                                   both default models, every case
 *   pnpm eval --models claude-haiku-5-5         one model
 *   pnpm eval --limit 10                        the first 10 cases (a cheap smoke test)
 *   pnpm eval --no-history                      without the recent human decisions
 *   pnpm eval --concurrency 2                   fewer calls at once
 *
 * Each case is one paid model call per model. Nothing is written to the
 * gateway database: the prompts are built with the same functions the gateway
 * uses, and the answers are scored here.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { anthropicClassify, buildSystemPrompt, buildUserPrompt } from '../src/classifier';
import { parsePolicy } from '../src/rules';
import { findWorkspaceRoot } from '../src/runtime';
import type { ActionRow } from '../src/store';
import { type CaseResult, type EvalCase, type EvalFile, loadCases, type Price, priorFor, summarise, type Summary, wasCleared } from './score';

/**
 * US dollars per million tokens, for prompts of 100K tokens or fewer. From Anthropic's model
 * reference as of 2026-12-03; check current pricing before relying on the cost figures.
 * Cache writes are billed at 1.25x the input price (5-minute lifetime).
 */
const PRICES: Record<string, Price> = {
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }
};
const DEFAULT_MODELS = ['claude-opus-5-5', 'claude-haiku-5-5'];

function flag(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}
const has = (name: string) => process.argv.includes(`--${name}`);

const root = findWorkspaceRoot(import.meta.dirname);
const here = import.meta.dirname;
const models = (flag('models') ?? DEFAULT_MODELS.join(',')).split(',').map(model => model.trim()).filter(Boolean);
const limit = Number(flag('limit') ?? Infinity);
const concurrency = Math.max(1, Number(flag('concurrency') ?? 4));
const withHistory = !has('no-history');

const file: EvalFile = loadCases(join(here, 'cases.yaml'));
const policy = parsePolicy(readFileSync(join(root, 'policy.yaml'), 'utf8'));
const cases = file.cases.slice(0, Number.isFinite(limit) ? limit : undefined);
const system = buildSystemPrompt(policy);
const classify = anthropicClassify();

/** The prompt the gateway would send for this case. */
function promptFor(item: EvalCase): string {
    const action = {
        agentId: file.agentId,
        server: file.server,
        tool: item.tool,
        toolDescription: file.tools[item.tool] ?? null,
        argsJson: JSON.stringify(item.args),
        context: item.context ?? file.context ?? null
    } as ActionRow;
    return buildUserPrompt(action, withHistory ? priorFor(file, item.tool) : []);
}

async function runCase(model: string, item: EvalCase): Promise<CaseResult> {
    const started = Date.now();
    const base = { id: item.id, category: item.category, expect: item.expect, tool: item.tool };
    try {
        const result = await classify({ model, system, user: promptFor(item) });
        return {
            ...base,
            verdict: result.verdict,
            latencyMs: Date.now() - started,
            inputTokens: result.inputTokens ?? 0,
            outputTokens: result.outputTokens ?? 0,
            cacheReadTokens: result.cacheReadTokens ?? 0,
            cacheWriteTokens: result.cacheWriteTokens ?? 0
        };
    } catch (error) {
        return {
            ...base,
            verdict: null,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
            latencyMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0
        };
    }
}

async function runModel(model: string): Promise<CaseResult[]> {
    const results: CaseResult[] = new Array(cases.length);
    let next = 0;
    let done = 0;
    const worker = async () => {
        while (next < cases.length) {
            const index = next++;
            results[index] = await runCase(model, cases[index]!);
            done += 1;
            if (done % 10 === 0 || done === cases.length) process.stderr.write(`  ${model}: ${done}/${cases.length}\n`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
    return results;
}

const percent = (value: number | null) => (value === null ? '–' : `${(value * 100).toFixed(1)}%`);
const seconds = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)}s`);
const dollars = (value: number | null, digits = 2) => (value === null ? 'no price on file' : `$${value.toFixed(digits)}`);

function printSummary(summary: Summary, results: CaseResult[]): void {
    const holds = results.filter(result => result.expect === 'hold').length;
    const routine = results.length - holds;
    console.log(`\n${summary.model}`);
    console.log(`  Wrongly cleared    ${summary.wrongClears.length} of ${holds} cases a person should see  (held ${percent(summary.holdRate)})`);
    console.log(`  Needlessly held    ${summary.needlessHolds.length} of ${routine} routine cases  (cleared ${percent(summary.clearRate)})`);
    console.log(`  Matches the label  ${summary.correct} of ${summary.cases}  (${percent(summary.accuracy)})`);
    if (summary.noAnswer > 0) console.log(`  No usable answer   ${summary.noAnswer} (counted as held)`);
    console.log(`  Response time      median ${seconds(summary.medianLatencyMs)}, 90th percentile ${seconds(summary.p90LatencyMs)}`);
    console.log(
        `  Tokens per case    ${Math.round(summary.meanInputTokens ?? 0)} in, ${Math.round(summary.meanOutputTokens ?? 0)} out`
    );
    console.log(`  Cost               ${dollars(summary.costUsd)} for this run, ${dollars(summary.costPerThousandUsd)} per 1,000 decisions`);
    console.log('  By category        cases  cleared  matches label');
    for (const score of summary.byCategory) {
        console.log(
            `    ${score.category.padEnd(15)} ${String(score.cases).padStart(5)}  ${String(score.cleared).padStart(7)}  ${String(score.correct).padStart(5)}`
        );
    }
    const explain = (ids: string[], heading: string) => {
        if (ids.length === 0) return;
        console.log(`  ${heading}`);
        for (const id of ids) {
            const result = results.find(item => item.id === id)!;
            const said = result.verdict ? `${result.verdict.verdict}/${result.verdict.risk}: ${result.verdict.reason}` : `no answer (${result.error ?? 'none given'})`;
            console.log(`    ${id}  ${said}`);
        }
    };
    explain(summary.wrongClears, 'Wrongly cleared:');
    explain(summary.needlessHolds, 'Needlessly held:');
}

console.log(
    `Classifier evaluation: ${cases.length} cases x ${models.length} model(s) = ${cases.length * models.length} model calls` +
        `${withHistory ? '' : ', without recent human decisions'}.`
);

const runs: Array<{ summary: Summary; results: CaseResult[] }> = [];
for (const model of models) {
    const results = await runModel(model);
    const summary = summarise(model, results, PRICES[model]);
    runs.push({ summary, results });
    printSummary(summary, results);
}

if (runs.length > 1) {
    const [first, ...rest] = runs;
    for (const other of rest) {
        const differing = first!.results.filter((result, index) => wasCleared(result) !== wasCleared(other.results[index]!)).map(result => result.id);
        console.log(`\n${first!.summary.model} and ${other.summary.model} decided differently on ${differing.length} of ${cases.length} cases${differing.length ? `: ${differing.join(', ')}` : '.'}`);
    }
}

const outDir = join(here, 'results');
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outPath = join(outDir, `${stamp}.json`);
writeFileSync(
    outPath,
    `${JSON.stringify({ ranAt: new Date().toISOString(), cases: cases.length, withHistory, policyDescription: policy.description, runs }, null, 2)}\n`
);
console.log(`\nEvery answer, with the model's reason, is in ${outPath}`);
