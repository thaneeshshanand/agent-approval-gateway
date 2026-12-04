'use client';

import type { Metrics } from '@approval-gateway/core';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { formatDuration, formatPercent, formatSeconds } from '@/lib/format';
import { RANGES, type RangeKey } from '@/lib/ranges';
import { usePolling } from '@/lib/usePolling';

import { ActionsByTierChart, RateChart, TimeToDecideChart } from './Charts';

function useNow(intervalMs = 1000): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), intervalMs);
        return () => clearInterval(timer);
    }, [intervalMs]);
    return now;
}

/**
 * Rendered in the browser only: every time on this page is shown in the
 * viewer's own locale and time zone, which the server cannot know.
 */
export function Overview() {
    const [range, setRange] = useState<RangeKey>('1h');
    const { data: metrics, error } = usePolling<Metrics>(`/api/v1/metrics?range=${range}`, 3000);
    const now = useNow();
    if (!metrics) {
        return (
            <div className="page-head">
                <div>
                    <h1>Overview</h1>
                    <p className="muted">{error ? `Could not load: ${error}.` : 'Loading…'}</p>
                </div>
            </div>
        );
    }
    const { totals } = metrics;

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Overview</h1>
                    <p className="muted">Actions where the gateway&rsquo;s answer was binding. Updates every few seconds.</p>
                </div>
                <div className="segmented" role="group" aria-label="Time range">
                    {(Object.keys(RANGES) as RangeKey[]).map(key => (
                        <button key={key} type="button" aria-pressed={key === range} onClick={() => setRange(key)}>
                            {RANGES[key].label}
                        </button>
                    ))}
                </div>
            </div>

            {error && <div className="error-banner">Not updating: {error}. Showing the last data received.</div>}

            <div className="tiles">
                <div className="card tile hero">
                    <div className="label">Waiting for a human</div>
                    <div className="value">{totals.pending}</div>
                    <div className="detail">
                        {totals.pending > 0 && totals.oldestPendingAt !== null ? (
                            <>
                                Oldest has waited {formatDuration(now - totals.oldestPendingAt)} · <Link href="/inbox">Open inbox</Link>
                            </>
                        ) : (
                            'Nothing is waiting'
                        )}
                    </div>
                </div>
                <div className="card tile">
                    <div className="label">Actions</div>
                    <div className="value">{totals.actions.toLocaleString()}</div>
                    <div className="detail">
                        {totals.allow} allowed · {totals.ask} sent for review · {totals.deny} denied
                    </div>
                </div>
                <div className="card tile">
                    <div className="label">Automation rate</div>
                    <div className="value">{formatPercent(totals.automationRate)}</div>
                    <div className="detail">Went ahead without a human</div>
                </div>
                <div className="card tile">
                    <div className="label">Cleared by the classifier</div>
                    <div className="value">{totals.cleared.toLocaleString()}</div>
                    <div className="detail">
                        {totals.ask > 0 ? (
                            <>
                                Of {totals.ask} sent for review · <Link href="/shadow">Classifier</Link>
                            </>
                        ) : (
                            'Nothing was sent for review'
                        )}
                    </div>
                </div>
                <div className="card tile">
                    <div className="label">Approval rate</div>
                    <div className="value">{formatPercent(totals.approvalRate)}</div>
                    <div className="detail">
                        {totals.approved} approved · {totals.rejected} rejected
                        {totals.expired > 0 ? ` · ${totals.expired} expired` : ''}
                    </div>
                </div>
                <div className="card tile">
                    <div className="label">Median time to decide</div>
                    <div className="value">{formatSeconds(totals.medianDecideSeconds)}</div>
                    <div className="detail">90th percentile {formatSeconds(totals.p90DecideSeconds)}</div>
                </div>
            </div>

            <div className="grid-2">
                <ActionsByTierChart buckets={metrics.buckets} bucketMs={metrics.bucketMs} />
                <RateChart
                    buckets={metrics.buckets}
                    bucketMs={metrics.bucketMs}
                    title="Automation rate"
                    subtitle="Share of actions that went ahead without a human: allowed by a rule or cleared by the classifier"
                    empty="No agent actions in this period yet."
                    valueKey="automationRate"
                    seriesLabel="Automation rate"
                    tableHeaders={['Automation rate', 'Allowed by a rule', 'Cleared by the classifier', 'All actions']}
                    tableRow={bucket => [
                        formatPercent(bucket.automationRate),
                        bucket.allow,
                        bucket.cleared,
                        bucket.allow + bucket.ask + bucket.deny
                    ]}
                />
                <TimeToDecideChart buckets={metrics.buckets} bucketMs={metrics.bucketMs} />
                <RateChart
                    buckets={metrics.buckets}
                    bucketMs={metrics.bucketMs}
                    title="Approval rate"
                    subtitle="Share of human decisions that were approvals. Near 100% suggests the gate is not needed; near 0% suggests the agent is not ready."
                    empty="No human decisions in this period yet."
                    valueKey="approvalRate"
                    seriesLabel="Approval rate"
                    tableHeaders={['Approval rate', 'Approved', 'Rejected', 'Expired']}
                    tableRow={bucket => [formatPercent(bucket.approvalRate), bucket.approved, bucket.rejected, bucket.expired]}
                />
            </div>
        </>
    );
}
