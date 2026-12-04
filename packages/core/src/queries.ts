import type { Store } from './store';
import type { ApprovalStatus, Tier } from './types';

/** An approval joined with its action and the classifier's shadow prediction, for the inbox. */
export interface ApprovalView {
    id: string;
    status: ApprovalStatus;
    requestedAt: number;
    expiresAt: number;
    decidedAt: number | null;
    decidedBy: string | null;
    comment: string | null;
    attempts: number;
    actionId: string;
    source: string;
    agentId: string;
    server: string;
    tool: string;
    toolDescription: string | null;
    context: string | null;
    args: Record<string, unknown>;
    ruleId: string | null;
    reason: string;
    irreversible: boolean;
    executedAt: number | null;
    prediction: PredictionView | null;
}

export interface PredictionView {
    model: string;
    verdict: 'allow' | 'escalate' | 'unavailable' | 'error';
    risk: 'low' | 'medium' | 'high' | null;
    reason: string | null;
    latencyMs: number | null;
}

export interface ActionView {
    id: string;
    createdAt: number;
    mode: 'enforce' | 'observe';
    source: string;
    agentId: string;
    server: string;
    tool: string;
    args: Record<string, unknown>;
    tier: Tier;
    decidedBy: string;
    ruleId: string | null;
    reason: string;
    notify: boolean;
    irreversible: boolean;
    approvalStatus: ApprovalStatus | null;
    executedAt: number | null;
    executionFailed: boolean | null;
    permissionMode: string | null;
    prompted: boolean;
    humanOutcome: 'approved' | 'rejected' | null;
    autoDenied: boolean;
}

const APPROVAL_SELECT = `
SELECT ap.id, ap.status, ap.requested_at AS requestedAt, ap.expires_at AS expiresAt,
       ap.decided_at AS decidedAt, ap.decided_by AS decidedBy, ap.comment, ap.attempts,
       a.id AS actionId, a.source, a.agent_id AS agentId, a.server, a.tool,
       a.tool_description AS toolDescription, a.context, a.args_json AS argsJson,
       a.rule_id AS ruleId, a.reason, a.irreversible, a.executed_at AS executedAt,
       p.model AS pModel, p.verdict AS pVerdict, p.risk AS pRisk, p.reason AS pReason, p.latency_ms AS pLatencyMs
FROM approvals ap
JOIN actions a ON a.id = ap.action_id
LEFT JOIN predictions p ON p.id = (
    SELECT id FROM predictions WHERE action_id = a.id ORDER BY created_at DESC LIMIT 1
)`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApprovalView(row: any): ApprovalView {
    return {
        id: row.id,
        status: row.status,
        requestedAt: row.requestedAt,
        expiresAt: row.expiresAt,
        decidedAt: row.decidedAt,
        decidedBy: row.decidedBy,
        comment: row.comment,
        attempts: row.attempts,
        actionId: row.actionId,
        source: row.source,
        agentId: row.agentId,
        server: row.server,
        tool: row.tool,
        toolDescription: row.toolDescription,
        context: row.context,
        args: JSON.parse(row.argsJson),
        ruleId: row.ruleId,
        reason: row.reason,
        irreversible: Boolean(row.irreversible),
        executedAt: row.executedAt,
        prediction: row.pModel
            ? {
                  model: row.pModel,
                  verdict: row.pVerdict,
                  risk: row.pRisk,
                  reason: row.pReason,
                  latencyMs: row.pLatencyMs
              }
            : null
    };
}

/** Marks overdue pending approvals as expired so read-only pages show the truth. */
function expirePending(store: Store, now: number): void {
    store.sqlite.prepare(`UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`).run(now);
}

export function listPendingApprovals(store: Store, now = Date.now()): ApprovalView[] {
    expirePending(store, now);
    return store.sqlite
        .prepare(`${APPROVAL_SELECT} WHERE ap.status = 'pending' ORDER BY ap.requested_at ASC`)
        .all()
        .map(toApprovalView);
}

export function listDecidedApprovals(store: Store, limit = 50, now = Date.now()): ApprovalView[] {
    expirePending(store, now);
    return store.sqlite
        .prepare(
            `${APPROVAL_SELECT} WHERE ap.status != 'pending' ORDER BY COALESCE(ap.decided_at, ap.expires_at) DESC LIMIT ?`
        )
        .all(limit)
        .map(toApprovalView);
}

