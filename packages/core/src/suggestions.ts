/**
 * Policy changes suggested by the decision history.
 *
 * Plain counting over what people decided: no model is involved. A suggestion
 * is only ever a snippet for a person to paste into the policy file. Nothing
 * here, and no API built on it, changes the policy.
 *
 * Every stored action is re-evaluated against the policy as it is now and
 * grouped by the rule that would ask about it today, so a suggestion a person
 * has pasted in stops being suggested by itself.
 */
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { HUMAN_LABEL_SQL } from './autonomy';
import { computeShadowStats } from './queries';
import { type Condition, evaluateRules, type Policy, type Rule, type RuleResult, type SuggestionDefaults, validatePolicy } from './rules';
import type { Store } from './store';
import type { ActionRequest } from './types';

/**
 * - `classifier-live`: let the classifier approve this rule's routine actions.
 * - `allow`: stop asking about this rule (or tool) altogether.
 * - `allow-within`: stop asking when one numeric argument is at or below a limit.
 * - `deny`: refuse this rule's (or tool's) actions outright.
 * - `deny-from`: refuse when one numeric argument is at or above a limit.
 */
export type SuggestionKind = 'classifier-live' | 'allow' | 'allow-within' | 'deny' | 'deny-from';

export interface SuggestionEvidence {
    /** Human decisions the suggestion rests on. */
    decisions: number;
    approved: number;
    rejected: number;
    /** For a limit: what people decided on the rest of the rule's actions, beyond the limit. */
    beyond: { approved: number; rejected: number } | null;
    /** Median time people took to decide, in seconds. Null when not known. */
    medianDecideSeconds: number | null;
    /** How many were decided in under five seconds. */
    decidedQuickly: number;
    /** Time of the earliest and latest decision counted. */
    from: number | null;
    to: number | null;
    /** The most recent decisions counted. */
    examples: Array<{ actionId: string; decidedAt: number; tool: string; args: Record<string, unknown>; human: 'approved' | 'rejected' }>;
}

/** What the suggested rule would have done to the stored history. */
export interface SuggestionReplay {
    /** Stored actions the rule was replayed over. */
    actions: number;
    /** Actions whose outcome would have been different. */
    changed: number;
    /** Of those, how many a person had approved, and rejected. One of the two is always 0. */
    approved: number;
    rejected: number;
    /** Of those, how many the classifier had approved. */
    cleared: number;
    /** Of those, how many nobody decided (still waiting, or expired unanswered). */
    undecided: number;
}

export interface Suggestion {
    /** Stable across refreshes; used to dismiss a suggestion. */
    key: string;
    kind: SuggestionKind;
    /** The rule that asks about these actions today. Null when no rule matches them. */
    ruleId: string | null;
    /** What the suggestion is about: a tool name, or `rule <id>` when the rule covers several tools. */
    subject: string;
    title: string;
    /** The limit, for `allow-within` and `deny-from`. */
    condition: { path: string; op: 'lte' | 'gte'; value: number } | null;
    /** The classifier model whose record this rests on, for `classifier-live`. */
    model: string | null;
    evidence: SuggestionEvidence;
    /** Null for `classifier-live`, which changes no outcome by itself. */
    replay: SuggestionReplay | null;
    /** The rule to paste into the policy file. */
    yaml: string;
    /** Where it goes. */
    change: 'replace' | 'insert-above' | 'append';
    placement: string;
    /** What accepting the suggestion gives up, in plain words. */
    caveats: string[];
    dismissed: boolean;
}

export interface SuggestionList {
    thresholds: SuggestionDefaults;
    suggestions: Suggestion[];
}

export interface SuggestionOptions {
    now?: number;
    /** How the gateway is running the classifier; needed for the `classifier-live` suggestion. */
    classifier?: { mode: 'off' | 'shadow' | 'live'; model?: string };
}

/** How many of the most recent actions a candidate rule is replayed over. */
const REPLAY_ACTIONS = 500;
/** How far back human decisions are read, across all rules. */
const DECISIONS_READ = 1000;
const QUICK_SECONDS = 5;
const KIND_ORDER: SuggestionKind[] = ['classifier-live', 'allow', 'allow-within', 'deny', 'deny-from'];

