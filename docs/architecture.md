# Architecture — AI Engineering Copilot

This document describes the implemented workflow, tool orchestration, and AWS production architecture of **AI Engineering Copilot** (verified at commit `c06a9d0`).

---

## 1. End-to-End Application & Workflow Architecture

The backend (`src/app/create-server.ts`) separates **Public Demo Mode** (`PUBLIC_DEMO_MODE=true`) from **Authenticated Approval Mode** (`Authorization: Bearer <API_ACCESS_TOKEN>`). Both paths share `runBugWorkflow()` and `investigateBug()`, while diverging on rate limiting, validation mode, persistence, and external execution.

```mermaid
flowchart TD
    Client["Client (React UI / curl / CLI)"] -->|"GET /demo/config or POST /demo/investigate"| DemoRoute["Demo Route (src/routes/demo.ts)"]
    Client -->|"POST /bugs/investigate (Bearer Auth)"| BugRoute["Bug Route (src/routes/bug.ts)"]
    Client -->|"GET/POST /approvals/:id/* (Bearer Auth)"| ApprovalRoute["Approval Route (src/routes/approval.ts)"]

    DemoRoute -->|"Atomic IP + Global Quota"| DemoUsage["DynamoDemoUsageStore (copilot-demo-usage)"]
    DemoRoute -->|"AbortController (45s) + validationMode=local"| Workflow["runBugWorkflow (src/services/bug-workflow.ts)"]
    BugRoute -->|"validationMode=llm (default)"| ApprovalSvc["createBugApproval (src/services/approval-service.ts)"]
    ApprovalSvc --> Workflow

    Workflow --> Inv["investigateBug (src/services/bug-investigation.ts)"]
    Inv -->|"1. Query Embedding + Top-3 Chunks"| Chroma["ChromaDB RAG (search_knowledge_base)"]
    Inv -->|"2. Initial + Follow-up Turns (parallel_tool_calls=true)"| OpenAI["OpenAI Responses API (gpt-4.1-mini)"]
    OpenAI -->|"Batch Function Calls (MAX_SEARCH_CALLS=3, MAX_FOLLOW_UP_TURNS=4)"| Parallel["Promise.allSettled + Dedupe + call_id Map"]
    Parallel -->|"stdio JSON-RPC"| MCP["GitHub MCP Tools (src/mcp/server.ts)"]
    MCP --> GitHub["GitHub API (code, issues, PRs, get_github_file)"]
    Parallel -->|"toolOutputs + RAG + Summary"| Inv

    Inv -->|"Compact Summary + Evidence Metadata"| Proposal["proposeJiraTicket (JiraTicketSchema)"]
    Proposal -->|"validationMode=local (Demo)"| LocalVal["validateJiraTicketLocally (needs_review / unsupported)"]
    Proposal -->|"validationMode=llm (Approval)"| LlmVal["validateJiraTicket (TicketValidationSchema)"]

    LocalVal -->|"200 JSON (No Persistence, No Jira/Slack)"| Client
    LlmVal -->|"Save pending record"| ApprovalStore["DynamoApprovalStore (copilot-approvals)"]

    ApprovalRoute -->|"Human Approve / Reject / Execute"| ApprovalSvcExec["approveApproval + executeJiraCreation + executeSlackNotification"]
    ApprovalSvcExec -->|"canCreateJiraTicket blocks unsupported"| ApprovalStore
    ApprovalSvcExec -->|"Approved only"| Jira["Jira API (Create Ticket)"]
    Jira -->|"After Jira Created"| Slack["Slack API (Send Notification)"]
```

### Key Architectural Boundaries

