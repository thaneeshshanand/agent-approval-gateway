import { randomUUID } from 'node:crypto';

import { and, desc, eq, isNull, lte, sql } from 'drizzle-orm';

import { ruleTrackRecord } from './autonomy';
import { actionHash } from './hash';
import { evaluateRules, type Policy, type RuleResult } from './rules';
import { type ActionRow, actions, type ApprovalRow, approvals, type Disposition, type Store } from './store';
import { ActionRequest, type ActionRequestInput, DecideApprovalInput, type DecisionResponse } from './types';

export class NotFoundError extends Error {}
/** The approval is no longer pending (already decided, expired or consumed). */
export class ConflictError extends Error {}

export interface GatewayOptions {
    store: Store;
    /** Returns the current policy. Called on every decision so file edits take effect immediately. */
    policy: () => Policy;
    now?: () => number;
    /** Called after an action has been sent to a human. Used to run the classifier. */
    onNeedsReview?: (action: ActionRow) => void;
    /** Source of randomness for spot checks. Injected in tests. */
    random?: () => number;
}

const STORED_STRING_LIMIT = 2000;

/** Long strings (file contents, email bodies) are truncated for storage; the hash covers the original. */
export function truncateForStorage(value: unknown): unknown {
    if (typeof value === 'string') {
        return value.length > STORED_STRING_LIMIT
            ? `${value.slice(0, STORED_STRING_LIMIT)}… [+${value.length - STORED_STRING_LIMIT} chars]`
            : value;
    }
    if (Array.isArray(value)) return value.map(truncateForStorage);
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncateForStorage(item)]));
    }
    return value;
}

/**
 * The decision engine. For each action: deterministic rules first, then any
 * existing approval bound to the exact action, and otherwise a new request to
 * a human. Everything fails closed.
 */
export class Gateway {
    private readonly store: Store;
    private readonly policy: () => Policy;
    private readonly now: () => number;
    private readonly onNeedsReview?: (action: ActionRow) => void;
    private readonly random: () => number;

    constructor(options: GatewayOptions) {
        this.store = options.store;
        this.policy = options.policy;
        this.now = options.now ?? Date.now;
        this.onNeedsReview = options.onNeedsReview;
        this.random = options.random ?? Math.random;
    }

    /** Decide one action. The answer is binding for the caller. */
    decide(input: ActionRequestInput): DecisionResponse {
        const request = ActionRequest.parse(input);
        const policy = this.policy();
        const now = this.now();
        const hash = actionHash(request);
        const rule = evaluateRules(policy, request);

        let created: ActionRow | undefined;
        const response = this.store.sqlite.transaction((): DecisionResponse => {
            this.expireStale(now, policy);

            // Rules are the final authority: a deny rule wins even over an existing approval.
            if (rule.effect === 'deny' || rule.effect === 'allow') {
                const row = this.insertAction(request, hash, now, rule, 'enforce');
                return {
                    actionId: row.id,
                    decision: rule.effect,
                    notify: rule.notify,
                    decidedBy: 'rule',
                    ruleId: rule.ruleId,
                    reason: rule.reason
                };
            }

            const latest = this.store.db
                .select()
                .from(approvals)
                .where(eq(approvals.actionHash, hash))
                .orderBy(desc(approvals.requestedAt))
                .limit(1)
                .get();

            if (latest?.status === 'pending') {
                this.bumpAttempts(latest);
                return {
                    actionId: latest.actionId,
                    decision: 'ask',
                    notify: false,
                    decidedBy: rule.ruleId ? 'rule' : 'default',
                    ruleId: rule.ruleId,
                    reason: 'Waiting for a human decision on this exact action.',
                    approvalId: latest.id,
                    approvalStatus: 'pending'
                };
            }

            if (latest?.status === 'approved') {
                // Single use: the approval is spent the moment it lets the action through.
                this.store.db
                    .update(approvals)
                    .set({ status: 'consumed', consumedAt: now })
                    .where(eq(approvals.id, latest.id))
                    .run();
                return {
                    actionId: latest.actionId,
                    decision: 'allow',
                    notify: false,
                    decidedBy: 'approval',
                    ruleId: rule.ruleId,
                    reason: `Approved by ${latest.decidedBy ?? 'a human'}${latest.comment ? `: ${latest.comment}` : '.'}`,
                    approvalId: latest.id,
                    approvalStatus: 'consumed'
                };
            }

            if (
                latest?.status === 'rejected' &&
                latest.decidedAt !== null &&
                now - latest.decidedAt <= policy.defaults.rejectionCooldownSeconds * 1000
            ) {
                this.bumpAttempts(latest);
                return {
                    actionId: latest.actionId,
                    decision: 'deny',
                    notify: false,
                    decidedBy: 'rejection',
                    ruleId: rule.ruleId,
                    reason: `Rejected by ${latest.decidedBy ?? 'a human'}${latest.comment ? `: ${latest.comment}` : '.'}`,
                    approvalId: latest.id,
                    approvalStatus: 'rejected'
                };
            }

            // No usable approval: ask a human.
            const approvalId = randomUUID();
            created = this.insertAction(request, hash, now, rule, 'enforce', approvalId);
            this.store.db
                .insert(approvals)
                .values({
                    id: approvalId,
                    actionId: created.id,
                    actionHash: hash,
                    status: 'pending',
                    requestedAt: now,
                    expiresAt: now + policy.defaults.approvalTtlSeconds * 1000
                })
                .run();
            return {
                actionId: created.id,
                decision: 'ask',
                notify: false,
                decidedBy: rule.ruleId ? 'rule' : 'default',
                ruleId: rule.ruleId,
                reason: rule.reason,
                approvalId,
                approvalStatus: 'pending'
            };
        })();

        if (created) this.notifyNeedsReview(created);
        return response;
    }

