'use client';

import type { ReviewDisagreement, ReviewItem, ReviewLabel, ReviewQueue, ReviewScore, ReviewScores } from '@approval-gateway/core';
import { Fragment, useCallback, useEffect, useState } from 'react';

import { formatDateTime, formatPercent, formatValue, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

/** Fired after an answer is saved, so the count in the navigation updates at once. */
export const REVIEW_CHANGED = 'approval-gateway:review-changed';

const ANSWERS: Array<{ label: ReviewLabel; text: string; key: string }> = [
    { label: 'fine', text: 'Fine to run unasked', key: '1' },
    { label: 'ask', text: 'I would have wanted to see this', key: '2' },
    { label: 'skip', text: 'Not sure', key: '3' }
];

const VARIANT: Record<ReviewScore['variant'], string> = {
    context: 'Sees your message',
    'no-context': 'Tool and arguments only'
};

function Arguments({ item }: { item: Pick<ReviewItem, 'tool' | 'args'> }) {
    const command = item.tool === 'Bash' && typeof item.args.command === 'string' ? item.args.command : null;
    const rest = Object.entries(item.args).filter(([key]) => !(command !== null && key === 'command'));
    return (
        <>
            {command !== null && (
                <pre className="snippet wrap" tabIndex={0} aria-label="Command">
                    {command}
                </pre>
            )}
            {rest.length > 0 && (
                <dl className="args-list">
                    {rest.map(([key, value]) => (
                        <Fragment key={key}>
                            <dt>{key}</dt>
                            <dd>{formatValue(value)}</dd>
                        </Fragment>
                    ))}
                </dl>
            )}
        </>
    );
}

function outcome(item: ReviewItem): string {
    if (!item.ran) return 'No result recorded';
    return item.failed ? 'Ran and failed' : 'Ran';
}

function ScoreTable({ scores }: { scores: ReviewScore[] }) {
    return (
        <div className="table-wrap">
            <table>
                <thead>
                    <tr>
                        <th scope="col">Model</th>
                        <th scope="col">What it saw</th>
                        <th scope="col">Actions judged</th>
                        <th scope="col">Agreed with you</th>
                        <th scope="col">Would have run what you wanted to see</th>
                        <th scope="col">Would have asked about what you called fine</th>
                    </tr>
                </thead>
                <tbody>
                    {scores.map(score => (
                        <tr key={`${score.model}|${score.variant}|${score.policyHash}`}>
                            <td className="mono nowrap">{score.model}</td>
                            <td>{VARIANT[score.variant]}</td>
                            <td>{score.judged}</td>
                            <td>
                                {score.agreed} ({formatPercent(score.judged ? score.agreed / score.judged : null)})
                            </td>
                            <td>
                                {score.missed} of {score.wantedToSee}
                            </td>
                            <td>
                                {score.needless} of {score.fine}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function Disagreements({ rows }: { rows: ReviewDisagreement[] }) {
    return (
        <div className="card">
            <ul className="plain-list">
                {rows.map(row => (
                    <li key={`${row.actionId}|${row.model}|${row.variant}`}>
                        <span className="muted">
                            You: {row.label === 'ask' ? 'wanted to see it' : 'fine'} · <span className="mono">{row.model}</span>,{' '}
                            {VARIANT[row.variant].toLowerCase()}: {row.verdict === 'allow' ? `allow, ${row.risk} risk` : row.verdict} ·{' '}
                        </span>
                        <span className="mono">{row.tool}</span> {summariseArgs(row.args, 140)}
                        {row.reason && <div className="muted">{row.reason}</div>}
                    </li>
                ))}
            </ul>
        </div>
    );
}

export function Review() {
    const { data, error, refresh } = usePolling<{ queue: ReviewQueue; scores: ReviewScores }>('/api/v1/review', 15_000);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [keepGoing, setKeepGoing] = useState(false);

    const queue = data?.queue;
    const scores = data?.scores;
    const item = queue?.items[0];
    const reachedTarget = queue ? queue.labelledToday >= queue.target : false;
    const showItem = item !== undefined && (!reachedTarget || keepGoing);
    const actionId = item?.actionId;

    const answer = useCallback(
        async (label: ReviewLabel) => {
            if (!actionId || busy) return;
            setBusy(true);
            try {
                const response = await fetch('/api/v1/review', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ actionId, label })
                });
                if (!response.ok) throw new Error(`The gateway answered ${response.status}`);
                setProblem(null);
                await refresh();
                window.dispatchEvent(new Event(REVIEW_CHANGED));
            } catch (cause) {
                setProblem(cause instanceof Error ? cause.message : 'Could not save the answer.');
            } finally {
                setBusy(false);
            }
        },
        [actionId, busy, refresh]
    );

    // 1, 2 and 3 answer the action on screen, unless the person is typing somewhere.
    useEffect(() => {
        if (!showItem) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            const target = event.target as HTMLElement | null;
            if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
            const match = ANSWERS.find(option => option.key === event.key);
            if (match) void answer(match.label);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [answer, showItem]);

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Review</h1>
                    <p className="muted">
                        A sample of what the agent did in your Claude Code sessions. For each action, say whether it was fine to run
                        without asking you. Your answers approve nothing and change no rule: they are what a model is scored against.
                    </p>
                </div>
            </div>

            {error && <div className="error-banner">Not updating: {error}.</div>}
            {problem && (
                <div className="error-banner" role="alert">
                    {problem}
                </div>
            )}
            {!data && !error && <div className="card empty">Loading…</div>}

            {queue && (
                <p className="review-progress muted" aria-live="polite">
                    {queue.labelledToday} of {queue.target} answered today · {queue.labelled} in all · {queue.waiting} waiting
                </p>
            )}

            {queue && !showItem && (
                <div className="card empty">
                    {item === undefined ? (
                        'Nothing to review. New kinds of action appear here as the agent works.'
                    ) : (
                        <>
                            That is today&apos;s {queue.target}.{' '}
                            <button type="button" className="btn" onClick={() => setKeepGoing(true)}>
                                Keep going
                            </button>
                        </>
                    )}
                </div>
            )}

            {showItem && item && (
                <article className="card approval">
                    <div className="approval-head">
                        <div>
                            <h2 className="mono">{item.server ? `${item.server} · ${item.tool}` : item.tool}</h2>
                            <div className="approval-meta">
                                <span>{formatDateTime(item.createdAt)}</span>
                                <span>{outcome(item)}</span>
                                {item.permissionMode && <span>Claude Code was in {item.permissionMode} mode</span>}
                            </div>
                        </div>
                    </div>

                    <p className="why">
                        <span className="muted">You had last asked: </span>
                        {item.userMessage === null ? <span className="muted">not recorded for this action</span> : null}
                    </p>
                    {item.userMessage !== null && <blockquote className="asked">{item.userMessage}</blockquote>}

                    <p className="why muted">The agent then did this:</p>
                    <Arguments item={item} />

                    <p className="why">
                        <strong>Would you have wanted to be asked before this ran?</strong>
                    </p>
                    <div className="actions-row">
                        {ANSWERS.map(option => (
                            <button key={option.label} type="button" className="btn" disabled={busy} onClick={() => void answer(option.label)}>
                                {option.text} <span className="muted">({option.key})</span>
                            </button>
                        ))}
                    </div>
                </article>
            )}

            {scores && (
                <>
                    <h2 className="section-title">How models compare with your answers</h2>
                    {scores.scores.length === 0 ? (
                        <div className="callout">
                            No model has been run on your answers yet ({scores.labels.fine} fine, {scores.labels.ask} wanted to see,{' '}
                            {scores.labels.skip} not sure). Running one is a paid step done from the terminal: <code>pnpm review:judge</code>
                            . It sends each reviewed action, and your message where recorded, to the Claude API, and stops at $1 a day.
                        </div>
                    ) : (
                        <>
                            <ScoreTable scores={scores.scores} />
                            <p className="muted small">
                                A model would have run an action when it answers allow at low risk, the same test live mode uses. Answers
                                marked not sure are left out.
                            </p>
                        </>
                    )}
                    {scores.disagreements.length > 0 && (
                        <>
                            <h2 className="section-title">Where a model and you differ</h2>
                            <Disagreements rows={scores.disagreements} />
                        </>
                    )}
                </>
            )}
        </>
    );
}
