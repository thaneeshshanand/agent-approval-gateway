import { readFileSync, statSync } from 'node:fs';

import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import type { ActionRequest, Tier } from './types';

const StringOrList = z.union([z.string(), z.array(z.string()).min(1)]);

const Condition = z.object({
    /** Dot path into the action's arguments, e.g. `amount` or `customer.tier`. */
    path: z.string().min(1),
    op: z.enum(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'matches', 'exists']),
    value: z.unknown().optional()
});
export type Condition = z.infer<typeof Condition>;

const Rule = z.object({
    id: z.string().min(1),
    description: z.string().optional(),
    /** Glob patterns (`*` wildcard). Every field given must match. */
    match: z
        .object({
            source: StringOrList.optional(),
            agentId: StringOrList.optional(),
            server: StringOrList.optional(),
            tool: StringOrList.optional()
        })
        .default({}),
    /** Conditions on the arguments. All must hold. */
    when: z.array(Condition).default([]),
    effect: z.enum(['allow', 'ask', 'deny']),
    /** Allowed, but surfaced to a human in the feed. Only meaningful with `allow`. */
    notify: z.boolean().default(false),
    /** The classifier may never clear this action; a human always decides. */
    irreversible: z.boolean().default(false),
    /**
     * `live` lets the classifier approve this rule's actions once it has earned a record
     * against human decisions. Only valid on `ask` rules that are not irreversible.
     */
    classifier: z.enum(['shadow', 'live']).default('shadow')
});
export type Rule = z.infer<typeof Rule>;

/** The bar a rule's record must clear, and the limits that apply once it is live. */
const ClassifierDefaults = z.object({
    /** How many of the classifier's "clear" answers a human must have decided before it may act. */
    minLabeledAllows: z.number().int().positive().default(20),
    /** Only the most recent human-decided "clear" answers count. */
    window: z.number().int().positive().default(50),
    /** How many of those the human may have rejected. */
    maxWrongAllows: z.number().int().nonnegative().default(0),
    /** Share of would-be auto-approvals still sent to a human, so the record keeps updating. */
    spotCheckRate: z.number().min(0).max(1).default(0.1),
    /** Upper bound on classifier approvals per rule per hour; beyond it a human decides. */
    maxAutoApprovalsPerHour: z.number().int().nonnegative().default(30)
});
export type ClassifierDefaults = z.infer<typeof ClassifierDefaults>;
const CLASSIFIER_DEFAULTS: ClassifierDefaults = ClassifierDefaults.parse({});

/** How much history a policy change needs behind it before the dashboard suggests it. */
const SuggestionDefaults = z.object({
    /** Human decisions a rule, or one slice of it, needs before a change is suggested. */
    minDecisions: z.number().int().positive().default(20),
    /** Only the most recent human decisions per rule are looked at. */
    window: z.number().int().positive().default(50)
});
export type SuggestionDefaults = z.infer<typeof SuggestionDefaults>;
const SUGGESTION_DEFAULTS: SuggestionDefaults = SuggestionDefaults.parse({});

export const Policy = z.object({
    version: z.literal(1).default(1),
    /** Plain-language description of what this team auto-approves. Given to the classifier. */
    description: z.string().default(''),
    defaults: z
        .object({
            /** How long a pending approval waits for a human before it expires (timeout = deny). */
            approvalTtlSeconds: z.number().int().positive().default(900),
            /** How long an approved action may wait to be executed before the approval goes stale. */
            useWithinSeconds: z.number().int().positive().default(900),
            /** After a rejection, identical calls are denied for this long instead of re-asking. */
            rejectionCooldownSeconds: z.number().int().nonnegative().default(300),
            classifier: ClassifierDefaults.default(CLASSIFIER_DEFAULTS),
            suggestions: SuggestionDefaults.default(SUGGESTION_DEFAULTS)
        })
        .default({
            approvalTtlSeconds: 900,
            useWithinSeconds: 900,
            rejectionCooldownSeconds: 300,
            classifier: CLASSIFIER_DEFAULTS,
            suggestions: SUGGESTION_DEFAULTS
        }),
    rules: z.array(Rule).default([])
});
export type Policy = z.infer<typeof Policy>;

export interface RuleResult {
    effect: Tier;
    notify: boolean;
    irreversible: boolean;
    /** Undefined when no rule matched and the default (ask) applied. */
    ruleId?: string;
    reason: string;
}