    getApproval(id: string): ApprovalRow {
        this.expireStale(this.now(), this.policy());
        const row = this.store.db.select().from(approvals).where(eq(approvals.id, id)).get();
        if (!row) throw new NotFoundError(`No approval with id ${id}`);
        return row;
    }

    /** Record a human's decision. Only a pending, unexpired approval can be decided. */
    decideApproval(id: string, input: unknown): ApprovalRow {
        const decision = DecideApprovalInput.parse(input);
        const now = this.now();
        return this.store.sqlite.transaction(() => {
            this.expireStale(now, this.policy());
            const row = this.store.db.select().from(approvals).where(eq(approvals.id, id)).get();
            if (!row) throw new NotFoundError(`No approval with id ${id}`);
            if (row.status !== 'pending') throw new ConflictError(`Approval is ${row.status}, not pending.`);
            this.store.db
                .update(approvals)
                .set({
                    status: decision.outcome,
                    decidedAt: now,
                    decidedBy: decision.decidedBy,
                    comment: decision.comment ?? null
                })
                .where(eq(approvals.id, id))
                .run();
            return this.store.db.select().from(approvals).where(eq(approvals.id, id)).get()!;
        })();
    }

    /**
     * The classifier asks to approve a pending approval (live mode). This is the
     * single gate for that: every condition is checked here, inside one
     * transaction, whatever the caller believes.
     *
     * Returns what happened, or null when the request does not apply at all:
     * the approval is no longer pending (a person got there first, or it
     * expired), or the action's rule is not switched to live in the current
     * policy. In every case but `approved` the approval is left for a person.
     */
    autoApprove(approvalId: string, by: { model: string; reason: string }): Disposition | null {
        const now = this.now();
        const policy = this.policy();
        return this.store.sqlite.transaction((): Disposition | null => {
            this.expireStale(now, policy);
            const approval = this.store.db.select().from(approvals).where(eq(approvals.id, approvalId)).get();
            if (!approval || approval.status !== 'pending') return null;
            const action = this.store.db.select().from(actions).where(eq(actions.id, approval.actionId)).get();
            // Never an observed action, and never one any rule marked irreversible.
            if (!action || action.mode !== 'enforce' || action.tier !== 'ask' || action.irreversible || !action.ruleId) {
                return null;
            }
            // The rule must be live in the policy as it stands now, not as it stood when the action arrived.
            const rule = policy.rules.find(candidate => candidate.id === action.ruleId);
            if (!rule || rule.effect !== 'ask' || rule.irreversible || rule.classifier !== 'live') return null;

            const limits = policy.defaults.classifier;
            const record = ruleTrackRecord(this.store, policy, rule.id, by.model, now);
            if (!record.eligible) return 'not_eligible';
            if (record.autoApprovedLastHour >= limits.maxAutoApprovalsPerHour) return 'rate_limited';
            // A sample still goes to a person, so the record keeps being tested.
            if (this.random() < limits.spotCheckRate) return 'spot_check';

            this.store.db
                .update(approvals)
                .set({
                    status: 'approved',
                    automated: true,
                    decidedAt: now,
                    decidedBy: `classifier (${by.model})`,
                    comment: by.reason.slice(0, 2000)
                })
                .where(eq(approvals.id, approvalId))
                .run();
            return 'approved';
        })();
    }

