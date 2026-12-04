import { getRuntime } from '@approval-gateway/core';
import { z } from 'zod';

import { readJson, route } from '@/lib/http';

export const dynamic = 'force-dynamic';

const Body = z.object({ failed: z.boolean().default(false) });

/** An adapter reports that an allowed action ran. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
    const { id } = await params;
    getRuntime().gateway.recordExecution(id, Body.parse(await readJson(request)));
    return Response.json({ ok: true });
});
