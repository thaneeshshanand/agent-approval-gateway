import { computeShadowStats, getRuntime } from '@approval-gateway/core';

import { route } from '@/lib/http';

export const dynamic = 'force-dynamic';

export const GET = route(() => Response.json(computeShadowStats(getRuntime().store)));
