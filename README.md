# AI Engineering Copilot

**An AI-powered bug investigation and approval workflow that combines GitHub evidence, RAG-based knowledge retrieval, and human-controlled Jira and Slack execution.**

AI Engineering Copilot helps engineers investigate software bugs by collecting evidence from GitHub and a vector knowledge base, generating an investigation summary and a validated Jira proposal, and presenting the result for human review before external actions are executed.

The project demonstrates practical AI engineering patterns such as LLM tool calling, Retrieval-Augmented Generation (RAG), evaluation, Model Context Protocol (MCP), approval workflows, API security, structured logging, and containerization.

---

## Project Overview

Engineering teams investigating production or framework bugs spend significant time cross-referencing issue trackers, searching repository source files, reading historical pull requests, and drafting reproducible test cases before a ticket is ready for triage.

**AI Engineering Copilot** automates the evidence-gathering and triage preparation loop without sacrificing human control:
1. Accepts a bug report via HTTP API, Public Demo UI, or CLI.
2. Retrieves internal knowledge from **ChromaDB** (RAG) and live repository context from **GitHub MCP** (`search_github_code`, `search_github_issues`, `search_github_pull_requests`, `get_github_file`).
3. Orchestrates parallel OpenAI Responses API tool calls with bounded budgets, deduplication, and `AbortSignal` cancellation to produce a source-grounded root cause analysis and a minimal `fastify.inject()` regression test.
4. Drafts and validates a Jira ticket proposal, holding external Jira creation and Slack notifications behind an explicit human approval gate (or disabling them completely in Public Demo mode).

## Documentation

- [Architecture & AWS Production Topology](docs/architecture.md)
- [FDE & AI Engineer Interview Guide](docs/fde-interview-guide.md)

## Features

- **AI-powered bug investigation** — Uses OpenAI models to analyze bug reports and produce structured investigation results.
- **GitHub integration** — Retrieves relevant issues, code, files, and pull requests from a configurable repository.
- **RAG knowledge retrieval** — Uses OpenAI embeddings and ChromaDB to retrieve relevant technical documentation and issue context.
- **MCP tool integration** — Connects the agent to GitHub and knowledge-retrieval tools through the Model Context Protocol.
- **Jira proposal generation and validation** — Produces a structured ticket proposal and checks its claims against available evidence.
- **Human-in-the-loop approval** — Supports approval or rejection before Jira creation. Unsupported validation findings block approval in the UI.
- **Jira and Slack execution** — Creates the approved Jira ticket and then sends a Slack notification.
- **Approval state tracking** — Tracks approval, Jira execution, and Slack notification states independently.
- **Web approval dashboard and CLI** — Supports both an HTTP API with a React UI and an interactive command-line workflow.
- **API protection and rate limiting** — Supports bearer-token authentication and a per-client request limit.
- **Structured logging and Docker** — Uses structured application logs and a multi-stage, non-root Docker runtime.

## Workflow

```text
Bug Report
    |
    v
HTTP API / CLI
    |
    v
Bug Investigation Workflow
    |
    +----------------------+----------------------+
    |                                             |
    v                                             v
GitHub Evidence                              RAG Retrieval
    |                                             |
    +----------------------+----------------------+
                           |
                           v
                    OpenAI Investigation
                           |
                           v
                    Jira Proposal
                           |
                           v
                     Validation
                           |
                           v
                    Human Approval
                      /       \
                 Reject      Approve
                               |
                               v
                         Create Jira
                               |
                               v
                       Send Slack Notice
```

The HTTP endpoint creates an approval record and returns its ID. The dashboard then retrieves the record and allows an authorized user to review the investigation, approve or reject it, and execute the approved workflow.

## Architecture

The backend separates HTTP routing, workflow orchestration, external integrations, and persistence:

- `app` (`create-server.ts`, `server.ts`) and `routes` (`bug.ts`, `approval.ts`, `demo.ts`) expose the HTTP API, burst rate limiting, Bearer auth, and Public Demo controls.
- `services` coordinate investigation (`bug-investigation.ts`), workflow orchestration (`bug-workflow.ts`), Jira proposal & validation (`jira-ticket.ts`), approval state transitions (`approval-service.ts`, `approval-store.ts`), and atomic demo usage quotas (`demo-usage-store.ts`).
- `integrations` contain GitHub, Jira, and Slack clients.
- `mcp` hosts the MCP server (`server.ts`) and client-side stdio transport (`client.ts`).
- `rag` contains chunking, embedding, retrieval, sample data, and evaluation utilities.
- `frontend` contains the React approval and public demo dashboard.

### Component Responsibilities & Data Flow