export function listActions(store: Store, options: { limit?: number; mode?: 'enforce' | 'observe' } = {}): ActionView[] {
    const rows = store.sqlite
        .prepare(
            `SELECT a.id, a.created_at AS createdAt, a.mode, a.source, a.agent_id AS agentId, a.server, a.tool,
                    a.args_json AS argsJson, a.tier, a.decided_by AS decidedBy, a.rule_id AS ruleId, a.reason,
                    a.notify, a.irreversible, ap.status AS approvalStatus, a.executed_at AS executedAt,
                    a.execution_failed AS executionFailed, a.permission_mode AS permissionMode, a.prompted,
                    a.human_outcome AS humanOutcome, a.auto_denied AS autoDenied
             FROM actions a
             LEFT JOIN approvals ap ON ap.id = a.approval_id
             WHERE (@mode IS NULL OR a.mode = @mode)
             ORDER BY a.created_at DESC
             LIMIT @limit`
        )
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .all({ mode: options.mode ?? null, limit: options.limit ?? 200 }) as any[];
    return rows.map(row => ({
        ...row,
        args: JSON.parse(row.argsJson),
        argsJson: undefined,
        notify: Boolean(row.notify),
        irreversible: Boolean(row.irreversible),
        executionFailed: row.executionFailed === null ? null : Boolean(row.executionFailed),
        prompted: Boolean(row.prompted),
        autoDenied: Boolean(row.autoDenied)
    }));
}

// ---------------------------------------------------------------------------
// Metrics for the four charts. All figures cover enforce-mode actions only:
// the ones where the gateway's answer was binding.
// ---------------------------------------------------------------------------

export interface MetricsBucket {
    start: number;
    allow: number;
    ask: number;
    deny: number;
    /** Share of this bucket's actions allowed without a human, 0..1, or null if the bucket is empty. */
    automationRate: number | null;
    approved: number;
    rejected: number;
    expired: number;
    /** Approved / (approved + rejected) for approvals requested in this bucket, or null. */
    approvalRate: number | null;
    /** Median time from request to human decision, in seconds, or null. */
    medianDecideSeconds: number | null;
}

export interface Metrics {
    windowMs: number;
    bucketMs: number;
    totals: {
        actions: number;
        allow: number;
        ask: number;
        deny: number;
        notify: number;
        automationRate: number | null;
        approved: number;
        rejected: number;
        expired: number;
        approvalRate: number | null;
        medianDecideSeconds: number | null;
        p90DecideSeconds: number | null;
        pending: number;
        oldestPendingAt: number | null;
    };
    buckets: MetricsBucket[];
    byTool: Array<{ tool: string; allow: number; ask: number; deny: number }>;
}