    /** Resolve once the approval leaves `pending`, or after `waitMs`, whichever comes first. */
    async waitForApproval(id: string, waitMs: number, pollMs = 200): Promise<ApprovalRow> {
        const deadline = Date.now() + Math.max(0, waitMs);
        for (;;) {
            const row = this.getApproval(id);
            if (row.status !== 'pending' || Date.now() >= deadline) return row;
            await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
        }
    }

    /** The adapter reports that an allowed action actually ran. */
    recordExecution(actionId: string, outcome: { failed: boolean }): void {
        const result = this.store.db
            .update(actions)
            .set({ executedAt: this.now(), executionFailed: outcome.failed })
            .where(eq(actions.id, actionId))
            .run();
        if (result.changes === 0) throw new NotFoundError(`No action with id ${actionId}`);
    }

    /**
     * Timeouts mean deny. A pending approval nobody answered expires, and an
     * approved action that was not executed in time goes stale, because the
     * conditions the human approved under may have changed.
     */
    private expireStale(now: number, policy: Policy): void {
        this.store.db
            .update(approvals)
            .set({ status: 'expired' })
            .where(and(eq(approvals.status, 'pending'), lte(approvals.expiresAt, now)))
            .run();
        this.store.db
            .update(approvals)
            .set({ status: 'expired' })
            .where(
                and(
                    eq(approvals.status, 'approved'),
                    lte(approvals.decidedAt, now - policy.defaults.useWithinSeconds * 1000)
                )
            )
            .run();
    }

    private bumpAttempts(approval: ApprovalRow): void {
        this.store.db
            .update(approvals)
            .set({ attempts: sql`${approvals.attempts} + 1` })
            .where(eq(approvals.id, approval.id))
            .run();
    }

    private insertAction(
        request: ActionRequest,
        hash: string,
        now: number,
        rule: RuleResult,
        mode: 'enforce' | 'observe',
        approvalId?: string,
        extra: Partial<typeof actions.$inferInsert> = {}
    ): ActionRow {
        const row: typeof actions.$inferInsert = {
            id: randomUUID(),
            createdAt: now,
            mode,
            source: request.source,
            agentId: request.agentId,
            sessionId: request.sessionId ?? null,
            server: request.server,
            tool: request.tool,
            argsJson: JSON.stringify(truncateForStorage(request.args)),
            actionHash: hash,
            toolDescription: request.toolDescription ?? null,
            context: request.context ?? null,
            tier: rule.effect,
            decidedBy: mode === 'observe' ? 'observe' : rule.ruleId ? 'rule' : 'default',
            ruleId: rule.ruleId ?? null,
            reason: rule.reason,
            notify: rule.notify,
            irreversible: rule.irreversible,
            approvalId: approvalId ?? null,
            ...extra
        };
        this.store.db.insert(actions).values(row).run();
        return this.store.db.select().from(actions).where(eq(actions.id, row.id)).get()!;
    }

    private notifyNeedsReview(action: ActionRow): void {
        try {
            this.onNeedsReview?.(action);
        } catch {
            // The classifier is advisory. Its failure must never affect a decision.
        }
    }

    // ---------------------------------------------------------------------
    // Claude Code observe mode: log what happened, never decide.
    // ---------------------------------------------------------------------

