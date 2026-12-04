# Handoff: Agent Approval and Decision Platform ("auto mode for any agent")

Date of handoff: 2026-12-03
Origin: a research and product-thinking conversation in the Claude app (project "Agentic AI Ideas").
Status: idea stage. Nothing has been built. No code, repo, name, or tech stack has been chosen.

## How to use this file

This file carries the full context of the conversation so work can continue in Claude Code. Read sections 1 to 3 for the decision so far, section 4 for the proposed design, and sections 5 to 7 for the evidence behind it. Section 8 lists what is still undecided and should be asked of the user before building.

User preference stated in the conversation: keep responses concise.

---

## 1. The problem the user wants to solve

- The user's view: human-in-the-loop is the most blocking factor in agentic workflows. Too many approvals or interventions make workflows very difficult.
- The industry name for this is "approval fatigue": people stop reading what they approve, so the approvals stop providing safety while still costing time.
- Supporting data point: Anthropic reported that Claude Code users accepted 93% of manual permission prompts.

## 2. What the user wants to build (their words, lightly tidied)

A platform that:

1. Acts as a dashboard of the agentic workflows in an organization.
2. Has a mechanism for developers or users to handle approvals.
3. Shows metrics and charts of the agentic workflows.
4. Can connect to different APIs to pull these metrics.

Special feature: the user likes how Claude Code's auto mode uses model-based classifiers to make approval decisions. The platform could offer this "as a service".

Earlier in the conversation the user described the dashboard they had in mind: a high-level overview of pending approvals, notifications, and charts and graphs of the types of approvals, notifications, and autonomous actions.

## 3. Recommendation given (the user has not yet confirmed it)

**Build the decision layer, and treat the dashboard as its front end.** Pitch: "auto mode for any agent". It is a gateway that every agent action passes through, which decides allow, ask a human, or deny, and logs the result.

Reasoning:

- A dashboard alone is weak. It is a feature the big suites already ship, and metrics pulled from other tools' APIs will be inconsistent.
- Approvals force the product into the action path anyway. An action cannot be paused if the platform only hears about it afterwards. Once the platform sits in the path, the charts come for free from its own decision log.
- The classifier is the product, not a side feature. Anthropic and OpenAI offer automatic approval review only for their own coding agents. No vendor found in this research offers it for custom business agents across vendors.

Consequence for the user's requirement 4 (pulling metrics from other APIs): recommended as a later phase, not part of the first version.

The last assistant message ended by offering to put the plan on a Whiteboard. The user did not answer that; they asked for this handoff file instead.

## 4. Proposed design

### 4.1 Decision flow (three stages, in order)

1. **Rules first.** Deterministic allow and deny policies are the final authority. (AWS guidance recommends deterministic logic as the authoritative signal, with LLM classification only as an optional input that a deterministic layer re-checks.)
2. **Classifier second.** It judges only the actions that the rules leave as "ask".
3. **Human last.** Whatever the classifier will not clear goes to an inbox and to Slack. The approval is bound to the exact action parameters, so an approval cannot be reused for a changed action.

Three outcome tiers used throughout: **allow** (autonomous), **ask** (needs approval), **deny**. A fourth "notify" tier (proceeds, but a human is told) appears in AWS guidance and matches the user's wish to chart notifications; decide whether to include it (see section 8).

### 4.2 Differentiators

- **Shadow mode.** The classifier first only predicts what the human will decide and takes no action. The customer sees the agreement rate per action type and switches on automation for that type when agreement is high enough. This is the trust-building mechanism.
- **Learning from approvals.** Every human decision is a labeled example. The platform suggests rules, for example "you approved this 50 times, auto-allow it?" This is the path to graduated autonomy and directly reduces approval volume.
- **Rubber-stamp detection.** Flag approvers who decide almost instantly or approve nearly everything.

### 4.3 First version (MVP) scope

- A gateway for MCP tool calls, plus a small SDK for the main agent frameworks.
- An approval inbox, with Slack as a second channel. Timeouts default to deny (fail closed).
- Four charts: actions by tier, automation rate, time to decide, approval rate.
- The classifier running in shadow mode.
- Deferred: API connectors that pull metrics from other platforms.

