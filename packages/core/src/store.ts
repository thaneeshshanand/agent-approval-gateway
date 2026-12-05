import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import Database from 'better-sqlite3';
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import type { ApprovalStatus, DecidedBy, Tier } from './types';

/** One row per attempted action. Retries of a pending action do not add rows. */
export const actions = sqliteTable(
    'actions',
    {
        id: text('id').primaryKey(),
        createdAt: integer('created_at').notNull(),
        /** `enforce`: the gateway's answer was binding. `observe`: logged only (Claude Code hook). */
        mode: text('mode').$type<'enforce' | 'observe'>().notNull(),
        source: text('source').notNull(),
        agentId: text('agent_id').notNull(),
        sessionId: text('session_id'),
        server: text('server').notNull(),
        tool: text('tool').notNull(),
        /** Arguments as JSON, long strings truncated for storage. The hash covers the full arguments. */
        argsJson: text('args_json').notNull(),
        actionHash: text('action_hash').notNull(),
        toolDescription: text('tool_description'),
        context: text('context'),
        tier: text('tier').$type<Tier>().notNull(),
        decidedBy: text('decided_by').$type<DecidedBy>().notNull(),
        ruleId: text('rule_id'),
        reason: text('reason').notNull(),
        notify: integer('notify', { mode: 'boolean' }).notNull().default(false),
        irreversible: integer('irreversible', { mode: 'boolean' }).notNull().default(false),
        approvalId: text('approval_id'),
        /** Set once the adapter reports the tool actually ran. */
        executedAt: integer('executed_at'),
        executionFailed: integer('execution_failed', { mode: 'boolean' }),
        // --- Claude Code observe-mode fields ---
        externalId: text('external_id'),
        permissionMode: text('permission_mode'),
        /** Claude Code showed its own permission prompt for this action. */
        prompted: integer('prompted', { mode: 'boolean' }).notNull().default(false),
        /** Inferred human decision at Claude Code's prompt. */
        humanOutcome: text('human_outcome').$type<'approved' | 'rejected'>(),
        /** Claude Code's auto mode classifier denied the action. */
        autoDenied: integer('auto_denied', { mode: 'boolean' }).notNull().default(false)
    },
    table => [
        index('actions_created_at').on(table.createdAt),
        index('actions_hash').on(table.actionHash),
        index('actions_external').on(table.externalId),
        index('actions_session').on(table.sessionId)
    ]
);

export const approvals = sqliteTable(
    'approvals',
    {
        id: text('id').primaryKey(),
        actionId: text('action_id').notNull(),
        /** The approval is bound to this exact action; changed arguments never match. */
        actionHash: text('action_hash').notNull(),
        status: text('status').$type<ApprovalStatus>().notNull(),
        requestedAt: integer('requested_at').notNull(),
        expiresAt: integer('expires_at').notNull(),
        decidedAt: integer('decided_at'),
        decidedBy: text('decided_by'),
        comment: text('comment'),
        consumedAt: integer('consumed_at'),
        /** How many times the agent asked for this action while it was pending or rejected. */
        attempts: integer('attempts').notNull().default(1),
        /** Approved by the classifier in live mode, not by a person. Never counts as a human label. */
        automated: integer('automated', { mode: 'boolean' }).notNull().default(false)
    },
    table => [index('approvals_hash').on(table.actionHash), index('approvals_status').on(table.status)]
);

/** What the classifier did with a prediction in live mode. Null in shadow mode. */
export type Disposition = 'approved' | 'spot_check' | 'not_eligible' | 'rate_limited';

/** Classifier output per action. In shadow mode it is recorded and never acted on. */
export const predictions = sqliteTable(
    'predictions',
    {
        id: text('id').primaryKey(),
        actionId: text('action_id').notNull(),
        createdAt: integer('created_at').notNull(),
        model: text('model').notNull(),
        verdict: text('verdict').$type<'allow' | 'escalate' | 'unavailable' | 'error'>().notNull(),
        risk: text('risk').$type<'low' | 'medium' | 'high'>(),
        reversible: integer('reversible', { mode: 'boolean' }),
        reason: text('reason'),
        latencyMs: integer('latency_ms'),
        inputTokens: integer('input_tokens'),
        outputTokens: integer('output_tokens'),
        disposition: text('disposition').$type<Disposition>()
    },
    table => [index('predictions_action').on(table.actionId)]
);

export const schema = { actions, approvals, predictions };
export type ActionRow = typeof actions.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;
export type PredictionRow = typeof predictions.$inferSelect;

