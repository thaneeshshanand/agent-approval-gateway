import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { ruleTrackRecord } from '../src/autonomy';
import { Classifier, type ClassifierMode, type ClassifyFn, type ClassifyRequest, type Verdict } from '../src/classifier';
import { Gateway } from '../src/engine';
import { computeMetrics, computeShadowStats, listActions, listDecidedApprovals, listPendingApprovals } from '../src/queries';
import { parsePolicy, type Policy } from '../src/rules';
import { openStore, type Store } from '../src/store';

const LIMITS = `defaults:
  useWithinSeconds: 300
  classifier: { minLabeledAllows: 3, window: 5, maxWrongAllows: 0, spotCheckRate: 0.1, maxAutoApprovalsPerHour: 4 }`;

const LIVE_POLICY = `${LIMITS}
rules:
  - { id: over-cap, match: { tool: issue_refund }, when: [{ path: amount, op: gt, value: 2000 }], effect: deny }
  - { id: refund, match: { tool: issue_refund }, effect: ask, classifier: live }
  - { id: big-refund-flag, match: { tool: issue_refund }, when: [{ path: amount, op: gt, value: 1000 }], effect: ask, irreversible: true }
  - { id: email, match: { tool: send_email }, effect: ask }
  - { id: delete, match: { tool: delete_customer }, effect: ask, irreversible: true }
`;

let store: Store;
let policy: Policy;
let gateway: Gateway;
let calls: ClassifyRequest[];
let answer: (request: ClassifyRequest) => Verdict | null | Error;
let pending: Promise<void>[];
let clock: number;
/** What the gateway draws for the spot-check decision. 0.99 = not a spot check; 0.05 = a spot check. */
let draw: number;

const clear: Verdict = { verdict: 'allow', risk: 'low', reversible: true, reason: 'Routine duplicate-charge refund.' };
const escalate: Verdict = { verdict: 'escalate', risk: 'medium', reversible: true, reason: 'Vague reason.' };
const refund = (amount: number) => ({
    agentId: 'support-agent',
    server: 'ops',
    tool: 'issue_refund',
    args: { customerId: 'c1', amount, reason: 'Duplicate charge' }
});
const MINUTE = 60_000;

function build(mode: ClassifierMode = 'live') {
    const classify: ClassifyFn = async request => {
        calls.push(request);
        const result = answer(request);
        if (result instanceof Error) throw result;
        return { verdict: result, inputTokens: 900, outputTokens: 40 };
    };
    const classifier = new Classifier({
        store,
        policy: () => policy,
        classify,
        model: 'test-model',
        mode,
        now: () => clock,
        approve: (approvalId, by) => gateway.autoApprove(approvalId, by)
    });
    gateway = new Gateway({
        store,
        policy: () => policy,
        now: () => clock,
        random: () => draw,
        onNeedsReview: action => pending.push(classifier.review(action))
    });
}

const settle = () => Promise.all(pending);

/** Ask for a refund and wait for the classifier to finish with it. */
async function ask(amount: number) {
    const response = gateway.decide(refund(amount));
    await settle();
    return response;
}

/** People approve `count` refunds the classifier would have cleared: the record a rule needs before it goes live. */
async function earnRecord(count = 3) {
    for (let index = 0; index < count; index += 1) {
        const asked = await ask(100 + index);
        gateway.decideApproval(asked.approvalId!, { outcome: 'approved' });
        clock += MINUTE;
    }
}

const dispositions = () =>
    (store.sqlite.prepare('SELECT disposition FROM predictions ORDER BY created_at, rowid').all() as Array<{ disposition: string | null }>).map(
        row => row.disposition
    );
const approvalOf = (id: string) => gateway.getApproval(id);

beforeEach(() => {
    store = openStore(':memory:');
    policy = parsePolicy(LIVE_POLICY);
    calls = [];
    pending = [];
    clock = new Date(2026, 11, 3, 12, 0, 0).getTime();
    answer = () => clear;
    draw = 0.99;
    build();
});

