'use client';

import type { ShadowStats } from '@approval-gateway/core';

import { formatDateTime, formatDuration, formatPercent, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

export function Shadow() {
    const { data: stats, error } = usePolling<ShadowStats>('/api/v1/shadow', 5000);
    if (!stats) {
        return (
            <div className="page-head">
                <div>
                    <h1>Shadow mode</h1>
                    <p className="muted">{error ? `Could not load: ${error}.` : 'Loading…'}</p>
                </div>
            </div>
        );
    }

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Shadow mode</h1>
                    <p className="muted">
                        The classifier predicts what a human will decide and takes no action. This page compares its predictions with
                        the decisions people actually made.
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
                            <code>ANTHROPIC_API_KEY</code>, then restart <code>pnpm dev</code>.
                        </li>
                        <li>
                            It is off by default because each prediction is a paid model call. Start the gateway with{' '}
                            <code>pnpm dev:shadow</code> to switch it on.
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
                    <div className="label">Could have been automated</div>
                    <div className="value">{stats.wouldAutomate}</div>
                    <div className="detail">Classifier would allow; the human approved</div>
                </div>
                <div className="card tile">
                    <div className="label">Wrongly allowed</div>
                    <div className="value">{stats.falseAllow}</div>
                    <div className="detail">Classifier would allow; the human rejected</div>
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
                                    <th className="num">Wrongly allowed</th>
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
                                        <th className="num">Wrongly allowed</th>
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
                                        <td className="nowrap">{row.verdict === 'allow' ? 'Would allow' : 'Would ask a human'}</td>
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
