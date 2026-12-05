import { getRuntime, recordReview, reviewQueue, reviewScores } from '@approval-gateway/core';

import { readJson, route } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** The next observed actions to ask a person about, and how models compare with the answers so far. */
export const GET = route(() => {
    const { store } = getRuntime();
    return Response.json({ queue: reviewQueue(store), scores: reviewScores(store) });
});

/** Save one answer. It is a label for comparison only: it approves nothing and changes no rule. */
export const POST = route(async request => {
    recordReview(getRuntime().store, await readJson(request));
    return Response.json({ ok: true });
});
