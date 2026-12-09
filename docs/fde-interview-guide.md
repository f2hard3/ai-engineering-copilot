# FDE & AI Engineer Interview Guide — AI Engineering Copilot

This guide provides structured talking points, engineering rationale, production verification data (commit `c06a9d0`), and 15 interview Q&As for presenting **AI Engineering Copilot**.

---

## 1. 30-Second Pitch

> "I built **AI Engineering Copilot**, a production-deployed AI triage system that automates bug investigation while keeping humans in control of external actions. Given a bug report, it retrieves internal knowledge from ChromaDB (RAG), runs parallel GitHub MCP searches and source file reads, and produces a source-grounded root cause analysis, a runnable `fastify.inject()` regression test, and a validated Jira proposal—running over HTTPS on a single ARM64 `t4g.micro` EC2 instance with DynamoDB persistence and strict cost/timeout controls."

---

## 2. 2-Minute Overview

- **Problem**: Engineers waste significant triage time correlating bug reports, issue history, PRs, and source files before writing a reproducible test and Jira ticket. Conversely, naive AI agents either hallucinate unverified fixes, burn unbounded tokens in sequential tool loops, or execute external writes without guardrails.
- **Solution**:
  1. **Grounded Evidence Gathering**: Combines **ChromaDB RAG** (`search_knowledge_base`) with **GitHub MCP** (`search_github_code`, `search_github_issues`, `search_github_pull_requests`, `get_github_file`).
  2. **Controlled Tool Orchestration**: Uses OpenAI Responses API (`gpt-4.1-mini`) with `parallel_tool_calls: true`, synchronous `MAX_SEARCH_CALLS = 3` + deduplication, `Promise.allSettled`, `MAX_FOLLOW_UP_TURNS = 4`, and `AbortSignal` timeout propagation.
  3. **Safe Execution Boundary**: Separates a rate-limited **Public Demo** (`POST /demo/investigate`, local structural validation, Jira/Slack disabled) from an authenticated **Approval Workflow** (`POST /bugs/investigate` + DynamoDB `copilot-approvals` + `canCreateJiraTicket` blocking `unsupported` claims).
- **Production Proof (`c06a9d0`)**: Deployed on AWS (`ap-southeast-2`, `t4g.micro` ARM64, Docker Compose, Nginx HTTPS). In a verified single E2E production run, `POST /demo/investigate` returned HTTP `200` in `31.19s` (Investigation `24.32s`), retrieved `3` RAG chunks and `4` GitHub evidences including `lib/handle-request.js`, and generated a `fastify.inject()` regression test at an estimated OpenAI cost of `~$0.010`.

---

## 3. 5-Minute Technical Deep Dive

1. **API & Security Boundary (`src/app/create-server.ts`, `src/routes/demo.ts`)**:
   - Fail-closed production startup if `API_ACCESS_TOKEN` or `TRUSTED_PROXY_IPS` (when `TRUST_PROXY=true`) is missing.
   - Demo route applies burst rate limiting, atomic DynamoDB daily per-IP (`5`) and global (`25`) quotas (`TransactWriteCommand`), concurrency limit (`2`), and a `45s` `AbortController`.
2. **Parallel MCP Orchestration (`src/services/bug-investigation.ts`, `src/mcp/client.ts`)**:
   - Initially, `parallel_tool_calls: false` forced 6 sequential OpenAI round-trips (`33.10s`) and caused `504` timeouts on the `45s` demo budget.
   - Switching to `parallel_tool_calls: true` + `Promise.allSettled` + synchronous pre-dispatch budget/dedupe checks cut round-trips while keeping partial tool failures isolated per `call_id`.
3. **Source-Grounded Quality & `fastify.inject()` Output**:
   - Follow-up instructions allow `get_github_file` (excluded from `MAX_SEARCH_CALLS = 3`) when snippets are insufficient, enforce separating verified facts from hypotheses, and require a direct `fastify.inject()` code block when a regression test is requested.
4. **Proposal Optimization & Validation Split (`src/services/bug-workflow.ts`, `src/services/jira-ticket.ts`)**:
   - Removed pretty-printed raw `searchEvidence`/`ragEvidence` duplication from `proposeJiraTicket` input, keeping `summary` + lightweight metadata.
   - Public Demo uses deterministic `validateJiraTicketLocally` (`needs_review` / `unsupported`) to save ~16.7s and avoid claiming semantic verification without LLM fact-checking; Approval path retains full LLM `validateJiraTicket`.
