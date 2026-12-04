import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { Gateway } from '../src/engine';
import { parsePolicy, type Policy } from '../src/rules';
import { openStore, type Store } from '../src/store';
import { computeSuggestions, setSuggestionDismissed, type Suggestion } from '../src/suggestions';

const HEAD = `defaults:
  suggestions: { minDecisions: 3, window: 10 }
  classifier: { minLabeledAllows: 3, window: 5 }
rules:`;

// One rule per line, so a test can paste a suggestion in the way a person would.
const RULES = [
    '  - { id: small, match: { tool: issue_refund }, when: [{ path: amount, op: lte, value: 50 }], effect: allow }',
    '  - { id: over-cap, match: { tool: issue_refund }, when: [{ path: amount, op: gt, value: 2000 }], effect: deny }',
    '  - { id: refund, description: Refunds need a human., match: { tool: issue_refund }, effect: ask }',
    '  - { id: flagged, match: { tool: issue_refund }, when: [{ path: amount, op: gt, value: 1000 }], effect: ask, irreversible: true }',
    '  - { id: email, match: { tool: send_email }, effect: ask }',
    '  - { id: delete, match: { tool: delete_customer }, effect: ask, irreversible: true }'
];

let store: Store;
let policy: Policy;
let policyLines: string[];
let gateway: Gateway;
let clock: number;
let serial: number;
const MINUTE = 60_000;

function usePolicy(lines: string[]) {
    policyLines = lines;
    policy = parsePolicy([HEAD, ...lines].join('\n'));
}

/** Put a suggestion's snippet into the policy text where its instructions say. */
function paste(suggestion: Suggestion) {
    const snippet = suggestion.yaml.trimEnd();
    const index = policyLines.findIndex(line => line.includes(`id: ${suggestion.ruleId},`));
    if (suggestion.change === 'append') usePolicy([...policyLines, snippet]);
    else if (suggestion.change === 'replace') usePolicy(policyLines.toSpliced(index, 1, snippet));
    else usePolicy(policyLines.toSpliced(index, 0, snippet));
}

/** An agent asks for something, and a person decides it `seconds` later. */
function decided(tool: string, args: Record<string, unknown>, outcome: 'approved' | 'rejected', seconds = 30) {
    serial += 1;
    const asked = gateway.decide({ agentId: 'support-agent', server: 'ops', tool, args: { ...args, ticket: `T-${serial}` } });
    expect(asked.decision).toBe('ask');
    clock += seconds * 1000;
    gateway.decideApproval(asked.approvalId!, { outcome });
    clock += MINUTE;
    return asked;
}
const refund = (amount: number, outcome: 'approved' | 'rejected', seconds?: number) => decided('issue_refund', { amount }, outcome, seconds);

const suggest = () => computeSuggestions(store, policy, { now: clock }).suggestions;
const kinds = () => suggest().map(suggestion => `${suggestion.kind}:${suggestion.ruleId ?? suggestion.subject}`);

beforeEach(() => {
    store = openStore(':memory:');
    usePolicy(RULES);
    clock = new Date(2026, 11, 3, 12, 0, 0).getTime();
    serial = 0;
    gateway = new Gateway({ store, policy: () => policy, now: () => clock });
});

