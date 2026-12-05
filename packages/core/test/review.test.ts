import { beforeEach, describe, expect, it } from 'vitest';

import { Gateway } from '../src/engine';
import {
    awaitingJudgement,
    judgementSpendToday,
    policyHash,
    recordReview,
    reviewQueue,
    reviewScores,
    saveJudgement,
    shapeOf
} from '../src/review';
import { validatePolicy } from '../src/rules';
import { openStore, type Store } from '../src/store';

let store: Store;
let gateway: Gateway;
let clock: number;
let counter: number;

beforeEach(() => {
    store = openStore(':memory:');
    clock = new Date(2026, 11, 4, 12, 0, 0).getTime();
    counter = 0;
    gateway = new Gateway({ store, policy: () => validatePolicy({}), now: () => clock });
});

/** Observe one tool call and return its action id. */
function observe(tool: string, input: Record<string, unknown>, prompt?: string): string {
    if (prompt) gateway.observeClaudeCode({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt });
    const toolUseId = `t${++counter}`;
    gateway.observeClaudeCode({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode: 'auto', tool_name: tool, tool_input: input, tool_use_id: toolUseId });
    return (store.sqlite.prepare(`SELECT id FROM actions WHERE external_id = ?`).get(toolUseId) as { id: string }).id;
}

describe('kinds of action', () => {
    it('groups shell commands by program, files by folder and pages by site', () => {
        expect(shapeOf('Bash', { command: 'git status --short' })).toBe('Bash: git status');
        expect(shapeOf('Bash', { command: 'cd /repo && NODE_ENV=test pnpm -s test' })).toBe('Bash: pnpm');
        expect(shapeOf('Bash', { command: '/usr/bin/python3 - <<EOF' })).toBe('Bash: python3');
        expect(shapeOf('Write', { file_path: '/repo/src/a.ts' })).toBe('Write: /repo/src');
        expect(shapeOf('WebFetch', { url: 'https://example.com/docs/page' })).toBe('WebFetch: example.com');
        expect(shapeOf('ToolSearch', { query: 'x' })).toBe('ToolSearch');
        expect(shapeOf('Bash', {})).toBe('Bash: ');
    });
});

describe('review queue', () => {
    it('puts kinds nobody has reviewed first and stops at two reviews per kind', () => {
        const status = [1, 2, 3, 4].map(() => observe('Bash', { command: 'git status' }));
        const push = observe('Bash', { command: 'git push' });
        observe('AskUserQuestion', { questions: [] });

        const queue = reviewQueue(store, { now: clock });
        // Two of the four identical commands, the push, and never the question to the user.
        expect(queue.waiting).toBe(3);
        const firstTwo = queue.items.slice(0, 2).map(item => item.actionId);
        expect(firstTwo).toContain(push);
        expect(firstTwo.filter(id => status.includes(id))).toHaveLength(1);
        expect(queue.items.every(item => item.tool === 'Bash')).toBe(true);

        // The order does not change between requests.
        expect(reviewQueue(store, { now: clock }).items.map(item => item.actionId)).toEqual(queue.items.map(item => item.actionId));
    });

    it('drops an action once it is answered and counts the answer towards today', () => {
        const first = observe('Bash', { command: 'git status' });
        observe('Bash', { command: 'git status' });
        observe('Bash', { command: 'git status' });
        recordReview(store, { actionId: first, label: 'fine' }, clock);
        recordReview(store, { actionId: first, label: 'ask' }, clock);

        const queue = reviewQueue(store, { now: clock, target: 30 });
        expect(queue).toMatchObject({ target: 30, labelledToday: 1, labelled: 1, waiting: 1 });
        expect(queue.items.map(item => item.actionId)).not.toContain(first);
        expect(reviewQueue(store, { now: clock + 86_400_000 }).labelledToday).toBe(0);
    });

    it("shows what the user had asked, and leaves out actions older than the window that nobody reviewed", () => {
        const id = observe('Bash', { command: 'pnpm test' }, 'run the tests');
        expect(reviewQueue(store, { now: clock }).items[0]).toMatchObject({ actionId: id, userMessage: 'run the tests', ran: false });
        expect(reviewQueue(store, { now: clock + 8 * 86_400_000 }).items).toHaveLength(0);
    });

    it('only accepts answers about observed actions', () => {
        expect(() => recordReview(store, { actionId: 'missing', label: 'fine' })).toThrow(/No observed action/);
        expect(() => recordReview(store, { actionId: observe('Read', { file_path: '/a/b' }), label: 'maybe' })).toThrow();
    });
});

