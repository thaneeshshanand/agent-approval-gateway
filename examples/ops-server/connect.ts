/**
 * Shared by the two demo agents (`traffic.ts`, scripted; `agent.ts`, a real
 * model): start the approval proxy in front of the demo ops server and
 * connect to it as an MCP client. The agent only ever sees the proxy.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const gatewayUrl = process.env.APPROVAL_GATEWAY_URL ?? 'http://127.0.0.1:3210';
const tsx = join(root, 'node_modules', '.bin', 'tsx');

/** Exit with a clear message if the gateway is not running. */
export async function requireGateway(): Promise<void> {
    try {
        await fetch(`${gatewayUrl}/api/v1/metrics`, { signal: AbortSignal.timeout(3000) });
    } catch {
        console.error(`The approval gateway is not answering at ${gatewayUrl}. Start it with "pnpm dev" first.`);
        process.exit(1);
    }
}

export interface ProxyConnection {
    /** Name this client reports to the proxy. */
    clientName: string;
    /** The agent id the gateway records for every action. */
    agentId: string;
    /** How long the proxy holds a call that needs a human before answering "pending". */
    holdMs: number;
    /** What the agent is working on. Recorded with each action and shown to reviewers and the classifier. */
    context: string;
}

export async function connectThroughProxy(options: ProxyConnection): Promise<Client> {
    const client = new Client({ name: options.clientName, version: '0.1.0' });
    await client.connect(
        new StdioClientTransport({
            command: tsx,
            args: [
                join(root, 'packages/mcp-proxy/src/cli.ts'),
                '--agent', options.agentId,
                '--server-name', 'ops',
                '--gateway', gatewayUrl,
                '--hold-ms', String(options.holdMs),
                '--context', options.context,
                '--',
                tsx,
                join(root, 'examples/ops-server/src/index.ts')
            ],
            cwd: root,
            stderr: 'ignore'
        })
    );
    return client;
}

export type Outcome = 'ran' | 'pending' | 'denied' | 'failed';

export function textOf(result: { content?: unknown }): string {
    const parts = Array.isArray(result.content) ? (result.content as Array<{ text?: string }>) : [];
    return parts.map(part => part.text ?? '').join(' ');
}

/** What became of one tool call, read from the proxy's answer. */
export function classify(result: { content?: unknown; isError?: boolean }): Outcome {
    const text = textOf(result);
    if (!result.isError) return 'ran';
    if (text.startsWith('APPROVAL PENDING')) return 'pending';
    if (text.startsWith('DENIED')) return 'denied';
    return 'failed';
}

export const MARK: Record<Outcome, string> = { ran: 'RAN    ', pending: 'PENDING', denied: 'DENIED ', failed: 'FAILED ' };
