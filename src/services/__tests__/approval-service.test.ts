import assert from "node:assert/strict";
import { test } from "node:test";

import {
  approveApproval,
  executeJiraCreation,
  rejectApproval,
  executeSlackNotification,
  executeApprovedWorkflow,
} from "../approval-service.js";

import {
  getApprovalStore,
  type ApprovalRecord,
} from "../approval-store.js";

function createRecord(
  approvalId: string,
  status: ApprovalRecord["status"] = "pending",
): ApprovalRecord {
  const now = new Date().toISOString();

  return {
    approvalId,
    status,
    workflow: {
      bugReport: "test bug",
      investigation: {} as ApprovalRecord["workflow"]["investigation"],
      ticket: {
        title: "Test ticket",
        description: "Test description",
        priority: "medium",
      },
      validation: {
        findings: [],
        summary: "Validation passed",
      },
    },
    jiraStatus: "not_started",
    slackStatus: "not_sent",
    createdAt: now,
    updatedAt: now,
  };
}

test("approves a pending approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-service-test-1");

  await store.create(record);

  const result = await approveApproval(record.approvalId);

  assert.equal(result.status, "approved");
  assert.equal(result.jiraStatus, "not_started");
  assert.equal(result.slackStatus, "not_sent");
});

test("rejects a pending approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-service-test-2");

  await store.create(record);

  const result = await rejectApproval(record.approvalId);

  assert.equal(result.status, "rejected");
});

test("cannot approve an already approved approval", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-service-test-3",
    "approved",
  );

  await store.create(record);

  await assert.rejects(
    approveApproval(record.approvalId),
    /cannot be approved from status: approved/,
  );
});

test("cannot approve the same approval twice", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-service-test-4");

  await store.create(record);

  await approveApproval(record.approvalId);

  await assert.rejects(
    () => approveApproval(record.approvalId),
    /cannot be approved from status: approved/,
  );
});

test("executes Jira creation and stores the result", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-service-test-5",
    "approved",
  );

  await store.create(record);

  let callCount = 0;

  const result = await executeJiraCreation(
    record.approvalId,
    async (ticket) => {
      callCount++;

      assert.equal(ticket.title, "Test ticket");

      return {
        success: true,
        ticketId: "TEST-123",
        url: "https://example.atlassian.net/browse/TEST-123",
      };
    },
  );

  assert.equal(callCount, 1);
  assert.equal(result.jiraStatus, "created");
  assert.equal(result.jiraResult?.ticketId, "TEST-123");
});

test("does not create Jira twice for the same approval", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-service-test-6",
    "approved",
  );

  await store.create(record);

  let callCount = 0;

  const createTicket = async () => {
    callCount++;

    return {
      success: true,
      ticketId: "TEST-124",
      url: "https://example.atlassian.net/browse/TEST-124",
    };
  };

  await executeJiraCreation(record.approvalId, createTicket);

  await assert.rejects(
    executeJiraCreation(record.approvalId, createTicket),
    /cannot start from status: created/,
  );

  assert.equal(callCount, 1);
});


test("marks Jira creation as failed when the Jira API throws", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-7", "approved");

  await store.create(record);

  let callCount = 0;

  const failingCreateTicket = async () => {
    callCount++;
    throw new Error("Jira API unavailable");
  };

  await assert.rejects(
    executeJiraCreation(
      record.approvalId,
      failingCreateTicket,
    ),
    /Jira API unavailable/,
  );

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.jiraStatus, "failed");
  assert.equal(callCount, 1);

  await assert.rejects(
    executeJiraCreation(
      record.approvalId,
      failingCreateTicket,
    ),
    /Jira creation cannot start from status: failed/,
  );

  assert.equal(callCount, 1);
});


test("sends Slack notification after Jira creation", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-slack-1", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-SLACK-1",
      url: "https://example.atlassian.net/browse/TEST-SLACK-1",
    },
    new Date().toISOString(),
  );

  let callCount = 0;
  let sentMessage = "";

  const fakeSendSlackMessage = async (message: string) => {
    callCount++;
    sentMessage = message;
  };

  const result = await executeSlackNotification(
    record.approvalId,
    fakeSendSlackMessage,
  );

  assert.equal(result.slackStatus, "sent");
  assert.equal(callCount, 1);
  assert.match(sentMessage, /TEST-SLACK-1/);
  assert.match(
    sentMessage,
    /https:\/\/example\.atlassian\.net\/browse\/TEST-SLACK-1/,
  );

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.slackStatus, "sent");
});

