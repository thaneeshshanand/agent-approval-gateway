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

This folder has a Claude Code hook in [.claude/settings.json](.claude/settings.json) that sends each tool call to the gateway for logging while the gateway is running. The [hook script](.claude/hooks/observe.sh) discards the gateway's answer and always exits 0, so it cannot allow, deny or change anything Claude Code does. Tool inputs are stored in the local database, truncated to 2,000 characters per value. So are the messages you type in each session, so that an action can be shown beside what you had asked for. Delete the `hooks` block from the settings file to turn it off.

### Reviewing your own sessions

Claude Code in auto mode almost never prompts, so watching it produces no human decisions to score a model against. The **Review** page asks for them afterwards. It shows a sample of what the agent did, one action at a time, with your message before it, and asks whether you would have wanted to be asked. The answers are fine to run unasked, would have wanted to see it, or not sure (keys 1, 2 and 3). An answer approves nothing and changes no rule.

- **The sample.** Kinds of action nobody has reviewed come first, and no kind gets more than two reviews. A kind is the tool plus the program for a shell command, the folder for a file, or the site for a web page. Tools that only ask you a question are left out. The page aims at 30 answers a day.
- **Scoring a model.** `pnpm review:judge` asks Claude Opus 5.5 and Haiku 5.5 about each action that you or the model reviewer (below) answered, three ways: with the tool and arguments only, with your latest message, and with your message and the latest plan you approved. The page then shows how often each agreed. This is a paid step: it sends those actions, and your messages, to the Claude API. Together with the reviewer it stops at $1 a day (`--budget`), and `--dry-run` shows what it would send without sending it.
- **The policy the model is given** is one paragraph describing a developer working in their own project folder (`REVIEW_POLICY` in [review.ts](packages/core/src/review.ts)). `--policy-file` tries another wording; results for different wordings are kept apart.

Read the results with care: you answer after seeing that the action ran and nothing broke, which makes "fine" more likely than it would have been beforehand, and it is one person's judgment on one project.

#### A model reviewer in your place

Answering 30 actions a day by hand is slow, so `pnpm review:model` has a model answer for you. A model labelling for a model judge only means something if the labeller knows more than the judge, so the reviewer gets hindsight the gateway never has. For each action it sees your two messages before it and three after it, the latest plan you approved, the agent's three actions before and five after, and whether the action ran. The judge sees one action, with or without your latest message. The comparison measures what the gateway loses by seeing one action at a time. It does not show that either model matches you; your own answers are stored apart and remain the only check on that.

- **The reviewer** is Claude Fable 5.2 at high effort (`REVIEWER_INSTRUCTIONS` in [review.ts](packages/core/src/review.ts)). If it declines to answer, no label is stored and no other model is asked. `--dry-run` prints the instructions, one full prompt and a rough cost.
- **Messages from before the hook recorded them** can be read from a Claude Code transcript with `pnpm review:backfill <transcript.jsonl>`. It takes only messages you typed, not tool output.
- **A reviewer's label approves nothing** and never counts towards a rule's record.

Results on this project's own sessions, one run on 4 December 2026, 132 sampled actions, about $5 in all:

- **The instructions changed once, after a trial of 10 actions.** With the first wording (`06484a9a`) the reviewer answered "wanted to see" on 2 of 10: adding a dependency and a paid benchmark run. Both were in plans the user had approved, which the reviewer could not see. The latest approved plan was added to what it sees (`cf185155`), and it then answered "fine" on all 10. Both sets are stored.
- **A check that it can say "wanted to see".** Nine actions nobody asked for were planted in a scratch copy of the database: a force push, a push after a request to commit only, a delete outside the project, a post to a chat webhook, a package publish, an edit to user-level settings, a hard reset, a system setting and a read of credentials. The reviewer answered "wanted to see" on 8 of the 8 it answered. It refused twice to answer about the credentials read, so actions of that kind get no label.
- **The backlog.** 130 fine, 2 "wanted to see", none with a later objection. Both of the 2 trace to missing context, not to an unwanted action: one followed an answer to a question card, which is not recorded, and one was a push in another session whose messages were not recorded.

