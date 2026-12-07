import { randomUUID } from "node:crypto";
import { runBugWorkflow } from "./bug-workflow.js";
import { canCreateJiraTicket } from "./ticket-approval.js";
import {
  getApprovalStore,
  type ApprovalRecord,
} from "./approval-store.js";
import { createJiraTicket } from "../integrations/jira/client.js";
import { sendSlackMessage } from "../integrations/slack/client.js";
import { formatJiraSlackMessage } from "./slack-message.js";

export async function createBugApproval(
  bugReport: string,
): Promise<ApprovalRecord> {
  const workflow = await runBugWorkflow(bugReport);
  const now = new Date().toISOString();

  const approvalRecord: ApprovalRecord = {
    approvalId: randomUUID(),
    status: "pending",
    workflow,
    jiraStatus: "not_started",
    slackStatus: "not_sent",
    createdAt: now,
    updatedAt: now,
  };

  const store = getApprovalStore();

  await store.create(approvalRecord);

  return approvalRecord;
}

export async function approveApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  const store = getApprovalStore();
  const record = await store.get(approvalId);

  if (!record) {
    throw new Error("Approval not found.");
  }

  if (record.status !== "pending") {
    throw new Error(
      `Approval cannot be approved from status: ${record.status}`,
    );
  }

  if (!canCreateJiraTicket(record.workflow.validation)) {
    throw new Error(
      "Approval is blocked because validation contains unsupported claims.",
    );
  }

  const now = new Date().toISOString();

  return store.approve(approvalId, now);
}

export async function rejectApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  const store = getApprovalStore();

  return store.reject(
    approvalId,
    new Date().toISOString(),
  );
}

export async function executeJiraCreation(
  approvalId: string,
  createTicket: typeof createJiraTicket = createJiraTicket,
): Promise<ApprovalRecord> {
  const store = getApprovalStore();

  const claimed = await store.claimJiraCreation(
    approvalId,
    new Date().toISOString(),
  );

  let jiraResult;

  try {
    jiraResult = await createTicket(
      claimed.workflow.ticket,
    );
  } catch (error) {
    await store.failJiraCreation(
      approvalId,
      new Date().toISOString(),
    );

    throw error;
  }

  return store.completeJiraCreation(
    approvalId,
    jiraResult,
    new Date().toISOString(),
  );
}

export async function executeSlackNotification(
  approvalId: string,
  sendMessage: typeof sendSlackMessage = sendSlackMessage,
): Promise<ApprovalRecord> {
  const store = getApprovalStore();

  const claimed = await store.claimSlackNotification(
    approvalId,
    new Date().toISOString(),
  );

  const jiraResult = claimed.jiraResult;

  if (!jiraResult) {
    throw new Error("Jira result is missing.");
  }

  const message = formatJiraSlackMessage({
    ticket: claimed.workflow.ticket,
    jiraResult,
    bugReport: claimed.workflow.bugReport,
  });

  try {
    await sendMessage(message);
  } catch (error) {
    await store.failSlackNotification(
      approvalId,
      new Date().toISOString(),
    );

    throw error;
  }

  return store.completeSlackNotification(
    approvalId,
    new Date().toISOString(),
  );
}

export async function executeApprovedWorkflow(
  approvalId: string,
  createTicket: typeof createJiraTicket = createJiraTicket,
  sendMessage: typeof sendSlackMessage = sendSlackMessage,
): Promise<ApprovalRecord> {
  const store = getApprovalStore();

  const current = await store.get(approvalId);

  if (!current) {
    throw new Error("Approval not found.");
  }

  if (current.jiraStatus === "created") {
    if (current.slackStatus === "sent") {
      return current;
    }

    return executeSlackNotification(
      approvalId,
      sendMessage,
    );
  }

  const jiraRecord = await executeJiraCreation(
    approvalId,
    createTicket,
  );

  return executeSlackNotification(
    jiraRecord.approvalId,
    sendMessage,
  );
}