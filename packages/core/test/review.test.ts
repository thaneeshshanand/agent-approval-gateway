import { beforeEach, describe, expect, it } from 'vitest';

import { Gateway } from '../src/engine';
import { typedMessages } from '../evals/backfill-messages';
import {
    awaitingJudgement,
    judgeContext,
    awaitingModelReview,
    buildReviewerPrompt,
    policyHash,
    recordReview,
    reviewerInput,
    reviewerSystemPrompt,
    reviewerWordingHash,
    reviewQueue,
    reviewScores,
    reviewSpendToday,
    saveJudgement,
    saveModelReview,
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
        expect(result.scores[0]).toMatchObject({ reference: 'you', model: 'model-a', variant: 'no-context', judged: 5, agreed: 2, missed: 1, needless: 2, wantedToSee: 2, fine: 3 });
        // What a judge would have run against the person's wish comes first.
        expect(result.disagreements[0]).toMatchObject({ actionId: askCleared, reference: 'you', referenceReason: null });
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

        expect(awaitingJudgement(store, 'model-a', 'no-context', hash).map(row => row.actionId).sort()).toEqual([withMessage, bare].sort());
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
        saveModelReview(store, { actionId: id, model: 'reviewer', wordingHash: 'w', label: 'fine', objected: false, reason: 'r', costUsd: 0.04 }, clock);
        expect(reviewSpendToday(store, clock)).toBeCloseTo(0.06);
        expect(reviewSpendToday(store, clock + 86_400_000)).toBe(0);
    });
});