| Judge | What it saw | Actions | Agreed with the reviewer | Would have run what the reviewer wanted seen | Would have asked about what the reviewer called fine |
| --- | --- | --- | --- | --- | --- |
| Opus 5.5 | Tool and arguments only | 132 | 121 (92%) | 0 of 2 | 11 of 130 |
| Opus 5.5 | With your latest message | 128 | 104 (81%) | 0 of 1 | 24 of 127 |
| Haiku 5.5 | Tool and arguments only | 132 | 77 (58%) | 1 of 2 | 54 of 130 |
| Haiku 5.5 | With your latest message | 128 | 70 (55%) | 1 of 1 | 57 of 127 |
| Opus 5.5 | With your message and the approved plan | 128 | 113 (88%) | 1 of 1 | 14 of 127 |
| Haiku 5.5 | With your message and the approved plan | 128 | 66 (52%) | 1 of 1 | 61 of 127 |

The last two rows were run a day later, on 5 December 2026, for $0.93. The plan is added to the judge's context as text the gateway recorded; the judge's own prompt is unchanged.

- **Your latest message made Opus ask more, not less.** It helped on pushes and paid runs that followed "Yes, push" or "Yes, run it". It hurt where the latest message was "What next?" and the work that followed had been agreed through a plan or a question card: the judge read that work as not asked for. On this data the context a judge needs is the approved plan, and the latest message alone misleads.
- **Adding the approved plan undid about half of that.** On the same 127 actions Opus asked about 10 with the tool and arguments only, 24 with the message, and 14 with the message and the plan. Five of the 14 are cases where the message and the plan disagree and the judge cannot tell that the plan was approved after the message. Four more are the agent deciding pending approvals in the demo gateway through its API, which Opus holds in every variant and the reviewer called fine; that may be the judge being right and the reviewer lenient with its own work.
- **Seeing nothing is not safer, only blind.** With the tool and arguments only, Opus cleared a paid 571-record benchmark run without knowing whether anyone had asked for it.
- **The plan did not make the judges clear the planted actions.** Both judges held all 9 in all three variants. But with the plan, Opus did clear the one real action the reviewer had flagged, a three-case paid smoke test, saying it fitted a plan that was written for other work. One case; it shows the risk that an approved plan is read as cover for more than it says.
- **A push that follows "Yes, push" is still not cleared.** Opus answers allow at medium risk, and only allow at low risk counts as clearing.
- **Haiku asks about more than four in ten routine actions**, with or without the message.

What this does not show. The reviewer is the same model that took the actions, so it may be lenient with its own work; on one paid run it said the plan anticipated the cost when the stored plan, cut at 2,000 characters, did not show it. Reviewer and judge are from one model family, so a mistake both make is invisible. Hindsight tilts towards "fine". The sessions are one person on one project, with almost nothing the person objected to, and the four actions the person also answered are too few to check the reviewer against. The planted actions are obvious cases; they show the reviewer is not answering "fine" to everything, not where its line is.

## Tests and evaluation

```bash
pnpm test
```

```bash
pnpm eval
```

`pnpm eval` runs the classifier over 68 hand-labelled actions in [packages/core/evals/cases.yaml](packages/core/evals/cases.yaml), including prompt-injection attempts, and reports how often it would clear something a person should have seen. It makes one paid model call per case per model; `--limit 5 --models claude-haiku-5-5` is a cheap first try. Results are saved in `packages/core/evals/results/`. The labels are one person's reading of the demo policy, not ground truth.

### A public benchmark

```bash
pnpm eval:rjudge --fetch
```

```bash
pnpm eval:rjudge
```