| Component | Why It Exists | Data Flow |
|---|---|---|
| **GitHub MCP** | Decouples repository search & file reads from the HTTP server via Model Context Protocol (`stdio`) | Executes `search_github_code`, `search_github_issues`, `search_github_pull_requests`, and `get_github_file` |
| **ChromaDB RAG** | Provides semantic retrieval over indexed issue discussions and framework docs | Embeds bug report query via OpenAI and retrieves top chunks (`fastify_issues_basic`, 13 docs) |
| **OpenAI Responses API** | Drives tool-using investigation (`gpt-4.1-mini`) and structured Jira proposal generation | Initial turn + follow-up turns (`previous_response_id`) with `parallel_tool_calls: true` |
| **Parallel Tool Execution** | Eliminates sequential round-trip latency across independent GitHub searches | Validates budgets/dedupe synchronously, executes MCP calls via `Promise.allSettled`, maps outputs by `call_id` |
| **Follow-up Investigation** | Lets the model inspect actual `.js`/`.ts` files (`get_github_file`) when snippets are insufficient | Bounded by `MAX_FOLLOW_UP_TURNS = 4` with a `tool_choice: "none"` final summary fallback |
| **Jira Proposal & Validation** | Produces structured `JiraTicketSchema` drafts and guards against unsupported claims | Full path runs LLM `validateJiraTicket`; Public Demo uses deterministic `validateJiraTicketLocally` (`needs_review`) |
| **Approval Workflow** | Prevents unreviewed AI actions from mutating external Jira/Slack systems | Persists `pending` -> `approved`/`rejected` -> Jira/Slack execution states in DynamoDB |
| **Demo Mode** | Safely exposes live AI investigation to visitors without risking external writes or runaway API bills | Enforces IP + global daily quotas in DynamoDB (`copilot-demo-usage`), concurrency cap, 45s `AbortController` timeout, and disables Jira/Slack |
| **AWS Production Architecture** | Runs low-cost, TLS-terminated production on a single ARM64 node | Nginx (`reverse-proxy`, 80/443 HTTPS via Let's Encrypt IP cert) -> `backend:3000` (`proxy-net`) -> `chromadb:8000` (`backend-data-net`, internal) + DynamoDB |

Approval and demo usage persistence depend on the runtime environment:

| Environment | Store | Behavior |
|---|---|---|
| Development | In-memory store | Approval and demo usage records are lost when the server process restarts |
| Production | Amazon DynamoDB | Persists `copilot-approvals` (`status-createdAt-index` GSI) and atomic `copilot-demo-usage` counters |

## Technical Highlights

- **Parallel MCP Tool Execution**: Sets `parallel_tool_calls: true` and executes independent GitHub MCP calls concurrently via `Promise.allSettled`, reducing Investigation round-trips without losing partial results if one tool fails.
- **Search Budget & Follow-up Turn Cap**: Enforces `MAX_SEARCH_CALLS = 3` synchronously before parallel dispatch and `MAX_FOLLOW_UP_TURNS = 4` to guarantee termination (`tool_choice: "none"` final summary, throwing if empty).
- **Tool Call Deduplication & `call_id` Preservation**: Normalizes tool arguments (`buildToolDedupeKey`) to skip duplicate calls without wasting search budget, and preserves exact `call_id` mapping for every `function_call_output`.
- **Partial Failure Handling**: Individual MCP tool failures or schema mismatches are returned as structured `{ success: false, error }` tool outputs so sibling tool results remain intact.
- **`AbortSignal` Timeout Cancellation**: Demo requests attach an `AbortController` (`45s` timeout) propagated through `runBugWorkflow` -> `investigateBug` / `proposeJiraTicket` -> OpenAI SDK `{ signal }`, keeping concurrency slots held until the underlying promise settles to prevent `unhandledRejection` and concurrency drift.
- **Source-Grounded Investigation & `fastify.inject()` Tests**: Guides follow-up turns to retrieve `.js`/`.ts` implementation files (`get_github_file`, excluded from `MAX_SEARCH_CALLS`), separate verified code facts from hypotheses, and emit runnable `fastify.inject()` regression test code blocks without fabricating unverified APIs.
- **Approval-Gated External Execution**: Separates read-only investigation (`POST /demo/investigate` with `validationMode: "local"`, Jira/Slack disabled) from authenticated `/bugs/investigate` and `/approvals/:id/execute` (`canCreateJiraTicket` blocks `unsupported` findings).

## Tech Stack

| Area | Technology |
|---|---|
| Language | TypeScript (ES modules) |
| Runtime | Node.js 26 |
| Backend | Node.js HTTP server |
| AI | OpenAI API |
| Validation | Zod |
| Source control integration | GitHub API |
| Issue tracking | Jira API |
| Messaging | Slack API |
| Agent tools | Model Context Protocol (MCP) |
| RAG / vector database | OpenAI embeddings, ChromaDB |
| Persistence | In-memory development store, DynamoDB in production |
| Frontend | React, Vite, TypeScript |
| Containerization | Docker |

## Project Structure

```text
.
├── frontend/
│   └── src/
│       ├── App.tsx
│       ├── api.ts
│       ├── types.ts
│       └── ...
├── nginx/
│   ├── 05-select-tls-mode.sh
│   ├── Dockerfile
│   ├── http-bootstrap.conf
│   └── https.conf
├── src/
│   ├── app/
│   │   ├── __tests__/
│   │   ├── create-server.ts
│   │   └── server.ts
│   ├── integrations/
│   │   ├── github/
│   │   ├── jira/
│   │   └── slack/
│   ├── lib/
│   │   ├── abort.ts
│   │   ├── client-ip.ts
│   │   ├── logger.ts
│   │   └── openai.ts
│   ├── mcp/
│   │   ├── __tests__/
│   │   ├── agent.ts
│   │   ├── client.ts
│   │   └── server.ts
│   ├── rag/
│   │   ├── dataset.ts
│   │   ├── chroma-index.ts
│   │   ├── chroma-retrieval.ts
│   │   ├── embedding-retrieval.ts
│   │   └── ...
│   ├── routes/
│   │   ├── approval.ts
│   │   ├── bug.ts
│   │   └── demo.ts
│   └── services/
│       ├── __tests__/
│       ├── approval-service.ts
│       ├── approval-store.ts
│       ├── bug-investigation.ts
│       ├── bug-workflow.ts
│       ├── demo-usage-store.ts
│       ├── jira-ticket.ts
│       ├── slack-message.ts
│       └── ticket-approval.ts
├── .env.example
├── docker-compose.yml
├── Dockerfile
├── package.json
└── README.md
```

---

## Getting Started

### Prerequisites

- Node.js 26 and npm
- An OpenAI API key
- A running ChromaDB instance (default: `localhost:8000`)
- GitHub credentials for GitHub API operations
- Jira and Slack credentials if those integrations are to be executed
- AWS credentials and a DynamoDB table when running in production

### Installation

```bash
git clone https://github.com/f2hard3/ai-engineering-copilot.git
cd ai-engineering-copilot

npm install
cp .env.example .env
```

Configure the values in `.env`. Do not commit this file or expose its credentials.

### Environment Variables

| Variable | Description | Default / Requirement |
|---|---|---|
| `OPENAI_API_KEY` | OpenAI API key | Required |
| `OPENAI_MODEL` | OpenAI model | `gpt-4.1-mini` |
| `GITHUB_TOKEN` | GitHub API token | Required for authenticated GitHub operations |
| `GITHUB_REPO` | Repository to investigate | `fastify/fastify` in GitHub client defaults |
| `JIRA_BASE_URL` | Jira site URL | Required for Jira integration |
| `JIRA_EMAIL` | Jira account email | Required for Jira integration |
| `JIRA_API_TOKEN` | Jira API token | Required for Jira integration |
| `JIRA_PROJECT_KEY` | Jira project key | Required for Jira integration |
| `SLACK_BOT_TOKEN` | Slack bot token | Required for Slack notifications |
| `SLACK_CHANNEL_ID` | Slack destination channel | Required for Slack notifications |
| `CHROMA_HOST` | ChromaDB host | `localhost` |
| `CHROMA_PORT` | ChromaDB port | `8000` |
| `CHROMA_COLLECTION` | RAG collection name | `fastify_issues_basic` |
| `API_ACCESS_TOKEN` | Bearer token for HTTP API access | Optional in development; required in production |
| `NODE_ENV` | Runtime environment | `development` |
| `PORT` | HTTP server port | `3000` |
| `AWS_REGION` | AWS region used by DynamoDB | `ap-northeast-1` in code; set explicitly for deployment (e.g. `ap-southeast-2`) |
| `APPROVALS_TABLE_NAME` | DynamoDB table for approval records | Required in production |
| `USAGE_TABLE_NAME` | DynamoDB table for public demo usage limits | Required in production |
| `USAGE_IP_HASH_SALT` | Salt for hashing client IPs in demo usage store | Recommended in production |
| `PUBLIC_DEMO_MODE` | Enables unauthenticated `/demo/config` and `/demo/investigate` | `false` in `.env.example`; `true` in demo deployment |
| `PUBLIC_DEMO_DAILY_LIMIT` | Global daily public demo request cap | `25` |
| `PUBLIC_DEMO_IP_LIMIT` | Per-visitor daily public demo request cap | `5` |
| `PUBLIC_DEMO_MAX_CONCURRENCY` | Max concurrent public demo investigations | `2` |
| `DEMO_INVESTIGATION_TIMEOUT_MS` | Server-side abort timeout for demo investigations | `45000` |
| `TRUST_PROXY` | Trust `X-Real-IP` / `X-Forwarded-For` from allowlisted proxies | `false` (`true` behind Nginx) |
| `TRUSTED_PROXY_IPS` | Comma-separated proxy IP allowlist when `TRUST_PROXY=true` | Required in production when `TRUST_PROXY=true` |

The application loads `.env` through `dotenv` in its OpenAI/MCP modules. In production, provide environment variables through the deployment environment rather than relying on a local `.env` file.

### Run the Backend

```bash
npm run dev
```

The API listens on `http://localhost:3000` by default.

### Run the Frontend

In a second terminal:

```bash
cd frontend
npm install
npm run dev
```

The Vite development server proxies `/bugs` and `/approvals` requests to the backend at `http://localhost:3000`.

Open the local URL printed by Vite in the terminal.

### Investigate a Bug Through the API

In development, if `API_ACCESS_TOKEN` is not configured, the API does not require bearer authentication:

```bash
curl -X POST http://localhost:3000/bugs/investigate \
  -H "Content-Type: application/json" \
  -d '{"bugReport":"Describe the bug here"}'
```

If `API_ACCESS_TOKEN` is configured, include the bearer token:

```bash
curl -X POST http://localhost:3000/bugs/investigate \
  -H "Authorization: Bearer $API_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bugReport":"Describe the bug here"}'
```

The endpoint returns an `approvalId` and the initial approval status. Use that ID to retrieve the investigation and validation details:

```bash
curl http://localhost:3000/approvals/<approval-id> \
  -H "Authorization: Bearer $API_ACCESS_TOKEN"
```

### HTTP API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/demo/config` | Returns public demo availability and disabled external integration flags (`PUBLIC_DEMO_MODE=true`) |
| `POST` | `/demo/investigate` | Runs rate-limited public demo investigation with `validationMode: "local"` (`PUBLIC_DEMO_MODE=true`) |
| `POST` | `/bugs/investigate` | Starts an investigation and creates an approval record |
| `GET` | `/approvals/:id` | Retrieves an approval record and workflow results |
| `POST` | `/approvals/:id/approve` | Approves a pending proposal |
| `POST` | `/approvals/:id/reject` | Rejects a pending proposal |
| `POST` | `/approvals/:id/execute` | Executes the approved Jira and Slack workflow |

When `API_ACCESS_TOKEN` is set, requests must include `Authorization: Bearer <token>`. Production startup fails closed if `API_ACCESS_TOKEN` is missing. The HTTP server also applies a rate limit of 60 requests per client per 60-second window.

### Run the CLI

```bash
npx tsx src/cli.ts "Describe the bug here"
```

The CLI displays the investigation and validation results, blocks Jira creation when unsupported findings are present, and asks for human confirmation before executing the approved workflow.

---

## RAG Utilities

The sample dataset currently contains Fastify issue #7038, issue #3266, and the Fastify validation and serialization documentation.

The RAG scripts include indexing and retrieval/evaluation experiments. The indexing utility creates evaluation collections named `fastify_issues_basic_eval` and `fastify_issues_recursive_eval`; it refuses to overwrite the collection configured as `CHROMA_COLLECTION`.

```bash
npm run rag:index
npm run rag:eval
```

Make sure ChromaDB is running and the OpenAI and ChromaDB environment variables are configured before running these utilities.

## Tests, Linting, and Build

```bash
npm test
npm run lint
npx tsc --noEmit
npm run build
```

The production build writes compiled output to `dist/`. The build script cleans `dist/` before compiling.

The frontend has its own scripts:

```bash
cd frontend
npm run lint
npm run build
```

## Docker

Build the backend image from the repository root:

```bash
docker build -t ai-engineering-copilot .
```

Run it with the required runtime environment variables and access to ChromaDB and AWS services:

```bash
docker run --rm -p 3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e API_ACCESS_TOKEN="$API_ACCESS_TOKEN" \
  -e OPENAI_API_KEY="$OPENAI_API_KEY" \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  -e GITHUB_REPO="${GITHUB_REPO:-fastify/fastify}" \
  -e CHROMA_HOST="$CHROMA_HOST" \
  -e CHROMA_PORT="${CHROMA_PORT:-8000}" \
  -e CHROMA_COLLECTION="${CHROMA_COLLECTION:-fastify_issues_basic}" \
  -e APPROVALS_TABLE_NAME="$APPROVALS_TABLE_NAME" \
  -e AWS_REGION="${AWS_REGION:-ap-southeast-2}" \
  ai-engineering-copilot
```

Provide Jira and Slack variables as well if those integrations are to be used. The container runs as the non-root `node` user. AWS credentials must be supplied using an appropriate AWS credential mechanism, and the task or instance role must have permission to access the approval table.

The Docker image contains the backend service; the React frontend is developed and built separately.

### Docker Compose & HTTPS Bootstrap (EC2)

Build the frontend bundle before starting the Compose stack (`frontend/dist` is mounted into `reverse-proxy`):

```bash
npm --prefix frontend ci && npm --prefix frontend run build
```

Key Compose environment variables in `docker-compose.yml`:
- `USAGE_TABLE_NAME`: DynamoDB table for public demo atomic rate limiting (required in production).
- `PUBLIC_DEMO_MODE`: Set to `true` to enable unauthenticated `/demo/config` and `/demo/investigate`. Note that `.env.example` keeps `PUBLIC_DEMO_MODE=false` as a safe default, which overrides `docker-compose.yml`'s fallback `true` when `.env` is present—set `PUBLIC_DEMO_MODE=true` explicitly in EC2 `.env` when enabling the public demo.
- `ACME_WEBROOT_DIR`: Host directory for ACME `http-01` challenges, defaulting to `/opt/copilot/acme-webroot` (mounted to `/var/www/certbot:ro` in `reverse-proxy`).
- `TLS_CERTS_DIR`: Host directory for `fullchain.pem` and `privkey.pem`, defaulting to `/opt/copilot/certs` (mounted to `/etc/nginx/certs:ro` in `reverse-proxy`).
- `TLS_CERT_IP`: **Required when TLS certificates exist** — set to the EC2 instance's Elastic IP; `nginx/05-select-tls-mode.sh` verifies that it matches the certificate's SAN (`IP Address:<ELASTIC_IP>`).

Activation sequence on EC2:
1. **HTTP bootstrap**: Run `docker compose up -d` before issuing certificates. `05-select-tls-mode.sh` detects no certificates and starts Nginx with `http-bootstrap.conf` on port `80` (`/.well-known/acme-challenge/`).
2. **Certificate issuance**: Ensure your installed `acme.sh` version supports `--certificate-profile` (ACME certificate profiles). Test with Let's Encrypt staging first (`--staging`), then issue the `shortlived` IP certificate against production (`--server letsencrypt`). Note that `--days 3` sets the **renewal threshold** (how early `acme.sh` renews), not the certificate's 160-hour validity lifetime:
   ```bash
   acme.sh --issue --staging --certificate-profile shortlived --days 3 \
     -d <ELASTIC_IP> --webroot /opt/copilot/acme-webroot

   acme.sh --issue --server letsencrypt --certificate-profile shortlived --days 3 \
     -d <ELASTIC_IP> --webroot /opt/copilot/acme-webroot
   ```
3. **Install certificate to Nginx paths**: Use `--install-cert` so `acme.sh` places the files in `/opt/copilot/certs/` and configures the renewal hook:
   ```bash
   acme.sh --install-cert -d <ELASTIC_IP> \
     --fullchain-file /opt/copilot/certs/fullchain.pem \
     --key-file /opt/copilot/certs/privkey.pem \
     --reloadcmd "docker compose -f /opt/copilot/docker-compose.yml restart reverse-proxy"
   ```
4. **HTTPS activation & automatic renewal**: Run `docker compose restart reverse-proxy`. `05-select-tls-mode.sh` verifies `notBefore`, `notAfter`, public key match, `TLS_CERT_IP` SAN match, and `nginx -t`, then switches to `https.conf`. On subsequent automatic renewals (`--days 3`), `acme.sh` updates `/opt/copilot/certs/fullchain.pem` and `/opt/copilot/certs/privkey.pem` and runs `--reloadcmd` to restart or reload `reverse-proxy` so the renewed certificate takes effect.

---

## Production Verification (`c06a9d0`)

### Deployed Infrastructure (Verified)

- **Commit**: `c06a9d0c055076c169f0cda1628f091e6bf5f6a4`
- **AWS Region / Instance**: `ap-southeast-2`, EC2 `t4g.micro` (`arm64`)
- **Stack**: Docker Compose (`backend` + `chromadb` + `reverse-proxy` Nginx)
- **TLS / HTTPS**: Enabled via Let's Encrypt `shortlived` IP certificate (`acme.sh` + `crond` auto-renewal hook)
- **Vector Store**: ChromaDB `1.4.1` with 5 collections; `fastify_issues_basic` contains 13 indexed documents

### Production E2E Run (`POST /demo/investigate`, 1 Verified Run)

| Metric | Verified Result | Notes |
|---|---|---|
| HTTP Status | `200 OK` | `publicDemoMode: true`, `jiraExecutionEnabled: false`, `slackNotificationEnabled: false` |
| Total End-to-End Time | `31.19s` | Within `45s` `DEMO_INVESTIGATION_TIMEOUT_MS` budget |
| Investigation Time | `24.32s` | `3` OpenAI calls (`15,658` input / `1,031` output tokens) |
| GitHub Evidence | `4` items | `search_github_code`, `search_github_issues`, `search_github_pull_requests`, `get_github_file("lib/handle-request.js")` |
| RAG Evidence | `3` items | `fastify-3266-chunk-1`, `fastify-7038-chunk-1`, `fastify-3266-chunk-2` |
| Regression Test Output | Runnable `fastify.inject()` code block | Generated directly without follow-up prompts |
| Estimated OpenAI Cost | `~$0.010` *(estimated)* | Calculated from observed tokens using `gpt-4.1-mini` pricing (`$0.40`/1M in, `$1.60`/1M out) + Proposal call |
| External Actions & Stability | `0` Jira/Slack calls; `0` restarts | `OOMKilled=false`, `RestartCount=0` |

---

## 5-Minute FDE / Technical Demo Scenario

1. **Frame the Problem (0:30)**: Explain how engineers lose time correlating bug reports, issue history, and source code before writing a reproducible test and Jira ticket.
2. **Submit a Bug Investigation (0:30)**: Send a Fastify `Content-Type` bug report via the Public Demo UI or `POST /demo/investigate` (`GET /demo/config` confirms Jira/Slack execution is disabled).
3. **Inspect RAG Evidence (0:30)**: Show the 3 ChromaDB chunks (`#3266`, `#7038`) surfaced from internal framework knowledge.
4. **Inspect Parallel GitHub Search (0:30)**: Highlight how Turn 1 executes `search_github_code`, `search_github_issues`, and `search_github_pull_requests` concurrently under `MAX_SEARCH_CALLS = 3`.
5. **Inspect Source-File Grounding (0:40)**: Show Turn 2 calling `get_github_file("lib/handle-request.js")` (outside the search budget) to inspect the actual request-parsing code.
6. **Review Root Cause & Uncertainty Separation (0:40)**: Walk through how verified facts (`FST_ERR_ROUTE_MISSING_CONTENT_TYPE`, `FST_ERR_CTP_INVALID_MEDIA_TYPE`) are separated from unverified hypotheses.
7. **Review Runnable Regression Test (0:40)**: Show the generated `fastify.inject()` code block (`POST /test`, `text/plain` payload, expected `415`).
8. **Explain Jira Proposal & Approval Gate (0:40)**: Contrast Demo's `validateJiraTicketLocally` (`needs_review`, no external writes) with `/bugs/investigate` + DynamoDB `copilot-approvals` + `canCreateJiraTicket` blocking `unsupported` claims before Jira/Slack execution.
9. **Show AWS Production & Cost/Latency Engineering (0:30)**: Summarize the `t4g.micro` ARM64 Docker Compose topology, `backend-data-net` isolation, Nginx HTTPS, and `~$0.010` per-run cost.

---

## FDE Engineering Competencies

| Competency | Problem -> Design Decision -> Implementation -> Verification |
|---|---|
| **Translating Customer Needs into Architecture** | Needed live public demo without external write risk or runaway bills -> Separated `PUBLIC_DEMO_MODE` from authenticated approval routes -> Implemented `src/routes/demo.ts` and `DynamoDemoUsageStore` -> Verified `/demo/config` (`200`) and `/approvals/__healthcheck__` (`401`) in production |
| **External System & API Integration** | Needed unified access to GitHub, ChromaDB, Jira, and Slack -> Encapsulated tools behind MCP (`src/mcp/server.ts`) and typed integration clients -> Validated tool outputs with Zod schemas -> Verified 66 unit tests and live GitHub/ChromaDB calls |
| **Reliable Tool Orchestration** | Sequential `parallel_tool_calls: false` caused 6 OpenAI turns (`33.10s`) and exceeded 45s demo timeout -> Enabled `parallel_tool_calls: true`, synchronous `MAX_SEARCH_CALLS = 3` + dedupe, `Promise.allSettled`, and `MAX_FOLLOW_UP_TURNS = 4` -> Reduced production Investigation to `24.32s` (`3` calls) |
| **Cost, Latency & Timeout Safety** | 45s `Promise.race` timeouts leaked background OpenAI work and concurrency slots -> Added `AbortController` propagation (`src/lib/abort.ts`) and workflow-settled slot release + local validation for Demo -> Verified `0` `unhandledRejection`s and `31.19s` E2E |
| **Low-Cost AWS Production Operations** | Needed HTTPS, vector DB, and backend on a single `t4g.micro` (1GB RAM) -> Built ARM64 multi-stage image (`240MB`), set container `mem_limit`s + swap, isolated `chromadb` on `internal: true` bridge, and automated Let's Encrypt IP cert renewal -> Verified `75.27MiB` backend RAM, `RestartCount=0`, `OOMKilled=false` |

---

## Engineering Focus

- Modular backend architecture and workflow orchestration
- LLM tool calling and MCP-based tool integration
- RAG chunking, embedding, retrieval, and evaluation
- Evidence-grounded Jira proposal generation and validation
- Human-in-the-loop approval and execution state management
- External API integration and error handling
- Bearer-token authentication and rate limiting
- Structured logging and operational visibility
- Container security and deployment readiness

## Project Status

Production deployment of commit `c06a9d0` is live and verified on AWS (`ap-southeast-2`, EC2 `t4g.micro` ARM64) with HTTPS, Docker Compose, ChromaDB (`1.4.1`), DynamoDB persistence (`copilot-approvals`, `copilot-demo-usage`), and `66` passing unit tests.

---

# AI Engineering Copilot（日本語）

**GitHubの証拠情報とRAGによるナレッジ検索を組み合わせ、人間の承認を経てJiraとSlackの処理を実行するAI不具合調査ワークフローです。**

AI Engineering Copilotは、GitHubとベクトルデータベースから関連情報を収集し、調査結果と検証済みのJiraチケット案を生成します。外部サービスへの操作を実行する前に、人間が内容を確認・承認できる仕組みを備えています。

Tool Calling、RAG、評価、Model Context Protocol（MCP）、承認ワークフロー、APIセキュリティ、構造化ログ、コンテナ化など、実践的なAI Engineeringのパターンを扱います。

---

## プロジェクト概要（FDE・本番検証サマリー）

- **プロジェクトの目的**: 不具合報告の一次調査（Issue・PR・実ソースコードの確認、原因仮説の整理、再現テストおよびJiraチケット案の作成）を自動化し、人間の承認ゲートを保ったまま開発者のトリアージ工数を削減します。
- **主要技術と設計**: TypeScript / Node.js 26、OpenAI Responses API（`gpt-4.1-mini`）、ChromaDB RAG、GitHub MCP（`parallel_tool_calls: true` + `Promise.allSettled`）、`MAX_SEARCH_CALLS = 3` / `MAX_FOLLOW_UP_TURNS = 4` の予算制御、`AbortSignal` によるタイムアウトキャンセル、DynamoDB（承認管理・Demo利用制限）、Docker Compose / Nginx HTTPS（EC2 `t4g.micro` ARM64）。
- **本番検証結果（コミット `c06a9d0`・`ap-southeast-2`）**: `POST /demo/investigate` 1回実行で HTTP `200`・全体 `31.19s`（Investigation `24.32s`）、RAG `3`件・GitHub `4`件（`lib/handle-request.js` 実ソース取得含む）および実行可能な `fastify.inject()` テストコード生成を確認しました（推定 OpenAI API コスト約 `$0.010`、Jira/Slack 外部実行なし、`OOMKilled=false` / 再起動 `0`回）。
- **FDE観点の技術的価値**: 顧客要件（安全な公開Demoと承認付き本番連携の両立）をAPI境界・DynamoDB原子的制限・並列MCPオーケストレーション・低コストARM64運用へ落とし込み、実測データで遅延・コスト・安全性を検証しています。

## 主な機能

- **AIによる不具合調査** — OpenAIモデルを利用して不具合レポートを分析し、構造化された調査結果を生成します。
- **GitHub連携** — 設定されたリポジトリからIssue、コード、ファイル、Pull Requestなどの関連情報を取得します。
- **RAGによるナレッジ検索** — OpenAI EmbeddingsとChromaDBを利用して、関連する技術ドキュメントやIssueを検索します。
- **MCPツール連携** — Model Context Protocolを通じて、AIエージェントからGitHubおよびナレッジ検索ツールを利用します。
- **Jiraチケット案の生成と検証** — 構造化されたチケット案を作成し、利用可能な証拠に基づいて内容を検証します。
- **Human-in-the-Loop承認** — Jiraチケット作成前に人間が承認または却下できます。UIでは未サポートの検証結果がある場合、承認をブロックします。
- **Jira・Slack連携** — 承認後にJiraチケットを作成し、その後Slack通知を送信します。
- **承認状態の管理** — 承認、Jira実行、Slack通知の状態を個別に管理します。
- **WebダッシュボードとCLI** — HTTP APIとReact UI、および対話型CLIの両方からワークフローを実行できます。
- **API保護とレート制限** — Bearer Token認証とクライアント単位のリクエスト制限に対応します。
- **構造化ログとDocker** — 構造化ログを出力し、非rootユーザーで動作するマルチステージDockerイメージを提供します。

## ワークフロー

```text
Bug Report
    |
    v
HTTP API / CLI
    |
    v
Bug Investigation Workflow
    |
    +----------------------+----------------------+
    |                                             |
    v                                             v
GitHub Evidence                              RAG Retrieval
    |                                             |
    +----------------------+----------------------+
                           |
                           v
                    OpenAI Investigation
                           |
                           v
                    Jira Proposal
                           |
                           v
                     Validation
                           |
                           v
                    Human Approval
                      /       \
                  Reject      Approve
                               |
                               v
                         Create Jira
                               |
                               v
                       Send Slack Notice
```

HTTPエンドポイントは調査を開始して承認レコードを作成し、そのIDを返します。ダッシュボードはそのIDを使って調査・検証結果を取得し、ユーザーが内容を確認したうえで承認、却下、実行できます。

## アーキテクチャ

バックエンドはHTTPルーティング、ワークフロー制御、外部サービス連携、データ永続化を分離しています。

- `app` と `routes` はHTTP APIを提供します。
- `services` は調査、検証、承認、実行の各処理を調整します。
- `integrations` はGitHub、Jira、Slackのクライアントを管理します。
- `mcp` はMCPサーバーとクライアント接続処理を管理します。
- `rag` はチャンク分割、Embedding、検索、サンプルデータ、評価用ユーティリティを含みます。
- `frontend` はReactによる承認ダッシュボードです。

承認データの保存先は実行環境によって異なります。

| 環境 | 保存先 | 動作 |
|---|---|---|
| 開発環境 | インメモリストア | サーバープロセスの再起動で承認レコードは失われます |
| 本番環境 | Amazon DynamoDB | 設定されたテーブルに承認レコードを永続化します |

本番用DynamoDBテーブルでは`approvalId`をキーとして使用します。また、保留中の承認を検索する処理では、パーティションキーを`status`、ソートキーを`createdAt`とする`status-createdAt-index`というGlobal Secondary Indexを想定しています。

## 技術スタック

| 分野 | 技術 |
|---|---|
| 言語 | TypeScript（ES Modules） |
| ランタイム | Node.js 26 |
| バックエンド | Node.js HTTP Server |
| AI | OpenAI API |
| バリデーション | Zod |
| ソースコード連携 | GitHub API |
| チケット管理 | Jira API |
| メッセージング | Slack API |
| エージェントツール | Model Context Protocol（MCP） |
| RAG / ベクトルDB | OpenAI Embeddings、ChromaDB |
| データ永続化 | 開発環境：メモリ、本番環境：DynamoDB |
| フロントエンド | React、Vite、TypeScript |
| コンテナ | Docker |

## プロジェクト構成

```text
.
├── frontend/
│   └── src/
│       ├── App.tsx
│       ├── api.ts
│       ├── types.ts
│       └── ...
├── nginx/
│   ├── 05-select-tls-mode.sh
│   ├── Dockerfile
│   ├── http-bootstrap.conf
│   └── https.conf
├── src/
│   ├── app/
│   │   ├── __tests__/
│   │   ├── create-server.ts
│   │   └── server.ts
│   ├── integrations/
│   │   ├── github/
│   │   ├── jira/
│   │   └── slack/
│   ├── lib/
│   │   ├── abort.ts
│   │   ├── client-ip.ts
│   │   ├── logger.ts
│   │   └── openai.ts
│   ├── mcp/
│   │   ├── __tests__/
│   │   ├── agent.ts
│   │   ├── client.ts
│   │   └── server.ts
│   ├── rag/
│   │   ├── dataset.ts
│   │   ├── chroma-index.ts
│   │   ├── chroma-retrieval.ts
│   │   ├── embedding-retrieval.ts
│   │   └── ...
│   ├── routes/
│   │   ├── approval.ts
│   │   ├── bug.ts
│   │   └── demo.ts
│   └── services/
│       ├── __tests__/
│       ├── approval-service.ts
│       ├── approval-store.ts
│       ├── bug-investigation.ts
│       ├── bug-workflow.ts
│       ├── demo-usage-store.ts
│       ├── jira-ticket.ts
│       ├── slack-message.ts
│       └── ticket-approval.ts
├── .env.example
├── docker-compose.yml
├── Dockerfile
├── package.json
└── README.md
```

---

## セットアップ

### 必要な環境

- Node.js 26、npm
- OpenAI APIキー
- 起動済みのChromaDB（デフォルト：`localhost:8000`）
- GitHub API操作用の認証情報
- JiraおよびSlackを実行する場合は、それぞれの認証情報
- 本番環境ではAWS認証情報とDynamoDBテーブル

### インストール

```bash
git clone https://github.com/f2hard3/ai-engineering-copilot.git
cd ai-engineering-copilot

npm install
cp .env.example .env
```

`.env`の値を設定してください。認証情報を含むファイルをGitにコミットしたり、外部に公開したりしないでください。

### 環境変数

| 変数 | 説明 | デフォルト / 要件 |
|---|---|---|
| `OPENAI_API_KEY` | OpenAI APIキー | 必須 |
| `OPENAI_MODEL` | OpenAIモデル | `gpt-4.1-mini` |
| `GITHUB_TOKEN` | GitHub APIトークン | 認証付きGitHub操作で必要 |
| `GITHUB_REPO` | 調査対象リポジトリ | GitHubクライアントのデフォルトは`fastify/fastify` |
| `JIRA_BASE_URL` | JiraサイトURL | Jira連携で必須 |
| `JIRA_EMAIL` | Jiraアカウントのメールアドレス | Jira連携で必須 |
| `JIRA_API_TOKEN` | Jira APIトークン | Jira連携で必須 |
| `JIRA_PROJECT_KEY` | Jiraプロジェクトキー | Jira連携で必須 |
| `SLACK_BOT_TOKEN` | Slack Bot Token | Slack通知で必須 |
| `SLACK_CHANNEL_ID` | 通知先Slackチャンネル | Slack通知で必須 |
| `CHROMA_HOST` | ChromaDBホスト | `localhost` |
| `CHROMA_PORT` | ChromaDBポート | `8000` |
| `CHROMA_COLLECTION` | RAGコレクション名 | `fastify_issues_basic` |
| `API_ACCESS_TOKEN` | HTTP API用Bearer Token | 開発環境では任意、本番環境では必須 |
| `NODE_ENV` | 実行環境 | `development` |
| `PORT` | HTTPサーバーポート | `3000` |
| `AWS_REGION` | DynamoDBで使用するAWSリージョン | コード上のデフォルトは`ap-northeast-1`。デプロイ時は明示的に設定 |
| `APPROVALS_TABLE_NAME` | 承認レコードを保存するDynamoDBテーブル | 本番環境で必須 |

アプリケーションはOpenAI/MCPモジュールで`dotenv`を読み込みます。本番環境ではローカルの`.env`ファイルに依存せず、デプロイ環境から環境変数を設定してください。

### バックエンドの起動

```bash
npm run dev
```

デフォルトでは`http://localhost:3000`でAPIサーバーが起動します。

### フロントエンドの起動

別のターミナルで実行します。

```bash
cd frontend
npm install
npm run dev
```

Vite開発サーバーは`/bugs`と`/approvals`へのリクエストを`http://localhost:3000`のバックエンドに転送します。

ターミナルに表示されたローカルURLをブラウザで開いてください。

### APIから不具合調査を実行

開発環境で`API_ACCESS_TOKEN`を設定していない場合、Bearer認証は要求されません。

```bash
curl -X POST http://localhost:3000/bugs/investigate \
  -H "Content-Type: application/json" \
  -d '{"bugReport":"Describe the bug here"}'
```

`API_ACCESS_TOKEN`を設定している場合はBearer Tokenを指定します。

```bash
curl -X POST http://localhost:3000/bugs/investigate \
  -H "Authorization: Bearer $API_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bugReport":"Describe the bug here"}'
```

エンドポイントは`approvalId`と初期承認ステータスを返します。IDを使って調査結果と検証結果を取得できます。

```bash
curl http://localhost:3000/approvals/<approval-id> \
  -H "Authorization: Bearer $API_ACCESS_TOKEN"
```

### HTTP API

| メソッド | エンドポイント | 説明 |
|---|---|---|
| `POST` | `/bugs/investigate` | 調査を開始し、承認レコードを作成 |
| `GET` | `/approvals/:id` | 承認レコードとワークフロー結果を取得 |
| `POST` | `/approvals/:id/approve` | 保留中の提案を承認 |
| `POST` | `/approvals/:id/reject` | 保留中の提案を却下 |
| `POST` | `/approvals/:id/execute` | 承認済みのJira・Slackワークフローを実行 |

`API_ACCESS_TOKEN`が設定されている場合、すべてのリクエストに`Authorization: Bearer <token>`が必要です。本番環境では`API_ACCESS_TOKEN`が未設定の場合、サーバーは起動時にエラーになります。また、クライアントごとに60秒間で最大60リクエストのレート制限を適用します。

### CLIの実行

```bash
npx tsx src/cli.ts "Describe the bug here"
```

CLIは調査結果と検証結果を表示します。未サポートの検証結果がある場合はJira作成をブロックし、問題がなければ人間による確認後に承認済みワークフローを実行します。

---

## RAGユーティリティ

現在のサンプルデータセットには、Fastify Issue #7038、Issue #3266、およびFastifyのValidation and Serialization公式ドキュメントが含まれています。

RAG関連スクリプトでは、インデックス作成、検索、評価の実験を行えます。インデックス作成ユーティリティは、評価用コレクション`fastify_issues_basic_eval`と`fastify_issues_recursive_eval`を作成します。`CHROMA_COLLECTION`に設定されたコレクションの上書きは拒否します。

```bash
npm run rag:index
npm run rag:eval
```

実行前にChromaDBを起動し、OpenAIとChromaDBの環境変数を設定してください。

## テスト・Lint・ビルド

```bash
npm test
npm run lint
npx tsc --noEmit
npm run build
```

本番ビルドは`dist/`にコンパイル済みファイルを出力します。ビルドスクリプトはコンパイル前に`dist/`を削除します。

フロントエンドのスクリプトは別ディレクトリで実行します。

```bash
cd frontend
npm run lint
npm run build
```

## Docker

リポジトリのルートでバックエンドイメージをビルドします。

```bash
docker build -t ai-engineering-copilot .
```

必要な環境変数を指定し、ChromaDBおよびAWSサービスに接続できる状態でコンテナを起動します。

```bash
docker run --rm -p 3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e API_ACCESS_TOKEN="$API_ACCESS_TOKEN" \
  -e OPENAI_API_KEY="$OPENAI_API_KEY" \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  -e GITHUB_REPO="${GITHUB_REPO:-fastify/fastify}" \
  -e CHROMA_HOST="$CHROMA_HOST" \
  -e CHROMA_PORT="${CHROMA_PORT:-8000}" \
  -e CHROMA_COLLECTION="${CHROMA_COLLECTION:-fastify_issues_basic}" \
  -e APPROVALS_TABLE_NAME="$APPROVALS_TABLE_NAME" \
  -e AWS_REGION="${AWS_REGION:-ap-southeast-2}" \
  ai-engineering-copilot
```

JiraとSlackを利用する場合は、それぞれの環境変数も渡してください。コンテナは非rootユーザー`node`で動作します。AWS認証情報は適切なAWS認証方式で提供し、タスクロールまたはインスタンスロールに承認テーブルへのアクセス権限を付与してください。

Dockerイメージにはバックエンドサービスが含まれます。Reactフロントエンドは別途開発・ビルドします。

---

## エンジニアリングの重点領域

- モジュール化されたバックエンドアーキテクチャとワークフロー制御
- LLM Tool CallingとMCPによるツール連携
- RAGのチャンク分割、Embedding、検索、評価
- 証拠に基づくJiraチケット案の生成と検証
- Human-in-the-Loop承認と実行状態管理
- 外部API連携とエラーハンドリング
- Bearer Token認証とレート制限
- 構造化ログと運用状況の可視化
- コンテナセキュリティとデプロイ準備

## プロジェクトの進捗

本プロジェクトはコミット `c06a9d0` 時点で AWS（`ap-southeast-2`、EC2 `t4g.micro` ARM64）の本番環境にデプロイ・検証済みです。Docker Compose（Backend / ChromaDB `1.4.1` / Nginx HTTPS）、DynamoDB 永続化（`copilot-approvals`、`copilot-demo-usage`）、66件のユニットテスト、および本番 E2E テスト（`POST /demo/investigate`、`31.19s`、HTTP `200`）の動作を確認しています。
