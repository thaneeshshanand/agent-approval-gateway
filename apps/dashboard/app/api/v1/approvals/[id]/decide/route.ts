import { getRuntime } from '@approval-gateway/core';

import { readJson, route } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** A human approves or rejects a pending action. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
    const { id } = await params;
    return Response.json(getRuntime().gateway.decideApproval(id, await readJson(request)));
});
