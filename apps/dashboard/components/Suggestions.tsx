'use client';

import type { Suggestion, SuggestionKind, SuggestionList } from '@approval-gateway/core';
import { useState } from 'react';

import { formatDateTime, formatSeconds, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

const EFFECT: Record<SuggestionKind, string> = {
    'classifier-live': 'Fewer approvals for people',
    allow: 'Less review',
    'allow-within': 'Less review',
    deny: 'Stricter',
    'deny-from': 'Stricter'
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What people decided, in one or two sentences. */
function evidenceText(suggestion: Suggestion): string {
    const { evidence, condition, kind } = suggestion;
    if (kind === 'classifier-live') {
        return (
            `The classifier (${suggestion.model}) would have cleared ${plural(evidence.decisions, 'action')} under this rule that a person then decided. ` +
            (evidence.rejected === 0 ? `People approved all ${evidence.decisions}.` : `People approved ${evidence.approved} of them.`)
        );
    }
    const verb = kind === 'allow' || kind === 'allow-within' ? 'approved' : 'rejected';
    if (!condition) return `People ${verb} all ${evidence.decisions} of the most recent decisions on these actions.`;
    const side = condition.op === 'lte' ? 'less' : 'more';
    const beyond = evidence.beyond
        ? ` On the rest they approved ${evidence.beyond.approved} and rejected ${evidence.beyond.rejected}.`
        : '';
    return `People ${verb} all ${plural(evidence.decisions, 'recent decision')} where ${condition.path} was ${condition.value} or ${side}.${beyond}`;
}

/** How long people took, and whether that looks like a rubber stamp. */
function timingText(suggestion: Suggestion): string | null {
    const { evidence } = suggestion;
    if (evidence.medianDecideSeconds === null) return null;
    const median = `Median time to decide: ${formatSeconds(evidence.medianDecideSeconds)}.`;
    if (evidence.decidedQuickly * 2 < evidence.decisions) return median;
    return (
        `${median} ${evidence.decidedQuickly} of ${evidence.decisions} were decided in under 5 seconds: ` +
        'either they are obviously fine, or they are not being read. Look at the examples before changing the rule.'
    );
}

/** What the suggested rule would have done to the stored history. */
function replayText(suggestion: Suggestion): string | null {
    const { replay, kind } = suggestion;
    if (!replay) return null;
    const allowing = kind === 'allow' || kind === 'allow-within';
    const parts = [`people had ${allowing ? 'approved' : 'rejected'} ${allowing ? replay.approved : replay.rejected}`];
    if (replay.cleared > 0) parts.push(`the classifier had approved ${replay.cleared}`);
    if (replay.undecided > 0) parts.push(`${replay.undecided} had no decision`);
    const detail = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]!;
    return (
        `Replayed over the last ${plural(replay.actions, 'action')}: ${replay.changed} would have ` +
        `${allowing ? 'gone ahead without review' : 'been denied outright'}. Of those, ${detail}. ` +
        `None had been ${allowing ? 'rejected' : 'approved'} by a person.`
    );
}

/** Fired after a suggestion is dismissed or restored, so the count in the navigation updates at once. */
export const SUGGESTIONS_CHANGED = 'approval-gateway:suggestions-changed';

async function setDismissed(key: string, dismissed: boolean): Promise<void> {
    const response = await fetch('/api/v1/suggestions/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, dismissed })
    });
    if (!response.ok) throw new Error(`The gateway answered ${response.status}`);
    window.dispatchEvent(new Event(SUGGESTIONS_CHANGED));
}

/** Copy text, falling back to the older selection method where the Clipboard API is refused. */
async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        try {
            return document.execCommand('copy');
        } catch {
            return false;
        } finally {
            area.remove();
        }
    }
}

