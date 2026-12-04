import { type ClaudeCodeHookEvent, getRuntime } from '@approval-gateway/core';

export const dynamic = 'force-dynamic';

/**
 * Claude Code hook receiver, observe mode.
 *
 * It logs the event and ALWAYS answers with an empty 200, which Claude Code
 * reads as "no decision": its own permission flow is unchanged. This route
 * never returns allow, deny or ask, and it swallows its own errors so a
 * logging problem can never surface inside a Claude Code session.
 */
export async function POST(request: Request): Promise<Response> {
    try {
        const event = (await request.json()) as ClaudeCodeHookEvent;
        if (event && typeof event === 'object') getRuntime().gateway.observeClaudeCode(event);
    } catch (error) {
        console.error('[approval-gateway] claude-code hook event not recorded:', error);
    }
    return new Response(null, { status: 200 });
}