### 4.4 Integration surfaces considered

These were part of the reasoning but only the first two were named in the reply to the user:

- MCP gateway or proxy (many agents call tools through MCP, so it is a natural insertion point).
- SDK hooks for frameworks with pause-and-resume primitives: LangGraph `interrupt`, OpenAI Agents SDK approvals, CrewAI human feedback, Google ADK tool confirmation, Pydantic AI deferred tools, Mastra suspend and resume, Agno tool confirmation, Cloudflare Agents.
- Claude Code hooks (for example pre-tool-use hooks) for coding agents.
- OpenTelemetry ingestion for read-only metrics (a later, observability-only path).

### 4.5 Target customer (suggested, not confirmed)

Teams building custom business agents (finance, support, CRM writes, operations) on MCP and open frameworks. Reasons: coding agents already have vendor-native auto modes, and the SRE niche has Mezmo.

### 4.6 Risks

- **Classifier misses.** Anthropic's own classifier is reported to have about a 0.4% false positive rate on real traffic and about a 17% false negative rate on real overeager actions. The platform should never let the classifier clear irreversible actions, and should be explicit about liability when an auto-approved action goes wrong.
- **Data sensitivity.** The platform sees customers' tool calls and arguments. A self-hosted option will matter early.
- **Latency and cost.** Every classified action adds a model call.
- **Competition.** Mezmo is in closed beta with a similar design. Model vendors may extend their auto modes beyond coding.
- **Approval integrity.** Research describes attacks on the approval step itself ("Loopjacking"; "Lies in the Loop"). Mitigation: approvals bound to exact parameters, re-checked at execution time. Approvals can also go stale if conditions change while a workflow is paused.
- **Rejection handling.** If a human says no after the agent has taken other steps that assumed approval, a recovery path is needed.
- **Regulation.** Some human oversight is mandatory. The EU AI Act (Article 14) requires high-risk systems to support effective human oversight, including override and stop. This is also a possible feature area (compliance reporting).

### 4.7 Validation step suggested before building

Confirm with about ten teams running custom agents that approval volume is a pain they would pay to remove.

---

## 5. Background: types of tools AI agents use

The conversation began here. Categories given:

- Information retrieval: web search, page fetching, retrieval over documents (RAG).
- Code execution: sandboxes and shells.
- File and data tools: reading, writing, editing files; querying databases and spreadsheets.
- API and app integrations: connectors to email, calendars, Slack, CRMs, GitHub, often through MCP.
- Browser and computer use.
- Memory.
- Planning and orchestration: task lists, scheduling, sub-agents.
- Human-in-the-loop: clarifying questions and approvals before sensitive actions.
- Generation tools: images, charts, audio, documents.

## 6. Research: how the market reduces approval bottlenecks

Five approaches were found.

### 6.1 Risk-tiered approvals (the dominant pattern)

- AWS Well-Architected Agentic AI Lens: routing every action to human review produces rubber-stamp approvals. Baseline: read-only operations proceed autonomously, low-risk writes need one reviewer, higher-risk operations need more.
- AWS three tiers: autonomous (low risk, reversible), notify (medium risk, proceeds with operator awareness), approve (high risk or irreversible).
- Box: fully autonomous actions, monitored actions, and high-risk actions that require human approval.
- Microsoft: argued to NIST/CAISI that only higher-impact or uncertain actions should be escalated; cites AI Approvals in Copilot Studio.
- OpenAI Operator: user confirmations before consequential actions; "watch mode" on sensitive sites; refusal of some high-risk tasks.
- Amazon Bedrock Agents: user confirmation, and "return of control" where the human edits parameters or adds context.

### 6.2 AI classifiers as the approver