export function parsePolicy(yamlText: string): Policy {
    return validatePolicy(parseYaml(yamlText) ?? {});
}

/** Check a policy that is already an object: the schema, then the rules the schema cannot express. */
export function validatePolicy(raw: unknown): Policy {
    const policy = Policy.parse(raw);
    const seen = new Set<string>();
    for (const rule of policy.rules) {
        if (seen.has(rule.id)) throw new Error(`Duplicate rule id in policy: ${rule.id}`);
        seen.add(rule.id);
        if (rule.classifier === 'live' && (rule.effect !== 'ask' || rule.irreversible)) {
            throw new Error(
                `Rule "${rule.id}": "classifier: live" is only allowed on "ask" rules that are not irreversible.`
            );
        }
        for (const condition of rule.when) {
            if (condition.op === 'matches') new RegExp(String(condition.value)); // fail at load, not at decision time
        }
    }
    return policy;
}

/**
 * Evaluate the deterministic rules for one action.
 *
 * 1. Any matching `deny` rule wins, wherever it sits in the file.
 * 2. Otherwise the first matching rule in file order applies.
 * 3. If nothing matches, the action goes to a human (`ask`): fail closed.
 *
 * An action is `irreversible` if any matching rule marks it so, even when a
 * different rule set the effect.
 */
export function evaluateRules(policy: Policy, action: ActionRequest): RuleResult {
    const matching = policy.rules.filter(rule => ruleMatches(rule, action));
    const irreversible = matching.some(rule => rule.irreversible);

    const deny = matching.find(rule => rule.effect === 'deny');
    const winner = deny ?? matching[0];
    if (!winner) {
        return { effect: 'ask', notify: false, irreversible, reason: 'No rule matched; a human decides by default.' };
    }
    return {
        effect: winner.effect,
        notify: winner.effect === 'allow' && winner.notify,
        irreversible,
        ruleId: winner.id,
        reason: winner.description ?? `Matched rule "${winner.id}".`
    };
}

function ruleMatches(rule: Rule, action: ActionRequest): boolean {
    const { match } = rule;
    return (
        globField(match.source, action.source) &&
        globField(match.agentId, action.agentId) &&
        globField(match.server, action.server) &&
        globField(match.tool, action.tool) &&
        rule.when.every(condition => conditionHolds(condition, action.args))
    );
}

function globField(patterns: string | string[] | undefined, value: string): boolean {
    if (patterns === undefined) return true;
    const list = Array.isArray(patterns) ? patterns : [patterns];
    return list.some(pattern => globToRegExp(pattern).test(value));
}

function globToRegExp(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
}

function readPath(args: Record<string, unknown>, path: string): unknown {
    let current: unknown = args;
    for (const key of path.split('.')) {
        if (current === null || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[key];
    }
    return current;
}

/** A condition that cannot be evaluated (missing value, wrong type) does not hold. */
function conditionHolds(condition: Condition, args: Record<string, unknown>): boolean {
    const actual = readPath(args, condition.path);
    const expected = condition.value;
    switch (condition.op) {
        case 'exists':
            return (actual !== undefined && actual !== null) === (expected === undefined ? true : Boolean(expected));
        case 'eq':
            return actual === expected;
        case 'neq':
            return actual !== undefined && actual !== expected;
        case 'in':
            return Array.isArray(expected) && expected.includes(actual);
        case 'matches':
            return typeof actual === 'string' && new RegExp(String(expected)).test(actual);
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte': {
            if (typeof actual !== 'number' || typeof expected !== 'number' || Number.isNaN(actual)) return false;
            if (condition.op === 'gt') return actual > expected;
            if (condition.op === 'gte') return actual >= expected;
            if (condition.op === 'lt') return actual < expected;
            return actual <= expected;
        }
    }
}

/** Loads a policy file and reloads it when the file changes on disk. */
export class PolicyFile {
    private cached?: { mtimeMs: number; policy: Policy };

    constructor(readonly path: string) {}

    get(): Policy {
        const { mtimeMs } = statSync(this.path);
        if (!this.cached || this.cached.mtimeMs !== mtimeMs) {
            this.cached = { mtimeMs, policy: parsePolicy(readFileSync(this.path, 'utf8')) };
        }
        return this.cached.policy;
    }
}
