import { computeSuggestions, getRuntime } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

/** Policy changes the decision history points to. Read-only: nothing here can change the policy. */
export const GET = route(() => {
    const { store, policyFile, classifier } = getRuntime();
    return Response.json(
        computeSuggestions(store, policyFile.get(), {
            classifier: { mode: classifier?.mode ?? 'off', model: classifier?.model }
        })
    );
});
