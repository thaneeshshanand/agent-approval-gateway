import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { buildOpsServer } from './server';

// stdout carries the MCP protocol; executed actions are logged to stderr.
const server = buildOpsServer(line => process.stderr.write(`[ops-server] EXECUTED ${line}\n`));
serveStdio(() => server);
