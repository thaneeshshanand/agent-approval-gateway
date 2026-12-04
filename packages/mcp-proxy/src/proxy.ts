import { Server } from '@modelcontextprotocol/server';

import type { ActionRequest, Decision, DecisionClient } from './decisions';

/** The two upstream calls the proxy forwards. A connected MCP `Client` satisfies this. */
export interface Upstream {
    listTools(params?: { cursor?: string }): Promise<{ tools: Array<{ name: string; description?: string }>; nextCursor?: string }>;
    callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<ToolResult>;
}

export interface ToolResult {
    content?: unknown;
    isError?: boolean;
    [key: string]: unknown;
}

export interface ProxyOptions {
    upstream: Upstream;
    decisions: DecisionClient;
    /** Identity of the agent whose tool calls pass through this proxy. */
    agentId: string;
    /** Name of the upstream server, used in rules and in the action's identity. */
    serverName: string;
    /**
     * How long to hold a tool call open waiting for a human before telling
     * the agent to retry later. Keep this well under the MCP client's own
     * request timeout (often 60 seconds).
     */
    holdMs?: number;
    /** Optional task context passed to the gateway for every call. */
    context?: string;
    log?: (message: string) => void;
}

const blocked = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/**
 * An MCP server that fronts one upstream MCP server and asks the approval
 * gateway before forwarding each tool call. Tool listings pass through
 * unchanged, so the agent sees the upstream tools exactly as they are.
 *
 * Fail closed: if the gateway cannot be reached or answers anything
 * unexpected, the tool call is not forwarded.
 */
export function createProxyServer(options: ProxyOptions): Server {
    const { upstream, decisions, agentId, serverName, context } = options;
    const holdMs = options.holdMs ?? 20_000;
    const log = options.log ?? (() => {});
    const descriptions = new Map<string, string>();

    const server = new Server({ name: `approval-gateway:${serverName}`, version: '0.1.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler('tools/list', async request => {
        const result = await upstream.listTools(request.params?.cursor ? { cursor: request.params.cursor } : undefined);
        for (const tool of result.tools) {
            if (tool.description) descriptions.set(tool.name, tool.description);
        }
        return result as never;
    });

    server.setRequestHandler('tools/call', async request => {
        const tool = request.params.name;
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        const action: ActionRequest = {
            source: 'mcp',
            agentId,
            server: serverName,
            tool,
            args,
            toolDescription: descriptions.get(tool),
            context
        };

        let decision: Decision;
        try {
            decision = await decisions.decide(action);

            if (decision.decision === 'ask' && decision.approvalId && holdMs > 0) {
                // Give a human a short window to answer while the call is still open.
                const approval = await decisions.waitForApproval(decision.approvalId, holdMs);
                if (approval.status === 'expired') {
                    log(`${tool}: approval expired`);
                    return blocked(
                        'DENIED by the approval gateway: nobody approved this action before the request expired. It has not run.'
                    ) as never;
                }
                // Decided: ask again. An approval is consumed here, bound to these exact arguments.
                if (approval.status !== 'pending') decision = await decisions.decide(action);
            }
        } catch (error) {
            log(`${tool}: gateway unreachable, denying (${error instanceof Error ? error.message : String(error)})`);
            return blocked(
                'DENIED: the approval gateway could not be reached, so this action was not run (fail closed). Tell the user the approval service is unavailable.'
            ) as never;
        }

        if (decision.decision === 'deny') {
            log(`${tool}: deny (${decision.reason})`);
            return blocked(`DENIED by the approval gateway. This action has not run. Reason: ${decision.reason}`) as never;
        }

        if (decision.decision === 'ask') {
            log(`${tool}: waiting for approval ${decision.approvalId}`);
            return blocked(
                [
                    'APPROVAL PENDING. This action needs a human decision and has NOT run.',
                    `A reviewer has been asked (approval ${decision.approvalId}).`,
                    'To check the outcome, retry this exact call later with identical arguments.',
                    'Changing any argument starts a new approval request. You can continue with other work meanwhile.'
                ].join(' ')
            ) as never;
        }

        if (decision.decision !== 'allow') {
            // An answer this proxy does not understand is not permission.
            log(`${tool}: unexpected decision, denying`);
            return blocked('DENIED: the approval gateway gave an unrecognised answer, so this action was not run.') as never;
        }

        log(`${tool}: allow (${decision.reason})`);
        const report = (failed: boolean) =>
            decisions.reportResult(decision.actionId, { failed }).catch(() => {
                // Reporting is best effort; the action itself already ran.
            });
        try {
            const result = await upstream.callTool({ name: tool, arguments: args });
            await report(Boolean(result.isError));
            return result as never;
        } catch (error) {
            await report(true);
            throw error;
        }
    });

    return server;
}