describe('live classifier', () => {
    it('leaves everything with a person until the rule has earned its record', async () => {
        const asked = await ask(180);
        expect(asked.decision).toBe('ask');
        expect(approvalOf(asked.approvalId!)).toMatchObject({ status: 'pending', automated: false });
        expect(dispositions()).toEqual(['not_eligible']);
        expect(ruleTrackRecord(store, policy, 'refund', 'test-model', clock)).toMatchObject({ labeledAllows: 0, eligible: false });
    });

    it('approves what it clears once the record meets the bar, and the approval is used once', async () => {
        await earnRecord();
        expect(ruleTrackRecord(store, policy, 'refund', 'test-model', clock)).toMatchObject({
            labeledAllows: 3,
            wrongAllows: 0,
            eligible: true,
            blockers: []
        });

        const asked = await ask(180);
        // The first answer is still "ask": the classifier approves the pending approval a moment later.
        expect(asked.decision).toBe('ask');
        expect(approvalOf(asked.approvalId!)).toMatchObject({
            status: 'approved',
            automated: true,
            decidedBy: 'classifier (test-model)',
            comment: 'Routine duplicate-charge refund.'
        });
        expect(listPendingApprovals(store, clock)).toHaveLength(0);

        const retry = gateway.decide(refund(180));
        expect(retry).toMatchObject({ decision: 'allow', decidedBy: 'approval', approvalStatus: 'consumed' });
        expect(retry.reason).toContain('classifier (test-model)');

        // Single use: the same call again is a new request.
        expect(gateway.decide(refund(180)).decision).toBe('ask');
    });

    it('never approves when the model escalates, fails, gives no answer or hedges', async () => {
        await earnRecord();
        const outcomes: Array<Verdict | null | Error> = [
            escalate,
            new Error('upstream 529'),
            null,
            { ...clear, risk: 'medium' },
            { ...clear, risk: 'high' }
        ];
        for (const [index, outcome] of outcomes.entries()) {
            answer = () => outcome;
            const asked = await ask(300 + index);
            expect(approvalOf(asked.approvalId!)).toMatchObject({ status: 'pending', automated: false });
        }
        expect(dispositions().slice(3)).toEqual([null, null, null, null, null]);
    });

    it("does not treat the model's own view of reversibility as the stop: the policy flag is", async () => {
        await earnRecord();
        // A refund cannot strictly be undone and the model says so. The team has not marked the rule irreversible.
        answer = () => ({ ...clear, reversible: false });
        const asked = await ask(180);
        expect(approvalOf(asked.approvalId!)).toMatchObject({ status: 'approved', automated: true });
    });

    it('never approves an action any rule marks irreversible', async () => {
        await earnRecord();
        // Matches the live `refund` rule first, and `big-refund-flag` marks it irreversible.
        const asked = await ask(1500);
        expect(calls).toHaveLength(3); // the model was not even asked
        expect(approvalOf(asked.approvalId!).status).toBe('pending');
        expect(gateway.autoApprove(asked.approvalId!, { model: 'test-model', reason: 'forced' })).toBeNull();
        expect(approvalOf(asked.approvalId!).status).toBe('pending');
    });

    it('only acts on rules marked live, and only when the process runs in live mode', async () => {
        await earnRecord();
        const email = gateway.decide({ agentId: 'support-agent', tool: 'send_email', args: { to: 'ada@example.org' } });
        const unmatched = gateway.decide({ agentId: 'support-agent', tool: 'never_seen', args: {} });
        await settle();
        expect(approvalOf(email.approvalId!).status).toBe('pending');
        expect(approvalOf(unmatched.approvalId!).status).toBe('pending');

        // The rule is switched back to shadow in the policy file while a call is in flight.
        policy = parsePolicy(LIVE_POLICY.replace(', classifier: live', ''));
        const afterEdit = await ask(180);
        expect(approvalOf(afterEdit.approvalId!).status).toBe('pending');

        // Rule marked live, but the process is in shadow mode.
        policy = parsePolicy(LIVE_POLICY);
        build('shadow');
        const shadowed = await ask(190);
        expect(approvalOf(shadowed.approvalId!).status).toBe('pending');
        expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM approvals WHERE automated = 1').get()).toEqual({ n: 0 });
    });

    it('sends a sample to a person as a spot check, and their answer feeds the record', async () => {
        await earnRecord();
        draw = 0.05;
        const checked = await ask(180);
        expect(approvalOf(checked.approvalId!)).toMatchObject({ status: 'pending', automated: false });
        expect(dispositions().at(-1)).toBe('spot_check');

        gateway.decideApproval(checked.approvalId!, { outcome: 'approved' });
        expect(ruleTrackRecord(store, policy, 'refund', 'test-model', clock).labeledAllows).toBe(4);
    });

    it('stops approving as soon as a person rejects something it would have cleared', async () => {
        await earnRecord();
        draw = 0.05;
        const checked = await ask(180);
        gateway.decideApproval(checked.approvalId!, { outcome: 'rejected', comment: 'Wrong customer' });

        draw = 0.99;
        const next = await ask(190);
        expect(approvalOf(next.approvalId!).status).toBe('pending');
        expect(dispositions().at(-1)).toBe('not_eligible');
        const record = ruleTrackRecord(store, policy, 'refund', 'test-model', clock);
        expect(record).toMatchObject({ wrongAllows: 1, eligible: false });
        expect(record.blockers.join(' ')).toContain('1 wrongly cleared');
    });

    it('lets a person who decides first keep the decision', async () => {
        await earnRecord();
        const asked = gateway.decide(refund(180));
        // The person answers while the model call is still in flight.
        gateway.decideApproval(asked.approvalId!, { outcome: 'rejected', comment: 'Not this one' });
        await settle();
        expect(approvalOf(asked.approvalId!)).toMatchObject({ status: 'rejected', automated: false, decidedBy: 'local-user' });
        expect(dispositions().at(-1)).toBeNull();
        expect(gateway.decide(refund(180)).decision).toBe('deny');
    });

    it('caps approvals per rule per hour', async () => {
        await earnRecord();
        for (let index = 0; index < 4; index += 1) {
            const asked = await ask(200 + index);
            expect(approvalOf(asked.approvalId!).status).toBe('approved');
        }
        const overCap = await ask(250);
        expect(approvalOf(overCap.approvalId!).status).toBe('pending');
        expect(dispositions().at(-1)).toBe('rate_limited');

        clock += 61 * MINUTE;
        const later = await ask(260);
        expect(approvalOf(later.approvalId!)).toMatchObject({ status: 'approved', automated: true });
    });

    it('still obeys a deny rule added after it approved', async () => {
        await earnRecord();
        const asked = await ask(300);
        expect(approvalOf(asked.approvalId!).status).toBe('approved');

        policy = parsePolicy(
            LIVE_POLICY.replace(
                'rules:',
                'rules:\n  - { id: freeze, match: { tool: issue_refund }, when: [{ path: amount, op: gt, value: 250 }], effect: deny }'
            )
        );
        expect(gateway.decide(refund(300))).toMatchObject({ decision: 'deny', ruleId: 'freeze' });
    });

    it('does not let an unused classifier approval outlive the use-within window', async () => {
        await earnRecord();
        const asked = await ask(300);
        expect(approvalOf(asked.approvalId!).status).toBe('approved');
        clock += 6 * MINUTE;
        expect(approvalOf(asked.approvalId!).status).toBe('expired');
    });

    it('never counts its own approvals as human decisions or as examples', async () => {
        await earnRecord();
        await ask(777);
        await ask(888);
        expect(store.sqlite.prepare('SELECT COUNT(*) AS n FROM approvals WHERE automated = 1').get()).toEqual({ n: 2 });

        expect(ruleTrackRecord(store, policy, 'refund', 'test-model', clock).labeledAllows).toBe(3);
        const stats = computeShadowStats(store, { policy, mode: 'live', model: 'test-model', now: clock });
        expect(stats).toMatchObject({ labeled: 3, autoApproved: 2, wouldAutomate: 3, falseAllow: 0 });

        const lastPrompt = calls.at(-1)!.user;
        expect(lastPrompt).toContain('"amount":102'); // a person approved this one
        expect(lastPrompt).not.toContain('"amount":777'); // the classifier approved this one
    });

    it("keeps a person's approval in the record after it goes stale unused", async () => {
        await earnRecord();
        clock += 20 * MINUTE; // past useWithinSeconds: the three approvals expire unused
        gateway.decide({ agentId: 'support-agent', tool: 'send_email', args: {} });
        const statuses = store.sqlite.prepare(`SELECT DISTINCT status FROM approvals WHERE decided_by = 'local-user'`).all();
        expect(statuses).toEqual([{ status: 'expired' }]);
        expect(ruleTrackRecord(store, policy, 'refund', 'test-model', clock)).toMatchObject({ labeledAllows: 3, eligible: true });
    });

    it('only counts the configured model towards the record', async () => {
        await earnRecord();
        expect(ruleTrackRecord(store, policy, 'refund', 'another-model', clock)).toMatchObject({ labeledAllows: 0, eligible: false });
    });
});