5. **Low-Cost ARM64 Production Ops (`docker-compose.yml`, `nginx/`)**:
   - Single `t4g.micro` (1 GiB RAM + 2 GiB swap), container memory caps (`48MB` Nginx, `320MB` Backend, `400MB` ChromaDB), internal `backend-data-net` isolation, and automated Let's Encrypt `shortlived` IP certificate renewal via `acme.sh` + `crond`.

---

## 4. Problem -> Design Decision -> Implementation -> Verification

| Stage | Problem | Design Decision | Implementation | Verification |
|---|---|---|---|---|
| **Demo Timeout** | `57.3s` sequential workflow exceeded `45s` demo timeout (`504`) & leaked background OpenAI work | Cancel downstream OpenAI calls on timeout; skip LLM validation in Demo only; parallelize MCP tools | `AbortController` (`src/lib/abort.ts`), `validationMode: "local"`, `parallel_tool_calls: true` | `66` unit tests pass; single prod E2E completed in `31.19s` (`200 OK`) |
| **Concurrency Drift** | Decrementing `activeInvestigations` on `504` while background promise kept running | Hold slot until underlying workflow promise settles; catch post-timeout rejections | `workflowPromise.then(...).finally(() => { activeInvestigations -= 1; })` | Verified in `demo-server.test.ts` (`503` while settling, `0` `unhandledRejection`) |
| **Missing Source Grounding** | Model stopped after docs-only code search without reading implementation files | Allow `get_github_file` outside `MAX_SEARCH_CALLS = 3` and guide conditional file inspection | Updated initial & follow-up instructions in `bug-investigation.ts` | Prod E2E fetched `lib/handle-request.js` and cited `FST_ERR_*` codes |
| **External Side-Effect Risk** | Public visitors must not create Jira tickets, post to Slack, or exhaust OpenAI quota | Disable Jira/Slack in Demo, separate `/approvals/*` behind Bearer auth, enforce DynamoDB quotas | `DynamoDemoUsageStore` (`TransactWriteCommand`), `canCreateJiraTicket` | `/demo/config` confirms `false`/`false`; `/approvals/__healthcheck__` returns `401` |

---

## 5. Why MCP + RAG Together?

- **ChromaDB RAG** surfaces curated internal/historical context (`fastify_issues_basic`, e.g., `#3266`, `#7038`) quickly (`~1.3–2.6s`) before any GitHub search runs.
- **GitHub MCP** provides live repository state (current source files via `get_github_file`, recent PRs, open issues) that static vector indexes do not have.
- Combining both via a clean MCP stdio boundary keeps the investigation service decoupled from transport details and lets the model cross-check historical symptoms against live code.

---

## 6. Why Parallel Tool Execution?

- With `parallel_tool_calls: false`, requesting 3 searches + 2 file reads required 6 sequential OpenAI API round-trips (`33.10s` in early production logs).
- With `parallel_tool_calls: true` and `Promise.allSettled`, independent searches run in Turn 1, partial failures do not discard sibling results, and `call_id` mapping stays deterministic.
- Synchronous reservation of `MAX_SEARCH_CALLS = 3` and `seenToolCalls` deduplication *before* `Promise.allSettled` prevents race conditions from over-spending the search budget.

---

## 7. Cost & Latency Management

- **Model Choice**: `gpt-4.1-mini` (`$0.40`/1M input, `$1.60`/1M output) with explicit `max_output_tokens` (`1200` investigation, `800` proposal).
- **Token Reduction**: Passing compact `summary` + evidence metadata (excluding raw `searchEvidence.result` and `ragEvidence.content`) to `proposeJiraTicket`, plus fewer follow-up turns reducing cumulative `previous_response_id` input tokens.
- **Hard Guardrails**: `MAX_SEARCH_CALLS = 3`, `MAX_FOLLOW_UP_TURNS = 4`, `45s` `AbortController`, concurrency limit (`2`), and DynamoDB daily caps (`5`/IP, `25`/global).

---

## 8. Why Approval-Based Execution Control?

