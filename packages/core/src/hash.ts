import { createHash } from 'node:crypto';

import type { ActionRequest } from './types';

/**
 * Deterministic JSON: object keys sorted, `undefined` dropped. Two argument
 * objects that mean the same thing serialise to the same string, so an
 * approval can be bound to exact parameters.
 */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => (item === undefined ? null : sortValue(item)));
    if (value !== null && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(source).sort()) {
            if (source[key] !== undefined) sorted[key] = sortValue(source[key]);
        }
        return sorted;
    }
    return value;
}

/**
 * Identity of an action for approval binding: who (source + agent), where
 * (server + tool) and exactly what (canonical arguments). Any change to the
 * arguments yields a different hash, so an approval cannot be reused for a
 * changed action.
 */
export function actionHash(action: Pick<ActionRequest, 'source' | 'agentId' | 'server' | 'tool' | 'args'>): string {
    const identity = canonicalJson({
        source: action.source,
        agentId: action.agentId,
        server: action.server,
        tool: action.tool,
        args: action.args
    });
    return createHash('sha256').update(identity).digest('hex');
}