- **Claude Code auto mode** (Anthropic, launched 2026-03-24): delegates approvals to model-based classifiers, described as a middle ground between manual review and no guardrails. The classifier blocks actions it judges irreversible, destructive, or aimed outside the user's environment. It reads the user's messages and the commands Claude runs, not their output. On entering auto mode, permission rules known to grant arbitrary code execution are dropped (blanket shell access, wildcarded script interpreters, and similar). Per the docs, from Claude Code v2.1.283 auto mode is the built-in starting permission mode for interactive terminal and VS Code sessions. A third-party write-up describes a two-stage LLM classifier.
- **OpenAI Codex automatic approval review**: low and medium risk actions proceed when policy allows; critical-risk actions are denied; high-risk actions need sufficient user authorization and no matching deny rule. The reviewer checks for data exfiltration, credential probing, persistent security weakening, and destructive actions.
- Confidence-based routing: a runtime risk classifier on the action surface that looks at action type and arguments, catching routine actions attempted with unusual inputs.

### 6.3 Policy engines (deterministic rules)

- Amazon Bedrock AgentCore Policy: tiers encoded as Cedar policies, enforced at the gateway before the agent can act.
- Microsoft Agent Governance Toolkit: YAML policy rules with outcomes such as deny, approval required, sandbox mode, default allow; includes an "Action-Bound Approval Protocol".
- OpenAI Agents SDK: guardrails (automatic checks on input, output, tools) plus human review that pauses a run.
- Common design statement: the model can propose an action but cannot grant itself permission.

### 6.4 Sandboxing (remove the need to ask)

- If the agent runs in an isolated environment, nothing it can reach is dangerous, so prompts become unnecessary.
- Microsoft engineering: the safer platform is not the one with the most approval gates; controls should be moved outside the agent's reach. Four enforcement layers, starting with sandboxing.
- Gravitee positions an AI gateway where every tool invocation is a governed transaction.

### 6.5 Better approval mechanics for what remains

- Pause-and-resume primitives so an agent waits without losing state (LangGraph `interrupt` with checkpointers and `Command(resume=...)`, and the equivalents listed in 4.4).
- Tactics: approve by action class instead of every invocation, auto-approve safe repeated actions, batch related actions, use thresholds, sample low-risk work (for example approve 100% of high-risk and 5 to 20% of low-risk).
- Approval from where people already are: Slack, Teams, Outlook, email, mobile push.
- One article claims caps and allow-lists alone remove 80 to 90% of approval volume for typical workflows (unverified vendor blog figure).

### 6.6 Metrics that guides recommend for a governance dashboard

- Actions by tier (autonomous vs escalated).
- Approval latency (time to decision) and approval rate. A rejection rate near zero suggests the gates are theatre; near 100% suggests the agent is not ready for that tier.
- Override rate, per approver and per tool.
- Intervention rate (share of transactions needing human approval). No industry-standard formula exists yet.
- Automation rate, or percentage of actions auto-approved.
- Permission usage (which granted capabilities are actually used).
- Near-instant approvals and approval rates near 100% per reviewer as fatigue signals.
- A synchronous approval gate adds delay from about 30 seconds to several hours depending on reviewer availability.

## 7. Research: existing products (competitive landscape)

Evidence quality: mostly vendor documentation and marketing pages, not hands-on testing. Only a subset of the market was checked.

### 7.1 Closest to the user's concept

- **Mezmo (AI agent governance).** Closed beta, no public pricing. Dashboard shows a pending-approvals count with oldest waiting time, automation rate, enforcement outcomes over time split by allowed / requires approval / denied, escalated requests and reviewer decisions, mean time to decide, top used and most blocked tools, and agent coverage (governed, deactivated, ungoverned). Allow / approval / deny tiers. Approval requests post to Slack (up to 10 channels per policy) and can be decided there. Claims to work with any agent (lists Claude, Codex, Cursor, Pi) and tools such as Kubernetes, databases, CI, and MCP servers. Aimed at teams running SRE agent workflows. No classifier-as-approver was noted on its page.

### 7.2 Approval inboxes (strong on pending items and notifications, light on analytics)

