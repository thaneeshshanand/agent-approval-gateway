import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { anthropicClassify, Classifier, type ClassifierMode, DEFAULT_CLASSIFIER_MODEL } from './classifier';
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
    /** Present only when the classifier is switched on (`CLASSIFIER=shadow` or `CLASSIFIER=live`). */
    classifier?: Classifier;
}

const RUNTIME_KEY = Symbol.for('approval-gateway.runtime');

/**
 * The process-wide gateway: one database connection and one policy file.
 * Cached on `globalThis` so dev-server module reloads reuse the connection.
 *
 * - `GATEWAY_DB`: SQLite file (default `<workspace>/data/gateway.db`)
 * - `GATEWAY_POLICY`: policy file (default `<workspace>/policy.yaml`)
 * - `CLASSIFIER=shadow`: record classifier predictions (off by default: each one is a paid model call)
 * - `CLASSIFIER=live`: as shadow, and the classifier may also approve actions of rules marked
 *   `classifier: live` in the policy, once they have earned their record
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
        // The classifier and the gateway refer to each other, so the gateway is reached through a holder.
        const link: { gateway?: Gateway } = {};
        const classifier = createClassifierFromEnv(store, policyFile, (approvalId, by) =>
            link.gateway ? link.gateway.autoApprove(approvalId, by) : null
        );
        const gateway = new Gateway({
            store,
            policy: () => policyFile.get(),
            onNeedsReview: classifier ? action => classifier.enqueue(action) : undefined
        });
        link.gateway = gateway;
        holder[RUNTIME_KEY] = { gateway, store, policyFile, dbPath, classifier };
    }
    return holder[RUNTIME_KEY];
}

function createClassifierFromEnv(
    store: Store,
    policyFile: PolicyFile,
    approve: NonNullable<ConstructorParameters<typeof Classifier>[0]['approve']>
): Classifier | undefined {
    const setting = process.env.CLASSIFIER;
    if (setting !== 'shadow' && setting !== 'live') return undefined;
    const mode: ClassifierMode = setting;
    const dailyCap = Number(process.env.CLASSIFIER_DAILY_CAP ?? 200);
    const classifier = new Classifier({
        store,
        mode,
        approve,
        policy: () => policyFile.get(),
        classify: anthropicClassify(),
        model: process.env.CLASSIFIER_MODEL || DEFAULT_CLASSIFIER_MODEL,
        dailyCap: Number.isFinite(dailyCap) && dailyCap >= 0 ? dailyCap : 200,
        log: message => console.error(`[approval-gateway] ${message}`)
    });
    console.error(`[approval-gateway] classifier in ${mode} mode: ${classifier.model}, at most ${dailyCap} calls per day`);
    return classifier;
}
