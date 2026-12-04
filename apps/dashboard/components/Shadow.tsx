'use client';

import type { RuleAutonomy, RuleAutonomyStatus, ShadowStats } from '@approval-gateway/core';
import type { ReactNode } from 'react';

import { formatDateTime, formatDuration, formatPercent, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

const STATUS: Record<RuleAutonomyStatus, { label: string; color: string }> = {
    live: { label: 'Live', color: 'var(--good)' },
    waiting: { label: 'Live, waiting for record', color: 'var(--warning)' },
    ready: { label: 'Ready', color: 'var(--accent)' },
    shadow: { label: 'Shadow', color: 'var(--text-secondary)' }
};

const MODE_SUMMARY: Record<ShadowStats['mode'], string> = {
    off: 'The classifier is switched off. Nothing is predicted and every action sent for review waits for a person.',
    shadow: 'The classifier is running in shadow mode: it predicts what a person will decide and takes no action.',
    live: 'The classifier is running in live mode: it approves what it clears on rules marked live that have earned their record. Everything else waits for a person.'
};

/** What has to happen next for this rule, in plain words. */
function nextStep(rule: RuleAutonomy, stats: ShadowStats): ReactNode {
    switch (rule.status) {
        case 'live':
            return (
                <>
                    Approving what it clears. {rule.autoApprovedLastHour} of {stats.bar?.maxAutoApprovalsPerHour ?? '–'} allowed this
                    hour.
                </>
            );
        case 'waiting':
            return <>Still sent to a person: {rule.blockers.join('; ')}.</>;
        case 'ready':
            return rule.markedLive ? (
                <>
                    Marked live in the policy. Start the gateway with <code>pnpm dev:live</code> for it to take effect.
                </>
            ) : (
                <>
                    Record meets the bar. To hand it over, add <code>classifier: live</code> to this rule in <code>policy.yaml</code>.
                </>
            );
        case 'shadow':
            return <>{rule.blockers.join('; ')}.</>;
    }
}

export function Shadow() {
    const { data: stats, error } = usePolling<ShadowStats>('/api/v1/shadow', 5000);
    if (!stats) {
        return (
            <div className="page-head">
                <div>
                    <h1>Classifier</h1>
                    <p className="muted">{error ? `Could not load: ${error}.` : 'Loading…'}</p>
                </div>
            </div>
        );
    }
    const needed = stats.bar?.minLabeledAllows ?? 0;

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Classifier</h1>
                    <p className="muted">
                        {MODE_SUMMARY[stats.mode]}
                        {stats.model ? ` Model: ${stats.model}.` : ''}
                    </p>
                </div>
            </div>

            {stats.predictions === 0 && (
                <div className="callout">
                    <strong>No predictions yet.</strong>
                    <ul>
                        <li>The classifier runs on each action that is sent to a human.</li>
                        <li>
                            It needs Claude API credentials on this machine: run <code>ant auth login</code>, or set{' '}
                            <code>ANTHROPIC_API_KEY</code>, then restart the gateway.
                        </li>
                        <li>
                            It is off by default because each prediction is a paid model call. Start the gateway with{' '}
                            <code>pnpm dev:shadow</code> to record predictions, or <code>pnpm dev:live</code> to also let it approve.
                        </li>
                    </ul>
                </div>
            )}

            <div className="tiles">
                <div className="card tile">
                    <div className="label">Agreement with humans</div>
                    <div className="value">{formatPercent(stats.agreementRate)}</div>
                    <div className="detail">
                        Across {stats.labeled} {stats.labeled === 1 ? 'action' : 'actions'} a human decided
                    </div>
                </div>
                <div className="card tile">
                    <div className="label">Approved by the classifier</div>
                    <div className="value">{stats.autoApproved}</div>
                    <div className="detail">Cleared in live mode, no human asked</div>
                </div>
                <div className="card tile">
                    <div className="label">Could have been automated</div>
                    <div className="value">{stats.wouldAutomate}</div>
                    <div className="detail">Classifier would clear; the human approved</div>
                </div>
                <div className="card tile">
                    <div className="label">Wrongly cleared</div>
                    <div className="value">{stats.falseAllow}</div>
                    <div className="detail">Classifier would clear; the human rejected</div>
                </div>
                <div className="card tile">
                    <div className="label">Predictions</div>
                    <div className="value">{stats.predictions}</div>
                    <div className="detail">
                        {stats.unavailable > 0 ? `${stats.unavailable} could not be made` : 'All completed'}
                        {stats.forcedByPolicy > 0 ? ` · ${stats.forcedByPolicy} irreversible, never put to the model` : ''}
                    </div>
                </div>
            </div>

            <h2 className="section-title">Rules</h2>
            <div className="card">
                {stats.byRule.length === 0 ? (
                    <div className="empty">
                        {stats.model
                            ? 'The policy has no rule the classifier could act on. Only rules that ask a human, and are not marked irreversible, qualify.'
                            : 'Rules appear here once the classifier has run.'}
                    </div>
                ) : (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Rule</th>
                                    <th>Status</th>
                                    <th>Record</th>
                                    <th className="num">Checked by a human</th>
                                    <th className="num">Wrongly cleared</th>
                                    <th className="num">Approved by classifier</th>
                                    <th className="num">Spot checks</th>
                                    <th>Next step</th>
                                </tr>
                            </thead>
                            <tbody>
                                {stats.byRule.map(rule => {
                                    const progress = needed > 0 ? Math.min(1, rule.labeledAllows / needed) : 0;
                                    return (
                                        <tr key={rule.ruleId}>
                                            <td>
                                                <span className="mono">{rule.ruleId}</span>
                                                {rule.description && <div className="muted small">{rule.description}</div>}
                                            </td>
                                            <td className="nowrap">
                                                <span className="chip">
                                                    <span className="dot" style={{ background: STATUS[rule.status].color }} />
                                                    {STATUS[rule.status].label}
                                                </span>
                                            </td>
                                            <td>
                                                <div
                                                    className="meter"
                                                    role="img"
                                                    aria-label={`${rule.labeledAllows} of the ${needed} human decisions needed`}
                                                >
                                                    <span style={{ width: `${progress * 100}%` }} />
                                                </div>
                                            </td>
                                            <td className="num nowrap">
                                                {rule.labeledAllows} of {needed}
                                            </td>
                                            <td className="num">{rule.wrongAllows}</td>
                                            <td className="num">{rule.autoApproved}</td>
                                            <td className="num">{rule.spotChecks}</td>
                                            <td className="status-note">{nextStep(rule, stats)}</td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
            {stats.bar && (
                <p className="muted small" style={{ marginTop: 8 }}>
                    A rule&rsquo;s record is the last {stats.bar.window} actions the classifier would have cleared that a human then
                    decided. It needs {stats.bar.minLabeledAllows} of them with at most {stats.bar.maxWrongAllows} rejected. Once live,{' '}
                    {formatPercent(stats.bar.spotCheckRate)} of what it would approve still goes to a human, unmarked, so the record
                    keeps being tested. These numbers are set under <code>defaults.classifier</code> in <code>policy.yaml</code>.
                </p>
            )}

            <h2 className="section-title">By tool</h2>
            <div className="card">
                {stats.byTool.length === 0 ? (
                    <div className="empty">Nothing to compare yet: a prediction counts once a human has decided the same action.</div>
                ) : (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Tool</th>
                                    <th>Agreement</th>
                                    <th className="num">Rate</th>
                                    <th className="num">Decided by a human</th>
                                    <th className="num">Could automate</th>
                                    <th className="num">Wrongly cleared</th>
                                    <th className="num">Needlessly escalated</th>
                                </tr>
                            </thead>
                            <tbody>
                                {stats.byTool.map(tool => (
                                    <tr key={tool.tool}>
                                        <td className="mono">{tool.tool}</td>
                                        <td>
                                            <div
                                                className="meter"
                                                role="img"
                                                aria-label={`${formatPercent(tool.agree / tool.labeled)} agreement`}
                                            >
                                                <span style={{ width: `${(tool.agree / tool.labeled) * 100}%` }} />
                                            </div>
                                        </td>
                                        <td className="num">{formatPercent(tool.agree / tool.labeled)}</td>
                                        <td className="num">{tool.labeled}</td>
                                        <td className="num">{tool.wouldAutomate}</td>
                                        <td className="num">{tool.falseAllow}</td>
                                        <td className="num">{tool.missedAutomation}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {stats.byModel.length > 0 && (
                <>
                    <h2 className="section-title">By model</h2>
                    <div className="card">
                        <div className="table-wrap">
                            <table>
                                <thead>
                                    <tr>
                                        <th>Model</th>
                                        <th className="num">Agreement</th>
                                        <th className="num">Decided by a human</th>
                                        <th className="num">Wrongly cleared</th>
                                        <th className="num">Median response time</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {stats.byModel.map(model => (
                                        <tr key={model.model}>
                                            <td className="mono">{model.model}</td>
                                            <td className="num">{formatPercent(model.agree / model.labeled)}</td>
                                            <td className="num">{model.labeled}</td>
                                            <td className="num">{model.falseAllow}</td>
                                            <td className="num">
                                                {model.medianLatencyMs === null ? '–' : formatDuration(model.medianLatencyMs)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </>
            )}

            <h2 className="section-title">Disagreements</h2>
            <div className="card">
                {stats.disagreements.length === 0 ? (
                    <div className="empty">No disagreements recorded.</div>
                ) : (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>When</th>
                                    <th>Action</th>
                                    <th>Arguments</th>
                                    <th>Human</th>
                                    <th>Classifier</th>
                                    <th>Classifier&rsquo;s reason</th>
                                </tr>
                            </thead>
                            <tbody>
                                {stats.disagreements.map(row => (
                                    <tr key={`${row.actionId}-${row.model}`}>
                                        <td className="nowrap">{formatDateTime(row.createdAt)}</td>
                                        <td className="mono">{row.tool}</td>
                                        <td className="args">{summariseArgs(row.args)}</td>
                                        <td className="nowrap">{row.human === 'approved' ? 'Approved' : 'Rejected'}</td>
                                        {/* A disagreement is one of two things: cleared what was rejected, or escalated what was approved. */}
                                        <td className="nowrap">{row.human === 'rejected' ? 'Would clear' : 'Would ask a human'}</td>
                                        <td>{row.reason ?? '–'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </>
    );
}
