import { getRuntime, listActions } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

export const GET = route(request => {
    const mode = new URL(request.url).searchParams.get('mode');
    const actions = listActions(getRuntime().store, {
        limit: 200,
        mode: mode === 'enforce' || mode === 'observe' ? mode : undefined
    });
    return Response.json({ actions, serverTime: Date.now() });
});