test("marks Slack notification as failed when Slack API throws", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-slack-2", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-SLACK-2",
      url: "https://example.atlassian.net/browse/TEST-SLACK-2",
    },
    new Date().toISOString(),
  );

  let callCount = 0;

  const failingSendSlackMessage = async () => {
    callCount++;
    throw new Error("Slack API unavailable");
  };

  await assert.rejects(
    executeSlackNotification(
      record.approvalId,
      failingSendSlackMessage,
    ),
    /Slack API unavailable/,
  );

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.slackStatus, "failed");
  assert.equal(callCount, 1);

  const successfulSendSlackMessage = async () => {
    callCount++;
  };

  const retried = await executeSlackNotification(
    record.approvalId,
    successfulSendSlackMessage,
  );

  assert.equal(retried.slackStatus, "sent");
  assert.equal(callCount, 2);
});

test("does not send Slack notification when Jira creation fails", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-test-workflow-failure-1",
    "approved",
  );

  await store.create(record);

  const failingCreateTicket = async () => {
    throw new Error("Jira API unavailable");
  };

  let slackCallCount = 0;

  const fakeSendSlackMessage = async () => {
    slackCallCount++;
  };

  await assert.rejects(
    executeJiraCreation(
      record.approvalId,
      failingCreateTicket,
    ),
    /Jira API unavailable/,
  );

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.jiraStatus, "failed");
  assert.equal(saved?.slackStatus, "not_sent");
  assert.equal(slackCallCount, 0);

  await assert.rejects(
    executeSlackNotification(
      record.approvalId,
      fakeSendSlackMessage,
    ),
    /Slack notification cannot start/,
  );

  assert.equal(slackCallCount, 0);
});

test("executes Jira creation and Slack notification in order", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-test-workflow-success-1",
    "approved",
  );

  await store.create(record);

  const events: string[] = [];

  const fakeCreateTicket = async () => {
    events.push("jira");

    return {
      success: true,
      ticketId: "TEST-WORKFLOW-1",
      url: "https://example.atlassian.net/browse/TEST-WORKFLOW-1",
    };
  };

  const fakeSendSlackMessage = async (message: string) => {
    events.push("slack");

    assert.match(message, /TEST-WORKFLOW-1/);
  };

  const result = await executeApprovedWorkflow(
    record.approvalId,
    fakeCreateTicket,
    fakeSendSlackMessage,
  );

  assert.deepEqual(events, ["jira", "slack"]);
  assert.equal(result.jiraStatus, "created");
  assert.equal(result.slackStatus, "sent");

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.jiraStatus, "created");
  assert.equal(saved?.slackStatus, "sent");
});

test("retries Slack without creating Jira twice", async () => {
  const store = getApprovalStore();
  const record = createRecord(
    "approval-test-workflow-retry-1",
    "approved",
  );

  await store.create(record);

  let jiraCallCount = 0;
  let slackCallCount = 0;

  const fakeCreateTicket = async () => {
    jiraCallCount++;

    return {
      success: true,
      ticketId: "TEST-RETRY-1",
      url: "https://example.atlassian.net/browse/TEST-RETRY-1",
    };
  };

  const failingSendSlackMessage = async () => {
    slackCallCount++;
    throw new Error("Slack API unavailable");
  };

  const successfulSendSlackMessage = async () => {
    slackCallCount++;
  };

  // First execution: Jira succeeds, Slack fails.
  await assert.rejects(
    executeApprovedWorkflow(
      record.approvalId,
      fakeCreateTicket,
      failingSendSlackMessage,
    ),
    /Slack API unavailable/,
  );

  // Second execution: Jira must be skipped, Slack retried.
  const result = await executeApprovedWorkflow(
    record.approvalId,
    fakeCreateTicket,
    successfulSendSlackMessage,
  );

  assert.equal(jiraCallCount, 1);
  assert.equal(slackCallCount, 2);
  assert.equal(result.jiraStatus, "created");
  assert.equal(result.slackStatus, "sent");

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.jiraResult?.ticketId, "TEST-RETRY-1");
  assert.equal(saved?.jiraStatus, "created");
  assert.equal(saved?.slackStatus, "sent");
});