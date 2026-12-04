import { getRuntime, setSuggestionDismissed } from '@approval-gateway/core';

import { readJson, route } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** Hide a suggestion, or bring it back. The policy is not touched. */
export const POST = route(async request => {
    setSuggestionDismissed(getRuntime().store, await readJson(request));
    return Response.json({ ok: true });
});
