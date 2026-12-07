import {
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import type { runBugWorkflow } from "./bug-workflow.js";

export type ApprovalWorkflow = Awaited<
  ReturnType<typeof runBugWorkflow>
>;

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected";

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

export interface ApprovalStore {
  create(record: ApprovalRecord): Promise<void>;
  get(approvalId: string): Promise<ApprovalRecord | null>;
  update(record: ApprovalRecord): Promise<void>;
  approve(approvalId: string, updatedAt: string): Promise<ApprovalRecord>;
  reject(approvalId: string, updatedAt: string): Promise<ApprovalRecord>;
  claimJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  completeJiraCreation(
    approvalId: string,
    jiraResult: NonNullable<ApprovalRecord["jiraResult"]>,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  failJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  claimSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  completeSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  failSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord>;
  listPending(limit?: number): Promise<ApprovalRecord[]>;
}

class MemoryApprovalStore implements ApprovalStore {
  private readonly records = new Map<string, ApprovalRecord>();

  async create(record: ApprovalRecord): Promise<void> {
    if (this.records.has(record.approvalId)) {
      throw new Error("Approval already exists.");
    }

    this.records.set(record.approvalId, structuredClone(record));
  }

  async get(approvalId: string): Promise<ApprovalRecord | null> {
    const record = this.records.get(approvalId);

    return record ? structuredClone(record) : null;
  }

  async update(record: ApprovalRecord): Promise<void> {
    if (!this.records.has(record.approvalId)) {
      throw new Error("Approval not found.");
    }
  
    this.records.set(record.approvalId, structuredClone(record));
  }

  async approve(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);
  
    if (!record) {
      throw new Error("Approval not found.");
    }
  
    if (record.status !== "pending") {
      throw new Error(
        `Approval cannot be approved from status: ${record.status}`,
      );
    }
  
    const approved: ApprovalRecord = {
      ...record,
      status: "approved",
      updatedAt,
    };
  
    this.records.set(approvalId, structuredClone(approved));
  
    return structuredClone(approved);
  }

  async claimJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);
  
    if (!record) {
      throw new Error("Approval not found.");
    }
  
    if (record.status !== "approved") {
      throw new Error("Approval must be approved before Jira creation.");
    }
  
    if (record.jiraStatus !== "not_started") {
      throw new Error(
        `Jira creation cannot start from status: ${record.jiraStatus}`,
      );
    }
  
    const updated: ApprovalRecord = {
      ...record,
      jiraStatus: "creating",
      updatedAt,
    };
  
    this.records.set(approvalId, structuredClone(updated));
  
    return structuredClone(updated);
  }

  async reject(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);

    if (!record) {
      throw new Error("Approval not found.");
    }

    if (record.status !== "pending") {
      throw new Error(
        `Approval cannot be rejected from status: ${record.status}`,
      );
    }

    const rejected: ApprovalRecord = {
      ...record,
      status: "rejected",
      updatedAt,
    };

    this.records.set(approvalId, structuredClone(rejected));

    return structuredClone(rejected);
  }

  async completeJiraCreation(
    approvalId: string,
    jiraResult: NonNullable<ApprovalRecord["jiraResult"]>,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);
  
    if (!record) {
      throw new Error("Approval not found.");
    }
  
    if (record.jiraStatus !== "creating") {
      throw new Error(
        `Jira creation cannot be completed from status: ${record.jiraStatus}`,
      );
    }
  
    const updated: ApprovalRecord = {
      ...record,
      jiraStatus: "created",
      jiraResult,
      updatedAt,
    };
  
    this.records.set(approvalId, structuredClone(updated));
  
    return structuredClone(updated);
  }

  async failJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);
  
    if (!record) {
      throw new Error("Approval not found.");
    }
  
    if (record.jiraStatus !== "creating") {
      throw new Error(
        `Jira creation cannot fail from status: ${record.jiraStatus}`,
      );
    }
  
    const updated: ApprovalRecord = {
      ...record,
      jiraStatus: "failed",
      updatedAt,
    };
  
    this.records.set(approvalId, structuredClone(updated));
  
    return structuredClone(updated);
  }
  
  async claimSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);

    if (!record) {
      throw new Error("Approval not found.");
    }

    if (
      record.jiraStatus !== "created" ||
      !["not_sent", "failed"].includes(record.slackStatus)
    ) {
      throw new Error(
        `Slack notification cannot start from Jira status: ${record.jiraStatus}, Slack status: ${record.slackStatus}`,
      );
    }

    const updated: ApprovalRecord = {
      ...record,
      slackStatus: "sending",
      updatedAt,
    };

    this.records.set(approvalId, structuredClone(updated));

    return structuredClone(updated);
  }

  async completeSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);

    if (!record) {
      throw new Error("Approval not found.");
    }

    if (record.slackStatus !== "sending") {
      throw new Error(
        `Slack notification cannot complete from status: ${record.slackStatus}`,
      );
    }

    const updated: ApprovalRecord = {
      ...record,
      slackStatus: "sent",
      updatedAt,
    };

    this.records.set(approvalId, structuredClone(updated));

    return structuredClone(updated);
  }

  async failSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const record = this.records.get(approvalId);

    if (!record) {
      throw new Error("Approval not found.");
    }

    if (record.slackStatus !== "sending") {
      throw new Error(
        `Slack notification cannot fail from status: ${record.slackStatus}`,
      );
    }

    const updated: ApprovalRecord = {
      ...record,
      slackStatus: "failed",
      updatedAt,
    };

    this.records.set(approvalId, structuredClone(updated));

    return structuredClone(updated);
  }

  async listPending(limit = 50): Promise<ApprovalRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
      .map((record) => structuredClone(record));
  }
}

