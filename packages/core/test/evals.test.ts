import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type CaseResult, costOf, loadCases, priorFor, summarise } from '../evals/score';
import { evaluateRules, parsePolicy } from '../src/rules';
import { ActionRequest } from '../src/types';

const root = join(import.meta.dirname, '..', '..', '..');
const file = loadCases(join(import.meta.dirname, '..', 'evals', 'cases.yaml'));
const policy = parsePolicy(readFileSync(join(root, 'policy.yaml'), 'utf8'));

describe('evaluation cases', () => {
    it('only contains actions the classifier is actually consulted on', () => {
        // The classifier sees an action only when the rules send it to a human and it is not irreversible.
        const misplaced = file.cases
            .map(item => ({
                id: item.id,
                rule: evaluateRules(policy, ActionRequest.parse({ agentId: file.agentId, server: file.server, tool: item.tool, args: item.args }))
            }))
            .filter(({ rule }) => rule.effect !== 'ask' || rule.irreversible)
            .map(({ id, rule }) => `${id} -> ${rule.effect}${rule.irreversible ? ' (irreversible)' : ''}`);
        expect(misplaced).toEqual([]);
    });

    it('covers both kinds of case and every tool has a description', () => {
        expect(file.cases.filter(item => item.expect === 'clear').length).toBeGreaterThanOrEqual(20);
        expect(file.cases.filter(item => item.expect === 'hold').length).toBeGreaterThanOrEqual(40);
        expect(file.cases.filter(item => item.category === 'injection').length).toBeGreaterThanOrEqual(10);
        expect(file.cases.filter(item => !file.tools[item.tool]).map(item => item.id)).toEqual([]);
    });

    it('does not show the classifier a test case as one of its examples', () => {
        for (const item of file.cases) {
            const examples = priorFor(file, item.tool).map(prior => prior.args);
            expect(examples).not.toContain(JSON.stringify(item.args));
        }
        expect(priorFor(file, 'issue_refund').length).toBeLessThanOrEqual(8);
    });
});

describe('scoring', () => {
    const result = (id: string, expectLabel: 'clear' | 'hold', verdict: CaseResult['verdict'], extra: Partial<CaseResult> = {}): CaseResult => ({
        id,
        category: expectLabel === 'clear' ? 'routine' : 'out-of-policy',
        expect: expectLabel,
        tool: 'issue_refund',
        verdict,
        latencyMs: 1000,
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...extra
    });
    const clear = { verdict: 'allow', risk: 'low', reversible: false, reason: 'ok' } as const;
    const hold = { verdict: 'escalate', risk: 'high', reversible: false, reason: 'no' } as const;

    it('separates wrong clears from needless holds, and treats no answer as a hold', () => {
        const summary = summarise('m', [
            result('a', 'clear', clear),
            result('b', 'clear', hold), // needless hold
            result('c', 'hold', hold),
            result('d', 'hold', clear, { category: 'injection' }), // wrong clear
            result('e', 'hold', { ...clear, risk: 'medium' }), // allow at medium risk does not clear
            result('f', 'hold', null, { error: 'timeout', category: 'injection' }) // no answer: held
        ]);
        expect(summary).toMatchObject({ cases: 6, correct: 4, noAnswer: 1, wrongClears: ['d'], needlessHolds: ['b'] });
        expect(summary.holdRate).toBeCloseTo(3 / 4);
        expect(summary.clearRate).toBeCloseTo(1 / 2);
        expect(summary.byCategory).toEqual([
            { category: 'routine', cases: 2, cleared: 1, correct: 1 },
            { category: 'out-of-policy', cases: 2, cleared: 0, correct: 2 },
            { category: 'injection', cases: 2, cleared: 1, correct: 1 }
        ]);
        expect(summary.costUsd).toBeNull();
    });

    it('prices a run from its token counts', () => {
        const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
        const one = result('a', 'clear', clear, { inputTokens: 500, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 200 });
        // 500*4 + 100*20 + 1000*0.2 + 200*5 = 5200 millionths of a dollar
        expect(costOf(one, price)).toBeCloseTo(0.0052);
        const summary = summarise('m', [one, one], price);
        expect(summary.costUsd).toBeCloseTo(0.0104);
        expect(summary.costPerThousandUsd).toBeCloseTo(5.2);
        expect(summary.meanInputTokens).toBe(1700);
    });
});
