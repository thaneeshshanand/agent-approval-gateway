import { beforeEach, describe, expect, it } from 'vitest';

import { buildSystemPrompt, type ClassifyFn, type ClassifyRequest, ShadowClassifier, type Verdict } from '../src/classifier';
import { Gateway } from '../src/engine';
import { computeShadowStats, listDecidedApprovals, listPendingApprovals } from '../src/queries';
import { parsePolicy } from '../src/rules';
import { openStore, type Store } from '../src/store';

const policy = parsePolicy(`
description: Refunds for duplicate charges are routine. We never delete customers without a written request.
rules:
  - { id: refund, match: { tool: issue_refund }, effect: ask }
  - { id: delete, match: { tool: delete_customer }, effect: ask, irreversible: true }
`);

let store: Store;
let gateway: Gateway;
let calls: ClassifyRequest[];
let answer: (request: ClassifyRequest) => Verdict | null | Error;
let pending: Promise<void>[];
let clock: number;

const allow: Verdict = { verdict: 'allow', risk: 'low', reversible: true, reason: 'Routine duplicate-charge refund.' };
const escalate: Verdict = { verdict: 'escalate', risk: 'medium', reversible: true, reason: 'Vague reason.' };
const refund = (amount: number, reason = 'Duplicate charge') => ({
    agentId: 'support-agent',
    server: 'ops',
    tool: 'issue_refund',
    args: { customerId: 'c1', amount, reason },
    toolDescription: 'Refund money to a customer.',
    context: 'Working the billing queue.'
});

function build(dailyCap = 200) {
    const classify: ClassifyFn = async request => {
        calls.push(request);
        const result = answer(request);
        if (result instanceof Error) throw result;
        return { verdict: result, inputTokens: 900, outputTokens: 40 };
    };
    const classifier = new ShadowClassifier({ store, policy: () => policy, classify, model: 'test-model', dailyCap, now: () => clock });
    gateway = new Gateway({
        store,
        policy: () => policy,
        now: () => clock,
        // The gateway only fires the review; the test keeps the promise so it can wait for it.
        onNeedsReview: action => pending.push(classifier.review(action))
    });
}

beforeEach(() => {
    store = openStore(':memory:');
    calls = [];
    pending = [];
    clock = new Date(2026, 11, 3, 12, 0, 0).getTime();
    answer = () => allow;
    build();
});

const settle = () => Promise.all(pending);

describe('shadow classifier', () => {
    it('records a prediction and never changes the decision', async () => {
        const response = gateway.decide(refund(180));
        await settle();

        // The classifier said "allow", but the action still waits for a human.
        expect(response.decision).toBe('ask');
        expect(listPendingApprovals(store, clock)).toHaveLength(1);
        expect(gateway.decide(refund(180)).decision).toBe('ask');

        const [row] = store.sqlite.prepare('SELECT * FROM predictions').all() as Array<Record<string, unknown>>;
        expect(row).toMatchObject({ model: 'test-model', verdict: 'allow', risk: 'low', reversible: 1, input_tokens: 900 });
        expect(calls).toHaveLength(1); // the retry did not trigger a second model call
    });

    it('gives the model the policy, the action and prior human decisions, but no tool output', async () => {
        const first = gateway.decide(refund(180));
        await settle();
        gateway.decideApproval(first.approvalId!, { outcome: 'rejected', comment: 'needs an order number' });
        gateway.decide(refund(95, 'Customer is unhappy'));
        await settle();

        const request = calls[1]!;
        expect(request.system).toContain('never delete customers without a written request');
        expect(request.system).toBe(buildSystemPrompt(policy)); // stable prefix, so it can be cached
        expect(request.user).toContain('"amount":95');
        expect(request.user).toContain('Customer is unhappy');
        expect(request.user).toContain('Working the billing queue.');
        expect(request.user).toContain('rejected (reviewer wrote: "needs an order number")');
        expect(request.user).toContain('"amount":180');
        expect(calls[0]!.user).toContain('No human has decided this tool before.');
    });

    it('never asks the model about irreversible actions and never clears them', async () => {
        gateway.decide({ agentId: 'support-agent', tool: 'delete_customer', args: { customerId: 'c1' } });
        await settle();
        expect(calls).toHaveLength(0);
        const [row] = store.sqlite.prepare('SELECT * FROM predictions').all() as Array<Record<string, unknown>>;
        expect(row).toMatchObject({ verdict: 'escalate', model: 'policy (irreversible)' });
    });

    it('records failures and unusable answers without throwing', async () => {
        answer = () => new Error('upstream 529');
        gateway.decide(refund(10));
        answer = () => null;
        await settle();
        gateway.decide(refund(11));
        await settle();
        const rows = store.sqlite.prepare('SELECT verdict, reason FROM predictions ORDER BY created_at, rowid').all() as Array<{
            verdict: string;
            reason: string;
        }>;
        expect(rows.map(row => row.verdict)).toEqual(['error', 'unavailable']);
        expect(rows[0]!.reason).toContain('upstream 529');
    });

    it('stops calling the model at the daily cap and resumes the next day', async () => {
        build(2);
        gateway.decide(refund(1));
        await settle();
        gateway.decide(refund(2));
        await settle();
        gateway.decide(refund(3));
        await settle();
        expect(calls).toHaveLength(2);

        clock += 24 * 3600 * 1000;
        gateway.decide(refund(4));
        await settle();
        expect(calls).toHaveLength(3);
    });

    it('compares predictions with what humans decided', async () => {
        const decide = async (amount: number, verdict: Verdict, outcome: 'approved' | 'rejected') => {
            answer = () => verdict;
            const asked = gateway.decide(refund(amount));
            await settle();
            gateway.decideApproval(asked.approvalId!, { outcome });
        };
        await decide(100, allow, 'approved'); // agree; could have been automated
        await decide(110, escalate, 'rejected'); // agree
        await decide(120, allow, 'rejected'); // wrongly allowed
        await decide(130, escalate, 'approved'); // needlessly escalated
        answer = () => allow;
        gateway.decide(refund(140)); // predicted, but no human decision yet
        await settle();
        // An irreversible action: decided by a human, but not counted against the model.
        const deletion = gateway.decide({ agentId: 'support-agent', tool: 'delete_customer', args: { customerId: 'c9' } });
        await settle();
        gateway.decideApproval(deletion.approvalId!, { outcome: 'approved' });

        const stats = computeShadowStats(store);
        expect(stats).toMatchObject({ predictions: 6, labeled: 4, falseAllow: 1, wouldAutomate: 1, forcedByPolicy: 1, unavailable: 0 });
        expect(stats.agreementRate).toBeCloseTo(0.5);
        expect(stats.byTool).toEqual([
            { tool: 'issue_refund', labeled: 4, agree: 2, falseAllow: 1, missedAutomation: 1, wouldAutomate: 1 }
        ]);
        expect(stats.byModel[0]).toMatchObject({ model: 'test-model', labeled: 4, agree: 2, falseAllow: 1 });
        expect(stats.disagreements.map(row => row.args.amount).sort()).toEqual([120, 130]);

        // The inbox history carries the prediction for decided approvals.
        const history = listDecidedApprovals(store, 50, clock);
        expect(history.find(row => row.args.amount === 120)!.prediction).toMatchObject({ verdict: 'allow', model: 'test-model' });
    });
});
