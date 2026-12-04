import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { evaluateRules, parsePolicy } from '../src/rules';
import { ActionRequest } from '../src/types';

const action = (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    ActionRequest.parse({ agentId: 'support-agent', server: 'ops', tool, args, ...extra });

describe('evaluateRules', () => {
    it('asks a human when nothing matches (fail closed)', () => {
        const result = evaluateRules(parsePolicy('rules: []'), action('anything'));
        expect(result.effect).toBe('ask');
        expect(result.ruleId).toBeUndefined();
    });

    it('applies the first matching rule in file order', () => {
        const policy = parsePolicy(`
rules:
  - { id: small, match: { tool: issue_refund }, when: [{ path: amount, op: lte, value: 50 }], effect: allow }
  - { id: rest, match: { tool: issue_refund }, effect: ask }
`);
        expect(evaluateRules(policy, action('issue_refund', { amount: 50 })).ruleId).toBe('small');
        expect(evaluateRules(policy, action('issue_refund', { amount: 50.01 })).ruleId).toBe('rest');
    });

    it('lets a deny rule win even when an allow rule comes first', () => {
        const policy = parsePolicy(`
rules:
  - { id: allow-all, match: { tool: "*" }, effect: allow }
  - { id: deny-delete, match: { tool: "delete_*" }, effect: deny }
`);
        expect(evaluateRules(policy, action('delete_customer'))).toMatchObject({ effect: 'deny', ruleId: 'deny-delete' });
        expect(evaluateRules(policy, action('lookup_customer'))).toMatchObject({ effect: 'allow', ruleId: 'allow-all' });
    });

    it('does not match a condition it cannot evaluate', () => {
        const policy = parsePolicy(`
rules:
  - { id: small, match: { tool: issue_refund }, when: [{ path: amount, op: lte, value: 50 }], effect: allow }
`);
        // A string amount, a missing amount and NaN must all fall through to "ask".
        expect(evaluateRules(policy, action('issue_refund', { amount: '10' })).effect).toBe('ask');
        expect(evaluateRules(policy, action('issue_refund', {})).effect).toBe('ask');
        expect(evaluateRules(policy, action('issue_refund', { amount: Number.NaN })).effect).toBe('ask');
    });

    it('supports globs, lists, nested paths and the other operators', () => {
        const policy = parsePolicy(`
rules:
  - id: vip
    match: { tool: [send_email, "notify_*"], agentId: "support-*" }
    when:
      - { path: customer.tier, op: in, value: [gold, platinum] }
      - { path: to, op: matches, value: "@example\\\\.com$" }
      - { path: draft, op: neq, value: true }
      - { path: subject, op: exists }
    effect: allow
`);
        const args = { customer: { tier: 'gold' }, to: 'a@example.com', draft: false, subject: 'Hi' };
        expect(evaluateRules(policy, action('send_email', args)).effect).toBe('allow');
        expect(evaluateRules(policy, action('notify_customer', args)).effect).toBe('allow');
        expect(evaluateRules(policy, action('send_email', { ...args, customer: { tier: 'basic' } })).effect).toBe('ask');
        expect(evaluateRules(policy, action('send_email', { ...args, to: 'a@example.com.evil.io' })).effect).toBe('ask');
        expect(evaluateRules(policy, action('send_email', args, { agentId: 'sales-agent' })).effect).toBe('ask');
    });

    it('does not let a glob match a longer tool name', () => {
        const policy = parsePolicy(`rules: [{ id: r, match: { tool: lookup }, effect: allow }]`);
        expect(evaluateRules(policy, action('lookup_and_delete')).effect).toBe('ask');
    });

    it('only notifies on allow, and carries irreversible from any matching rule', () => {
        const policy = parsePolicy(`
rules:
  - { id: ask-first, match: { tool: delete_customer }, effect: ask, notify: true }
  - { id: flag, match: { tool: "delete_*" }, effect: allow, irreversible: true }
`);
        expect(evaluateRules(policy, action('delete_customer'))).toMatchObject({
            effect: 'ask',
            notify: false,
            irreversible: true
        });
    });

    it('rejects duplicate rule ids and invalid regular expressions at load time', () => {
        expect(() => parsePolicy(`rules: [{ id: a, effect: allow }, { id: a, effect: deny }]`)).toThrow(/Duplicate/);
        expect(() =>
            parsePolicy(`rules: [{ id: a, when: [{ path: x, op: matches, value: "(" }], effect: allow }]`)
        ).toThrow();
    });
});

describe('demo policy.yaml', () => {
    const policy = parsePolicy(readFileSync(join(import.meta.dirname, '../../../policy.yaml'), 'utf8'));
    const cases: Array<[string, Record<string, unknown>, string, string | undefined]> = [
        ['lookup_customer', { customerId: 'c1' }, 'allow', 'read-customer-data'],
        ['update_crm_note', { customerId: 'c1', note: 'x' }, 'allow', 'crm-notes'],
        ['issue_refund', { customerId: 'c1', amount: 20 }, 'allow', 'small-refund'],
        ['issue_refund', { customerId: 'c1', amount: 120 }, 'ask', 'refund-needs-approval'],
        ['issue_refund', { customerId: 'c1', amount: 5000 }, 'deny', 'refund-over-hard-cap'],
        ['send_email', { to: 'jo@customer.example.org' }, 'ask', 'customer-email'],
        ['send_email', { to: 'cfo@corp.example.com' }, 'deny', 'no-internal-mail-relay'],
        ['delete_customer', { customerId: 'c1' }, 'ask', 'delete-customer'],
        ['export_all_customers', {}, 'ask', undefined]
    ];
    it.each(cases)('%s %j → %s', (tool, args, effect, ruleId) => {
        const result = evaluateRules(policy, action(tool, args));
        expect(result.effect).toBe(effect);
        expect(result.ruleId).toBe(ruleId);
    });

    it('marks delete_customer irreversible and small refunds as notify', () => {
        expect(evaluateRules(policy, action('delete_customer', { customerId: 'c1' })).irreversible).toBe(true);
        expect(evaluateRules(policy, action('issue_refund', { amount: 20 })).notify).toBe(true);
    });
});
