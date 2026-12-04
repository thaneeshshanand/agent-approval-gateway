import { Gateway, listActions, openStore, parsePolicy, type Store } from '@approval-gateway/core';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it } from 'vitest';

import { buildOpsServer } from '../../../examples/ops-server/src/server';
import type { DecisionClient } from '../src/decisions';
import { createProxyServer, type Upstream } from '../src/proxy';

const POLICY = `
rules:
  - { id: read, match: { tool: "lookup_*" }, effect: allow }
  - { id: small-refund, match: { tool: issue_refund }, when: [{ path: amount, op: lte, value: 50 }], effect: allow }
  - { id: refund, match: { tool: issue_refund }, effect: ask }
  - { id: no-delete, match: { tool: delete_customer }, effect: deny }
`;

let store: Store;
let gateway: Gateway;
let executed: string[];
let clock: number;

/** The real engine behind the proxy's client interface, without HTTP. */
function engineClient(): DecisionClient {
    return {
        decide: async request => gateway.decide(request),
        waitForApproval: async (id, waitMs) => gateway.waitForApproval(id, waitMs, 5),
        reportResult: async (actionId, outcome) => gateway.recordExecution(actionId, outcome)
    };
}

async function connectAgent(decisions: DecisionClient, holdMs = 0): Promise<Client> {
    // Upstream: the demo ops server, reached through an in-memory MCP connection.
    const [upstreamClientSide, upstreamServerSide] = InMemoryTransport.createLinkedPair();
    await buildOpsServer(line => executed.push(line)).connect(upstreamServerSide);
    const upstream = new Client({ name: 'proxy-upstream', version: '0.0.0' });
    await upstream.connect(upstreamClientSide);

    // Agent ⇄ proxy.
    const proxy = createProxyServer({
        upstream: upstream as unknown as Upstream,
        decisions,
        agentId: 'support-agent',
        serverName: 'ops',
        holdMs
    });
    const [agentSide, proxySide] = InMemoryTransport.createLinkedPair();
    await proxy.connect(proxySide);
    const agent = new Client({ name: 'agent', version: '0.0.0' });
    await agent.connect(agentSide);
    return agent;
}

const textOf = (result: { content?: unknown }) =>
    (result.content as Array<{ type: string; text?: string }>).map(part => part.text ?? '').join('\n');
const refund = (amount: number) => ({
    name: 'issue_refund',
    arguments: { customerId: 'c-1001', amount, reason: 'duplicate charge' }
});

beforeEach(() => {
    store = openStore(':memory:');
    const policy = parsePolicy(POLICY);
    clock = 1_800_000_000_000;
    gateway = new Gateway({ store, policy: () => policy, now: () => clock });
    executed = [];
});