- AI triage output can still contain unverified hypotheses.
- `POST /bugs/investigate` stores a `pending` `ApprovalRecord` in `copilot-approvals`, `approveApproval()` enforces `canCreateJiraTicket(validation)` (blocking any `unsupported` claim), and Jira creation (`claimJiraCreation`) must succeed before Slack notification (`claimSlackNotification`)—preventing duplicate tickets or unreviewed external side effects.

---

## 9. Low-Cost AWS Production Experience

- Hosted on a single ARM64 `t4g.micro` (`ap-southeast-2`) with a `2 GiB` swapfile and strict Docker memory limits (`48MB` Nginx + `320MB` Backend + `400MB` ChromaDB).
- Built `linux/arm64` images locally, pushed to ECR (`ai-engineering-copilot:c06a9d0`), backed up previous images (`prev-13f027b`) before `docker compose up -d --no-deps backend` (preserving ChromaDB data and Nginx uptime).
- Configured Let's Encrypt `shortlived` IP TLS via `acme.sh` + `crond` without needing a custom domain or ALB.

---

## 10. Verified Production E2E Result (`c06a9d0`)

> Note: Latency, token counts, and evidence counts below are **measured** from a single verified production run of `POST /demo/investigate`. OpenAI API cost is **estimated** from those observed tokens. A single run demonstrates functional behavior and one observed latency data point, not a universal SLA.

- **Environment**: Production commit `c06a9d0`, EC2 `t4g.micro` (`arm64`), `ap-southeast-2`, HTTPS (`13.210.214.8`)
- **Measured Result**:
  - HTTP `200 OK`, total E2E time `31.19s` (server `30,370ms`), Investigation `24.32s`
  - OpenAI Investigation calls: `3` (`15,658` input / `1,031` output tokens)
  - RAG Evidence: `3` chunks (`fastify-3266-chunk-1`, `fastify-7038-chunk-1`, `fastify-3266-chunk-2`)
  - GitHub Evidence: `4` items (`search_github_code`, `search_github_issues`, `search_github_pull_requests`, `get_github_file("lib/handle-request.js")`)
  - Regression Test: Runnable `fastify.inject()` code block generated
  - Stability: `0` Jira/Slack external calls, `RestartCount=0`, `OOMKilled=false`, Backend RAM `75.27MiB / 320MiB`
- **Estimated Cost**: `~$0.010` for the full demo run (Investigation + Proposal, calculated from `gpt-4.1-mini` pricing).

---

## 11. Technical Trade-offs & Limitations

- **MCP Cancellation Boundary**: `@modelcontextprotocol/sdk` `callTool` does not accept an `AbortSignal`. On a `45s` timeout, OpenAI calls abort immediately, while an in-flight MCP HTTP call finishes in the background before the concurrency slot releases.
- **Demo Local Validation Boundary**: `validateJiraTicketLocally` checks `JiraTicketSchema` structure and marks `needs_review` without semantic fact-checking; it must remain isolated from `/bugs/investigate` approvals.
- **Single-Node Downtime**: Replacing `backend` via `docker compose up -d --no-deps backend` causes a brief (~several seconds) proxy interruption (`11.3s` recreate cycle).
- **LLM Non-Determinism**: Tool selection (`get_github_file` vs summarizing early) and latency vary across OpenAI runs.

---

## 12. 15 Interview Questions & Sample Answers

1. **Q: Why did you choose MCP instead of calling GitHub functions directly inside the service?**
   - **A**: MCP (`src/mcp/server.ts`) decouples tool schemas, env allowlisting (`API_ACCESS_TOKEN` is excluded from MCP child env), and transport (`stdio`) from business logic, making tools reusable across agents and testable in isolation.
2. **Q: How did you handle partial failures when running tool calls in parallel?**
   - **A**: I used `Promise.allSettled` instead of `Promise.all`, logged each rejection, and mapped every settled or rejected item back to its exact `call_id` with `{ success: false, error }` so sibling tool results are preserved.
3. **Q: How do you prevent race conditions on `MAX_SEARCH_CALLS = 3` during parallel execution?**
   - **A**: Before launching `Promise.allSettled`, a synchronous planning loop checks unsupported tools, normalized deduplication keys (`buildToolDedupeKey`), and `searchCalls >= MAX_SEARCH_CALLS`, reserving budget synchronously.