    /**
     * Record one Claude Code hook event. Nothing returned here is sent back
     * as a permission decision; Claude Code behaves exactly as it would
     * without the hook. Human decisions at Claude Code's own prompt are
     * inferred: a prompt followed by execution was approved, a prompt with
     * no execution by the end of the turn was rejected.
     */
    observeClaudeCode(event: ClaudeCodeHookEvent): void {
        const now = this.now();
        const sessionId = event.session_id ?? 'unknown-session';
        const request =
            event.tool_name === undefined
                ? undefined
                : ActionRequest.parse({
                      source: 'claude-code',
                      agentId: 'claude-code',
                      sessionId,
                      server: event.mcp_server?.name ?? '',
                      tool: event.tool_name,
                      args: isRecord(event.tool_input) ? event.tool_input : {}
                  });

        switch (event.hook_event_name) {
            case 'UserPromptSubmit': {
                if (typeof event.prompt !== 'string' || event.prompt.trim() === '') return;
                this.store.sqlite
                    .prepare(`INSERT OR IGNORE INTO user_messages (session_id, at, prompt) VALUES (?, ?, ?)`)
                    .run(sessionId, now, truncateForStorage(event.prompt.trim()));
                return;
            }
            case 'PreToolUse': {
                if (!request) return;
                const rule = evaluateRules(this.policy(), request);
                // What the user last asked for comes from Claude Code itself, not from the agent.
                // It is stored beside the action and is not part of the action's hash.
                const asked = this.store.sqlite
                    .prepare(`SELECT prompt FROM user_messages WHERE session_id = ? AND at <= ? ORDER BY at DESC LIMIT 1`)
                    .get(sessionId, now) as { prompt: string } | undefined;
                this.insertAction(request, actionHash(request), now, rule, 'observe', undefined, {
                    externalId: event.tool_use_id ?? null,
                    permissionMode: event.permission_mode ?? null,
                    context: asked ? `${USER_MESSAGE_PREFIX}${asked.prompt}` : null
                });
                return;
            }
            case 'PermissionRequest': {
                // These tools exist to put a question to the user. Answering one is not a permission decision.
                if (request && QUESTION_TOOLS.has(request.tool)) return;
                const row = request && this.findObserved(sessionId, actionHash(request), event.tool_use_id);
                if (!row) return;
                this.store.db.update(actions).set({ prompted: true }).where(eq(actions.id, row.id)).run();
                this.notifyNeedsReview({ ...row, prompted: true });
                return;
            }
            case 'PermissionDenied': {
                const row = request && this.findObserved(sessionId, actionHash(request), event.tool_use_id);
                if (!row) return;
                this.store.db.update(actions).set({ autoDenied: true }).where(eq(actions.id, row.id)).run();
                return;
            }
            case 'PostToolUse':
            case 'PostToolUseFailure': {
                const row = request && this.findObserved(sessionId, actionHash(request), event.tool_use_id);
                if (!row) return;
                this.store.db
                    .update(actions)
                    .set({
                        executedAt: now,
                        executionFailed: event.hook_event_name === 'PostToolUseFailure',
                        humanOutcome: row.prompted ? 'approved' : row.humanOutcome
                    })
                    .where(eq(actions.id, row.id))
                    .run();
                return;
            }
            case 'Stop':
            case 'SessionEnd': {
                // The turn is over: anything the user was asked about that never ran was rejected.
                this.store.db
                    .update(actions)
                    .set({ humanOutcome: 'rejected' })
                    .where(
                        and(
                            eq(actions.mode, 'observe'),
                            eq(actions.sessionId, sessionId),
                            eq(actions.prompted, true),
                            isNull(actions.executedAt),
                            isNull(actions.humanOutcome)
                        )
                    )
                    .run();
                return;
            }
            default:
                return;
        }
    }

    private findObserved(sessionId: string, hash: string, toolUseId?: string): ActionRow | undefined {
        if (toolUseId) {
            const byId = this.store.db
                .select()
                .from(actions)
                .where(and(eq(actions.mode, 'observe'), eq(actions.externalId, toolUseId)))
                .get();
            if (byId) return byId;
        }
        // PermissionRequest carries no tool_use_id: match the latest unexecuted identical call in the session.
        return this.store.db
            .select()
            .from(actions)
            .where(
                and(
                    eq(actions.mode, 'observe'),
                    eq(actions.sessionId, sessionId),
                    eq(actions.actionHash, hash),
                    isNull(actions.executedAt)
                )
            )
            .orderBy(desc(actions.createdAt))
            .limit(1)
            .get();
    }
}

/** The subset of Claude Code's hook input that observe mode reads. */
export interface ClaudeCodeHookEvent {
    hook_event_name?: string;
    session_id?: string;
    permission_mode?: string;
    tool_name?: string;
    tool_input?: unknown;
    tool_use_id?: string;
    mcp_server?: { name?: string };
    /** `UserPromptSubmit` only: what the user typed. */
    prompt?: string;
}

/** How an observed action's context begins when it holds the user's latest message. */
export const USER_MESSAGE_PREFIX = "The user's latest message to the agent, recorded by the gateway: ";

/** Claude Code tools whose whole purpose is to ask the user something. */
export const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
