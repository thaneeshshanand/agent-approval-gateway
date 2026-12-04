import { computeMetrics, getRuntime } from '@approval-gateway/core';

import { RANGES, type RangeKey } from '@/lib/ranges';
import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

export const GET = route(request => {
    const requested = new URL(request.url).searchParams.get('range') ?? '24h';
    const range = RANGES[(requested in RANGES ? requested : '24h') as RangeKey];
    return Response.json(computeMetrics(getRuntime().store, { windowMs: range.windowMs, bucketMs: range.bucketMs }));
});