- **gotoHuman.** Agent Inbox for reviews assigned to a person or team; notifications; customizable approval UI; webhooks; MCP server (`npx @gotohuman/mcp-server`).
- **Arahi.** Single inbox across agents and workspaces; approve from Slack, email, mobile push, or dashboard.
- **Govyn.** Dashboard approval queue with Pending and History tabs; each item shows agent, request summary, triggering policy, elapsed time; agents poll a status endpoint.
- **LangChain Agent Inbox.** Open-source UI for human-in-the-loop with LangGraph agents (github.com/langchain-ai/agent-inbox).
- **UiPath Action Center.** Agents escalate to humans through Action apps; notifications and audit. September 2026: adding human-in-the-loop tasks with a coding agent became generally available. Analytics live in the separate UiPath Insights product (Maestro dashboards, customizable).
- **Naive (managed agents).** Each tool resolves to allow, ask, or deny; pending calls surface by webhook, CLI inbox, or dashboard.
- **Orako.** "Ask a human" for coding agents over MCP, answers collected in Slack, Discord, or dashboard.
- **n8n, Dify, Activepieces.** Workflow builders with approval steps.
- **HumanLayer.** Formerly a well-known human-in-the-loop approvals API. Reported (by a competitor's comparison page) to have pivoted in 2026 to an AI coding IDE, with the approvals API no longer offered. Treat as reported, not confirmed.

### 7.3 Enterprise control towers (strong on charts and fleet oversight, not on per-action approvals)

- **ServiceNow AI Control Tower.** Started as a governance dashboard (launched May 2025), expanded in May 2026 into a "command center" across discover, observe, govern, secure, measure. Reports ROI metrics such as hours saved. Integrates with Microsoft Foundry, Copilot Studio, and Agent 365.
- **Microsoft Agent 365.** Control plane for agents across vendors (announced November 2025). Overview page in the Microsoft 365 admin center has a "Pending Requests" card listing the three oldest items, but these are requests to publish agents to the tenant, not approvals of individual agent actions. Separate Agent Dashboard for adoption reporting.
- **Salesforce Agentforce Observability** (formerly Command Center). Analytics for error rates, escalation frequency, latency; real-time alerts. Tracks handoffs to humans; it is not an approval queue.
- **Box.** Three-tier action model enforced in the platform.

### 7.4 Smaller or unverified

- **chimera-compliance.** Open-source policy guard with ALLOW / BLOCK / ASK_HUMAN outcomes, a compliance dashboard, decision trends and heatmaps, and an EU AI Act score. Found only through its author's blog post; maturity unverified.
- **GaaS (gaas.to).** Conversational governance: escalation review and metrics inside a chat instead of a dashboard.
- **Waxell, Gravitee.** Governance and gateway vendors with content on approval workflows.

### 7.5 Conclusion on the gap (after a correction)

- First pass concluded that no product covered the full picture. The second pass corrected this: Mezmo comes close, and the big suites cover more than first credited.
- Remaining gap: a generally available, vendor-neutral product that does this across any agent and any business function, **and** offers a classifier as the approver. Mezmo is beta and SRE-leaning, enterprise suites are tied to their own ecosystems, inbox tools lack analytics.

---

## 8. Open questions to settle before building

1. Does the user accept the "decision layer first, dashboard as front end" recommendation, or do they want the dashboard-and-connectors product first?
2. Target customer and first use case (custom business agents was suggested).
3. Product name.
4. Tech stack, hosting, and whether self-hosting is in the first version.
5. Which integrations come first (MCP gateway, which framework SDKs, Claude Code hooks).
6. Which model powers the classifier, and how its prompts or policies are configured per customer.
7. Whether to include a "notify" tier alongside allow, ask, and deny.
8. Whether customer validation (about ten interviews) happens before or alongside a prototype.
9. Business model and pricing.
10. Whether a doc or Whiteboard version of the plan is wanted (both were offered, neither was made).

## 9. Suggested first tasks in Claude Code

These are suggestions only; confirm with the user first.

1. Ask the user the open questions in section 8 that block design (1, 2, 4, 5).
2. Write a short design doc: decision API (request, decision, audit record), policy format, approval object bound to action parameters, and the decision log schema that feeds the four charts.
3. Prototype the MCP gateway with allow / ask / deny rules and a fail-closed timeout.
4. Add a minimal approval inbox and a Slack approval message.
5. Add the classifier in shadow mode and record agreement with human decisions.
6. Build the four charts from the decision log.

---

## 10. Sources

Claude Code auto mode and permissions
- https://www.anthropic.com/research/claude-code-auto-mode
- https://anthropic.com/engineering/claude-code-auto-mode
- https://www.anthropic.com/news/claude-code-auto-mode
- https://code.claude.com/docs/en/auto-mode
- https://code.claude.com/docs/en/auto-mode-config
- https://code.claude.com/docs/en/permission-modes
- https://simonwillison.net/2026/mar/24/auto-mode-for-claude-code/
- https://codepointer.substack.com/p/claude-code-permission-system-for

Other vendor approval and guardrail docs
- https://learn.chatgpt.com/docs/agent-approvals-security (Codex automatic approval review)
- https://developers.openai.com/api/docs/guides/agents/guardrails-approvals
- https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentsec04-bp02.html
- https://docs.aws.amazon.com/wellarchitected/latest/agentic-ai-lens/agentrel02-bp05.html
- https://commandline.microsoft.com/?p=402 (Microsoft engineering on moving controls outside the agent)
- https://venturebeat.com/ai/identity-and-permissions-arent-enough-to-govern-ai-agent-behavior/ (Box, sponsored)
- https://developers.cloudflare.com/agents/concepts/agentic-patterns/human-in-the-loop/
- https://www.marktechpost.com/2026/05/31/an-implementation-of-the-microsoft-agent-governance-toolkit-for-safe-ai-agent-tool-use-with-policies-approvals-audit-logs-and-risk-controls/
- https://cdn.openai.com/pdf/6546a5a6-170a-41e8-bf2f-979ff3484db1/agent-security-enterprise.pdf

Products
- https://www.mezmo.com/platform/governance
- https://www.gotohuman.com/
- https://arahi.ai/human-approval
- https://govynai.com/features/approval-workflows/
- https://github.com/langchain-ai/agent-inbox
- https://www.uipath.com/product/action-center
- https://www.uipath.com/blog/automation/what-an-approval-object-looks-like
- https://docs.uipath.com/maestro/automation-cloud/latest/user-guide/monitoring-dashboard
- https://usenaive.ai/blogs/how-to-add-human-approval-to-an-ai-agent
- https://orako.io/compare/humanlayer-alternative (source of the HumanLayer pivot report)
- https://learn.microsoft.com/microsoft-365/admin/manage/agent-365-overview
- https://learn.microsoft.com/microsoft-agent-365/admin/agent-requests
- https://siliconangle.com/2025/11/18/microsoft-introduces-agent-365-control-center-pack-new-ai-agents-enterprise-users/
- https://www.bankinfosecurity.com/servicenows-new-platform-also-governs-everyone-elses-ai-a-31631
- https://theregister.com/2026/05/05/servicenow_clears_agents_for_landing/
- https://www.techtarget.com/it-infrastructure/news/366623676/ServiceNow-expands-AI-governance-emphasizes-ROI
- https://www.salesforce.com/th/blog/command-center/ (Agentforce Observability)
- https://medium.com/@akarlaraytu/ai-agents-need-governance-not-prompts-i-built-ai-governance-layer-caf52c4d4bff (chimera-compliance)
- https://gaas.to/dashboard.html

Guides and research on approval fatigue and metrics
- https://nhimg.org/human-in-the-loop-for-ai-agents-guide
- https://waxell.ai/blog/ai-agent-approval-workflows
- https://promptessor.com/blog/human-in-the-loop-ai-agents
- https://neuraltrust.ai/blog/human-in-the-loop-ai-agents (secondary source for the 0.4% and 17% classifier figures)
- https://agentsbooks.com/blog/ai-agent-governance-checklist
- https://www.stackai.com/insights/human-in-the-loop-ai-agents-how-to-design-approval-workflows-for-safe-and-scalable-automation
- https://sirishacherala.substack.com/p/human-in-the-loop
- https://intuitionlabs.ai/articles/long-running-ai-agents-reliability
- https://arxiv.org/pdf/2608.14611 (2026 Singapore Consensus; vendor oversight tiers)
- https://arxiv.org/pdf/2609.21081 (Loopjacking: attacks on approval steps)
- https://arxiv.org/pdf/2608.23642 (AI Agents Push Humans Out of the Loop)
