
import { useEffect, useState } from "react";
import {
  approveApproval,
  clearApiAccessToken,
  createBugApproval,
  executeApproval,
  getApiAccessToken,
  getApproval,
  getDemoConfig,
  investigateBugDemo,
  rejectApproval,
  setApiAccessToken,
} from "./api";
import type { ApprovalRecord, DemoConfigResponse } from "./types";
import "./App.css";

type SummarySegment =
  | { type: "text"; content: string }
  | { type: "code"; language: string; content: string };

function parseSummarySegments(summary: string): SummarySegment[] {
  const segments: SummarySegment[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(summary)) !== null) {
    if (match.index > lastIndex) {
      const text = summary.slice(lastIndex, match.index).trim();
      if (text) {
        segments.push({ type: "text", content: text });
      }
    }

    segments.push({
      type: "code",
      language: match[1] || "",
      content: match[2].replace(/\r?\n$/, ""),
    });
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < summary.length) {
    const remaining = summary.slice(lastIndex).trim();
    if (remaining) {
      segments.push({ type: "text", content: remaining });
    }
  }

  return segments.length > 0
    ? segments
    : [{ type: "text", content: summary }];
}

function App() {
  const [bugReport, setBugReport] = useState("");
  const [approval, setApproval] = useState<ApprovalRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [hasToken, setHasToken] = useState(
    () => Boolean(getApiAccessToken()),
  );
  const [demoConfig, setDemoConfig] = useState<DemoConfigResponse | null>(null);
  const [showAdminAuth, setShowAdminAuth] = useState(false);

  useEffect(() => {
    void getDemoConfig().then(setDemoConfig);
  }, []);

  const isPublicDemoSession = Boolean(demoConfig?.publicDemoMode && !hasToken);
  const canInvestigate = hasToken || isPublicDemoSession;

  const hasUnsupportedFinding =
    approval?.workflow.validation.findings.some(
      (finding) => finding.status === "unsupported",
    ) ?? false;

  function handleSaveToken() {
    const token = tokenInput.trim();
  
    if (!token) return;
  
    setApiAccessToken(token);
    setHasToken(true);
    setTokenInput("");
    setShowAdminAuth(false);
    setApproval(null);
    setError("");
  }

  function handleDisconnect() {
    clearApiAccessToken();
    setHasToken(false);
    setApproval(null);
    setError("");
  }

  async function handleInvestigate() {
    if (!bugReport.trim()) return;

    setLoading(true);
    setError("");
    setApproval(null);

    try {
      if (isPublicDemoSession) {
        const workflow = await investigateBugDemo(bugReport.trim());
        const now = new Date().toISOString();
        setApproval({
          approvalId: "demo-preview",
          status: "pending",
          workflow,
          jiraStatus: "not_started",
          slackStatus: "not_sent",
          createdAt: now,
          updatedAt: now,
        });
      } else {
        const created = await createBugApproval(bugReport.trim());
        const record = await getApproval(created.approvalId);
        setApproval(record);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Investigation failed",
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleAction(
    action: "approve" | "reject" | "execute",
  ) {
    if (!approval) return;

    if (isPublicDemoSession) {
      if (action === "execute") {
        return;
      }

      setApproval({
        ...approval,
        status: action === "approve" ? "approved" : "rejected",
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    setLoading(true);
    setError("");

    try {
      let updated: ApprovalRecord;

      if (action === "approve") {
        updated = await approveApproval(approval.approvalId);
      } else if (action === "reject") {
        updated = await rejectApproval(approval.approvalId);
      } else {
        updated = await executeApproval(approval.approvalId);
      }

      setApproval(updated);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Action failed",
      );

      // Refresh the record in case the backend updated it
      // before returning an error.
      try {
        const refreshed = await getApproval(approval.approvalId);
        setApproval(refreshed);
      } catch {
        // Preserve the original error.
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="app">
      <header className="app-header">
        <div>
          <p className="eyebrow">AI ENGINEERING COPILOT</p>
          <h1>Bug Investigation & Approval</h1>
          <p className="subtitle">
            Investigate bugs, review evidence, and approve Jira execution.
          </p>
        </div>
      </header>

      <section className="panel">
        <h2>API Authentication</h2>

        {hasToken ? (
          <>
            <p className="muted">
              An access token is stored for this browser session.
            </p>
            <button
              className="secondary-button"
              onClick={handleDisconnect}
              disabled={loading}
            >
              Disconnect
            </button>
          </>
        ) : isPublicDemoSession && !showAdminAuth ? (
          <>
            <p className="muted">
              Public demo mode is active. No access token is required to run
              bug investigations. Real Jira creation and Slack notifications are
              disabled.
            </p>
            <button
              className="secondary-button"
              onClick={() => setShowAdminAuth(true)}
              disabled={loading}
            >
              Admin Sign-In
            </button>
          </>
        ) : (
          <>
            <input
              type="password"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder="Enter API access token"
              autoComplete="off"
              disabled={loading}
            />
            <button
              onClick={handleSaveToken}
              disabled={loading || !tokenInput.trim()}
            >
              Save Token
            </button>
            {isPublicDemoSession && (
              <button
                className="secondary-button"
                onClick={() => setShowAdminAuth(false)}
                disabled={loading}
              >
                Use Public Demo
              </button>
            )}
          </>
        )}
      </section>

      <section className="panel">
        <h2>1. Bug Report</h2>
        <textarea
          value={bugReport}
          onChange={(event) => setBugReport(event.target.value)}
          placeholder="Describe the bug you want to investigate..."
          rows={5}
          disabled={loading}
        />
        <button
          onClick={handleInvestigate}
          disabled={loading || !canInvestigate || !bugReport.trim()}
        >
          {loading ? "Processing..." : "Investigate Bug"}
        </button>
      </section>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {approval && (
        <>
          <section className="panel">
            <div className="section-heading">
              <h2>2. Investigation Summary</h2>
              <span className={`status status-${approval.status}`}>
                {approval.status}
              </span>
            </div>
            <div className="summary-content">
              {parseSummarySegments(approval.workflow.investigation.summary).map(
                (segment, index) =>
                  segment.type === "code" ? (
                    <div className="summary-code-block" key={`code-${index}`}>
                      {segment.language && (
                        <div className="summary-code-lang">
                          {segment.language}
                        </div>
                      )}
                      <pre>
                        <code>{segment.content}</code>
                      </pre>
                    </div>
                  ) : (
                    <p className="summary-text" key={`text-${index}`}>
                      {segment.content}
                    </p>
                  ),
              )}
            </div>
            <p className="muted">
              Approval ID: {approval.approvalId}
            </p>
          </section>

          <section className="panel">
            <h2>3. Investigation Evidence</h2>

            <h3>
              GitHub Evidence (
              {approval.workflow.investigation.searchEvidence.length})
            </h3>
            {approval.workflow.investigation.searchEvidence.length === 0 ? (
              <p className="muted">No GitHub evidence found.</p>
            ) : (
              <div className="evidence-list">
                {approval.workflow.investigation.searchEvidence.map(
                  (item, index) => (
                    <details key={`${item.tool}-${index}`}>
                      <summary>
                        {item.tool} — {item.arguments}
                      </summary>
                      <pre>{JSON.stringify(item.result, null, 2)}</pre>
                    </details>
                  ),
                )}
              </div>
            )}

            <h3>
              RAG Evidence (
              {approval.workflow.investigation.ragEvidence.length})
            </h3>
            {approval.workflow.investigation.ragEvidence.length === 0 ? (
              <p className="muted">No RAG evidence found.</p>
            ) : (
              <div className="evidence-list">
                {approval.workflow.investigation.ragEvidence.map(
                  (item, index) => (
                    <details key={`${item.source}-${index}`}>
                      <summary>
                        {item.source} — Score: {item.score.toFixed(3)}
                      </summary>
                      <pre>{item.content}</pre>
                    </details>
                  ),
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <h2>4. Jira Proposal</h2>
            <h3>{approval.workflow.ticket.title}</h3>
            <p>
              <strong>Priority:</strong>{" "}
              {approval.workflow.ticket.priority}
            </p>
            <pre>{approval.workflow.ticket.description}</pre>

            <h3>Validation</h3>
            <p>{approval.workflow.validation.summary}</p>

            {approval.workflow.validation.findings.length === 0 ? (
              <p className="muted">No validation findings.</p>
            ) : (
              <div className="finding-list">
                {approval.workflow.validation.findings.map(
                  (finding, index) => (
                    <article
                      className="finding"
                      key={`${finding.findingType}-${index}`}
                    >
                      <div className="section-heading">
                        <strong>{finding.findingType}</strong>
                        <span className={`status status-${finding.status}`}>
                          {finding.status.replace("_", " ")}
                        </span>
                      </div>
                      <p>{finding.claim}</p>
                      <p className="muted">{finding.reason}</p>
                      <p>
                        <strong>Evidence:</strong> {finding.evidence}
                      </p>
                    </article>
                  ),
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <h2>5. Approval & Execution</h2>

            {hasUnsupportedFinding && (
              <div className="warning-banner">
                Approval blocked: unsupported validation findings must be
                resolved first.
              </div>
            )}

            {isPublicDemoSession && (
              <div className="warning-banner">
                Public demo mode: approval is simulated locally; real Jira
                creation and Slack notifications are disabled.
              </div>
            )}

            <div className="action-row">
              <button
                onClick={() => handleAction("approve")}
                disabled={
                  !canInvestigate ||
                  loading ||
                  approval.status !== "pending" ||
                  hasUnsupportedFinding
                }
              >
                Approve
              </button>
              <button
                className="secondary-button"
                onClick={() => handleAction("reject")}
                disabled={
                  !canInvestigate || loading || approval.status !== "pending"
                }
              >
                Reject
              </button>
              <button
                className="execute-button"
                onClick={() => handleAction("execute")}
                disabled={
                  isPublicDemoSession ||
                  !hasToken ||
                  loading ||
                  approval.status !== "approved"
                }
              >
                Execute Jira & Slack
              </button>
            </div>

            <div className="execution-status">
              <div>
                <strong>Jira:</strong>{" "}
                <span className={`status status-${approval.jiraStatus}`}>
                  {approval.jiraStatus.replace("_", " ")}
                </span>
              </div>

              <div>
                <strong>Slack:</strong>{" "}
                <span className={`status status-${approval.slackStatus}`}>
                  {approval.slackStatus.replace("_", " ")}
                </span>
              </div>

              {approval.jiraResult && (
                <p>
                  <strong>Created Jira ticket:</strong>{" "}
                  <a
                    href={approval.jiraResult.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {approval.jiraResult.ticketId}
                  </a>
                </p>
              )}
            </div>
          </section>
        </>
      )}
    </main>
  );
}

export default App;