describe('rule suggestions', () => {
    it('suggests nothing until a rule has enough human decisions', () => {
        refund(100, 'approved');
        refund(110, 'approved');
        expect(suggest()).toEqual([]);
    });

    it('suggests allowing a rule people always approve, with the evidence and a rule that parses', () => {
        refund(100, 'approved', 2);
        refund(110, 'approved', 3);
        refund(120, 'approved', 40);
        const [suggestion, ...rest] = suggest();
        expect(rest).toEqual([]);
        expect(suggestion).toMatchObject({
            kind: 'allow',
            ruleId: 'refund',
            subject: 'issue_refund',
            title: 'Allow issue_refund without review',
            change: 'replace',
            dismissed: false,
            evidence: { decisions: 3, approved: 3, rejected: 0, medianDecideSeconds: 3, decidedQuickly: 2, beyond: null },
            replay: { actions: 3, changed: 3, approved: 3, rejected: 0, cleared: 0, undecided: 0 }
        });
        expect(suggestion!.yaml).toContain('  - id: refund\n');
        expect(suggestion!.yaml).toContain('    effect: allow\n    notify: true\n');
        expect(suggestion!.evidence.examples.map(example => example.args.amount)).toEqual([120, 110, 100]);
    });

    it('stops suggesting a change once it has been pasted into the policy', () => {
        for (const amount of [100, 110, 120]) refund(amount, 'approved');
        paste(suggest()[0]!);
        expect(suggest()).toEqual([]);
        expect(gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount: 300 } })).toMatchObject({
            decision: 'allow',
            notify: true,
            ruleId: 'refund'
        });
        // The hard cap is a deny rule and still wins.
        expect(gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount: 5000 } }).decision).toBe('deny');
    });

    it('does not suggest allowing a rule with a single rejection, unless a limit separates the two', () => {
        refund(100, 'approved');
        refund(110, 'approved');
        refund(120, 'rejected');
        refund(130, 'approved');
        // Two approvals below the rejection: not enough for a limit either.
        expect(suggest()).toEqual([]);
    });

    it('finds the limit below which everything was approved', () => {
        for (const amount of [60, 90, 150, 180]) refund(amount, 'approved');
        refund(400, 'rejected');
        refund(300, 'approved');
        refund(250, 'rejected');
        const [suggestion, ...rest] = suggest();
        expect(rest).toEqual([]);
        expect(suggestion).toMatchObject({
            kind: 'allow-within',
            ruleId: 'refund',
            title: 'Allow issue_refund when amount is 180 or less',
            condition: { path: 'amount', op: 'lte', value: 180 },
            change: 'insert-above',
            evidence: { decisions: 4, approved: 4, rejected: 0, beyond: { approved: 1, rejected: 2 } },
            replay: { changed: 4, approved: 4, rejected: 0 }
        });
        expect(suggestion!.yaml).toContain('  - id: issue-refund-amount-up-to-180\n');
        expect(suggestion!.yaml).toContain('      - { path: amount, op: lte, value: 180 }\n');
        expect(suggestion!.caveats[0]).toBe('The new rule checks only amount. For these actions, nothing would look at ticket any more.');

        paste(suggestion!);
        expect(suggest()).toEqual([]);
        const after = (amount: number) => gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount } });
        expect(after(170)).toMatchObject({ decision: 'allow', ruleId: 'issue-refund-amount-up-to-180' });
        expect(after(40)).toMatchObject({ decision: 'allow', ruleId: 'small' });
        expect(after(200)).toMatchObject({ decision: 'ask', ruleId: 'refund' });
    });

    it('finds the limit above which everything was rejected', () => {
        refund(100, 'approved');
        refund(300, 'approved');
        for (const amount of [700, 800, 950]) refund(amount, 'rejected');
        const [suggestion, ...rest] = suggest();
        expect(rest).toEqual([]);
        expect(suggestion).toMatchObject({
            kind: 'deny-from',
            title: 'Deny issue_refund when amount is 700 or more',
            condition: { path: 'amount', op: 'gte', value: 700 },
            evidence: { decisions: 3, rejected: 3, beyond: { approved: 2, rejected: 0 } },
            replay: { changed: 3, rejected: 3, approved: 0 }
        });
        paste(suggestion!);
        expect(suggest()).toEqual([]);
        expect(gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount: 900 } })).toMatchObject({
            decision: 'deny',
            ruleId: 'issue-refund-amount-from-700'
        });
    });

    it('suggests denying a rule people always reject', () => {
        for (const to of ['a@x.example', 'b@x.example', 'c@x.example']) decided('send_email', { to }, 'rejected');
        const [suggestion] = suggest();
        expect(suggestion).toMatchObject({ kind: 'deny', ruleId: 'email', title: 'Deny send_email outright', replay: { changed: 3, rejected: 3 } });
        paste(suggestion!);
        expect(suggest()).toEqual([]);
        expect(gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'send_email', args: { to: 'd@x.example' } }).decision).toBe('deny');
    });

    it('holds back a deny that would also stop actions another rule allows today', () => {
        // Refunds up to 50 are allowed by the "small" rule. Turning "refund" into a deny rule would stop those too.
        gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount: 20 } });
        for (const amount of [100, 110, 120]) refund(amount, 'rejected');
        expect(suggest()).toEqual([]);
    });

    it('suggests a rule for a tool that no rule covers', () => {
        for (const id of ['c1', 'c2', 'c3']) decided('pause_subscription', { customerId: id }, 'approved');
        const [suggestion] = suggest();
        expect(suggestion).toMatchObject({ kind: 'allow', ruleId: null, subject: 'pause_subscription', change: 'append' });
        expect(suggestion!.yaml).toContain('    match: { server: ops, tool: pause_subscription }\n');
        paste(suggestion!);
        expect(suggest()).toEqual([]);
        expect(
            gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'pause_subscription', args: { customerId: 'c9' } })
        ).toMatchObject({ decision: 'allow', ruleId: 'pause-subscription-allowed' });
    });

    it('never suggests loosening a rule marked irreversible', () => {
        for (const id of ['c1', 'c2', 'c3', 'c4']) decided('delete_customer', { customerId: id }, 'approved');
        expect(suggest()).toEqual([]);
    });

    it('holds back an allow that would let through an action another rule marks irreversible', () => {
        for (const amount of [100, 110, 120]) refund(amount, 'approved');
        // Above 1,000 the "flagged" rule marks a refund irreversible, though "refund" is the rule that asks.
        refund(1500, 'approved');
        expect(kinds()).toEqual([]);
    });

    it('does not count classifier approvals as evidence', () => {
        refund(100, 'approved');
        refund(110, 'approved');
        for (const amount of [120, 130, 140]) {
            const asked = gateway.decide({ agentId: 'support-agent', server: 'ops', tool: 'issue_refund', args: { amount } });
            store.sqlite
                .prepare(`UPDATE approvals SET status = 'approved', automated = 1, decided_at = ?, decided_by = 'classifier (m)' WHERE id = ?`)
                .run(clock, asked.approvalId);
        }
        expect(suggest()).toEqual([]);

        refund(150, 'approved');
        const [suggestion] = suggest();
        // Three human approvals now. The replay also reports what the classifier had cleared.
        expect(suggestion).toMatchObject({ kind: 'allow', evidence: { decisions: 3 }, replay: { changed: 6, approved: 3, cleared: 3 } });
    });

    it('holds back a limit that an older decision, outside the window, speaks against', () => {
        refund(90, 'rejected');
        for (let index = 0; index < 9; index += 1) refund(100 + index, 'approved');
        refund(500, 'rejected');
        // The ten most recent decisions: nine approvals up to 108 and a rejection at 500. The rejection at 90 is older.
        expect(suggest()).toEqual([]);
    });

    it('only looks at the most recent decisions when judging a whole rule', () => {
        usePolicy(RULES.filter(line => !line.includes('id: small,')));
        refund(90, 'rejected');
        for (let index = 0; index < 10; index += 1) refund(100 + index, 'approved');
        // All ten in the window are approvals, but the replay still finds the older rejection.
        expect(suggest()).toEqual([]);
    });

    it('suggests handing a rule to the classifier once its record meets the bar', () => {
        const prediction = (actionId: string) =>
            store.sqlite
                .prepare(`INSERT INTO predictions (id, action_id, created_at, model, verdict, risk) VALUES (?, ?, ?, 'test-model', 'allow', 'low')`)
                .run(randomUUID(), actionId, clock);
        prediction(refund(100, 'approved').actionId);
        prediction(refund(110, 'approved').actionId);
        refund(400, 'rejected');
        expect(kinds()).toEqual([]);

        prediction(refund(120, 'approved').actionId);
        const suggestions = suggest();
        // The classifier suggestion comes first; the limit suggestion points to it as the smaller step.
        expect(suggestions.map(suggestion => suggestion.kind)).toEqual(['classifier-live', 'allow-within']);
        expect(suggestions[0]).toMatchObject({
            ruleId: 'refund',
            model: 'test-model',
            change: 'replace',
            replay: null,
            evidence: { decisions: 3, approved: 3, rejected: 0 }
        });
        expect(suggestions[0]!.yaml).toContain('    description: Refunds need a human.\n');
        expect(suggestions[0]!.yaml).toContain('    effect: ask\n    classifier: live\n');
        expect(suggestions[1]!.caveats.at(-1)).toContain('let the classifier approve this rule instead');

        paste(suggestions[0]!);
        expect(suggest().map(suggestion => suggestion.kind)).toEqual(['allow-within']);
        expect(policy.rules.find(rule => rule.id === 'refund')).toMatchObject({ effect: 'ask', classifier: 'live' });
    });

    it('hides a dismissed suggestion and brings it back', () => {
        for (const amount of [100, 110, 120]) refund(amount, 'approved');
        const { key } = suggest()[0]!;
        setSuggestionDismissed(store, { key, dismissed: true }, clock);
        expect(suggest()[0]).toMatchObject({ key, dismissed: true });
        setSuggestionDismissed(store, { key, dismissed: false }, clock);
        expect(suggest()[0]).toMatchObject({ key, dismissed: false });
        expect(() => setSuggestionDismissed(store, { key: '', dismissed: true })).toThrow();
    });

    it('writes values that are not plain words as quoted strings', () => {
        usePolicy([
            '  - { id: internal-mail, match: { tool: "send_*" }, when: [{ path: to, op: matches, value: "@(corp|internal)\\\\.example\\\\.com$" }], effect: ask }'
        ]);
        for (const name of ['a', 'b', 'c']) decided('send_email', { to: `${name}@corp.example.com` }, 'rejected');
        const [suggestion] = suggest();
        expect(suggestion).toMatchObject({ kind: 'deny', ruleId: 'internal-mail' });
        expect(suggestion!.yaml).toContain('    match: { tool: "send_*" }\n');
        expect(suggestion!.yaml).toContain('      - { path: to, op: matches, value: "@(corp|internal)\\\\.example\\\\.com$" }\n');
        paste(suggestion!);
        expect(policy.rules[0]).toMatchObject({ effect: 'deny', when: [{ value: '@(corp|internal)\\.example\\.com$' }] });
    });
});