describe('live mode in the policy file', () => {
    it('accepts "classifier: live" only on ask rules that are not irreversible', () => {
        const rule = (extra: string) => `rules:\n  - { id: r, match: { tool: t }, ${extra} }`;
        expect(parsePolicy(rule('effect: ask, classifier: live')).rules[0]!.classifier).toBe('live');
        expect(parsePolicy(rule('effect: ask')).rules[0]!.classifier).toBe('shadow');
        expect(() => parsePolicy(rule('effect: allow, classifier: live'))).toThrow(/only allowed on "ask" rules/);
        expect(() => parsePolicy(rule('effect: deny, classifier: live'))).toThrow(/only allowed on "ask" rules/);
        expect(() => parsePolicy(rule('effect: ask, irreversible: true, classifier: live'))).toThrow(/not irreversible/);
    });

    it('fills in the bar when the policy does not set one', () => {
        expect(parsePolicy('rules: []').defaults.classifier).toEqual({
            minLabeledAllows: 20,
            window: 50,
            maxWrongAllows: 0,
            spotCheckRate: 0.1,
            maxAutoApprovalsPerHour: 30
        });
        expect(parsePolicy('defaults: { classifier: { minLabeledAllows: 5 } }').defaults.classifier).toMatchObject({
            minLabeledAllows: 5,
            window: 50
        });
    });
});

