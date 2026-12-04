import { describe, expect, it } from 'vitest';

import { actionHash, canonicalJson } from '../src/hash';

const base = { source: 'mcp', agentId: 'support-agent', server: 'ops', tool: 'issue_refund' };

describe('canonicalJson', () => {
    it('ignores key order at every depth', () => {
        expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: 2 } })).toBe(
            canonicalJson({ a: { c: 2, d: [1, { y: 2, z: 1 }] }, b: 1 })
        );
    });

    it('treats equivalent number forms as equal', () => {
        expect(canonicalJson(JSON.parse('{"amount": 80.0}'))).toBe(canonicalJson(JSON.parse('{"amount": 8e1}')));
    });

    it('drops undefined properties but keeps null', () => {
        expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
    });

    it('keeps array order significant', () => {
        expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    });
});

describe('actionHash', () => {
    it('is stable across key order', () => {
        expect(actionHash({ ...base, args: { customerId: 'c1', amount: 80 } })).toBe(
            actionHash({ ...base, args: { amount: 80, customerId: 'c1' } })
        );
    });

    it('changes when any argument changes', () => {
        const original = actionHash({ ...base, args: { customerId: 'c1', amount: 80 } });
        expect(actionHash({ ...base, args: { customerId: 'c1', amount: 800 } })).not.toBe(original);
        expect(actionHash({ ...base, args: { customerId: 'c2', amount: 80 } })).not.toBe(original);
        expect(actionHash({ ...base, args: { customerId: 'c1', amount: '80' } })).not.toBe(original);
    });

    it('changes with the agent, server or tool', () => {
        const args = { customerId: 'c1', amount: 80 };
        const original = actionHash({ ...base, args });
        expect(actionHash({ ...base, agentId: 'other-agent', args })).not.toBe(original);
        expect(actionHash({ ...base, server: 'other', args })).not.toBe(original);
        expect(actionHash({ ...base, tool: 'send_email', args })).not.toBe(original);
    });
});