- **Demo Path vs. Approval Path**:
  - **Public Demo (`POST /demo/investigate`)**: Enforces atomic daily per-IP (`5`) and global (`25`) quotas in `copilot-demo-usage`, caps concurrency (`2`), attaches an `AbortController` (`45s`), runs `validationMode: "local"`, and **never writes to `copilot-approvals` or calls Jira/Slack**.
  - **Authenticated Approval (`POST /bugs/investigate` & `/approvals/:id/*`)**: Requires `API_ACCESS_TOKEN` Bearer auth, runs LLM-based `validateJiraTicket()`, stores the `ApprovalRecord` in `copilot-approvals`, blocks approval if `canCreateJiraTicket()` finds any `unsupported` claim, and executes Jira creation before Slack notification only after explicit human approval.
- **Parallel Tool Orchestration**:
  - `investigateBug()` enables `parallel_tool_calls: true`, validates unsupported tools, duplicates (`buildToolDedupeKey`), and `MAX_SEARCH_CALLS = 3` synchronously before dispatching `Promise.allSettled`, while `get_github_file` remains outside the search budget so follow-up turns can inspect `.js`/`.ts` implementation files.
  - `MAX_FOLLOW_UP_TURNS = 4` guarantees bounded execution with a `tool_choice: "none"` final summary request if tool calls remain.

---

## 2. AWS Production Architecture (`ap-southeast-2`)

Production runs on a single ARM64 `t4g.micro` EC2 instance (`13.210.214.8`) using Docker Compose with isolated bridge networks and DynamoDB persistence.

```mermaid
flowchart LR
    User["Internet Visitor (HTTPS / HTTP)"] -->|"Port 80 (ACME + 301) / Port 443 (TLS)"| Nginx["reverse-proxy (copilot-nginx:1.27-alpine, 48MB limit)"]
    Nginx -->|"Static SPA (/opt/copilot/frontend/dist)"| SPA["React Frontend Bundle"]
    Nginx -->|"proxy-net (172.28.0.10 -> :3000)"| Backend["backend (ARM64 Node 26, 320MB limit)"]

    Backend -->|"backend-data-net (internal: true, :8000)"| Chroma["chromadb (chromadb/chroma:1.4.1, 400MB limit)"]
    Chroma -->|"Host Bind Mount"| ChromaData["/opt/copilot/chroma-data (5 collections)"]

    Backend -->|"EC2 Instance Role (HTTPS)"| DynamoApprovals["DynamoDB (copilot-approvals)"]
    Backend -->|"EC2 Instance Role (HTTPS)"| DynamoUsage["DynamoDB (copilot-demo-usage)"]
    Backend -->|"Outbound HTTPS"| OpenAIExt["OpenAI API (gpt-4.1-mini + Embeddings)"]
    Backend -->|"MCP stdio Child Process"| GitHubExt["GitHub REST API"]

    ECR["AWS ECR (ai-engineering-copilot)"] -.->|"docker pull (ARM64)"| Backend
    Acme["acme.sh + crond (shortlived IP cert)"] -.->|"Updates /opt/copilot/certs & reloads Nginx"| Nginx
```

### Infrastructure Design Rationale

| Component | Configuration | Why |
|---|---|---|
| **EC2 `t4g.micro` (ARM64)** | 1 GiB RAM + 2 GiB swapfile, EBS 16 GiB | Low-cost ARM64 compute; memory limits (`48MB + 320MB + 400MB = 768MB`) prevent OOM |
| **Nginx (`reverse-proxy`)** | TLSv1.2/1.3, Let's Encrypt `shortlived` IP cert, serves `frontend/dist` | Terminates HTTPS on ports 80/443 without exposing `:3000` or `:8000` publicly |
| **Internal Network (`backend-data-net`)** | `internal: true` Docker bridge | Isolates ChromaDB (`:8000`) from both the internet and the proxy network |
| **Amazon DynamoDB** | `copilot-approvals` & `copilot-demo-usage` | Serverless persistence across container restarts using EC2 Instance Role (no static AWS keys) |
| **AWS ECR** | Multi-stage `node:26-alpine` `linux/arm64` image (`~240MB`) | Reproducible, immutable digest-verified deployments without building on `t4g.micro` |
