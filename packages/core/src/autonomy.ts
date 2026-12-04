import type { Policy } from './rules';
import type { Store } from './store';

/**
 * The one definition of "the classifier would clear this action": it said
 * allow and rated the risk low. Live mode acts on exactly this test, and a
 * rule's record is measured on the same test.
 *
 * The model's own view of whether the action can be undone is recorded but is
 * not part of the test. Most useful actions (a refund, an email) cannot
 * strictly be undone, and the model says so; what must never be automated is
 * the team's call, made with `irreversible: true` on a rule, which the
 * gateway enforces whatever the model thinks.
 */
export function clears(prediction: { verdict: string; risk?: string | null }): boolean {
    return prediction.verdict === 'allow' && prediction.risk === 'low';
}

/** `clears()` in SQL, for a `predictions` row aliased `p`. */
export const CLEARS_SQL = `(p.verdict = 'allow' AND p.risk = 'low')`;

/**
 * What a person decided, for an `approvals` row aliased `ap`. Null when no
 * person decided: still pending, expired unanswered, or approved by the
 * classifier. An approval a person granted that later went stale unused still
 * counts as their approval.
 */
export const HUMAN_LABEL_SQL = `CASE
    WHEN ap.automated = 1 THEN NULL
    WHEN ap.status = 'rejected' THEN 'rejected'
    WHEN ap.status IN ('approved', 'consumed') THEN 'approved'
    WHEN ap.status = 'expired' AND ap.decided_at IS NOT NULL THEN 'approved'
END`;

export interface TrackRecord {
    ruleId: string;
    model: string;
    /** Recent cases where the classifier would have cleared the action and a person then decided. */
    labeledAllows: number;
    /** Of those, how many the person rejected. */
    wrongAllows: number;
    /** Classifier approvals for this rule in the last hour. */
    autoApprovedLastHour: number;
    /** The record meets the bar in the policy's `defaults.classifier`. */
    eligible: boolean;
    /** Plain-language reasons the record does not meet the bar. Empty when eligible. */
    blockers: string[];
}

/**
 * How one model has done on one rule, judged against what people decided.
 *
 * Only "clear" answers count. A wrongly cleared action is the dangerous kind
 * of mistake; a needless escalation costs a person a few seconds. Looking only
 * at "clear" answers also keeps the measure fair once a rule is live, when
 * people see every escalation but only a sample of what was cleared.
 */
export function ruleTrackRecord(store: Store, policy: Policy, ruleId: string, model: string, now = Date.now()): TrackRecord {
    const bar = policy.defaults.classifier;
    const recent = store.sqlite
        .prepare(
            `SELECT label FROM (
                 SELECT ${HUMAN_LABEL_SQL} AS label, ap.decided_at AS decidedAt
                 FROM predictions p
                 JOIN actions a ON a.id = p.action_id
                 JOIN approvals ap ON ap.id = a.approval_id
                 WHERE a.mode = 'enforce' AND a.rule_id = ? AND p.model = ? AND ${CLEARS_SQL}
             )
             WHERE label IS NOT NULL
             ORDER BY decidedAt DESC
             LIMIT ?`
        )
        .all(ruleId, model, bar.window) as Array<{ label: 'approved' | 'rejected' }>;
    const labeledAllows = recent.length;
    const wrongAllows = recent.filter(row => row.label === 'rejected').length;

    const lastHour = store.sqlite
        .prepare(
            `SELECT COUNT(*) AS count
             FROM approvals ap JOIN actions a ON a.id = ap.action_id
             WHERE ap.automated = 1 AND a.rule_id = ? AND ap.decided_at > ?`
        )
        .get(ruleId, now - 60 * 60 * 1000) as { count: number };

    const blockers: string[] = [];
    if (labeledAllows < bar.minLabeledAllows) {
        blockers.push(
            `${labeledAllows} of the ${bar.minLabeledAllows} human decisions needed on actions the classifier would clear`
        );
    }
    if (wrongAllows > bar.maxWrongAllows) {
        blockers.push(
            `${wrongAllows} wrongly cleared in the last ${labeledAllows} checked (at most ${bar.maxWrongAllows} allowed)`
        );
    }
    return {
        ruleId,
        model,
        labeledAllows,
        wrongAllows,
        autoApprovedLastHour: lastHour.count,
        eligible: blockers.length === 0,
        blockers
    };
}
