const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Time windows offered by the overview filter, each with a bucket size that keeps about 12 to 24 marks. */
export const RANGES = {
    '1h': { label: 'Last hour', windowMs: HOUR, bucketMs: 5 * MINUTE },
    '24h': { label: 'Last 24 hours', windowMs: 24 * HOUR, bucketMs: HOUR },
    '7d': { label: 'Last 7 days', windowMs: 7 * 24 * HOUR, bucketMs: 24 * HOUR }
} as const;

export type RangeKey = keyof typeof RANGES;