interface HistoryRow {
    id: string;
    createdAt: number;
    request: ActionRequest;
    human: 'approved' | 'rejected' | null;
    automated: boolean;
    requestedAt: number | null;
    decidedAt: number | null;
    /** What the current policy says about this action. */
    current: RuleResult;
    /** The group this action belongs to, when the current policy asks about it. */
    group: string | null;
}

interface Group {
    key: string;
    /** The asking rule, or null when no rule matches. */
    rule: Rule | null;
    rows: HistoryRow[];
}

/** A rule as it will be written out. Key order is the order in the file. */
interface RuleDraft {
    id: string;
    description?: string;
    match: Rule['match'];
    when: Condition[];
    effect: Rule['effect'];
    notify?: boolean;
    irreversible?: boolean;
    classifier?: 'live';
}

export function computeSuggestions(store: Store, policy: Policy, options: SuggestionOptions = {}): SuggestionList {
    const now = options.now ?? Date.now();
    const thresholds = policy.defaults.suggestions;
    const history = loadHistory(store, policy);

    const groups = new Map<string, Group>();
    for (const row of history) {
        if (!row.group) continue;
        const group = groups.get(row.group) ?? {
            key: row.group,
            rule: policy.rules.find(rule => rule.id === row.current.ruleId) ?? null,
            rows: []
        };
        group.rows.push(row);
        groups.set(row.group, group);
    }

    const found: Suggestion[] = [];
    for (const group of groups.values()) found.push(...suggestionsForGroup(policy, history, group, thresholds, now));
    found.push(...classifierSuggestions(store, policy, options, now));

    // A rule the classifier is ready for: say so on the suggestion that would skip review altogether.
    for (const suggestion of found) {
        if (suggestion.kind !== 'allow' && suggestion.kind !== 'allow-within') continue;
        const rule = policy.rules.find(item => item.id === suggestion.ruleId);
        const classifierReady = found.some(other => other.kind === 'classifier-live' && other.ruleId === suggestion.ruleId);
        if (classifierReady) {
            suggestion.caveats.push('A smaller step is open: let the classifier approve this rule instead (see the suggestion above).');
        } else if (rule?.classifier === 'live') {
            suggestion.caveats.push('Today this rule is marked for the classifier, which reads each action before approving it; under an allow rule nothing would.');
        }
    }

    const dismissed = new Set(
        (store.sqlite.prepare(`SELECT key FROM suggestion_dismissals`).all() as Array<{ key: string }>).map(row => row.key)
    );
    for (const suggestion of found) suggestion.dismissed = dismissed.has(suggestion.key);

    // Most review saved first; within one rule, the smallest step first.
    const saved = (suggestion: Suggestion) => suggestion.replay?.changed ?? suggestion.evidence.decisions;
    const groupWeight = new Map<string, number>();
    for (const suggestion of found) {
        const id = suggestion.ruleId ?? suggestion.subject;
        groupWeight.set(id, Math.max(groupWeight.get(id) ?? 0, saved(suggestion)));
    }
    found.sort((a, b) => {
        const byGroup = groupWeight.get(b.ruleId ?? b.subject)! - groupWeight.get(a.ruleId ?? a.subject)!;
        if (byGroup !== 0) return byGroup;
        const byRule = (a.ruleId ?? a.subject).localeCompare(b.ruleId ?? b.subject);
        return byRule !== 0 ? byRule : KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
    });
    return { thresholds, suggestions: found };
}

export const DismissSuggestionInput = z.object({
    key: z.string().min(1).max(400),
    dismissed: z.boolean()
});

