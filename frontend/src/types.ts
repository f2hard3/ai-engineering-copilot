
export type ApprovalStatus = "pending" | "approved" | "rejected";

export type JiraExecutionStatus =
  | "not_started"
  | "creating"
  | "created"
  | "failed";

export type SlackNotificationStatus =
  | "not_sent"
  | "sending"
  | "sent"
  | "failed";

export type JiraPriority = "low" | "medium" | "high" | "critical";

export type TicketValidationFinding = {
  findingType: "claim" | "recommendation";
  claim: string;
  status: "supported" | "unsupported" | "needs_review";
  reason: string;
  evidence: string;
};

export type InvestigationEvidence = {
  tool:
    | "search_github_code"
    | "search_github_issues"
    | "search_github_pull_requests"
    | "get_github_file";
  arguments: string;
  result: unknown;
};

export type RetrievedChunk = {
  source: string;
  score: number;
  content: string;
};

export type ApprovalWorkflow = {
  bugReport: string;
  investigation: {
    summary: string;
    searchEvidence: InvestigationEvidence[];
    ragEvidence: RetrievedChunk[];
  };
  ticket: {
    title: string;
    description: string;
    priority: JiraPriority;
  };
  validation: {
    findings: TicketValidationFinding[];
    summary: string;
  };
};

export type ApprovalRecord = {
  approvalId: string;
  status: ApprovalStatus;
  workflow: ApprovalWorkflow;
  jiraStatus: JiraExecutionStatus;
  jiraResult?: {
    success: boolean;
    ticketId: string;
    url: string;
  };
  slackStatus: SlackNotificationStatus;
  createdAt: string;
  updatedAt: string;
};

export type CreateApprovalResponse = {
  approvalId: string;
  status: ApprovalStatus;
};

export type DemoConfigResponse = {
  publicDemoMode: boolean;
  jiraExecutionEnabled: boolean;
  slackNotificationEnabled: boolean;
};

export type DemoInvestigationResponse = ApprovalWorkflow & {
  demo: true;
};
