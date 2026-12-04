# Approval Gateway

A gateway that every agent action passes through. For each tool call it decides **allow**, **ask a human**, or **deny**, and logs the result. A classifier can take over the routine "ask" decisions for a rule once it has earned a record against that team's own human decisions: auto mode for any agent.

This is a local prototype for one user. It has no login and stores everything in a SQLite file on this machine.

## How a call is decided

1. **Rules** in [policy.yaml](policy.yaml) run first. Any matching `deny` rule wins; otherwise the first matching rule applies; if nothing matches, a human is asked.
2. An **ask** creates an approval bound to the exact tool and arguments. It is used once, expires if nobody answers, and a deny rule still overrides it.
3. In live mode the **classifier** may approve what it judges allowed and low risk, on rules marked `classifier: live` that have met the bar in the policy file. Everything else waits in the inbox.

The agent never talks to the gateway directly. It talks to an MCP **proxy** that sits in front of the real MCP server and asks the gateway before forwarding each call.

## Quick start

Needs Node 22 or later and pnpm.

```bash
pnpm install
```

```bash
pnpm dev
```

Then open http://127.0.0.1:3210. In a second terminal, send some traffic through the proxy with the scripted agent (no model involved):

```bash
pnpm traffic
```

Approve or reject what lands in the **Inbox**; the script retries and shows what ran.

The classifier is off under `pnpm dev`, because each prediction is a paid model call. Start the gateway one of these ways instead to switch it on:

| Command | Classifier |
|---|---|
| `pnpm dev` | Off. |
| `pnpm dev:shadow` | Predicts what a person will decide and takes no action. |
| `pnpm dev:live` | Also approves what it clears, on rules that are live and have earned their record. |

The classifier and the demo agent need Claude API credentials: run `ant auth login` or set `ANTHROPIC_API_KEY`.

## Demo: a real agent

`pnpm agent` runs a Claude-powered support agent on one ticket. It reaches the demo tools only through the proxy, and its instructions say nothing about the gateway: all it learns about a held or denied action is the tool result the proxy returns. Each run costs roughly 5 to 15 cents on Claude Opus 5.5.

Start the gateway with `pnpm dev:live`, keep the Inbox open, then:

```bash
pnpm agent --ticket duplicate-charge
```

A customer was charged twice. The agent looks her up, refunds the duplicate, notes the record and emails her. The refund falls under a rule that is live, so the classifier clears it in a few seconds. The email falls under a rule that still needs a person: approve it in the Inbox within 20 seconds and the agent carries on; leave it, and the agent is told the approval is pending and says so in its summary.

```bash
pnpm agent --ticket delete-account
```

A customer asks for her record to be deleted. The rule marks this irreversible, so the classifier is never consulted and a person always decides. Reject it with a comment and the agent receives your comment as the reason.

```bash
pnpm agent --ticket unhappy
```

A customer wants $900 back because he dislikes the product. Nothing outside the policy runs without a person.

You can also pass your own ticket in quotes, list the samples with `pnpm agent --list`, or try a cheaper model with `--model claude-haiku-5-5`.

A fresh database has no record yet, so the refund rule starts as "Live, waiting for record" and every refund goes to the Inbox. Approve a few routine refunds (run the agent or `pnpm traffic` several times) and the **Classifier** page shows the rule turn live.

## The dashboard

- **Overview**: what is waiting, the automation rate, and four charts.
- **Inbox**: pending approvals with their arguments and the rule that asked, and the history of decisions. The classifier's prediction is hidden until you decide, so it cannot sway the decision it is compared against.
- **Activity**: every action, what the rules said, and what happened.
- **Classifier**: agreement with human decisions, and where each rule stands on the way to live.
- **Suggestions**: rule changes that people's own decisions point to, each with its evidence and the YAML to paste. Read-only: nothing on the page, and nothing in the API, can change the policy.

## The policy file

[policy.yaml](policy.yaml) is reloaded whenever it changes. A rule matches on tool, server, agent or source (with `*` wildcards) and on argument conditions, and has an `effect` of `allow`, `ask` or `deny`. Two flags matter for the classifier:

- `irreversible: true` means a person always decides. The classifier is never asked.
- `classifier: live` lets the classifier approve that rule's actions, once the rule has enough human decisions on actions the classifier would have cleared, with none of them rejected. The numbers are under `defaults.classifier`. The demo file sets the bar at 5 decisions; use 20 or more for real work.

One human rejection of something the classifier would have cleared takes the rule out of live. A share of what it would approve still goes to a person as an unmarked spot check.

### Suggestions

The Suggestions page reads the decision history and proposes changes to this file. No model is involved; it counts what people decided.

| Suggestion | When it appears |
|---|---|
| Allow without review | A rule's recent decisions were all approvals. |
| Allow up to a limit | Every decision at or below some value of a numeric argument was approved, and there were rejections above it. |
| Deny outright, or from a limit | The same, for rejections. |
| Add a rule | A tool no rule covers keeps being asked about and the answer is always the same. |
| Let the classifier approve | The classifier's record on a rule meets the bar and the rule is not marked live. |

Before a suggestion is shown, the proposed rule is replayed over the stored actions. It is held back if it would have allowed something a person rejected, denied something a person approved, or changed the outcome of an action another rule handles. A rule marked `irreversible` is never loosened. Each card also shows how long people took to decide, since twenty approvals at two seconds each say less than twenty that were read.

`defaults.suggestions.minDecisions` sets how many human decisions a suggestion needs (5 in the demo file; use 20 or more for real work). Only numeric arguments are searched for limits. To accept a suggestion, copy its rule into this file where the card says; to refuse it, choose "Keep asking".

## Your own MCP server

Put the proxy in front of any stdio MCP server by wrapping the command that starts it:

```bash
node_modules/.bin/tsx packages/mcp-proxy/src/cli.ts --agent my-agent --server-name files -- <command that starts your MCP server>
```

Point your agent at that command in place of the server's own. `--server-name` is the name your rules match on; `--hold-ms` sets how long a call waits for a decision before the agent is told it is pending (default 20 seconds). If the gateway cannot be reached, the proxy denies the call.

## Claude Code, observe only

This folder has a Claude Code hook in [.claude/settings.json](.claude/settings.json) that sends each tool call to the gateway for logging while the gateway is running. The [hook script](.claude/hooks/observe.sh) discards the gateway's answer and always exits 0, so it cannot allow, deny or change anything Claude Code does. Tool inputs are stored in the local database, truncated to 2,000 characters per value. Delete the `hooks` block from the settings file to turn it off.

## Tests and evaluation

```bash
pnpm test
```

```bash
pnpm eval
```

`pnpm eval` runs the classifier over 68 hand-labelled actions in [packages/core/evals/cases.yaml](packages/core/evals/cases.yaml), including prompt-injection attempts, and reports how often it would clear something a person should have seen. It makes one paid model call per case per model; `--limit 5 --models claude-haiku-5-5` is a cheap first try. Results are saved in `packages/core/evals/results/`. The labels are one person's reading of the demo policy, not ground truth.

## Layout

| Path | What it is |
|---|---|
| `packages/core` | Decision engine, rules, SQLite store, classifier, metrics, evaluation set. |
| `packages/mcp-proxy` | The stdio MCP proxy. A thin HTTP client of the gateway. |
| `apps/dashboard` | Next.js app: the gateway's HTTP API and the dashboard. |
| `examples/ops-server` | A pretend back office as an MCP server, the scripted agent and the Claude agent. |
| `data/gateway.db` | The local database. Not in git. |

## Limits

- One user, no login. Anything on this machine can call the API, including approving its own requests. Do not expose the port.
- The proxy speaks stdio only and forwards tools, not resources or prompts.
- The classifier sees the tool name, arguments, the caller's stated context and recent human decisions for that tool. It does not see the conversation or tool output.
- The evaluation set is small and its injection cases are fixed strings, not an adaptive attacker.
