/**
 * A real support agent: Claude works one ticket using the demo ops tools,
 * which it can only reach through the approval proxy.
 *
 *   pnpm agent --ticket duplicate-charge      a sample ticket (see --list)
 *   pnpm agent "Customer c-1002 wants ..."    any ticket, in your own words
 *   pnpm agent --list                         show the sample tickets
 *   pnpm agent --ticket unhappy --model claude-haiku-5-5
 *   pnpm agent --ticket delete-account --hold-ms 60000
 *
 * The agent is deliberately ordinary. Its instructions say nothing about the
 * gateway, approvals or retries: everything it learns about a held or denied
 * action comes from the tool result the proxy returns.
 *
 * The gateway must be running (pnpm dev, dev:shadow or dev:live). Each run is
 * a handful of paid model calls: roughly 5 to 15 cents on Claude Opus 5.5.
 */
import Anthropic from '@anthropic-ai/sdk';
import { type MCPCallToolResultLike, type MCPClientLike, type MCPToolLike, mcpTools } from '@anthropic-ai/sdk/helpers/beta/mcp';

import { classify, connectThroughProxy, gatewayUrl, MARK, type Outcome, requireGateway, textOf } from './connect';
import { TICKETS } from './tickets';

const SYSTEM = `You work the billing support queue for Tidewater Software. Each task is one customer ticket.

Use the tools to look into the ticket and resolve it: look up the customer, fix billing problems, leave an internal note on the customer's record saying what you did, and email the customer to tell them the outcome. Keep emails short and factual.

When you have done what you can, finish with a brief summary for your team lead: what you did, and anything that is still open.`;

const MAX_TURNS = 12;

function flag(name: string): string | undefined {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? undefined : process.argv[index + 1];
}

function chooseTicket(): string {
    if (process.argv.includes('--list')) {
        for (const [name, ticket] of Object.entries(TICKETS)) console.log(`${name.padEnd(18)} ${ticket.summary}`);
        process.exit(0);
    }
    const valueFlags = new Set(['--ticket', '--model', '--hold-ms']);
    const args = process.argv.slice(2);
    const freeText = args.filter((arg, index) => !arg.startsWith('--') && !valueFlags.has(args[index - 1] ?? '')).join(' ');
    if (freeText) return freeText;

    const name = flag('ticket') ?? 'duplicate-charge';
    const ticket = TICKETS[name];
    if (!ticket) {
        console.error(`No sample ticket called "${name}". Run "pnpm agent --list" to see them.`);
        process.exit(1);
    }
    const now = Date.now();
    return ticket.text({ orderNumber: `A-${String(now).slice(-5)}`, amount: 120 + (now % 9) * 10 });
}

const indent = (text: string) => text.replace(/^/gm, '         ');
const oneLine = (value: unknown, limit = 150) => {
    const text = JSON.stringify(value) ?? '';
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

async function main() {
    const ticket = chooseTicket();
    const model = flag('model') ?? 'claude-opus-5-5';
    const holdMs = Number(flag('hold-ms') ?? 20_000);
    if (!Number.isFinite(holdMs) || holdMs < 0) throw new Error('--hold-ms needs a non-negative number');

    await requireGateway();
    const mcp = await connectThroughProxy({
        clientName: 'claude-support-agent',
        agentId: 'claude-support-agent',
        holdMs,
        // Reviewers and the classifier see what the agent was asked to do.
        context: ticket.replace(/\s+/g, ' ').slice(0, 700)
    });

    // Every tool call goes through here, so the run can be followed as it happens.
    const tally: Record<Outcome, number> = { ran: 0, pending: 0, denied: 0, failed: 0 };
    const logged: MCPClientLike = {
        async callTool(params) {
            const started = Date.now();
            const result = (await mcp.callTool(params)) as MCPCallToolResultLike;
            const outcome = classify(result);
            tally[outcome] += 1;
            const waited = ((Date.now() - started) / 1000).toFixed(1);
            console.log(`${MARK[outcome]} ${params.name} ${oneLine(params.arguments ?? {})}  (${waited}s)`);
            console.log(indent(textOf(result).slice(0, 400)));
            return result;
        }
    };

    const { tools } = await mcp.listTools();
    console.log(`Model: ${model}. Tools, through the approval proxy: ${tools.map(tool => tool.name).join(', ')}\n`);
    console.log(`${ticket}\n`);

    const client = new Anthropic();
    const runner = client.beta.messages.toolRunner({
        model,
        max_tokens: 4096,
        system: SYSTEM,
        tools: mcpTools(tools as MCPToolLike[], logged),
        messages: [{ role: 'user', content: ticket }],
        max_iterations: MAX_TURNS
    });

    let turns = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let last: Anthropic.Beta.Messages.BetaMessage | undefined;
    for await (const message of runner) {
        turns += 1;
        inputTokens += message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
        outputTokens += message.usage.output_tokens;
        last = message;
        for (const block of message.content) {
            if (block.type === 'text' && block.text.trim()) console.log(`\nAgent: ${block.text.trim()}\n`);
        }
    }

    if (last?.stop_reason === 'tool_use') console.log(`Stopped after ${MAX_TURNS} model turns with work still in progress.`);
    if (last?.stop_reason === 'refusal') console.log('The model declined to continue.');
    console.log(
        `Tool calls: ${tally.ran} ran, ${tally.pending} waiting for approval, ${tally.denied} denied, ${tally.failed} failed. ` +
            `${turns} model turns, ${inputTokens.toLocaleString()} tokens in, ${outputTokens.toLocaleString()} out.`
    );
    if (tally.pending > 0) console.log(`Anything still waiting is in the inbox: ${gatewayUrl}/inbox`);
    await mcp.close();
}

main().catch(error => {
    console.error(error instanceof Anthropic.AuthenticationError ? 'No working Claude API credentials. Run "ant auth login" or set ANTHROPIC_API_KEY.' : error);
    process.exit(1);
});
