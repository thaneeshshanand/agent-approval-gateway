import { getRuntime } from '@approval-gateway/core';

import { readJson, route } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** Decide one action: allow, ask a human, or deny. */
export const POST = route(async request => {
    const body = await readJson(request);
    return Response.json(getRuntime().gateway.decide(body as never));
});
