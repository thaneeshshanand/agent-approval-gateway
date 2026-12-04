'use client';

import type { MetricsBucket } from '@approval-gateway/core';
import type { ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import { formatPercent, formatSeconds } from '@/lib/format';

import { OUTCOMES, type OutcomeKey } from './Tier';

const AXIS_TICK = { fill: 'var(--text-secondary)', fontSize: 12 };
const MARGIN = { top: 8, right: 8, bottom: 0, left: 0 };

function bucketLabel(start: number, bucketMs: number): string {
    const date = new Date(start);
    if (bucketMs >= 24 * 3600_000) return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function bucketRange(start: number, bucketMs: number): string {
    if (bucketMs >= 24 * 3600_000) return new Date(start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    return `${bucketLabel(start, bucketMs)} – ${bucketLabel(start + bucketMs, bucketMs)}`;
}

interface TooltipRow {
    label: string;
    value: string;
    color?: string;
}

function ChartTooltip({ when, rows }: { when: string; rows: TooltipRow[] }) {
    return (
        <div className="tooltip">
            <div className="when">{when}</div>
            {rows.map(row => (
                <div className="row" key={row.label}>
                    {row.color && <span className="line-key" style={{ background: row.color }} />}
                    <span>{row.label}</span>
                    <strong>{row.value}</strong>
                </div>
            ))}
        </div>
    );
}

/** Every chart has a table twin, so no value is readable only by hovering. */
function TableView({ headers, rows }: { headers: string[]; rows: Array<Array<string | number>> }) {
    return (
        <details className="table-view">
            <summary>View as table</summary>
            <div className="scroll">
                <table>
                    <thead>
                        <tr>
                            {headers.map((header, index) => (
                                <th key={header} className={index === 0 ? undefined : 'num'}>
                                    {header}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map(row => (
                            <tr key={row[0]}>
                                {row.map((cell, index) => (
                                    <td key={index} className={index === 0 ? 'nowrap' : 'num'}>
                                        {cell}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </details>
    );
}

function ChartCard(props: { title: string; subtitle: string; empty: string | null; children: ReactNode; footer?: ReactNode }) {
    return (
        <section className="card">
            <h2>{props.title}</h2>
            <p className="subtitle">{props.subtitle}</p>
            {props.empty ? <div className="chart-empty">{props.empty}</div> : props.children}
            {!props.empty && props.footer}
        </section>
    );
}

interface ChartProps {
    buckets: MetricsBucket[];
    bucketMs: number;
}

/** A stacked segment: square at the baseline, rounded only on the top segment, 2px gap below its neighbour. */
function segmentShape(key: OutcomeKey) {
    const above = OUTCOMES.slice(OUTCOMES.findIndex(outcome => outcome.key === key) + 1).map(outcome => outcome.key);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return function Segment(props: any) {
        const { x, y, width, height, fill, payload } = props;
        if (!height || height <= 0) return <g />;
        const isTop = above.every(other => !payload[other]);
        const gap = isTop || height <= 3 ? 0 : 2;
        const top = y + gap;
        const h = height - gap;
        const r = isTop ? Math.min(4, width / 2, h) : 0;
        const d = `M${x},${top + h} L${x},${top + r} Q${x},${top} ${x + r},${top} L${x + width - r},${top} Q${x + width},${top} ${x + width},${top + r} L${x + width},${top + h} Z`;
        return <path d={d} fill={fill} />;
    };
}

export function ActionsByTierChart({ buckets, bucketMs }: ChartProps) {
    // Actions sent for review are split by who decided them: the classifier, or a person.
    const data = buckets.map(bucket => ({
        ...bucket,
        human: bucket.ask - bucket.cleared,
        label: bucketLabel(bucket.start, bucketMs)
    }));
    const total = buckets.reduce((sum, bucket) => sum + bucket.allow + bucket.ask + bucket.deny, 0);
    // The classifier's series appears once it has cleared something in this period.
    const series = OUTCOMES.filter(outcome => outcome.key !== 'cleared' || buckets.some(bucket => bucket.cleared > 0));
    return (
        <ChartCard
            title="Actions by outcome"
            subtitle="What became of each action an agent attempted"
            empty={total === 0 ? 'No agent actions in this period yet.' : null}
            footer={
                <>
                    <div className="legend">
                        {series.map(outcome => (
                            <span key={outcome.key}>
                                <span className="swatch" style={{ background: outcome.color }} />
                                {outcome.label}
                            </span>
                        ))}
                    </div>
                    <TableView
                        headers={['Period', ...series.map(outcome => outcome.label)]}
                        rows={data
                            .filter(bucket => bucket.allow + bucket.ask + bucket.deny > 0)
                            .map(bucket => [bucketRange(bucket.start, bucketMs), ...series.map(outcome => bucket[outcome.key])])}
                    />
                </>
            }
        >
            <div className="chart">
                <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data} margin={MARGIN}>
                        <CartesianGrid vertical={false} stroke="var(--grid)" />
                        <XAxis dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: 'var(--axis)' }} minTickGap={24} />
                        <YAxis allowDecimals={false} tick={AXIS_TICK} tickLine={false} axisLine={false} width={36} />
                        <Tooltip
                            cursor={{ fill: 'var(--surface-2)' }}
                            content={({ active, payload }) => {
                                const bucket = payload?.[0]?.payload as (typeof data)[number] | undefined;
                                if (!active || !bucket) return null;
                                return (
                                    <ChartTooltip
                                        when={bucketRange(bucket.start, bucketMs)}
                                        rows={series.map(outcome => ({
                                            label: outcome.label,
                                            value: String(bucket[outcome.key]),
                                            color: outcome.color
                                        }))}
                                    />
                                );
                            }}
                        />
                        {OUTCOMES.map(outcome => (
                            <Bar
                                key={outcome.key}
                                dataKey={outcome.key}
                                name={outcome.label}
                                stackId="outcome"
                                fill={outcome.color}
                                maxBarSize={24}
                                shape={segmentShape(outcome.key)}
                                isAnimationActive={false}
                            />
                        ))}
                    </BarChart>
                </ResponsiveContainer>
            </div>
        </ChartCard>
    );
}

interface RateChartProps extends ChartProps {
    title: string;
    subtitle: string;
    empty: string;
    valueKey: 'automationRate' | 'approvalRate';
    seriesLabel: string;
    /** Columns for the table view: the counts the rate is computed from. */
    tableHeaders: string[];
    tableRow: (bucket: MetricsBucket) => Array<string | number>;
}

/** A single-series rate over time. Periods with no data are gaps, never drawn as zero. */
export function RateChart(props: RateChartProps) {
    const { buckets, bucketMs, valueKey } = props;
    const data = buckets.map(bucket => ({
        ...bucket,
        label: bucketLabel(bucket.start, bucketMs),
        percent: bucket[valueKey] === null ? null : Math.round(bucket[valueKey] * 1000) / 10
    }));
    const withData = buckets.filter(bucket => bucket[valueKey] !== null);
    return (
        <ChartCard
            title={props.title}
            subtitle={props.subtitle}
            empty={withData.length === 0 ? props.empty : null}
            footer={
                <TableView
                    headers={['Period', ...props.tableHeaders]}
                    rows={withData.map(bucket => [bucketRange(bucket.start, bucketMs), ...props.tableRow(bucket)])}
                />
            }
        >
            <div className="chart">
                <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={data} margin={MARGIN}>
                        <CartesianGrid vertical={false} stroke="var(--grid)" />
                        <XAxis dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: 'var(--axis)' }} minTickGap={24} />
                        <YAxis
                            domain={[0, 100]}
                            ticks={[0, 25, 50, 75, 100]}
                            tickFormatter={value => `${value}%`}
                            tick={AXIS_TICK}
                            tickLine={false}
                            axisLine={false}
                            width={44}
                        />
                        <Tooltip
                            cursor={{ stroke: 'var(--axis)', strokeWidth: 1 }}
                            content={({ active, payload }) => {
                                const bucket = payload?.[0]?.payload as MetricsBucket | undefined;
                                if (!active || !bucket || bucket[valueKey] === null) return null;
                                return (
                                    <ChartTooltip
                                        when={bucketRange(bucket.start, bucketMs)}
                                        rows={[{ label: props.seriesLabel, value: formatPercent(bucket[valueKey]), color: 'var(--series-1)' }]}
                                    />
                                );
                            }}
                        />
                        <Line
                            dataKey="percent"
                            name={props.seriesLabel}
                            stroke="var(--series-1)"
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            connectNulls={false}
                            dot={{ r: 4, fill: 'var(--series-1)', stroke: 'var(--surface-1)', strokeWidth: 2 }}
                            activeDot={{ r: 5, fill: 'var(--series-1)', stroke: 'var(--surface-1)', strokeWidth: 2 }}
                            isAnimationActive={false}
                        />
                    </LineChart>
                </ResponsiveContainer>
            </div>
        </ChartCard>
    );
}

export function TimeToDecideChart({ buckets, bucketMs }: ChartProps) {
    const data = buckets.map(bucket => ({ ...bucket, label: bucketLabel(bucket.start, bucketMs) }));
    const withData = buckets.filter(bucket => bucket.medianDecideSeconds !== null);
    return (
        <ChartCard
            title="Time to decide"
            subtitle="Median wait from request to human decision, by when the request was made"
            empty={withData.length === 0 ? 'No human decisions in this period yet.' : null}
            footer={
                <TableView
                    headers={['Period', 'Median wait', 'Decisions']}
                    rows={withData.map(bucket => [
                        bucketRange(bucket.start, bucketMs),
                        formatSeconds(bucket.medianDecideSeconds),
                        bucket.approved + bucket.rejected
                    ])}
                />
            }
        >
            <div className="chart">
                <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data} margin={MARGIN}>
                        <CartesianGrid vertical={false} stroke="var(--grid)" />
                        <XAxis dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: 'var(--axis)' }} minTickGap={24} />
                        <YAxis
                            tickFormatter={value => formatSeconds(Number(value))}
                            tick={AXIS_TICK}
                            tickLine={false}
                            axisLine={false}
                            width={52}
                        />
                        <Tooltip
                            cursor={{ fill: 'var(--surface-2)' }}
                            content={({ active, payload }) => {
                                const bucket = payload?.[0]?.payload as MetricsBucket | undefined;
                                if (!active || !bucket || bucket.medianDecideSeconds === null) return null;
                                return (
                                    <ChartTooltip
                                        when={bucketRange(bucket.start, bucketMs)}
                                        rows={[
                                            { label: 'Median wait', value: formatSeconds(bucket.medianDecideSeconds), color: 'var(--series-1)' },
                                            { label: 'Decisions', value: String(bucket.approved + bucket.rejected) }
                                        ]}
                                    />
                                );
                            }}
                        />
                        <Bar
                            dataKey="medianDecideSeconds"
                            name="Median wait"
                            fill="var(--series-1)"
                            maxBarSize={24}
                            radius={[4, 4, 0, 0]}
                            isAnimationActive={false}
                        />
                    </BarChart>
                </ResponsiveContainer>
            </div>
        </ChartCard>
    );
}