function SuggestionCard({ suggestion, onChanged }: { suggestion: Suggestion; onChanged: () => void }) {
    const [copied, setCopied] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const timing = timingText(suggestion);
    const replay = replayText(suggestion);

    async function copy() {
        if (await copyText(suggestion.yaml)) {
            setCopied(true);
            setProblem(null);
            setTimeout(() => setCopied(false), 4000);
        } else {
            setProblem('Could not copy. Select the rule and copy it by hand.');
        }
    }

    async function dismiss() {
        setBusy(true);
        try {
            await setDismissed(suggestion.key, true);
            onChanged();
        } catch (cause) {
            setProblem(cause instanceof Error ? cause.message : 'Could not dismiss.');
            setBusy(false);
        }
    }

    return (
        <article className="card approval">
            <div className="approval-head">
                <div>
                    <h2>{suggestion.title}</h2>
                    <div className="approval-meta">
                        {suggestion.ruleId ? (
                            <span>
                                Asked about today by rule <span className="mono">{suggestion.ruleId}</span>
                            </span>
                        ) : (
                            <span>No rule covers this tool today, so every call is sent to a person</span>
                        )}
                    </div>
                </div>
                <span className="chip">{EFFECT[suggestion.kind]}</span>
            </div>

            <p className="why">{evidenceText(suggestion)}</p>
            {timing && <p className="why">{timing}</p>}
            {replay && <p className="why">{replay}</p>}

            {suggestion.evidence.examples.length > 0 && (
                <>
                    <p className="why muted">Most recent of those decisions:</p>
                    <ul className="plain-list">
                        {suggestion.evidence.examples.map(example => (
                            <li key={example.actionId}>
                                <span className="muted">
                                    {formatDateTime(example.decidedAt)} · {example.human} ·{' '}
                                </span>
                                {summariseArgs(example.args, 160)}
                            </li>
                        ))}
                    </ul>
                </>
            )}

            <p className="why">
                <span className="muted">What you give up: </span>
                {suggestion.caveats.join(' ')}
            </p>

            <p className="why">
                <strong>{suggestion.placement}</strong>
            </p>
            <pre className="snippet" tabIndex={0} aria-label={`Rule to paste for: ${suggestion.title}`}>
                {suggestion.yaml}
            </pre>

            <div className="actions-row">
                <button type="button" className="btn primary" onClick={copy}>
                    {copied ? 'Copied' : 'Copy rule'}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={dismiss}>
                    Keep asking
                </button>
                <span className="muted" aria-live="polite">
                    {copied ? 'Paste it into policy.yaml. The gateway reloads the file when it changes.' : ''}
                </span>
            </div>
            {problem && (
                <p className="why" role="alert">
                    {problem}
                </p>
            )}
        </article>
    );
}

export function Suggestions() {
    const { data, error, refresh } = usePolling<SuggestionList>('/api/v1/suggestions', 10_000);
    const [problem, setProblem] = useState<string | null>(null);

    const open = data?.suggestions.filter(suggestion => !suggestion.dismissed) ?? [];
    const dismissed = data?.suggestions.filter(suggestion => suggestion.dismissed) ?? [];

    async function restore(key: string) {
        try {
            await setDismissed(key, false);
            setProblem(null);
            void refresh();
        } catch (cause) {
            setProblem(cause instanceof Error ? cause.message : 'Could not restore.');
        }
    }

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Suggestions</h1>
                    <p className="muted">
                        Changes to <code>policy.yaml</code> that people&apos;s own decisions point to. Nothing on this page changes the
                        policy: copy a rule into the file yourself.
                        {data &&
                            ` A change is suggested once at least ${data.thresholds.minDecisions} human decisions point the same way, ` +
                                `looking at the most recent ${data.thresholds.window} per rule.`}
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
            {data && open.length === 0 && (
                <div className="card empty">
                    No suggestions. They appear when the decisions on a rule all point the same way, or split cleanly at a limit.
                </div>
            )}
            {open.map(suggestion => (
                <SuggestionCard key={suggestion.key} suggestion={suggestion} onChanged={() => void refresh()} />
            ))}

            {dismissed.length > 0 && (
                <>
                    <h2 className="section-title">Dismissed</h2>
                    <div className="card">
                        <ul className="plain-list spaced">
                            {dismissed.map(suggestion => (
                                <li key={suggestion.key}>
                                    <span>{suggestion.title}</span>
                                    <button type="button" className="btn" onClick={() => restore(suggestion.key)}>
                                        Restore
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </div>
                </>
            )}
        </>
    );
}
