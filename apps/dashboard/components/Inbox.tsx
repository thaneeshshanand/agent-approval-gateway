'use client';

import type { ApprovalView } from '@approval-gateway/core';
import { useEffect, useState } from 'react';

import { formatDateTime, formatDuration, formatValue, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

interface ApprovalList {
    approvals: ApprovalView[];
    serverTime: number;
}

const OUTCOME_LABEL: Record<string, string> = {
    approved: 'Approved, not run yet',
    consumed: 'Approved and run',
    rejected: 'Rejected',
    expired: 'Expired (denied)'
};

function outcomeLabel(approval: ApprovalView): string {
    if (approval.automated) {
        if (approval.status === 'approved') return 'Cleared by the classifier, not run yet';
        if (approval.status === 'consumed') return 'Cleared by the classifier and run';
        return 'Cleared by the classifier, not used in time';
    }
    // A person approved it, but the agent did not use the approval before it went stale.
    if (approval.status === 'expired' && approval.decidedAt) return 'Approved, not used in time';
    return OUTCOME_LABEL[approval.status] ?? approval.status;
}

function PendingCard({ approval, now, onDecided }: { approval: ApprovalView; now: number; onDecided: () => void }) {
    const [comment, setComment] = useState('');
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);

    async function decide(outcome: 'approved' | 'rejected') {
        setBusy(true);
        setProblem(null);
        try {
            const response = await fetch(`/api/v1/approvals/${approval.id}/decide`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ outcome, comment: comment.trim() || undefined })
            });
            if (response.status === 409) {
                setProblem('This request was already decided or has expired.');
            } else if (!response.ok) {
                setProblem(`The gateway answered ${response.status}. Nothing was recorded.`);
            }
        } catch {
            setProblem('Could not reach the gateway. Nothing was recorded.');
        } finally {
            setBusy(false);
            onDecided();
        }
    }

    const entries = Object.entries(approval.args);
    return (
        <article className="card approval">
            <div className="approval-head">
                <div>
                    <h2>
                        <span className="mono">{approval.tool}</span>
                    </h2>
                    <div className="approval-meta">
                        <span>
                            Agent <strong>{approval.agentId}</strong>
                        </span>
                        {approval.server && <span>Server {approval.server}</span>}
                        <span>Waiting {formatDuration(now - approval.requestedAt)}</span>
                        <span>Expires in {formatDuration(approval.expiresAt - now)}</span>
                        {approval.attempts > 1 && <span>Agent has asked {approval.attempts} times</span>}
                    </div>
                </div>
                {approval.irreversible && <span className="chip strong">Cannot be undone</span>}
            </div>

            {approval.toolDescription && <p className="why muted">{approval.toolDescription}</p>}

            {entries.length > 0 ? (
                <dl className="args-list">
                    {entries.map(([key, value]) => (
                        <div key={key} style={{ display: 'contents' }}>
                            <dt>{key}</dt>
                            <dd>{formatValue(value)}</dd>
                        </div>
                    ))}
                </dl>
            ) : (
                <p className="why muted">This call has no arguments.</p>
            )}

            <p className="why">
                <span className="muted">Why you are being asked: </span>
                {approval.reason}
                {approval.ruleId && (
                    <span className="muted">
                        {' '}
                        (rule <span className="mono">{approval.ruleId}</span>)
                    </span>
                )}
            </p>
            {approval.context && (
                <p className="why">
                    <span className="muted">What the agent is working on: </span>
                    {approval.context}
                </p>
            )}

            <div className="actions-row">
                <input
                    type="text"
                    value={comment}
                    onChange={event => setComment(event.target.value)}
                    placeholder="Comment (optional; shown to the agent if you reject)"
                    aria-label={`Comment for ${approval.tool}`}
                    maxLength={500}
                />
                <button type="button" className="btn" disabled={busy} onClick={() => decide('rejected')}>
                    Reject
                </button>
                <button type="button" className="btn primary" disabled={busy} onClick={() => decide('approved')}>
                    Approve
                </button>
            </div>
            {problem && (
                <p className="why" role="alert">
                    {problem}
                </p>
            )}
        </article>
    );
}

export function Inbox() {
    const pending = usePolling<ApprovalList>('/api/v1/approvals?status=pending', 2000);
    const decided = usePolling<ApprovalList>('/api/v1/approvals?status=decided', 4000);
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);

    const refreshAll = () => {
        void pending.refresh();
        void decided.refresh();
    };
    const waiting = pending.data?.approvals ?? [];
    const history = decided.data?.approvals ?? [];

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Inbox</h1>
                    <p className="muted">
                        Actions the rules did not settle. An approval covers these exact arguments, once. Unanswered requests expire and
                        count as denied.
                    </p>
                </div>
            </div>

            {pending.error && <div className="error-banner">Not updating: {pending.error}.</div>}

            {pending.data && waiting.length === 0 && (
                <div className="card empty">Nothing is waiting for a decision.</div>
            )}
            {waiting.map(approval => (
                <PendingCard key={approval.id} approval={approval} now={now} onDecided={refreshAll} />
            ))}

            <h2 className="section-title">History</h2>
            <div className="card">
                {history.length === 0 ? (
                    <div className="empty">No decisions yet.</div>
                ) : (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Requested</th>
                                    <th>Action</th>
                                    <th>Arguments</th>
                                    <th>Outcome</th>
                                    <th className="num">Time to decide</th>
                                    <th>Classifier</th>
                                </tr>
                            </thead>
                            <tbody>
                                {history.map(approval => (
                                    <tr key={approval.id}>
                                        <td className="nowrap">{formatDateTime(approval.requestedAt)}</td>
                                        <td>
                                            <span className="mono">{approval.tool}</span>
                                            <div className="muted small">{approval.agentId}</div>
                                        </td>
                                        <td className="args">{summariseArgs(approval.args)}</td>
                                        <td>
                                            {outcomeLabel(approval)}
                                            {approval.decidedBy && <div className="muted small">by {approval.decidedBy}</div>}
                                            {approval.comment && !approval.automated && (
                                                <div className="muted small">&ldquo;{approval.comment}&rdquo;</div>
                                            )}
                                        </td>
                                        <td className="num">
                                            {approval.decidedAt ? formatDuration(approval.decidedAt - approval.requestedAt) : '–'}
                                        </td>
                                        <td>
                                            {approval.prediction ? (
                                                approval.prediction.verdict === 'allow' || approval.prediction.verdict === 'escalate' ? (
                                                    <>
                                                        {approval.automated
                                                            ? 'Cleared it'
                                                            : `Would have ${approval.prediction.verdict === 'allow' ? 'allowed' : 'asked a human'}`}
                                                        {approval.prediction.disposition === 'spot_check' && (
                                                            <div className="muted small">Sent to you as a spot check</div>
                                                        )}
                                                        {approval.prediction.reason && (
                                                            <div className="muted small">{approval.prediction.reason}</div>
                                                        )}
                                                    </>
                                                ) : (
                                                    <span className="muted">Not available</span>
                                                )
                                            ) : (
                                                <span className="muted">–</span>
                                            )}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
            <p className="muted small" style={{ marginTop: 8 }}>
                The classifier&rsquo;s prediction is hidden until you decide, so it cannot sway the decision it is being compared against.
                Spot checks are not marked for the same reason.
            </p>
        </>
    );
}
