/**
 * The proxy's view of the decision API. It is deliberately a thin HTTP
 * client with its own small wire types and no dependency on the engine, so
 * this package can be replaced by a single-binary implementation later.
 */
export interface ActionRequest {
    source: string;
    agentId: string;
    server: string;
    tool: string;
    args: Record<string, unknown>;
    toolDescription?: string;
    context?: string;
}

export interface Decision {
    actionId: string;
    decision: 'allow' | 'ask' | 'deny';
    reason: string;
    notify?: boolean;
    approvalId?: string;
}

export interface ApprovalState {
    status: 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
}

export interface DecisionClient {
    decide(request: ActionRequest): Promise<Decision>;
    /** Resolves when the approval is no longer pending, or after `waitMs`. */
    waitForApproval(approvalId: string, waitMs: number): Promise<ApprovalState>;
    reportResult(actionId: string, outcome: { failed: boolean }): Promise<void>;
}

/** The server caps one long-poll below a minute; longer holds are split into several requests. */
const MAX_POLL_MS = 50_000;

export function httpDecisionClient(baseUrl: string, options: { timeoutMs?: number } = {}): DecisionClient {
    const root = baseUrl.replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs ?? 10_000;

    async function call<T>(path: string, init: RequestInit, timeout: number): Promise<T> {
        const response = await fetch(`${root}${path}`, { ...init, signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`Approval gateway answered ${response.status} for ${path}`);
        return (await response.json()) as T;
    }
    const post = (body: unknown): RequestInit => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });

    return {
        decide: request => call<Decision>('/api/v1/decisions', post(request), timeoutMs),
        async waitForApproval(approvalId, waitMs) {
            const deadline = Date.now() + waitMs;
            for (;;) {
                const slice = Math.max(0, Math.min(MAX_POLL_MS, deadline - Date.now()));
                const state = await call<ApprovalState>(
                    `/api/v1/approvals/${encodeURIComponent(approvalId)}?waitMs=${slice}`,
                    {},
                    slice + timeoutMs
                );
                if (state.status !== 'pending' || Date.now() >= deadline) return state;
            }
        },
        async reportResult(actionId, outcome) {
            await call(`/api/v1/actions/${encodeURIComponent(actionId)}/result`, post(outcome), timeoutMs);
        }
    };
}