describe('MCP proxy', () => {
    it('passes the upstream tool list through unchanged', async () => {
        const agent = await connectAgent(engineClient());
        const { tools } = await agent.listTools();
        expect(tools.map(tool => tool.name)).toEqual([
            'lookup_customer',
            'update_crm_note',
            'issue_refund',
            'send_email',
            'export_customers',
            'delete_customer'
        ]);
        expect(tools[2]!.inputSchema.properties).toHaveProperty('amount');
    });

    it('forwards allowed calls and records that they ran', async () => {
        const agent = await connectAgent(engineClient());
        const result = await agent.callTool({ name: 'lookup_customer', arguments: { customerId: 'c-1001' } });
        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toContain('Ada Okafor');
        expect(executed).toEqual(['lookup_customer c-1001']);
        expect(listActions(store)[0]).toMatchObject({ tier: 'allow', executedAt: clock, executionFailed: false });
    });

    it('blocks denied calls without touching the upstream server', async () => {
        const agent = await connectAgent(engineClient());
        const result = await agent.callTool({ name: 'delete_customer', arguments: { customerId: 'c-1001' } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/DENIED/);
        expect(executed).toEqual([]);
    });

    it('holds an "ask" call, then tells the agent to retry; the retry runs once approved', async () => {
        const agent = await connectAgent(engineClient());

        const first = await agent.callTool(refund(180));
        expect(first.isError).toBe(true);
        expect(textOf(first)).toMatch(/APPROVAL PENDING/);
        expect(executed).toEqual([]);

        // Retrying while pending does not run it and does not create a second request.
        const second = await agent.callTool(refund(180));
        expect(textOf(second)).toMatch(/APPROVAL PENDING/);
        const approvalId = textOf(first).match(/approval ([0-9a-f-]{36})/)![1]!;
        expect(textOf(second)).toContain(approvalId);

        gateway.decideApproval(approvalId, { outcome: 'approved', decidedBy: 'dana' });

        // A changed amount is a different action: the approval does not cover it.
        const changed = await agent.callTool(refund(1800));
        expect(textOf(changed)).toMatch(/APPROVAL PENDING/);
        expect(executed).toEqual([]);

        const approved = await agent.callTool(refund(180));
        expect(approved.isError).toBeFalsy();
        expect(textOf(approved)).toContain('Refunded $180.00');
        expect(executed).toEqual(['issue_refund c-1001 $180 (duplicate charge)']);

        // The approval was single use.
        const again = await agent.callTool(refund(180));
        expect(textOf(again)).toMatch(/APPROVAL PENDING/);
        expect(executed).toHaveLength(1);
    });

    it('runs the call within the hold window when a human answers quickly', async () => {
        const agent = await connectAgent(engineClient(), 3000);
        const call = agent.callTool(refund(90));
        await new Promise(resolve => setTimeout(resolve, 50));
        const [pending] = store.sqlite.prepare(`SELECT id FROM approvals WHERE status = 'pending'`).all() as [{ id: string }];
        gateway.decideApproval(pending.id, { outcome: 'approved' });

        const result = await call;
        expect(result.isError).toBeFalsy();
        expect(executed).toEqual(['issue_refund c-1001 $90 (duplicate charge)']);
    });

    it('reports a rejection made within the hold window, with the reviewer\'s comment', async () => {
        const agent = await connectAgent(engineClient(), 3000);
        const call = agent.callTool(refund(95));
        await new Promise(resolve => setTimeout(resolve, 50));
        const [pending] = store.sqlite.prepare(`SELECT id FROM approvals WHERE status = 'pending'`).all() as [{ id: string }];
        gateway.decideApproval(pending.id, { outcome: 'rejected', decidedBy: 'dana', comment: 'no receipt on file' });

        const result = await call;
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/DENIED/);
        expect(textOf(result)).toContain('no receipt on file');
        expect(executed).toEqual([]);
    });

    it('denies when the approval expires during the hold window', async () => {
        const agent = await connectAgent(engineClient(), 3000);
        const call = agent.callTool(refund(96));
        await new Promise(resolve => setTimeout(resolve, 50));
        clock += 16 * 60 * 1000; // past the default 15 minute TTL
        const result = await call;
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/expired/);
        expect(executed).toEqual([]);
    });

    it('fails closed when the gateway is unreachable', async () => {
        const down: DecisionClient = {
            decide: async () => {
                throw new Error('connect ECONNREFUSED 127.0.0.1:3210');
            },
            waitForApproval: async () => ({ status: 'pending' }),
            reportResult: async () => {}
        };
        const agent = await connectAgent(down);
        // Even a call the rules would allow is blocked.
        const result = await agent.callTool({ name: 'lookup_customer', arguments: { customerId: 'c-1001' } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/fail closed/);
        expect(executed).toEqual([]);
    });

    it('fails closed on an answer it does not understand', async () => {
        const odd: DecisionClient = {
            decide: async () => ({ actionId: 'x', decision: 'maybe' as never, reason: '' }),
            waitForApproval: async () => ({ status: 'pending' }),
            reportResult: async () => {}
        };
        const agent = await connectAgent(odd);
        const result = await agent.callTool({ name: 'lookup_customer', arguments: { customerId: 'c-1001' } });
        expect(result.isError).toBe(true);
        expect(executed).toEqual([]);
    });

    it('still returns the tool result when the execution report fails', async () => {
        const flaky: DecisionClient = {
            ...engineClient(),
            reportResult: async () => {
                throw new Error('report failed');
            }
        };
        const agent = await connectAgent(flaky);
        const result = await agent.callTool({ name: 'lookup_customer', arguments: { customerId: 'c-1002' } });
        expect(textOf(result)).toContain('Luis Moreno');
    });

    it('records a failed upstream call as failed', async () => {
        const agent = await connectAgent(engineClient());
        const result = await agent.callTool({ name: 'lookup_customer', arguments: { customerId: 'nope' } });
        expect(result.isError).toBe(true);
        expect(listActions(store)[0]).toMatchObject({ tier: 'allow', executionFailed: true });
    });
});
