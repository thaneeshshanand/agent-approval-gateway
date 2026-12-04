import { computeShadowStats, getRuntime } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

export const GET = route(() => {
    const { store, policyFile, classifier } = getRuntime();
    return Response.json(
        computeShadowStats(store, {
            policy: policyFile.get(),
            mode: classifier?.mode ?? 'off',
            model: classifier?.model
        })
    );
});