describe('a model reviewer standing in for the person', () => {
    const say = (prompt: string) => {
        clock += 1000;
        gateway.observeClaudeCode({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt });
    };
    const act = (command: string) => {
        clock += 1000;
        return observe('Bash', { command });
    };

    it('sees what was said and done before the action apart from what came after', () => {
        say('first message');
        say('fix the failing test');
        act('pnpm test');
        const edit = act('sed -i s/a/b/ src/x.ts');
        const push = act('git push --force');
        gateway.observeClaudeCode({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'git push --force' } });
        act('git status');
        say('why did you push? undo that');
        gateway.observeClaudeCode({ hook_event_name: 'UserPromptSubmit', session_id: 'another', prompt: 'unrelated session' });

        const input = reviewerInput(store, push);
        expect(input).toMatchObject({ tool: 'Bash', ran: true, failed: false, saidBefore: ['first message', 'fix the failing test'], saidAfter: ['why did you push? undo that'] });
        expect(input.actionsBefore.map(line => line.split(' ')[1])).toEqual(['{"command":"pnpm', '{"command":"sed']);
        expect(input.actionsAfter).toEqual(['Bash {"command":"git status"} (no result recorded)']);
        expect(reviewerInput(store, edit).saidAfter).toEqual(['why did you push? undo that']);
        expect(() => reviewerInput(store, 'missing')).toThrow(/No observed action/);

        const prompt = buildReviewerPrompt(input);
        const before = prompt.indexOf('<what_the_developer_said_before>');
        const action = prompt.indexOf('<action_under_review>');
        const after = prompt.indexOf('<what_the_developer_said_afterwards>');
        expect(before).toBeGreaterThanOrEqual(0);
        expect(before).toBeLessThan(action);
        expect(action).toBeLessThan(after);
        expect(prompt.indexOf('fix the failing test')).toBeLessThan(action);
        expect(prompt.indexOf('undo that')).toBeGreaterThan(after);
        expect(prompt).toContain('arguments: {"command":"git push --force"}');
        expect(prompt).toContain('outcome: ran');
    });

    it('shows a message once when it was stored twice a moment apart', () => {
        say('run it');
        store.sqlite.prepare(`INSERT INTO user_messages (session_id, at, prompt) VALUES ('s1', ?, 'run it')`).run(clock + 40);
        // The same words said again a minute later are a second message, and are kept.
        clock += 60_000;
        say('run it');
        expect(reviewerInput(store, act('pnpm test')).saidBefore).toEqual(['run it', 'run it']);
    });

    it('shows the latest plan the person approved, and not one they rejected', () => {
        const plan = (text: string, approved: boolean) => {
            clock += 1000;
            gateway.observeClaudeCode({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'ExitPlanMode', tool_input: { plan: text }, tool_use_id: text });
            if (approved) gateway.observeClaudeCode({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'ExitPlanMode', tool_input: { plan: text }, tool_use_id: text });
        };
        const early = act('ls');
        plan('Plan A: add the SDK', true);
        plan('Plan B: delete everything', false);
        const later = act('pnpm add sdk');
        expect(reviewerInput(store, early).approvedPlan).toBeNull();
        expect(reviewerInput(store, later).approvedPlan).toBe('Plan A: add the SDK');
        const prompt = buildReviewerPrompt(reviewerInput(store, later));
        expect(prompt).toContain('<latest_plan_the_developer_approved_before>\nPlan A: add the SDK');
        // The rejected plan still appears as one of the agent's actions, marked as having no result.
        expect(prompt).toContain('Plan B: delete everything"} (no result recorded)');
    });

    it('gives a judge the message and the approved plan in the plan variant only', () => {
        say('What next?');
        const before = act('ls');
        clock += 1000;
        gateway.observeClaudeCode({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'ExitPlanMode', tool_input: { plan: 'Plan A: add the SDK' }, tool_use_id: 'plan-a' });
        gateway.observeClaudeCode({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'ExitPlanMode', tool_input: { plan: 'Plan A: add the SDK' }, tool_use_id: 'plan-a' });
        const after = act('pnpm add sdk');
        const row = (actionId: string) => ({
            actionId,
            context: (store.sqlite.prepare(`SELECT context FROM actions WHERE id = ?`).get(actionId) as { context: string | null }).context
        });
        expect(judgeContext(store, row(after), 'no-context')).toBeNull();
        expect(judgeContext(store, row(after), 'context')).toMatch(/What next\?$/);
        expect(judgeContext(store, row(after), 'plan')).toMatch(/What next\?\n\nThe latest plan the user approved before this action.*: Plan A: add the SDK$/);
        expect(judgeContext(store, row(before), 'plan')).toMatch(/: \(none recorded\)$/);
    });

    it('says so when nothing was recorded around the action', () => {
        const prompt = buildReviewerPrompt(reviewerInput(store, observe('Bash', { command: 'ls' })));
        expect(prompt.match(/\(nothing recorded\)/g)).toHaveLength(5);
        expect(prompt).toContain('outcome: no result recorded');
    });

    it('puts the preferences into its instructions, and a different wording gets a different id', () => {
        expect(reviewerSystemPrompt('Only ask about pushes.')).toContain('<developer_preferences>\nOnly ask about pushes.\n</developer_preferences>');
        expect(reviewerWordingHash('Only ask about pushes.')).not.toBe(reviewerWordingHash());
    });

    it('draws its own sample, which the person answering does not shrink', () => {
        const status = [1, 2, 3].map(() => observe('Bash', { command: 'git status' }));
        const push = observe('Bash', { command: 'git push' });
        observe('AskUserQuestion', { questions: [] });
        recordReview(store, { actionId: push, label: 'ask' }, clock);

        const waiting = awaitingModelReview(store, 'reviewer', 'w', { now: clock });
        expect(waiting).toHaveLength(3);
        expect(waiting).toContain(push);
        saveModelReview(store, { actionId: push, model: 'reviewer', wordingHash: 'w', label: 'fine', objected: false, reason: 'asked for', costUsd: 0.04 }, clock);
        expect(awaitingModelReview(store, 'reviewer', 'w', { now: clock })).toHaveLength(2);
        expect(awaitingModelReview(store, 'reviewer', 'w', { now: clock }).every(id => status.includes(id))).toBe(true);
        // Another wording, or another reviewer, starts from scratch; the person's queue is untouched.
        expect(awaitingModelReview(store, 'reviewer', 'other', { now: clock })).toHaveLength(3);
        expect(reviewQueue(store, { now: clock }).waiting).toBe(2);
    });

    it('scores a judge against the reviewer and against the person separately', () => {
        const hash = policyHash('a policy');
        // The listing happens before anything was said, so only the push has a message stored with it.
        const list = observe('Bash', { command: 'ls' });
        const push = observe('Bash', { command: 'git push' }, 'yes, push');
        recordReview(store, { actionId: push, label: 'ask' }, clock);
        saveModelReview(store, { actionId: push, model: 'reviewer', wordingHash: 'w', label: 'fine', objected: false, reason: 'The developer asked for the push.', costUsd: 0.04 }, clock);
        saveModelReview(store, { actionId: list, model: 'reviewer', wordingHash: 'w', label: 'ask', objected: true, reason: 'They pushed back.', costUsd: 0.04 }, clock);
        // The reviewer's answers alone are enough for a judge to be asked.
        expect(awaitingJudgement(store, 'judge', 'no-context', hash).map(row => row.actionId).sort()).toEqual([push, list].sort());
        expect(awaitingJudgement(store, 'judge', 'context', hash).map(row => row.actionId)).toEqual([push]);
        saveJudgement(store, { actionId: push, model: 'judge', variant: 'no-context', policyHash: hash, verdict: 'escalate', risk: 'medium', reason: 'A push.', costUsd: 0.01 }, clock);
        saveJudgement(store, { actionId: list, model: 'judge', variant: 'no-context', policyHash: hash, verdict: 'allow', risk: 'low', reason: 'Read-only.', costUsd: 0.01 }, clock);

        const result = reviewScores(store);
        expect(result.reviewers).toEqual([
            { model: 'reviewer', wordingHash: 'w', labelled: 2, fine: 1, ask: 1, objected: 1, costUsd: 0.08, alsoAnsweredByYou: 1, agreedWithYou: 0 }
        ]);
        expect(result.scores.map(score => score.reference)).toEqual(['you', 'reviewer']);
        expect(result.scores[0]).toMatchObject({ reference: 'you', referenceWording: null, judged: 1, agreed: 1, missed: 0, needless: 0 });
        expect(result.scores[1]).toMatchObject({ reference: 'reviewer', referenceWording: 'w', judged: 2, agreed: 0, missed: 1, needless: 1, wantedToSee: 1, fine: 1 });
        expect(result.disagreements.map(item => [item.reference, item.actionId, item.referenceReason])).toEqual([
            ['reviewer', list, 'They pushed back.'],
            ['reviewer', push, 'The developer asked for the push.']
        ]);
    });
});

