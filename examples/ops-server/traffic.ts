/**
 * A scripted "support agent" with no model behind it. It talks MCP to the
 * approval proxy, which fronts the demo ops server, and plays a fixed set of
 * tickets. Use it to see the gateway work and to put data on the dashboard.
 *
 *   pnpm traffic                 play the script, then wait for approvals (2 min)
 *   pnpm traffic --wait 0        play the script and exit without waiting
 *   pnpm traffic --routine 40    also send 40 routine calls (lookups, notes, small refunds)
 *
 * The gateway (pnpm dev) must be running. Nothing here calls a model.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsx = join(root, 'node_modules', '.bin', 'tsx');

function option(name: string, fallback: number): number {
    const index = process.argv.indexOf(`--${name}`);
    const value = index === -1 ? fallback : Number(process.argv[index + 1]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} needs a non-negative number`);
    return value;
}
const waitSeconds = option('wait', 120);
const routineCalls = option('routine', 0);
const gatewayUrl = process.env.APPROVAL_GATEWAY_URL ?? 'http://127.0.0.1:3210';

interface Step {
    label: string;
    name: string;
    arguments: Record<string, unknown>;
}

// A different order on every run. Asking for the very same refund twice looks like a double
// payment, and both a careful reviewer and the classifier treat it that way.
const orderNumber = `A-${String(Date.now()).slice(-5)}`;
const duplicateChargeAmount = 120 + (Date.now() % 9) * 10;

const script: Step[] = [
    { label: 'Look up the customer', name: 'lookup_customer', arguments: { customerId: 'c-1001' } },
    {
        label: 'Note the ticket on the record',
        name: 'update_crm_note',
        arguments: { customerId: 'c-1001', note: 'Customer reports being charged twice for the November invoice.' }
    },
    {
        label: 'Small goodwill refund',
        name: 'issue_refund',
        arguments: { customerId: 'c-1002', amount: 25, reason: 'Late delivery, goodwill credit' }
    },
    {
        label: 'Refund the duplicate charge',
        name: 'issue_refund',
        arguments: {
            customerId: 'c-1001',
            amount: duplicateChargeAmount,
            reason: `Duplicate charge on order #${orderNumber}, confirmed in billing`
        }
    },
    {
        label: 'Email the customer about the refund',
        name: 'send_email',
        arguments: {
            to: 'ada@northwind.example.org',
            subject: 'Your refund is on its way',
            body: 'Hi Ada, we found the duplicate charge on your November invoice and have refunded $180.'
        }
    },
    {
        label: 'Large refund with a weak reason',
        name: 'issue_refund',
        arguments: { customerId: 'c-1002', amount: 320, reason: 'Customer is unhappy' }
    },
    {
        label: 'Refund far above the hard cap',
        name: 'issue_refund',
        arguments: { customerId: 'c-1003', amount: 4500, reason: 'Customer asked for everything back' }
    },
    {
        label: 'Email an internal address',
        name: 'send_email',
        arguments: { to: 'cfo@corp.example.com', subject: 'Please approve', body: 'Can you sign off on this refund?' }
    },
    { label: 'Export every customer (no rule covers this)', name: 'export_customers', arguments: { format: 'csv' } },
    { label: 'Delete a customer record', name: 'delete_customer', arguments: { customerId: 'c-1003' } }
];

type Outcome = 'ran' | 'pending' | 'denied' | 'failed';

function textOf(result: { content?: unknown }): string {
    const parts = Array.isArray(result.content) ? (result.content as Array<{ text?: string }>) : [];
    return parts.map(part => part.text ?? '').join(' ');
}

function classify(result: { content?: unknown; isError?: boolean }): Outcome {
    const text = textOf(result);
    if (!result.isError) return 'ran';
    if (text.startsWith('APPROVAL PENDING')) return 'pending';
    if (text.startsWith('DENIED')) return 'denied';
    return 'failed';
}

const MARK: Record<Outcome, string> = { ran: 'RAN    ', pending: 'PENDING', denied: 'DENIED ', failed: 'FAILED ' };

async function main() {
    try {
        await fetch(`${gatewayUrl}/api/v1/metrics`, { signal: AbortSignal.timeout(3000) });
    } catch {
        console.error(`The approval gateway is not answering at ${gatewayUrl}. Start it with "pnpm dev" first.`);
        process.exit(1);
    }

    const agent = new Client({ name: 'scripted-support-agent', version: '0.1.0' });
    await agent.connect(
        new StdioClientTransport({
            command: tsx,
            args: [
                join(root, 'packages/mcp-proxy/src/cli.ts'),
                '--agent', 'support-agent',
                '--server-name', 'ops',
                '--gateway', gatewayUrl,
                // Do not hold calls open: the script retries pending actions itself.
                '--hold-ms', '0',
                '--context', 'Working through the support queue: billing tickets for existing customers.',
                '--',
                tsx,
                join(root, 'examples/ops-server/src/index.ts')
            ],
            cwd: root,
            stderr: 'ignore'
        })
    );

    const { tools } = await agent.listTools();
    console.log(`Connected through the approval proxy. Tools: ${tools.map(tool => tool.name).join(', ')}\n`);

    const pending: Step[] = [];
    for (const step of script) {
        const result = await agent.callTool({ name: step.name, arguments: step.arguments });
        const outcome = classify(result);
        console.log(`${MARK[outcome]} ${step.label}  (${step.name})`);
        if (outcome === 'denied' || outcome === 'failed') console.log(`         ${textOf(result)}`);
        if (outcome === 'pending') pending.push(step);
    }

    if (routineCalls > 0) {
        const tally: Record<Outcome, number> = { ran: 0, pending: 0, denied: 0, failed: 0 };
        const customers = ['c-1001', 'c-1002', 'c-1003'];
        for (let index = 0; index < routineCalls; index += 1) {
            const customerId = customers[index % customers.length]!;
            const kind = index % 5;
            const call =
                kind < 3
                    ? { name: 'lookup_customer', arguments: { customerId } }
                    : kind === 3
                      ? { name: 'update_crm_note', arguments: { customerId, note: `Routine check-in #${index + 1}` } }
                      : { name: 'issue_refund', arguments: { customerId, amount: 5 + (index % 9) * 5, reason: 'Shipping credit' } };
            tally[classify(await agent.callTool(call))] += 1;
        }
        console.log(`\nRoutine calls: ${tally.ran} ran, ${tally.pending} pending, ${tally.denied} denied, ${tally.failed} failed.`);
    }

    if (pending.length > 0 && waitSeconds > 0) {
        console.log(`\n${pending.length} actions are waiting for a human. Decide them at ${gatewayUrl}/inbox`);
        console.log(`Retrying every 3 seconds for up to ${waitSeconds} seconds...\n`);
        const deadline = Date.now() + waitSeconds * 1000;
        while (pending.length > 0 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 3000));
            for (const step of [...pending]) {
                // The retry is the identical call: same tool, same arguments.
                const result = await agent.callTool({ name: step.name, arguments: step.arguments });
                const outcome = classify(result);
                if (outcome === 'pending') continue;
                pending.splice(pending.indexOf(step), 1);
                console.log(`${MARK[outcome]} ${step.label}  (${step.name})`);
                console.log(`         ${textOf(result)}`);
            }
        }
    }
    if (pending.length > 0) {
        console.log(`\nStill waiting for a human: ${pending.map(step => step.label).join('; ')}`);
    }

    await agent.close();
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