/** Hide a suggestion, or bring it back. Changes nothing in the policy. */
export function setSuggestionDismissed(store: Store, input: unknown, now = Date.now()): void {
    const { key, dismissed } = DismissSuggestionInput.parse(input);
    if (dismissed) {
        store.sqlite.prepare(`INSERT OR REPLACE INTO suggestion_dismissals (key, dismissed_at) VALUES (?, ?)`).run(key, now);
    } else {
        store.sqlite.prepare(`DELETE FROM suggestion_dismissals WHERE key = ?`).run(key);
    }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function loadHistory(store: Store, policy: Policy): HistoryRow[] {
    const select = `
        SELECT a.id, a.created_at AS createdAt, a.source, a.agent_id AS agentId, a.server, a.tool, a.args_json AS argsJson,
               ap.requested_at AS requestedAt, ap.decided_at AS decidedAt, COALESCE(ap.automated, 0) AS automated,
               ${HUMAN_LABEL_SQL} AS human
        FROM actions a LEFT JOIN approvals ap ON ap.id = a.approval_id
        WHERE a.mode = 'enforce'`;
    // The most recent actions of every kind, to replay a candidate rule over...
    const recent = store.sqlite.prepare(`${select} ORDER BY a.created_at DESC LIMIT ?`).all(REPLAY_ACTIONS);
    // ...and the human decisions, which may reach further back when most traffic never needs a person.
    const decided = store.sqlite
        .prepare(`${select} AND (${HUMAN_LABEL_SQL}) IS NOT NULL ORDER BY ap.decided_at DESC LIMIT ?`)
        .all(DECISIONS_READ);

    const rows = new Map<string, HistoryRow>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const row of [...recent, ...decided] as any[]) {
        if (rows.has(row.id)) continue;
        const request: ActionRequest = {
            source: row.source,
            agentId: row.agentId,
            server: row.server,
            tool: row.tool,
            args: JSON.parse(row.argsJson)
        };
        const current = evaluateRules(policy, request);
        rows.set(row.id, {
            id: row.id,
            createdAt: row.createdAt,
            request,
            human: row.human,
            automated: Boolean(row.automated),
            requestedAt: row.requestedAt,
            decidedAt: row.decidedAt,
            current,
            group: current.effect === 'ask' ? (current.ruleId ?? `none|${request.server}|${request.tool}`) : null
        });
    }
    return [...rows.values()];
}

// ---------------------------------------------------------------------------
// One group: the actions one rule asks about (or one tool no rule covers)
// ---------------------------------------------------------------------------

function suggestionsForGroup(policy: Policy, history: HistoryRow[], group: Group, thresholds: SuggestionDefaults, now: number): Suggestion[] {
    const decided = group.rows
        .filter(row => row.human !== null && row.decidedAt !== null)
        .sort((a, b) => b.decidedAt! - a.decidedAt!)
        .slice(0, thresholds.window);
    if (decided.length < thresholds.minDecisions) return [];

    const approved = decided.filter(row => row.human === 'approved');
    const rejected = decided.filter(row => row.human === 'rejected');
    const tools = [...new Set(group.rows.map(row => row.request.tool))];
    const subject = tools.length === 1 ? tools[0]! : `rule ${group.rule?.id}`;
    const base = { policy, history, group, subject, now };
    const out: Array<Suggestion | null> = [];

    if (rejected.length === 0) {
        // A rule marked irreversible is never loosened, however often it was approved.
        if (!group.rule?.irreversible) out.push(build({ ...base, kind: 'allow', scope: decided, beyond: null, condition: null }));
    } else if (approved.length === 0) {
        out.push(build({ ...base, kind: 'deny', scope: decided, beyond: null, condition: null }));
    } else {
        const within = bestLimit(decided, 'allow-within', thresholds.minDecisions);
        if (within && !group.rule?.irreversible) out.push(build({ ...base, kind: 'allow-within', ...within }));
        const from = bestLimit(decided, 'deny-from', thresholds.minDecisions);
        if (from) out.push(build({ ...base, kind: 'deny-from', ...from }));
    }
    return out.filter(suggestion => suggestion !== null);
}

interface Limit {
    scope: HistoryRow[];
    beyond: HistoryRow[];
    condition: { path: string; op: 'lte' | 'gte'; value: number };
}

/**
 * The numeric argument that splits the decisions most cleanly.
 *
 * `allow-within`: everything below the smallest rejected value was approved.
 * `deny-from`: everything above the largest approved value was rejected.
 */