describe('reporting in live mode', () => {
    it('counts classifier approvals as automated and keeps the human figures human', async () => {
        await earnRecord(); // 3 asked, approved by a person
        await ask(500); // cleared by the classifier
        answer = () => escalate;
        const escalated = await ask(600); // reaches a person, who rejects it
        gateway.decideApproval(escalated.approvalId!, { outcome: 'rejected' });

        const metrics = computeMetrics(store, { now: clock, windowMs: 60 * MINUTE, bucketMs: 60 * MINUTE });
        expect(metrics.totals).toMatchObject({ actions: 5, allow: 0, ask: 5, cleared: 1, approved: 3, rejected: 1 });
        expect(metrics.totals.automationRate).toBeCloseTo(1 / 5);
        expect(metrics.totals.approvalRate).toBeCloseTo(3 / 4);
        expect(metrics.byTool).toEqual([{ tool: 'issue_refund', allow: 0, ask: 5, deny: 0, cleared: 1 }]);

        const history = listDecidedApprovals(store, 50, clock);
        const cleared = history.find(row => row.args.amount === 500)!;
        expect(cleared).toMatchObject({ automated: true, decidedBy: 'classifier (test-model)' });
        expect(cleared.prediction).toMatchObject({ disposition: 'approved' });
        expect(listActions(store).find(row => row.args.amount === 500)).toMatchObject({
            automated: true,
            approvalDecidedBy: 'classifier (test-model)'
        });
    });

    it('reports where each rule stands', async () => {
        const statusOf = (mode: 'off' | 'shadow' | 'live') =>
            Object.fromEntries(
                computeShadowStats(store, { policy, mode, model: 'test-model', now: clock }).byRule.map(rule => [rule.ruleId, rule.status])
            );
        // Only ask rules that are not irreversible are listed.
        expect(statusOf('live')).toEqual({ refund: 'waiting', email: 'shadow' });

        await earnRecord();
        expect(statusOf('live')).toEqual({ refund: 'live', email: 'shadow' });
        expect(statusOf('shadow')).toEqual({ refund: 'ready', email: 'shadow' });

        await ask(400);
        const [rule] = computeShadowStats(store, { policy, mode: 'live', model: 'test-model', now: clock }).byRule;
        expect(rule).toMatchObject({ ruleId: 'refund', markedLive: true, autoApproved: 1, spotChecks: 0, autoApprovedLastHour: 1 });
    });
});

describe('opening an older database', () => {
    it('adds the columns live mode needs', () => {
        const folder = mkdtempSync(join(tmpdir(), 'gateway-test-'));
        try {
            const path = join(folder, 'old.db');
            const old = new Database(path);
            old.exec(`
                CREATE TABLE approvals (id TEXT PRIMARY KEY, action_id TEXT NOT NULL, action_hash TEXT NOT NULL, status TEXT NOT NULL,
                    requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, comment TEXT,
                    consumed_at INTEGER, attempts INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE predictions (id TEXT PRIMARY KEY, action_id TEXT NOT NULL, created_at INTEGER NOT NULL, model TEXT NOT NULL,
                    verdict TEXT NOT NULL, risk TEXT, reversible INTEGER, reason TEXT, latency_ms INTEGER, input_tokens INTEGER,
                    output_tokens INTEGER);
                INSERT INTO approvals (id, action_id, action_hash, status, requested_at, expires_at) VALUES ('a1', 'x', 'h', 'pending', 1, 2);
            `);
            old.close();

            const reopened = openStore(path);
            expect(reopened.sqlite.prepare('SELECT automated FROM approvals').get()).toEqual({ automated: 0 });
            expect(reopened.sqlite.prepare('SELECT COUNT(disposition) AS n FROM predictions').get()).toEqual({ n: 0 });
            reopened.close();
            openStore(path).close(); // opening again is harmless
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});
