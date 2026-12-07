import assert from "node:assert/strict";
import { test } from "node:test";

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

test("creates and retrieves an approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-1");

  await store.create(record);

  const result = await store.get(record.approvalId);

  assert.deepEqual(result, record);
});

test("rejects duplicate approval IDs", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-2");

  await store.create(record);

  await assert.rejects(
    store.create(record),
    /Approval already exists/,
  );
});

test("updates an existing approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-3");

  await store.create(record);

  const updated = {
    ...record,
    status: "approved" as const,
    jiraStatus: "created" as const,
    updatedAt: new Date().toISOString(),
  };

  await store.update(updated);

  const result = await store.get(record.approvalId);

  assert.deepEqual(result, updated);
});

test("lists only pending approvals", async () => {
  const store = getApprovalStore();

  await store.create(createRecord("approval-test-4", "pending"));
  await store.create(createRecord("approval-test-5", "approved"));
  await store.create(createRecord("approval-test-6", "rejected"));

  const result = await store.listPending();

  assert.ok(
    result.some((record) => record.approvalId === "approval-test-4"),
  );

  assert.ok(
    !result.some((record) => record.approvalId === "approval-test-5"),
  );

  assert.ok(
    !result.some((record) => record.approvalId === "approval-test-6"),
  );
});

test("claims Jira creation for an approved approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-7", "approved");

  await store.create(record);

  const updatedAt = new Date().toISOString();
  const result = await store.claimJiraCreation(
    record.approvalId,
    updatedAt,
  );

  assert.equal(result.status, "approved");
  assert.equal(result.jiraStatus, "creating");
  assert.equal(result.updatedAt, updatedAt);
});

test("cannot claim Jira creation twice", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-8", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await assert.rejects(
    store.claimJiraCreation(
      record.approvalId,
      new Date().toISOString(),
    ),
    /Jira creation cannot start from status: creating/,
  );
});

test("cannot claim Jira creation before approval", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-9", "pending");

  await store.create(record);

  await assert.rejects(
    store.claimJiraCreation(
      record.approvalId,
      new Date().toISOString(),
    ),
    /must be approved before Jira creation/,
  );
});

test("completes Jira creation and stores the result", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-10", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  const jiraResult = {
    success: true,
    ticketId: "TEST-123",
    url: "https://example.atlassian.net/browse/TEST-123",
  };

  const result = await store.completeJiraCreation(
    record.approvalId,
    jiraResult,
    new Date().toISOString(),
  );

  assert.equal(result.jiraStatus, "created");
  assert.deepEqual(result.jiraResult, jiraResult);
});

test("cannot complete Jira creation without claiming it", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-11", "approved");

  await store.create(record);

  await assert.rejects(
    store.completeJiraCreation(
      record.approvalId,
      {
        success: true,
        ticketId: "TEST-124",
        url: "https://example.atlassian.net/browse/TEST-124",
      },
      new Date().toISOString(),
    ),
    /cannot be completed from status: not_started/,
  );
});


test("fails Jira creation and stores the failed status", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-12", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  const updatedAt = new Date().toISOString();

  const result = await store.failJiraCreation(
    record.approvalId,
    updatedAt,
  );

  assert.equal(result.jiraStatus, "failed");
  assert.equal(result.updatedAt, updatedAt);

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.jiraStatus, "failed");
});

test("cannot fail Jira creation unless it is creating", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-13", "approved");

  await store.create(record);

  await assert.rejects(
    store.failJiraCreation(
      record.approvalId,
      new Date().toISOString(),
    ),
    /Jira creation cannot fail from status: not_started/,
  );
});


test("claims Slack notification after Jira creation", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-14", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-140",
      url: "https://example.atlassian.net/browse/TEST-140",
    },
    new Date().toISOString(),
  );

  const updatedAt = new Date().toISOString();

  const result = await store.claimSlackNotification(
    record.approvalId,
    updatedAt,
  );

  assert.equal(result.jiraStatus, "created");
  assert.equal(result.slackStatus, "sending");
  assert.equal(result.updatedAt, updatedAt);
});

test("completes Slack notification and stores sent status", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-15", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-150",
      url: "https://example.atlassian.net/browse/TEST-150",
    },
    new Date().toISOString(),
  );

  await store.claimSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  const result = await store.completeSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  assert.equal(result.slackStatus, "sent");

  const saved = await store.get(record.approvalId);

  assert.equal(saved?.slackStatus, "sent");
});

test("fails Slack notification and rejects invalid state transitions", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-16", "approved");

  await store.create(record);

  await assert.rejects(
    store.claimSlackNotification(
      record.approvalId,
      new Date().toISOString(),
    ),
    /Slack notification cannot start/,
  );

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-160",
      url: "https://example.atlassian.net/browse/TEST-160",
    },
    new Date().toISOString(),
  );

  await store.claimSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  const result = await store.failSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  assert.equal(result.slackStatus, "failed");

  await assert.rejects(
    store.failSlackNotification(
      record.approvalId,
      new Date().toISOString(),
    ),
    /Slack notification cannot fail from status: failed/,
  );
});

test("allows retrying Slack notification after failure", async () => {
  const store = getApprovalStore();
  const record = createRecord("approval-test-17", "approved");

  await store.create(record);

  await store.claimJiraCreation(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.completeJiraCreation(
    record.approvalId,
    {
      success: true,
      ticketId: "TEST-170",
      url: "https://example.atlassian.net/browse/TEST-170",
    },
    new Date().toISOString(),
  );

  await store.claimSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  await store.failSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  const result = await store.claimSlackNotification(
    record.approvalId,
    new Date().toISOString(),
  );

  assert.equal(result.jiraStatus, "created");
  assert.equal(result.slackStatus, "sending");
});