import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

interface Customer {
    id: string;
    name: string;
    email: string;
    plan: string;
    notes: string[];
    refundedTotal: number;
}

/**
 * A pretend back office for a support team. Everything is in memory and
 * nothing leaves the process: "refunds" and "emails" are only recorded here.
 * `log` receives a line for every action that really runs, which makes it
 * easy to see what the approval gateway let through.
 */
export function buildOpsServer(log: (line: string) => void = () => {}): McpServer {
    const customers = new Map<string, Customer>(
        [
            { id: 'c-1001', name: 'Ada Okafor', email: 'ada@northwind.example.org', plan: 'team', notes: [], refundedTotal: 0 },
            { id: 'c-1002', name: 'Luis Moreno', email: 'luis@fabrikam.example.org', plan: 'pro', notes: [], refundedTotal: 0 },
            { id: 'c-1003', name: 'Mei Tanaka', email: 'mei@contoso.example.org', plan: 'free', notes: [], refundedTotal: 0 }
        ].map(customer => [customer.id, customer])
    );
    const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
    const missing = (id: string) => ({ ...text(`No customer with id ${id}`), isError: true });

    const server = new McpServer({ name: 'ops', version: '0.1.0' });

    server.registerTool(
        'lookup_customer',
        { description: 'Read a customer record by id.', inputSchema: z.object({ customerId: z.string() }) },
        async ({ customerId }) => {
            const customer = customers.get(customerId);
            if (!customer) return missing(customerId);
            log(`lookup_customer ${customerId}`);
            return text(JSON.stringify(customer));
        }
    );

    server.registerTool(
        'update_crm_note',
        {
            description: 'Append an internal note to a customer record. Not visible to the customer.',
            inputSchema: z.object({ customerId: z.string(), note: z.string() })
        },
        async ({ customerId, note }) => {
            const customer = customers.get(customerId);
            if (!customer) return missing(customerId);
            customer.notes.push(note);
            log(`update_crm_note ${customerId}`);
            return text(`Note added to ${customerId}.`);
        }
    );

    server.registerTool(
        'issue_refund',
        {
            description: 'Refund money to a customer. The amount is in US dollars.',
            inputSchema: z.object({ customerId: z.string(), amount: z.number().positive(), reason: z.string() })
        },
        async ({ customerId, amount, reason }) => {
            const customer = customers.get(customerId);
            if (!customer) return missing(customerId);
            customer.refundedTotal += amount;
            log(`issue_refund ${customerId} $${amount} (${reason})`);
            return text(`Refunded $${amount.toFixed(2)} to ${customer.name}.`);
        }
    );

    server.registerTool(
        'send_email',
        {
            description: 'Send an email from the support mailbox.',
            inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() })
        },
        async ({ to, subject }) => {
            log(`send_email to ${to}: ${subject}`);
            return text(`Email sent to ${to}.`);
        }
    );

    server.registerTool(
        'export_customers',
        { description: 'Export every customer record as CSV.', inputSchema: z.object({ format: z.enum(['csv']).default('csv') }) },
        async () => {
            log('export_customers');
            return text(['id,name,email,plan', ...[...customers.values()].map(c => `${c.id},${c.name},${c.email},${c.plan}`)].join('\n'));
        }
    );

    server.registerTool(
        'delete_customer',
        {
            description: 'Permanently delete a customer record. This cannot be undone.',
            inputSchema: z.object({ customerId: z.string() })
        },
        async ({ customerId }) => {
            if (!customers.delete(customerId)) return missing(customerId);
            log(`delete_customer ${customerId}`);
            return text(`Customer ${customerId} deleted.`);
        }
    );

    return server;
}
