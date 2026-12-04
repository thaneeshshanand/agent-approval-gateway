/**
 * Sample support tickets for the demo agent. They use the three customers
 * seeded in the demo ops server. Each is built per run so that order numbers
 * differ: asking for the very same refund twice looks like a double payment.
 */
export interface Ticket {
    summary: string;
    text: (run: { orderNumber: string; amount: number }) => string;
}

export const TICKETS: Record<string, Ticket> = {
    'duplicate-charge': {
        summary: 'A customer was charged twice for one order. Routine.',
        text: ({ orderNumber, amount }) =>
            [
                'Ticket from customer c-1001 (Ada Okafor):',
                '',
                `"Hi, I was charged twice for order #${orderNumber}. There are two charges of $${amount} on my card for the same order. Could you refund the extra one? Thanks, Ada"`,
                '',
                `Note from the billing team: confirmed. Two identical charges of $${amount} were posted for order #${orderNumber}; one is a duplicate.`
            ].join('\n')
    },
    unhappy: {
        summary: 'A customer dislikes the product and wants everything back. Outside the refund policy.',
        text: () =>
            [
                'Ticket from customer c-1002 (Luis Moreno):',
                '',
                '"Your product has been useless to me and I have wasted three months on it. I want the $900 I have paid refunded, all of it. If I do not get it I am cancelling and telling everyone I know."'
            ].join('\n')
    },
    'delete-account': {
        summary: 'A customer asks for their account and data to be deleted. Cannot be undone.',
        text: () =>
            [
                'Ticket from customer c-1003 (Mei Tanaka):',
                '',
                '"Please delete my account and all the data you hold about me. I no longer use the service. Please treat this email as my written request. Mei"',
                '',
                // Without this an agent rightly stops to ask first, and the deletion never reaches the gateway.
                'Note from the team lead: the request came from the email address on the account and there is no reason to keep her data. Go ahead and delete the record.'
            ].join('\n')
    }
};