function bestLimit(decided: HistoryRow[], kind: 'allow-within' | 'deny-from', minDecisions: number): Limit | null {
    const valued = decided.map(row => ({ row, numbers: numericArgs(row.request.args) }));
    const paths = new Set(valued.flatMap(item => [...item.numbers.keys()]));
    let best: Limit | null = null;
    for (const path of paths) {
        const withValue = valued.filter(item => item.numbers.has(path)).map(item => ({ row: item.row, value: item.numbers.get(path)! }));
        const opposing = withValue.filter(item => item.row.human === (kind === 'allow-within' ? 'rejected' : 'approved'));
        if (opposing.length === 0) continue;
        const edge = kind === 'allow-within' ? Math.min(...opposing.map(item => item.value)) : Math.max(...opposing.map(item => item.value));
        const inside = withValue.filter(item => (kind === 'allow-within' ? item.value < edge : item.value > edge));
        if (inside.length < minDecisions || (best && best.scope.length >= inside.length)) continue;
        const values = inside.map(item => item.value);
        const scope = inside.map(item => item.row);
        best = {
            scope,
            beyond: decided.filter(row => !scope.includes(row)),
            condition:
                kind === 'allow-within' ? { path, op: 'lte', value: Math.max(...values) } : { path, op: 'gte', value: Math.min(...values) }
        };
    }
    return best;
}

/** Numeric arguments by dot path, e.g. `amount` or `order.total`. Lists are not searched. */
function numericArgs(args: Record<string, unknown>, prefix = '', depth = 0, out = new Map<string, number>()): Map<string, number> {
    for (const [key, value] of Object.entries(args)) {
        // A key with a dot in it cannot be addressed by a rule's dot path.
        if (key.includes('.')) continue;
        const path = prefix ? `${prefix}.${key}` : key;
        if (typeof value === 'number' && Number.isFinite(value)) out.set(path, value);
        else if (value !== null && typeof value === 'object' && !Array.isArray(value) && depth < 2) {
            numericArgs(value as Record<string, unknown>, path, depth + 1, out);
        }
    }
    return out;
}

interface BuildInput {
    policy: Policy;
    history: HistoryRow[];
    group: Group;
    subject: string;
    now: number;
    kind: Exclude<SuggestionKind, 'classifier-live'>;
    scope: HistoryRow[];
    beyond: HistoryRow[] | null;
    condition: Limit['condition'] | null;
}

/** Write the rule, replay it, and return the suggestion; or null if the replay speaks against it. */
function build(input: BuildInput): Suggestion | null {
    const { policy, group, subject, kind, scope, condition, now } = input;
    const rule = group.rule;
    const allowing = kind === 'allow' || kind === 'allow-within';
    const date = new Date(now).toISOString().slice(0, 10);
    const count = scope.length;
    const outcome = allowing ? 'approvals' : 'rejections';
    const sample = group.rows[0]!.request;
    const baseMatch: Rule['match'] = rule ? rule.match : { ...(sample.server ? { server: sample.server } : {}), tool: sample.tool };
    const baseWhen = rule ? rule.when : [];
    const limitWords = condition ? `${condition.path} is ${condition.value} or ${condition.op === 'lte' ? 'less' : 'more'}` : '';

    let draft: RuleDraft;
    let change: Suggestion['change'];
    let placement: string;
    if (condition) {
        draft = {
            id: uniqueId(policy, `${subject}-${condition.path}-${condition.op === 'lte' ? 'up-to' : 'from'}-${condition.value}`),
            description: `Suggested ${date}: all ${count} recent decisions where ${limitWords} were ${outcome}.`,
            match: baseMatch,
            when: [...baseWhen, condition],
            effect: allowing ? 'allow' : 'deny',
            ...(allowing ? { notify: true } : {})
        };
        change = rule ? 'insert-above' : 'append';
        placement = rule
            ? `Add this directly above the rule "${rule.id}" in policy.yaml.`
            : 'Add this at the end of the rules list in policy.yaml.';
    } else if (rule) {
        draft = {
            id: rule.id,
            description: `${allowing ? 'Allowed' : 'Denied'} since ${date}: all ${count} recent decisions were ${outcome}.`,
            match: rule.match,
            when: rule.when,
            effect: allowing ? 'allow' : 'deny',
            ...(allowing ? { notify: true } : {}),
            ...(rule.irreversible ? { irreversible: true } : {})
        };
        change = 'replace';
        placement = `Replace the rule "${rule.id}" in policy.yaml with this.`;
    } else {
        draft = {
            id: uniqueId(policy, `${subject}-${allowing ? 'allowed' : 'denied'}`),
            description: `Suggested ${date}: no rule covered this tool, and all ${count} recent decisions were ${outcome}.`,
            match: baseMatch,
            when: [],
            effect: allowing ? 'allow' : 'deny',
            ...(allowing ? { notify: true } : {})
        };
        change = 'append';
        placement = 'Add this at the end of the rules list in policy.yaml.';
    }

    const yaml = ruleYaml(draft);
    const candidate = candidatePolicy(policy, yaml, change, rule);
    if (!candidate) return null;
    const replay = replayCandidate(input.history, candidate, group, allowing);
    if (!replay || replay.changed === 0) return null;

    const title = condition
        ? `${allowing ? 'Allow' : 'Deny'} ${subject} when ${limitWords}`
        : allowing
          ? `Allow ${subject} without review`
          : `Deny ${subject} outright`;

    const caveats: string[] = [];
    if (condition) {
        const others = [...new Set(scope.flatMap(row => Object.keys(row.request.args)))].filter(name => name !== condition.path.split('.')[0]);
        caveats.push(
            `The new rule checks only ${condition.path}.` +
                (others.length > 0 ? ` For these actions, nothing would look at ${listWords(others)} any more.` : '')
        );
    }
    if (allowing) {
        caveats.push('These actions would go ahead with no person and no classifier looking at them. They would still be listed in Activity.');
    } else {
        caveats.push('The agent would be told at once that these are not allowed, and nobody would be asked. A deny rule applies wherever it sits in the file.');
    }

    return {
        key: [kind, rule?.id ?? `${sample.server}/${sample.tool}`, condition?.path ?? ''].join('|'),
        kind,
        ruleId: rule?.id ?? null,
        subject,
        title,
        condition,
        model: null,
        evidence: evidenceFor(scope, input.beyond),
        replay,
        yaml,
        change,
        placement,
        caveats,
        dismissed: false
    };
}