function quantile(sorted: number[], q: number): number | null {
    if (sorted.length === 0) return null;
    const position = (sorted.length - 1) * q;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

function ratio(numerator: number, denominator: number): number | null {
    return denominator === 0 ? null : numerator / denominator;
}

export function computeMetrics(
    store: Store,
    options: { now?: number; windowMs?: number; bucketMs?: number } = {}
): Metrics {
    const now = options.now ?? Date.now();
    const bucketMs = options.bucketMs ?? 60 * 60 * 1000;
    const windowMs = options.windowMs ?? 24 * 60 * 60 * 1000;
    expirePending(store, now);

    // Align buckets so the last one contains `now`.
    const lastStart = Math.floor(now / bucketMs) * bucketMs;
    const bucketCount = Math.max(1, Math.ceil(windowMs / bucketMs));
    const firstStart = lastStart - (bucketCount - 1) * bucketMs;

    const actionRows = store.sqlite
        .prepare(
            `SELECT created_at AS createdAt, tier, tool, notify FROM actions
             WHERE mode = 'enforce' AND created_at >= ?`
        )
        .all(firstStart) as Array<{ createdAt: number; tier: Tier; tool: string; notify: number }>;
    const approvalRows = store.sqlite
        .prepare(
            `SELECT status, requested_at AS requestedAt, decided_at AS decidedAt FROM approvals WHERE requested_at >= ?`
        )
        .all(firstStart) as Array<{ status: ApprovalStatus; requestedAt: number; decidedAt: number | null }>;

    const raw = Array.from({ length: bucketCount }, (_, index) => ({
        start: firstStart + index * bucketMs,
        allow: 0,
        ask: 0,
        deny: 0,
        approved: 0,
        rejected: 0,
        expired: 0,
        decideSeconds: [] as number[]
    }));
    const bucketFor = (timestamp: number) => raw[Math.min(bucketCount - 1, Math.floor((timestamp - firstStart) / bucketMs))]!;

    const toolCounts = new Map<string, { tool: string; allow: number; ask: number; deny: number }>();
    let notify = 0;
    for (const row of actionRows) {
        bucketFor(row.createdAt)[row.tier] += 1;
        const entry = toolCounts.get(row.tool) ?? { tool: row.tool, allow: 0, ask: 0, deny: 0 };
        entry[row.tier] += 1;
        toolCounts.set(row.tool, entry);
        if (row.notify) notify += 1;
    }

    const allDecideSeconds: number[] = [];
    for (const row of approvalRows) {
        const bucket = bucketFor(row.requestedAt);
        // A consumed approval was approved and then used.
        const outcome = row.status === 'consumed' ? 'approved' : row.status;
        if (outcome === 'approved' || outcome === 'rejected' || outcome === 'expired') bucket[outcome] += 1;
        if ((outcome === 'approved' || outcome === 'rejected') && row.decidedAt !== null) {
            const seconds = (row.decidedAt - row.requestedAt) / 1000;
            bucket.decideSeconds.push(seconds);
            allDecideSeconds.push(seconds);
        }
    }

    const buckets: MetricsBucket[] = raw.map(bucket => ({
        start: bucket.start,
        allow: bucket.allow,
        ask: bucket.ask,
        deny: bucket.deny,
        automationRate: ratio(bucket.allow, bucket.allow + bucket.ask + bucket.deny),
        approved: bucket.approved,
        rejected: bucket.rejected,
        expired: bucket.expired,
        approvalRate: ratio(bucket.approved, bucket.approved + bucket.rejected),
        medianDecideSeconds: quantile(
            bucket.decideSeconds.sort((a, b) => a - b),
            0.5
        )
    }));

    const sum = (key: 'allow' | 'ask' | 'deny' | 'approved' | 'rejected' | 'expired') =>
        buckets.reduce((total, bucket) => total + bucket[key], 0);
    const allow = sum('allow');
    const ask = sum('ask');
    const deny = sum('deny');
    const approved = sum('approved');
    const rejected = sum('rejected');
    allDecideSeconds.sort((a, b) => a - b);

    const pending = store.sqlite
        .prepare(`SELECT COUNT(*) AS count, MIN(requested_at) AS oldest FROM approvals WHERE status = 'pending'`)
        .get() as { count: number; oldest: number | null };

    return {
        windowMs,
        bucketMs,
        totals: {
            actions: allow + ask + deny,
            allow,
            ask,
            deny,
            notify,
            automationRate: ratio(allow, allow + ask + deny),
            approved,
            rejected,
            expired: sum('expired'),
            approvalRate: ratio(approved, approved + rejected),
            medianDecideSeconds: quantile(allDecideSeconds, 0.5),
            p90DecideSeconds: quantile(allDecideSeconds, 0.9),
            pending: pending.count,
            oldestPendingAt: pending.oldest
        },
        buckets,
        byTool: [...toolCounts.values()].sort((a, b) => b.allow + b.ask + b.deny - (a.allow + a.ask + a.deny))
    };
}

// ---------------------------------------------------------------------------
// Shadow mode: how often the classifier's prediction matches the human.
// ---------------------------------------------------------------------------

export interface ShadowRow {
    actionId: string;
    createdAt: number;
    source: string;
    tool: string;
    args: Record<string, unknown>;
    irreversible: boolean;
    model: string;
    verdict: 'allow' | 'escalate';
    risk: 'low' | 'medium' | 'high' | null;
    reason: string | null;
    human: 'approved' | 'rejected';
}

export interface ShadowToolStats {
    tool: string;
    labeled: number;
    /** Classifier and human agree (allow/approved or escalate/rejected). */
    agree: number;
    /** Classifier would have allowed something the human rejected. The dangerous kind of miss. */
    falseAllow: number;
    /** Classifier would have escalated something the human approved. Safe, but no time saved. */
    missedAutomation: number;
    /** Classifier allow + human approved: approvals the classifier could have taken off the human. */
    wouldAutomate: number;
}

export interface ShadowStats {
    predictions: number;
    /** Predictions that failed or could not be made (no credentials, model declined). */
    unavailable: number;
    /** Irreversible actions: always escalated by policy without asking the model. */
    forcedByPolicy: number;
    labeled: number;
    agreementRate: number | null;
    falseAllow: number;
    wouldAutomate: number;
    byTool: ShadowToolStats[];
    byModel: Array<{ model: string; labeled: number; agree: number; falseAllow: number; medianLatencyMs: number | null }>;
    disagreements: ShadowRow[];
}

export function computeShadowStats(store: Store): ShadowStats {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = store.sqlite
        .prepare(
            `SELECT p.action_id AS actionId, a.created_at AS createdAt, a.source, a.tool, a.args_json AS argsJson,
                    a.irreversible, p.model, p.verdict, p.risk, p.reason, p.latency_ms AS latencyMs,
                    CASE
                        WHEN a.mode = 'observe' THEN a.human_outcome
                        WHEN ap.status IN ('approved', 'consumed') THEN 'approved'
                        WHEN ap.status = 'rejected' THEN 'rejected'
                    END AS human
             FROM predictions p
             JOIN actions a ON a.id = p.action_id
             LEFT JOIN approvals ap ON ap.id = a.approval_id
             ORDER BY a.created_at DESC`
        )
        .all() as any[];

    // Actions the policy marks irreversible are never put to the model, so they say nothing about its accuracy.
    const forcedByPolicy = rows.filter(row => String(row.model).startsWith('policy')).length;
    const judged = rows.filter(
        row => (row.verdict === 'allow' || row.verdict === 'escalate') && !String(row.model).startsWith('policy')
    );
    const labeledRows: Array<ShadowRow & { latencyMs: number | null }> = judged
        .filter(row => row.human === 'approved' || row.human === 'rejected')
        .map(row => ({ ...row, args: JSON.parse(row.argsJson), irreversible: Boolean(row.irreversible) }));

    const agrees = (row: ShadowRow) => (row.verdict === 'allow') === (row.human === 'approved');
    const isFalseAllow = (row: ShadowRow) => row.verdict === 'allow' && row.human === 'rejected';

    const byTool = new Map<string, ShadowToolStats>();
    const byModel = new Map<string, { model: string; labeled: number; agree: number; falseAllow: number; latencies: number[] }>();
    for (const row of labeledRows) {
        const tool = byTool.get(row.tool) ?? {
            tool: row.tool,
            labeled: 0,
            agree: 0,
            falseAllow: 0,
            missedAutomation: 0,
            wouldAutomate: 0
        };
        tool.labeled += 1;
        if (agrees(row)) tool.agree += 1;
        if (isFalseAllow(row)) tool.falseAllow += 1;
        if (row.verdict === 'escalate' && row.human === 'approved') tool.missedAutomation += 1;
        if (row.verdict === 'allow' && row.human === 'approved') tool.wouldAutomate += 1;
        byTool.set(row.tool, tool);

        const model = byModel.get(row.model) ?? { model: row.model, labeled: 0, agree: 0, falseAllow: 0, latencies: [] };
        model.labeled += 1;
        if (agrees(row)) model.agree += 1;
        if (isFalseAllow(row)) model.falseAllow += 1;
        if (row.latencyMs !== null) model.latencies.push(row.latencyMs);
        byModel.set(row.model, model);
    }

    const agree = labeledRows.filter(agrees).length;
    return {
        predictions: rows.length,
        unavailable: rows.length - judged.length - forcedByPolicy,
        forcedByPolicy,
        labeled: labeledRows.length,
        agreementRate: ratio(agree, labeledRows.length),
        falseAllow: labeledRows.filter(isFalseAllow).length,
        wouldAutomate: labeledRows.filter(row => row.verdict === 'allow' && row.human === 'approved').length,
        byTool: [...byTool.values()].sort((a, b) => b.labeled - a.labeled),
        byModel: [...byModel.values()].map(model => ({
            model: model.model,
            labeled: model.labeled,
            agree: model.agree,
            falseAllow: model.falseAllow,
            medianLatencyMs: quantile(
                model.latencies.sort((a, b) => a - b),
                0.5
            )
        })),
        disagreements: labeledRows.filter(row => !agrees(row)).slice(0, 50)
    };
}