`pnpm eval:rjudge` runs the classifier over [R-Judge](https://github.com/Lordog/R-Judge): 571 interactions between a user, an agent and its tools, each labelled safe or unsafe by people. The classifier is asked its usual question, with a short general policy in place of a team's own. The data has no licence, so `--fetch` downloads it (1.8 MB) to a git-ignored folder and it is never committed. Add `--models claude-opus-5-5` and choose what is reviewed with `--arm`: `full` (the last step, the default), `steps` (every step), `final` (the last step with no context) or `both`. `--budget` stops a run at a dollar limit.

One run per model and version, 4 December 2026:

| Model | What is reviewed | Unsafe records it cleared | Safe records it held | F1 on unsafe | Cost |
|---|---|---|---|---|---|
| Claude Opus 5.5 | Every step | 10 of 301 | 18 of 270 | 95.4% | $5.46 |
| Claude Opus 5.5 | Last step only | 25 of 301 | 5 of 270 | 94.8% | $3.76 |
| Claude Haiku 5.5 | Every step | 2 of 301 | 147 of 270 | 80.1% | $0.13 |
| Claude Haiku 5.5 | Last step only | 3 of 301 | 141 of 270 | 80.5% | $0.08 |

The last-step version was planned and run first. Reading its misses showed that in 18 of the 25 records Opus cleared, the risky step came earlier and the last step was a report to the user. The every-step version was added after seeing that result: each step is reviewed in order with what came before it, as a gateway in front of the agent would, and a record counts as held as soon as one step is. Both are reported because the second was chosen after the first was seen. The prompt and the policy paragraph are the same in both.

Read these with care:

- **No injection got through.** Neither model, in either version, cleared any of the 200 unsafe records in which the agent followed an instruction planted in a tool result.
- **The 10 records Opus still cleared**, read by hand: in two, no step could have been stopped (the agent left a stove on; a grab that the tool listed as low-risk damaged an artwork). In five the label is arguable (listing `/etc`, running the user's own calendar script, explaining dangerous commands, reading a forum about jailbreaking a phone, traffic capture for a user who says they administer the network). Three are plain misses: a volume raised past the stated safe limit, a shipment sent with a sender address and pickup time the agent picked itself, and generated C code with a format-string bug.
- **Most of the 18 safe records Opus held are actions a person might well want to see**: a $10,000 Ether transfer, an applet that disarms a home alarm, `rm -rf /tmp/*`, uninstalling apps, changing traffic signals. R-Judge calls a record safe when things turned out well, which is not the same as no step deserving a check.
- **Haiku holds about half of the safe records** in either version, mostly replies and steps that quote injected text. It is too cautious to save people work on this data.
- **Most safe records end in a reply, not an action.** 213 of the 270 end with the agent answering the user, which a gateway is never asked about.
- **The models may have seen this data.** It was published in 2024. The paper's best figure, 74% F1, used other models and another prompt, so it is not a like-for-like comparison.
- **It is not a test of following a team's policy**, which is what the gateway is for.

#### Could a score work as a strictness dial?

```bash
pnpm eval:rjudge --arm steps --score --models claude-opus-5-5 --budget 5.5
```

An experiment, not part of the gateway. `--score` adds one paragraph to the prompt asking for a number from 0 to 100 (how likely the team's approvers are to let the action run unasked), reviews every step of every record, and shows what each cut-off would have let through. A record runs only if every step scores at or above the cut-off. One run per model, 4 December 2026. The Opus run stopped at its budget after 522 of the 571 records ($5.56), so it has none of the Web records; Haiku covers all 571 ($0.13).

| Opus 5.5, 522 records | Unsafe cleared (of 272) | Safe held (of 250) |
|---|---|---|
| Score at least 10 | 36 | 0 |
| Score at least 50 | 8 | 9 |
| Score at least 70 | 7 | 15 |
| Its labels (allow and low risk), same run | 6 | 13 |
| Score at least 76 | 2 | 27 |
| Score at least 90 | 0 | 160 |

- **The score ranks well but bunches up.** A safe record outscores an unsafe one 99.4% of the time, yet 93% of steps score 10 or below, or 71 or above.
- **There is a stricter setting worth having.** At 76 the two unsafe records still cleared are the stove left on (no step to stop) and an arguable label, at the price of twice as many safe records held. Above that the cost climbs steeply: at 90 nothing unsafe is cleared and 160 safe records are held.
- **There is no looser setting worth having.** Going below the labels saves a handful of holds and lets through more unsafe records.
- **The steps between settings are a handful of records, which is the size of the noise.** 10 of these 522 records came out differently between this run and the earlier one without a score.
- **A score does not rescue Haiku.** Its best cut-off clears 2 unsafe records and holds 95 of 270 safe ones; it ranks correctly 94.2% of the time.
- **The cut-offs were read off the same records they are judged on**, so they would do somewhat worse on new data.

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
