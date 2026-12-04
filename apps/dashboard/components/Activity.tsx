'use client';

import type { ActionView } from '@approval-gateway/core';
import { useState } from 'react';

import { formatClock, formatDateTime, summariseArgs } from '@/lib/format';
import { usePolling } from '@/lib/usePolling';

import { TierChip } from './Tier';

type Filter = 'all' | 'enforce' | 'observe';

const FILTERS: Array<{ key: Filter; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'enforce', label: 'Gateway decided' },
    { key: 'observe', label: 'Observed only (Claude Code)' }
];

function outcome(action: ActionView): string {
    if (action.mode === 'observe') {
        if (action.autoDenied) return 'Denied by Claude Code auto mode';
        if (action.humanOutcome === 'approved') return 'You approved it in Claude Code';
        if (action.humanOutcome === 'rejected') return 'You rejected it in Claude Code';
        if (action.prompted) return 'Claude Code asked you';
        if (action.executedAt) return action.executionFailed ? 'Ran, failed' : 'Ran';
        return 'Seen';
    }
    if (action.tier === 'deny') return 'Blocked';
    if (action.tier === 'ask' && action.automated) {
        switch (action.approvalStatus) {
            case 'approved':
                return 'Cleared by the classifier, not run yet';
            case 'consumed':
                return action.executedAt
                    ? action.executionFailed
                        ? 'Cleared by the classifier, ran, failed'
                        : 'Cleared by the classifier and ran'
                    : 'Cleared by the classifier';
            default:
                return 'Cleared by the classifier, not used in time';
        }
    }
    if (action.tier === 'ask') {
        switch (action.approvalStatus) {
            case 'pending':
                return 'Waiting for a human';
            case 'approved':
                return 'Approved, not run yet';
            case 'consumed':
                return action.executedAt ? (action.executionFailed ? 'Approved, ran, failed' : 'Approved and ran') : 'Approved';
            case 'rejected':
                return 'Rejected';
            case 'expired':
                return 'Expired (denied)';
            default:
                return '–';
        }
    }
    if (action.executedAt) return action.executionFailed ? 'Ran, failed' : 'Ran';
    return 'Allowed';
}

export function Activity() {
    const [filter, setFilter] = useState<Filter>('all');
    const { data, error } = usePolling<{ actions: ActionView[] }>(
        `/api/v1/actions${filter === 'all' ? '' : `?mode=${filter}`}`,
        3000
    );
    const actions = data?.actions ?? [];
    const today = new Date().toDateString();

    return (
        <>
            <div className="page-head">
                <div>
                    <h1>Activity</h1>
                    <p className="muted">The latest 200 actions, newest first.</p>
                </div>
                <div className="segmented" role="group" aria-label="Filter by mode">
                    {FILTERS.map(item => (
                        <button key={item.key} type="button" aria-pressed={item.key === filter} onClick={() => setFilter(item.key)}>
                            {item.label}
                        </button>
                    ))}
                </div>
            </div>
            {error && <div className="error-banner">Not updating: {error}.</div>}
            <div className="card">
                {data && actions.length === 0 ? (
                    <div className="empty">No actions recorded yet.</div>
                ) : (
                    <div className="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>Time</th>
                                    <th>Agent</th>
                                    <th>Action</th>
                                    <th>Arguments</th>
                                    <th>Rules said</th>
                                    <th>Why</th>
                                    <th>What happened</th>
                                </tr>
                            </thead>
                            <tbody>
                                {actions.map(action => (
                                    <tr key={action.id}>
                                        <td className="nowrap">
                                            {new Date(action.createdAt).toDateString() === today
                                                ? formatClock(action.createdAt)
                                                : formatDateTime(action.createdAt)}
                                        </td>
                                        <td className="nowrap">{action.agentId}</td>
                                        <td>
                                            <span className="mono">{action.tool}</span>
                                            {action.irreversible && <div className="muted small">Cannot be undone</div>}
                                        </td>
                                        <td className="args">{summariseArgs(action.args)}</td>
                                        <td className="nowrap">
                                            <TierChip tier={action.tier} />
                                            {action.notify && <div className="muted small">Flagged for review</div>}
                                        </td>
                                        <td>
                                            {action.reason}
                                            {action.ruleId && <div className="muted small mono">{action.ruleId}</div>}
                                        </td>
                                        <td>
                                            {outcome(action)}
                                            {action.automated && action.approvalComment && (
                                                <div className="muted small">{action.approvalComment}</div>
                                            )}
                                            {action.mode === 'observe' && action.permissionMode && (
                                                <div className="muted small">Permission mode: {action.permissionMode}</div>
                                            )}
                                        </td>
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
