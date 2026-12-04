#!/usr/bin/env -S npx tsx
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { httpDecisionClient } from './decisions';
import { createProxyServer, type Upstream } from './proxy';

const USAGE = `Usage: approval-gateway-proxy --agent <id> --server-name <name> [options] -- <command> [args...]

Sits between an agent and one MCP server (started with <command>) and asks
the approval gateway before forwarding each tool call.

Options:
  --agent <id>          Identity of the agent using this proxy (required)
  --server-name <name>  Name of the upstream server, used in rules (required)
  --gateway <url>       Approval gateway URL (default: $APPROVAL_GATEWAY_URL or http://127.0.0.1:3210)
  --hold-ms <ms>        How long to hold a call waiting for a human (default: 20000)
  --context <text>      Task context passed to the gateway with every call
`;

function parseArgs(argv: string[]) {
    const separator = argv.indexOf('--');
    const flags = separator === -1 ? argv : argv.slice(0, separator);
    const command = separator === -1 ? [] : argv.slice(separator + 1);
    const values = new Map<string, string>();
    for (let index = 0; index < flags.length; index += 2) {
        const flag = flags[index]!;
        const value = flags[index + 1];
        if (!flag.startsWith('--') || value === undefined) throw new Error(`Unexpected argument: ${flag}`);
        values.set(flag.slice(2), value);
    }
    return { values, command };
}

async function main() {
    const { values, command } = parseArgs(process.argv.slice(2));
    const agentId = values.get('agent');
    const serverName = values.get('server-name');
    const [upstreamCommand, ...upstreamArgs] = command;
    if (!agentId || !serverName || !upstreamCommand) {
        process.stderr.write(USAGE);
        process.exit(2);
    }
    const holdMs = Number(values.get('hold-ms') ?? 20_000);
    if (!Number.isFinite(holdMs) || holdMs < 0) throw new Error('--hold-ms must be a non-negative number');
    const gatewayUrl = values.get('gateway') ?? process.env.APPROVAL_GATEWAY_URL ?? 'http://127.0.0.1:3210';

    // stdout carries the MCP protocol, so all logging goes to stderr.
    const log = (message: string) => process.stderr.write(`[approval-gateway-proxy] ${message}\n`);

    const upstream = new Client({ name: 'approval-gateway-proxy', version: '0.1.0' });
    await upstream.connect(new StdioClientTransport({ command: upstreamCommand, args: upstreamArgs, stderr: 'inherit' }));
    log(`connected to upstream "${serverName}"; gateway ${gatewayUrl}; agent "${agentId}"`);

    const server = createProxyServer({
        upstream: upstream as unknown as Upstream,
        decisions: httpDecisionClient(gatewayUrl),
        agentId,
        serverName,
        holdMs,
        context: values.get('context'),
        log
    });
    serveStdio(() => server);

    const shutdown = async () => {
        await upstream.close().catch(() => {});
        process.exit(0);
    };
    process.stdin.on('close', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch(error => {
    process.stderr.write(`[approval-gateway-proxy] fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
});
