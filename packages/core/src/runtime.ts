import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { anthropicClassify, DEFAULT_CLASSIFIER_MODEL, ShadowClassifier } from './classifier';
import { Gateway } from './engine';
import { PolicyFile } from './rules';
import { openStore, type Store } from './store';

/** Walk up from `start` to the folder that holds `pnpm-workspace.yaml`. */
export function findWorkspaceRoot(start = process.cwd()): string {
    let current = resolve(start);
    for (;;) {
        if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
        const parent = dirname(current);
        if (parent === current) return resolve(start);
        current = parent;
    }
}

export interface Runtime {
    gateway: Gateway;
    store: Store;
    policyFile: PolicyFile;
    dbPath: string;
    /** Present only when shadow mode is switched on. */
    classifier?: ShadowClassifier;
}

const RUNTIME_KEY = Symbol.for('approval-gateway.runtime');

/**
 * The process-wide gateway: one database connection and one policy file.
 * Cached on `globalThis` so dev-server module reloads reuse the connection.
 *
 * - `GATEWAY_DB`: SQLite file (default `<workspace>/data/gateway.db`)
 * - `GATEWAY_POLICY`: policy file (default `<workspace>/policy.yaml`)
 * - `CLASSIFIER=shadow`: record classifier predictions (off by default: each one is a paid model call)
 * - `CLASSIFIER_MODEL`: model id (default `claude-opus-5-5`)
 * - `CLASSIFIER_DAILY_CAP`: most model calls per day (default 200)
 */
export function getRuntime(): Runtime {
    const holder = globalThis as { [RUNTIME_KEY]?: Runtime };
    if (!holder[RUNTIME_KEY]) {
        const root = findWorkspaceRoot();
        const dbPath = process.env.GATEWAY_DB ?? join(root, 'data', 'gateway.db');
        const policyFile = new PolicyFile(process.env.GATEWAY_POLICY ?? join(root, 'policy.yaml'));
        const store = openStore(dbPath);
        const classifier = createClassifierFromEnv(store, policyFile);
        const gateway = new Gateway({
            store,
            policy: () => policyFile.get(),
            onNeedsReview: classifier ? action => classifier.enqueue(action) : undefined
        });
        holder[RUNTIME_KEY] = { gateway, store, policyFile, dbPath, classifier };
    }
    return holder[RUNTIME_KEY];
}

function createClassifierFromEnv(store: Store, policyFile: PolicyFile): ShadowClassifier | undefined {
    if (process.env.CLASSIFIER !== 'shadow') return undefined;
    const dailyCap = Number(process.env.CLASSIFIER_DAILY_CAP ?? 200);
    const classifier = new ShadowClassifier({
        store,
        policy: () => policyFile.get(),
        classify: anthropicClassify(),
        model: process.env.CLASSIFIER_MODEL || DEFAULT_CLASSIFIER_MODEL,
        dailyCap: Number.isFinite(dailyCap) && dailyCap >= 0 ? dailyCap : 200,
        log: message => console.error(`[approval-gateway] ${message}`)
    });
    console.error(`[approval-gateway] classifier in shadow mode: ${classifier.model}, at most ${dailyCap} calls per day`);
    return classifier;
}