4. **Q: What happens if the model keeps requesting tools indefinitely?**
   - **A**: `MAX_FOLLOW_UP_TURNS = 4` stops tool execution once reached, returns `"Follow-up turn limit reached."` for pending `call_id`s, and makes one `tool_choice: "none"` summary call—throwing an error if `output_text` is empty so incomplete runs never masquerade as success.
5. **Q: How did you fix the `504` timeout concurrency leak in Demo mode?**
   - **A**: I passed an `AbortController.signal` to `runBugWorkflow` and OpenAI SDK calls, attached a `.then`/`.catch` handler to prevent `unhandledRejection`, and moved `activeInvestigations -= 1` to the workflow promise's `.finally()` so slots stay held until background work settles.
6. **Q: Why does Demo mode use local validation instead of LLM validation?**
   - **A**: In production, LLM validation took ~16.7s on top of Investigation (`32.8s`), pushing total time past the 45s demo timeout. Since Demo never creates Jira tickets, deterministic `validateJiraTicketLocally` saves ~16.7s while transparently flagging `needs_review`.
7. **Q: Isn't `canCreateJiraTicket()` returning `true` for `needs_review` risky if Demo output reached Approval?**
   - **A**: Yes—that's why `validationMode: "local"` is strictly opt-in from `src/routes/demo.ts` only. `createBugApproval()` calls `runBugWorkflow()` with default `validationMode: "llm"`, keeping the Approval gate untouched.
8. **Q: How do you prevent visitors from spoofing `X-Forwarded-For` to bypass the Demo IP limit?**
   - **A**: `src/lib/client-ip.ts` ignores forwarded headers unless `TRUST_PROXY=true` AND `remoteAddress` matches `TRUSTED_PROXY_IPS` (`172.28.0.10` for Nginx), and `create-server.ts` fails closed at startup in production if `TRUSTED_PROXY_IPS` is missing.
9. **Q: How did you make DynamoDB rate limiting atomic under concurrent requests?**
   - **A**: `DynamoDemoUsageStore` uses a single `TransactWriteCommand` updating both the per-IP hashed key and the `GLOBAL#<YYYY-MM-DD>` key with conditional limits and optional `ClientRequestToken` for idempotency.
10. **Q: How do you avoid exposing raw user IPs in DynamoDB?**
    - **A**: `DemoUsageStore` hashes client IPs with `USAGE_IP_HASH_SALT` before writing partition keys.
11. **Q: How did you run Backend, ChromaDB, and Nginx reliably on a 1 GiB `t4g.micro`?**
    - **A**: Built `linux/arm64` multi-stage images locally (not on EC2), set `NODE_OPTIONS=--max-old-space-size=128`, configured container `mem_limit`s (`48m`/`320m`/`400m`), and added a `2 GiB` swapfile.
12. **Q: How did you enable HTTPS on an IP-only EC2 instance without a domain name?**
    - **A**: Used Let's Encrypt `shortlived` IP certificate profile via `acme.sh` HTTP-01 (`acme-webroot`), verified SAN `IP Address:<EC2_IP>` in `nginx/05-select-tls-mode.sh`, and registered `--reloadcmd` with `crond` for automatic renewal.
13. **Q: How do you roll back a bad Backend deployment without touching ChromaDB?**
    - **A**: Before pulling a new image, we tag the running image as `ai-engineering-copilot:prev-<sha>` on EC2 and deploy only `backend` using `docker compose up -d --no-deps backend`, leaving `chromadb` and `reverse-proxy` untouched.
14. **Q: What happens if Jira creation succeeds in `/approvals/:id/execute` but Slack fails?**
    - **A**: `approval-service.ts` tracks `jiraStatus` and `slackStatus` independently (`claimJiraCreation` -> `completeJiraCreation`, then `claimSlackNotification`), so retrying Slack never creates a duplicate Jira ticket.
15. **Q: What would you improve next if given more time?**
    - **A**: Add `onclose` recovery to the singleton MCP client in `src/mcp/client.ts`, truncate oversized PR/file bodies in `toolOutputs` to further trim follow-up input tokens, and add CloudWatch log shipping or zero-downtime blue/green backend switching.
