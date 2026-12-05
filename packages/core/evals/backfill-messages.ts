/**
 * Copies the messages a person typed in a Claude Code session from its transcript file into
 * the gateway's database, for sessions the hook observed before it began recording messages.
 *
 *   pnpm review:backfill <transcript.jsonl>             store the messages and fill in recorded actions
 *   pnpm review:backfill <transcript.jsonl> --dry-run   count what would be stored; write nothing
 *
 * Only lines the transcript marks as typed by a person are read: not tool output, not text the
 * system inserted, not summaries. Each message is truncated to 2,000 characters, as hook-recorded
 * ones are. An observed action that has no message stored gets the latest one sent before it.
 * Nothing is sent anywhere by this script.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { truncateForStorage, USER_MESSAGE_PREFIX } from '../src/engine';
import { findWorkspaceRoot } from '../src/runtime';
import { openStore } from '../src/store';

export interface TypedMessage {
    sessionId: string;
    at: number;
    prompt: string;
}

/** The messages a person typed, from the lines of a Claude Code transcript. Anything else is skipped. */
export function typedMessages(lines: string[]): TypedMessage[] {
    const found: TypedMessage[] = [];
    for (const line of lines) {
        let entry: Record<string, unknown>;
        try {
            entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }
        const origin = entry.origin as { kind?: unknown } | null | undefined;
        const content = (entry.message as { content?: unknown } | undefined)?.content;
        if (entry.type !== 'user' || origin?.kind !== 'human' || entry.isSidechain === true) continue;
        if (typeof content !== 'string' || content.trim() === '' || typeof entry.sessionId !== 'string') continue;
        const at = typeof entry.sentAtMs === 'number' ? entry.sentAtMs : Date.parse(String(entry.timestamp));
        if (!Number.isFinite(at)) continue;
        found.push({ sessionId: entry.sessionId, at, prompt: truncateForStorage(content.trim()) as string });
    }
    return found;
}

if (import.meta.filename === process.argv[1]) {
    const path = process.argv.slice(2).find(argument => !argument.startsWith('--'));
    if (!path) throw new Error('Give the path of a Claude Code transcript (.jsonl).');
    const dryRun = process.argv.includes('--dry-run');
    const messages = typedMessages(readFileSync(path, 'utf8').split('\n'));
    const sessions = [...new Set(messages.map(message => message.sessionId))];
    console.log(`${messages.length} typed messages in ${sessions.length} session(s).`);

    const store = openStore(process.env.GATEWAY_DB ?? join(findWorkspaceRoot(), 'data', 'gateway.db'));
    const latestBefore = `(SELECT m.prompt FROM user_messages m WHERE m.session_id = actions.session_id AND m.at <= actions.created_at ORDER BY m.at DESC LIMIT 1)`;
    if (dryRun) {
        const known = store.sqlite.prepare(`SELECT COUNT(*) AS count FROM user_messages WHERE session_id = ? AND at = ?`);
        const fresh = messages.filter(message => (known.get(message.sessionId, message.at) as { count: number }).count === 0).length;
        const missing = sessions.reduce(
            (sum, session) =>
                sum +
                (store.sqlite.prepare(`SELECT COUNT(*) AS count FROM actions WHERE mode = 'observe' AND context IS NULL AND session_id = ?`).get(session) as { count: number }).count,
            0
        );
        console.log(`Dry run: ${fresh} messages are not stored yet; ${missing} recorded actions in these sessions have no message. Nothing written.`);
    } else {
        const insert = store.sqlite.prepare(`INSERT OR IGNORE INTO user_messages (session_id, at, prompt) VALUES (?, ?, ?)`);
        const added = messages.reduce((sum, message) => sum + insert.run(message.sessionId, message.at, message.prompt).changes, 0);
        const fill = store.sqlite.prepare(
            `UPDATE actions SET context = ? || ${latestBefore}
             WHERE mode = 'observe' AND context IS NULL AND session_id = ? AND ${latestBefore} IS NOT NULL`
        );
        const filled = sessions.reduce((sum, session) => sum + fill.run(USER_MESSAGE_PREFIX, session).changes, 0);
        console.log(`Stored ${added} new messages and filled in the message on ${filled} recorded actions.`);
    }
    store.close();
}