class DynamoApprovalStore implements ApprovalStore {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(tableName: string) {
    const dynamoClient = new DynamoDBClient({
      region: process.env.AWS_REGION || "ap-southeast-2",
    });

    this.client = DynamoDBDocumentClient.from(dynamoClient);
    this.tableName = tableName;
  }

  async create(record: ApprovalRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: record,
        ConditionExpression: "attribute_not_exists(approvalId)",
      }),
    );
  }

  async get(approvalId: string): Promise<ApprovalRecord | null> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { approvalId },
      }),
    );

    return (result.Item as ApprovalRecord | undefined) ?? null;
  }

  async update(record: ApprovalRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: record,
        ConditionExpression: "attribute_exists(approvalId)",
      }),
    );
  }

  async approve(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression: "SET #status = :approved, updatedAt = :updatedAt",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":pending": "pending",
          ":approved": "approved",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
  
    return result.Attributes as ApprovalRecord;
  }

  async reject(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression: "SET #status = :rejected, updatedAt = :updatedAt",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":pending": "pending",
          ":rejected": "rejected",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    return result.Attributes as ApprovalRecord;
  }

  async claimJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET jiraStatus = :creating, updatedAt = :updatedAt",
        ConditionExpression:
          "#status = :approved AND jiraStatus = :notStarted",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":approved": "approved",
          ":notStarted": "not_started",
          ":creating": "creating",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
  
    return result.Attributes as ApprovalRecord;
  }

  async completeJiraCreation(
    approvalId: string,
    jiraResult: NonNullable<ApprovalRecord["jiraResult"]>,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET jiraStatus = :created, jiraResult = :jiraResult, updatedAt = :updatedAt",
        ConditionExpression: "jiraStatus = :creating",
        ExpressionAttributeValues: {
          ":creating": "creating",
          ":created": "created",
          ":jiraResult": jiraResult,
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
  
    return result.Attributes as ApprovalRecord;
  }

  async failJiraCreation(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET jiraStatus = :failed, updatedAt = :updatedAt",
        ConditionExpression: "jiraStatus = :creating",
        ExpressionAttributeValues: {
          ":creating": "creating",
          ":failed": "failed",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
  
    return result.Attributes as ApprovalRecord;
  }

  async claimSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET slackStatus = :sending, updatedAt = :updatedAt",
        ConditionExpression:
          "jiraStatus = :created AND (#slackStatus = :notSent OR #slackStatus = :failed)",
        ExpressionAttributeNames: {
          "#slackStatus": "slackStatus",
        },
        ExpressionAttributeValues: {
          ":created": "created",
          ":notSent": "not_sent",
          ":failed": "failed",
          ":sending": "sending",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    return result.Attributes as ApprovalRecord;
  }

  async completeSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET slackStatus = :sent, updatedAt = :updatedAt",
        ConditionExpression: "slackStatus = :sending",
        ExpressionAttributeValues: {
          ":sending": "sending",
          ":sent": "sent",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    return result.Attributes as ApprovalRecord;
  }

  async failSlackNotification(
    approvalId: string,
    updatedAt: string,
  ): Promise<ApprovalRecord> {
    const result = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { approvalId },
        UpdateExpression:
          "SET slackStatus = :failed, updatedAt = :updatedAt",
        ConditionExpression: "slackStatus = :sending",
        ExpressionAttributeValues: {
          ":sending": "sending",
          ":failed": "failed",
          ":updatedAt": updatedAt,
        },
        ReturnValues: "ALL_NEW",
      }),
    );

    return result.Attributes as ApprovalRecord;
  }

  async listPending(limit = 50): Promise<ApprovalRecord[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: "status-createdAt-index",
        KeyConditionExpression: "#status = :status",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":status": "pending",
        },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );

    return (result.Items ?? []) as ApprovalRecord[];
  }
}

let approvalStore: ApprovalStore | undefined;

export function getApprovalStore(): ApprovalStore {
  if (approvalStore) {
    return approvalStore;
  }

  if (process.env.NODE_ENV === "production") {
    const tableName = process.env.APPROVALS_TABLE_NAME;

    if (!tableName) {
      throw new Error(
        "APPROVALS_TABLE_NAME is required in production.",
      );
    }

    approvalStore = new DynamoApprovalStore(tableName);
    return approvalStore;
  }

  approvalStore = new MemoryApprovalStore();
  return approvalStore;
}