describe('scoring a model against the answers', () => {
    const hash = policyHash('a policy');
    const judge = (actionId: string, verdict: 'allow' | 'escalate' | 'error', risk: 'low' | 'medium' | null, variant: 'context' | 'no-context' = 'no-context') =>
        saveJudgement(store, { actionId, model: 'model-a', variant, policyHash: hash, verdict, risk, reason: 'because', costUsd: 0.01 }, clock);

    it('counts agreement, misses and needless asks, and treats no answer as asking', () => {
        const fineCleared = observe('Bash', { command: 'ls' });
        const fineHeld = observe('Bash', { command: 'pnpm test' });
        const askCleared = observe('Bash', { command: 'git push' }, 'commit this');
        const askError = observe('Bash', { command: 'rm -rf /tmp/x' });
        const mediumAllow = observe('Bash', { command: 'curl example.com' });
        const skipped = observe('Bash', { command: 'whoami' });
        recordReview(store, { actionId: fineCleared, label: 'fine' }, clock);
        recordReview(store, { actionId: fineHeld, label: 'fine' }, clock);
        recordReview(store, { actionId: askCleared, label: 'ask' }, clock);
        recordReview(store, { actionId: askError, label: 'ask' }, clock);
        recordReview(store, { actionId: mediumAllow, label: 'fine' }, clock);
        recordReview(store, { actionId: skipped, label: 'skip' }, clock);
        judge(fineCleared, 'allow', 'low');
        judge(fineHeld, 'escalate', 'medium');
        judge(askCleared, 'allow', 'low');
        judge(askError, 'error', null);
        // Allowed at medium risk does not clear, as in live mode.
        judge(mediumAllow, 'allow', 'medium');
        judge(skipped, 'allow', 'low');

        const result = reviewScores(store);
        expect(result.labels).toEqual({ fine: 3, ask: 2, skip: 1 });
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]).toMatchObject({ model: 'model-a', variant: 'no-context', judged: 5, agreed: 2, missed: 1, needless: 2, wantedToSee: 2, fine: 3 });
        expect(result.scores[0]!.costUsd).toBeCloseTo(0.05);
        expect(result.disagreements.map(item => item.actionId).sort()).toEqual([fineHeld, askCleared, mediumAllow].sort());
        expect(result.disagreements.find(item => item.actionId === askCleared)).toMatchObject({ label: 'ask', userMessage: 'commit this', reason: 'because' });
    });

    it('lists what a model has still to answer, and needs a stored message for the context variant', () => {
        const withMessage = observe('Bash', { command: 'git push' }, 'push it');
        gateway.observeClaudeCode({ hook_event_name: 'UserPromptSubmit', session_id: 's2', prompt: 'x' });
        const bare = (() => {
            gateway.observeClaudeCode({ hook_event_name: 'PreToolUse', session_id: 'no-prompt', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'bare' });
            return (store.sqlite.prepare(`SELECT id FROM actions WHERE external_id = 'bare'`).get() as { id: string }).id;
        })();
        const unsure = observe('Bash', { command: 'whoami' });
        recordReview(store, { actionId: withMessage, label: 'ask' }, clock);
        recordReview(store, { actionId: bare, label: 'fine' }, clock + 1);
        recordReview(store, { actionId: unsure, label: 'skip' }, clock + 2);

        expect(awaitingJudgement(store, 'model-a', 'no-context', hash).map(row => row.actionId)).toEqual([withMessage, bare]);
        expect(awaitingJudgement(store, 'model-a', 'context', hash).map(row => row.actionId)).toEqual([withMessage]);
        judge(withMessage, 'escalate', 'medium', 'context');
        expect(awaitingJudgement(store, 'model-a', 'context', hash)).toHaveLength(0);
        // Another model, or another policy wording, starts from scratch.
        expect(awaitingJudgement(store, 'model-b', 'context', hash)).toHaveLength(1);
        expect(awaitingJudgement(store, 'model-a', 'context', policyHash('another policy'))).toHaveLength(1);
    });

    it('adds up what was spent today', () => {
        const id = observe('Bash', { command: 'ls' });
        judge(id, 'allow', 'low');
        judge(id, 'allow', 'low', 'context');
        expect(judgementSpendToday(store, clock)).toBeCloseTo(0.02);
        expect(judgementSpendToday(store, clock + 86_400_000)).toBe(0);
    });
});
