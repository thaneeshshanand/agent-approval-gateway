import { z } from 'zod';

/** The three outcome tiers used throughout the gateway. */
export const Tier = z.enum(['allow', 'ask', 'deny']);
export type Tier = z.infer<typeof Tier>;

/** One action an agent wants to take, as reported by an adapter (MCP proxy, Claude Code hook, ...). */
export const ActionRequest = z.object({
    source: z.string().min(1).default('mcp'),
    agentId: z.string().min(1),
    sessionId: z.string().optional(),
    server: z.string().default(''),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default({}),
    toolDescription: z.string().optional(),
    /** Optional task context supplied by the caller, e.g. the user's request. Shown to the classifier. */
    context: z.string().optional()
});
export type ActionRequest = z.infer<typeof ActionRequest>;
export type ActionRequestInput = z.input<typeof ActionRequest>;

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';

/** Who settled the tier of an action. */
export type DecidedBy = 'rule' | 'default' | 'approval' | 'rejection' | 'observe';

export interface DecisionResponse {
    actionId: string;
    decision: Tier;
    /** Action is allowed, but should be surfaced to a human in the feed. */
    notify: boolean;
    decidedBy: DecidedBy;
    ruleId?: string;
    reason: string;
    approvalId?: string;
    approvalStatus?: ApprovalStatus;
}

export const DecideApprovalInput = z.object({
    outcome: z.enum(['approved', 'rejected']),
    comment: z.string().max(2000).optional(),
    decidedBy: z.string().min(1).max(200).default('local-user')
});
export type DecideApprovalInput = z.infer<typeof DecideApprovalInput>;