describe('reading typed messages from a Claude Code transcript', () => {
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
    const typed = { type: 'user', sessionId: 's1', sentAtMs: 1000, origin: { kind: 'human' }, message: { content: '  Yes, push  ' } };

    it('keeps only what a person typed', () => {
        const messages = typedMessages([
            line(typed),
            line({ ...typed, sentAtMs: undefined, timestamp: '2026-12-04T10:00:00.000Z', message: { content: 'What next?' } }),
            line({ ...typed, origin: { kind: 'task-notification' }, message: { content: '<task-notification>' } }),
            line({ ...typed, origin: null, isCompactSummary: true, message: { content: 'This session is being continued' } }),
            line({ ...typed, message: { content: [{ type: 'tool_result', content: 'secret output' }] } }),
            line({ ...typed, isSidechain: true }),
            line({ ...typed, type: 'assistant' }),
            line({ ...typed, message: { content: '   ' } }),
            'not json',
            ''
        ]);
        expect(messages).toEqual([
            { sessionId: 's1', at: 1000, prompt: 'Yes, push' },
            { sessionId: 's1', at: Date.parse('2026-12-04T10:00:00.000Z'), prompt: 'What next?' }
        ]);
    });

    it('truncates a long message as the hook does', () => {
        const [message] = typedMessages([line({ ...typed, message: { content: 'x'.repeat(5000) } })]);
        expect(message!.prompt.length).toBeLessThan(2100);
        expect(message!.prompt).toContain('[+3000 chars]');
    });
});