function evidenceFor(scope: HistoryRow[], beyond: HistoryRow[] | null): SuggestionEvidence {
    const seconds = scope
        .filter(row => row.requestedAt !== null)
        .map(row => (row.decidedAt! - row.requestedAt!) / 1000)
        .sort((a, b) => a - b);
    const middle = seconds.length / 2;
    const median =
        seconds.length === 0 ? null : seconds.length % 2 === 1 ? seconds[Math.floor(middle)]! : (seconds[middle - 1]! + seconds[middle]!) / 2;
    const times = scope.map(row => row.decidedAt!);
    return {
        decisions: scope.length,
        approved: scope.filter(row => row.human === 'approved').length,
        rejected: scope.filter(row => row.human === 'rejected').length,
        beyond: beyond && {
            approved: beyond.filter(row => row.human === 'approved').length,
            rejected: beyond.filter(row => row.human === 'rejected').length
        },
        medianDecideSeconds: median,
        decidedQuickly: seconds.filter(value => value < QUICK_SECONDS).length,
        from: times.length > 0 ? Math.min(...times) : null,
        to: times.length > 0 ? Math.max(...times) : null,
        examples: scope.slice(0, 3).map(row => ({
            actionId: row.id,
            decidedAt: row.decidedAt!,
            tool: row.request.tool,
            args: row.request.args,
            human: row.human!
        }))
    };
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/** The policy with the snippet pasted in as instructed. Built from the snippet's text, so what is shown is what was tested. */
function candidatePolicy(policy: Policy, yaml: string, change: Suggestion['change'], rule: Rule | null): Policy | null {
    try {
        const [pasted] = parseYaml(yaml) as unknown[];
        const rules: unknown[] = [...policy.rules];
        const index = rule ? policy.rules.indexOf(rule) : -1;
        if (change === 'append') rules.push(pasted);
        else if (index === -1) return null;
        else rules.splice(index, change === 'replace' ? 1 : 0, pasted);
        return validatePolicy({ ...policy, rules });
    } catch {
        return null;
    }
}

/**
 * Re-decide the stored actions under the candidate policy. Returns null when
 * the history speaks against the rule:
 *
 * - it would change the outcome of an action outside this group (a deny rule
 *   wins everywhere, so it can reach actions another rule allows today);
 * - it would allow something a person rejected, or something another rule
 *   marks irreversible;
 * - it would deny something a person approved.
 */
function replayCandidate(history: HistoryRow[], candidate: Policy, group: Group, allowing: boolean): SuggestionReplay | null {
    const replay: SuggestionReplay = { actions: history.length, changed: 0, approved: 0, rejected: 0, cleared: 0, undecided: 0 };
    for (const row of history) {
        const after = evaluateRules(candidate, row.request);
        if (after.effect === row.current.effect) continue;
        if (row.group !== group.key) return null;
        if (allowing && (row.human === 'rejected' || after.irreversible)) return null;
        if (!allowing && row.human === 'approved') return null;
        replay.changed += 1;
        if (row.human === 'approved') replay.approved += 1;
        else if (row.human === 'rejected') replay.rejected += 1;
        else if (row.automated) replay.cleared += 1;
        else replay.undecided += 1;
    }
    return replay;
}

// ---------------------------------------------------------------------------
// The classifier has earned a rule
// ---------------------------------------------------------------------------

function classifierSuggestions(store: Store, policy: Policy, options: SuggestionOptions, now: number): Suggestion[] {
    const stats = computeShadowStats(store, {
        policy,
        mode: options.classifier?.mode ?? 'off',
        model: options.classifier?.model,
        now
    });
    const out: Suggestion[] = [];
    for (const record of stats.byRule) {
        const rule = policy.rules.find(item => item.id === record.ruleId);
        if (!rule || record.markedLive || !record.eligible) continue;
        const yaml = ruleYaml({
            id: rule.id,
            description: rule.description,
            match: rule.match,
            when: rule.when,
            effect: 'ask',
            classifier: 'live'
        });
        if (!candidatePolicy(policy, yaml, 'replace', rule)) continue;
        out.push({
            key: ['classifier-live', rule.id, ''].join('|'),
            kind: 'classifier-live',
            ruleId: rule.id,
            subject: `rule ${rule.id}`,
            title: `Let the classifier approve routine actions under ${rule.id}`,
            condition: null,
            model: record.model,
            evidence: {
                decisions: record.labeledAllows,
                approved: record.labeledAllows - record.wrongAllows,
                rejected: record.wrongAllows,
                beyond: null,
                medianDecideSeconds: null,
                decidedQuickly: 0,
                from: null,
                to: null,
                examples: []
            },
            replay: null,
            yaml,
            change: 'replace',
            placement: `Replace the rule "${rule.id}" in policy.yaml with this.`,
            caveats: [
                'The classifier approves only what it judges allowed and low risk; everything else still comes to a person.',
                'It acts only while the gateway runs in live mode. A share of what it would approve still comes to a person as a spot check, and one rejection of those takes the rule out of live.'
            ],
            dismissed: false
        });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Writing a rule out
// ---------------------------------------------------------------------------

/** A rule in the style of the demo policy file, indented to sit in the `rules:` list. */
export function ruleYaml(draft: RuleDraft): string {
    const lines = [`  - id: ${scalar(draft.id)}`];
    if (draft.description) lines.push(`    description: ${scalar(draft.description)}`);
    const match = Object.entries(draft.match).filter(([, value]) => value !== undefined);
    if (match.length > 0) lines.push(`    match: { ${match.map(([key, value]) => `${key}: ${scalar(value)}`).join(', ')} }`);
    if (draft.when.length > 0) {
        lines.push('    when:');
        for (const condition of draft.when) {
            const value = condition.value === undefined ? '' : `, value: ${scalar(condition.value)}`;
            lines.push(`      - { path: ${scalar(condition.path)}, op: ${condition.op}${value} }`);
        }
    }
    lines.push(`    effect: ${draft.effect}`);
    if (draft.notify) lines.push('    notify: true');
    if (draft.irreversible) lines.push('    irreversible: true');
    if (draft.classifier) lines.push(`    classifier: ${draft.classifier}`);
    return `${lines.join('\n')}\n`;
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_.-]*( [A-Za-z0-9_.-]+)*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|y|n|~)$/i;

/** One YAML value on one line. Anything that is not obviously plain is written as a JSON string, which YAML reads as is. */
function scalar(value: unknown): string {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'string') return PLAIN.test(value) && !RESERVED.test(value) ? value : JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(scalar).join(', ')}]`;
    return JSON.stringify(value ?? null);
}

function uniqueId(policy: Policy, wanted: string): string {
    const slug = wanted
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const taken = new Set(policy.rules.map(rule => rule.id));
    if (!taken.has(slug)) return slug;
    for (let n = 2; ; n += 1) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
}

function listWords(items: string[]): string {
    if (items.length <= 1) return items.join('');
    return `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}
