import { getRuntime } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

const MAX_WAIT_MS = 55_000;

/** Read an approval. With `?waitMs=`, hold the request until a human decides or the wait runs out. */
export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
    const { id } = await params;
    const requested = Number(new URL(request.url).searchParams.get('waitMs') ?? 0);
    const waitMs = Number.isFinite(requested) ? Math.min(Math.max(0, requested), MAX_WAIT_MS) : 0;
    const approval = await getRuntime().gateway.waitForApproval(id, waitMs);
    return Response.json(approval);
});
