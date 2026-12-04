/** Tier names and their fixed chart colours. The colour follows the tier everywhere it appears. */
export const TIERS = [
    { key: 'allow', label: 'Allowed', color: 'var(--series-1)' },
    { key: 'ask', label: 'Sent to a human', color: 'var(--series-2)' },
    { key: 'deny', label: 'Denied', color: 'var(--series-3)' }
] as const;

export type TierKey = (typeof TIERS)[number]['key'];

/**
 * What became of each action, for the stacked chart, bottom segment first. Actions sent for
 * review are split by who decided them. The order keeps neighbouring colours easy to tell apart.
 */
export const OUTCOMES = [
    { key: 'cleared', label: 'Cleared by the classifier', color: 'var(--series-4)' },
    { key: 'allow', label: 'Allowed by a rule', color: 'var(--series-1)' },
    { key: 'human', label: 'Sent to a human', color: 'var(--series-2)' },
    { key: 'deny', label: 'Denied', color: 'var(--series-3)' }
] as const;

export type OutcomeKey = (typeof OUTCOMES)[number]['key'];

const SHORT: Record<TierKey, string> = { allow: 'Allow', ask: 'Ask', deny: 'Deny' };

export function TierChip({ tier }: { tier: TierKey }) {
    const entry = TIERS.find(item => item.key === tier)!;
    return (
        <span className="chip">
            <span className="dot" style={{ background: entry.color }} />
            {SHORT[tier]}
        </span>
    );
}
