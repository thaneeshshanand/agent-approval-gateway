import { getRuntime, listDecidedApprovals, listPendingApprovals } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

export const GET = route(request => {
    const { store } = getRuntime();
    const status = new URL(request.url).searchParams.get('status') ?? 'pending';
    const approvals = status === 'decided' ? listDecidedApprovals(store) : listPendingApprovals(store);
    return Response.json({ approvals, serverTime: Date.now() });
});