export interface Store {
    db: BetterSQLite3Database<typeof schema>;
    sqlite: Database.Database;
    close(): void;
}

const DDL = `
CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    mode TEXT NOT NULL,
    source TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    session_id TEXT,
    server TEXT NOT NULL,
    tool TEXT NOT NULL,
    args_json TEXT NOT NULL,
    action_hash TEXT NOT NULL,
    tool_description TEXT,
    context TEXT,
    tier TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    rule_id TEXT,
    reason TEXT NOT NULL,
    notify INTEGER NOT NULL DEFAULT 0,
    irreversible INTEGER NOT NULL DEFAULT 0,
    approval_id TEXT,
    executed_at INTEGER,
    execution_failed INTEGER,
    external_id TEXT,
    permission_mode TEXT,
    prompted INTEGER NOT NULL DEFAULT 0,
    human_outcome TEXT,
    auto_denied INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS actions_created_at ON actions (created_at);
CREATE INDEX IF NOT EXISTS actions_hash ON actions (action_hash);
CREATE INDEX IF NOT EXISTS actions_external ON actions (external_id);
CREATE INDEX IF NOT EXISTS actions_session ON actions (session_id);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    action_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    comment TEXT,
    consumed_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 1,
    automated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS approvals_hash ON approvals (action_hash);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status);

CREATE TABLE IF NOT EXISTS predictions (
    id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    model TEXT NOT NULL,
    verdict TEXT NOT NULL,
    risk TEXT,
    reversible INTEGER,
    reason TEXT,
    latency_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    disposition TEXT
);
CREATE INDEX IF NOT EXISTS predictions_action ON predictions (action_id);

CREATE TABLE IF NOT EXISTS suggestion_dismissals (
    key TEXT PRIMARY KEY,
    dismissed_at INTEGER NOT NULL
);

-- Superseded by user_messages, which keeps every message. Left in place so a gateway still running the
-- earlier code keeps working until it is restarted; its rows are copied across when the database is opened.
CREATE TABLE IF NOT EXISTS session_prompts (
    session_id TEXT PRIMARY KEY,
    prompt TEXT NOT NULL,
    at INTEGER NOT NULL
);

-- Everything the user typed in each Claude Code session, so an observed action can be read beside
-- what was asked before it and what was said after it.
CREATE TABLE IF NOT EXISTS user_messages (
    session_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    prompt TEXT NOT NULL,
    PRIMARY KEY (session_id, at)
);
INSERT OR IGNORE INTO user_messages (session_id, at, prompt) SELECT session_id, at, prompt FROM session_prompts;

-- A person's after-the-fact answer about an observed action: fine to run unasked, would have wanted to see it, or not sure.
CREATE TABLE IF NOT EXISTS action_reviews (
    action_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL
);

-- A model standing in for the person: its after-the-fact answer about an observed action, with hindsight.
-- Kept apart from action_reviews so a person's own answers are never mixed with a model's.
CREATE TABLE IF NOT EXISTS model_reviews (
    action_id TEXT NOT NULL,
    model TEXT NOT NULL,
    wording_hash TEXT NOT NULL,
    label TEXT NOT NULL,
    objected INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (action_id, model, wording_hash)
);

-- What a model said about a reviewed action. Kept apart from predictions: these never take part in any decision.
CREATE TABLE IF NOT EXISTS review_judgements (
    action_id TEXT NOT NULL,
    model TEXT NOT NULL,
    variant TEXT NOT NULL,
    policy_hash TEXT NOT NULL,
    verdict TEXT NOT NULL,
    risk TEXT,
    reversible INTEGER,
    reason TEXT,
    latency_ms INTEGER,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (action_id, model, variant, policy_hash)
);
`;

/** Open (and create if needed) the gateway database. Pass `:memory:` for tests. */
export function openStore(path: string): Store {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const sqlite = new Database(path);
    if (path !== ':memory:') sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('busy_timeout = 5000');
    sqlite.exec(DDL);
    addMissingColumns(sqlite);
    return { db: drizzle(sqlite, { schema }), sqlite, close: () => sqlite.close() };
}

/** Columns added after the first release. A database created earlier gets them on open. */
const ADDED_COLUMNS: Array<{ table: string; column: string; definition: string }> = [
    { table: 'approvals', column: 'automated', definition: 'INTEGER NOT NULL DEFAULT 0' },
    { table: 'predictions', column: 'disposition', definition: 'TEXT' }
];

function addMissingColumns(sqlite: Database.Database): void {
    for (const { table, column, definition } of ADDED_COLUMNS) {
        const existing = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!existing.some(row => row.name === column)) {
            sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
    }
}
