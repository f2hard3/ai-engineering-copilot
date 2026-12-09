import { createHash, createHmac } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";

export type DemoUsageLimitResult =
  | { allowed: true }
  | {
      allowed: false;
      scope: "ip" | "global";
      retryAfterSeconds: number;
    };

export type ConsumeDemoUsageInput = {
  clientIp: string;
  ipDailyLimit: number;
  globalDailyLimit: number;
  idempotencyKey?: string;
  now?: Date;
};

export interface DemoUsageStore {
  consume(input: ConsumeDemoUsageInput): Promise<DemoUsageLimitResult>;
}

export type TransactClient = {
  send(command: TransactWriteCommand): Promise<unknown>;
};

const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;

/** Returns the UTC date string (YYYY-MM-DD) for daily counter reset keys. */
export function getUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Returns seconds remaining until the next UTC midnight (00:00:00Z). */
export function getSecondsUntilNextUtcMidnight(now: Date = new Date()): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );

  return Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

/** Computes a one-way hash of the client IP so raw IPs are never persisted. */
export function hashClientIp(clientIp: string, salt?: string): string {
  if (salt) {
    return createHmac("sha256", salt).update(clientIp).digest("hex");
  }

  return createHash("sha256").update(clientIp).digest("hex");
}

function formatClientRequestToken(idempotencyKey?: string): string | undefined {
  if (!idempotencyKey || !idempotencyKey.trim()) {
    return undefined;
  }

  // DynamoDB ClientRequestToken accepts 1..36 characters.
  return createHash("sha256")
    .update(idempotencyKey.trim())
    .digest("hex")
    .slice(0, 36);
}

type CancellationReason = {
  Code?: string;
};

function getTransactionCancellationReasons(
  error: unknown,
): CancellationReason[] | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }

  const maybeError = error as {
    name?: unknown;
    CancellationReasons?: unknown;
  };

  if (maybeError.name !== "TransactionCanceledException") {
    return null;
  }

  return Array.isArray(maybeError.CancellationReasons)
    ? (maybeError.CancellationReasons as CancellationReason[])
    : [];
}

/**
 * DynamoDB-backed atomic usage counter using a single TransactWriteItems call
 * to enforce both per-IP and global UTC daily limits.
 */
export class DynamoDemoUsageStore implements DemoUsageStore {
  private readonly client: TransactClient;
  private readonly tableName: string;
  private readonly hashSalt: string | undefined;

  constructor(options: {
    tableName: string;
    client?: TransactClient;
    hashSalt?: string;
  }) {
    if (options.client) {
      this.client = options.client;
    } else {
      const dynamoClient = new DynamoDBClient({
        region: process.env.AWS_REGION || "ap-southeast-2",
      });
      this.client = DynamoDBDocumentClient.from(dynamoClient);
    }

    this.tableName = options.tableName;
    this.hashSalt = options.hashSalt;
  }

  async consume(input: ConsumeDemoUsageInput): Promise<DemoUsageLimitResult> {
    const now = input.now ?? new Date();
    const dateKey = getUtcDateKey(now);
    const ipHash = hashClientIp(input.clientIp, this.hashSalt);
    const ipPk = `IP#${ipHash}#${dateKey}`;
    const globalPk = `GLOBAL#${dateKey}`;
    const expiresAt = Math.floor(now.getTime() / 1000) + SEVEN_DAYS_SECONDS;
    const clientRequestToken = formatClientRequestToken(input.idempotencyKey);

    const command = new TransactWriteCommand({
      ...(clientRequestToken ? { ClientRequestToken: clientRequestToken } : {}),
      TransactItems: [
        {
          Update: {
            TableName: this.tableName,
            Key: { pk: ipPk },
            UpdateExpression:
              "ADD #count :inc SET #expiresAt = if_not_exists(#expiresAt, :expiresAt)",
            ConditionExpression:
              "attribute_not_exists(#count) OR #count < :limit",
            ExpressionAttributeNames: {
              "#count": "count",
              "#expiresAt": "expiresAt",
            },
            ExpressionAttributeValues: {
              ":inc": 1,
              ":limit": input.ipDailyLimit,
              ":expiresAt": expiresAt,
            },
          },
        },
        {
          Update: {
            TableName: this.tableName,
            Key: { pk: globalPk },
            UpdateExpression:
              "ADD #count :inc SET #expiresAt = if_not_exists(#expiresAt, :expiresAt)",
            ConditionExpression:
              "attribute_not_exists(#count) OR #count < :limit",
            ExpressionAttributeNames: {
              "#count": "count",
              "#expiresAt": "expiresAt",
            },
            ExpressionAttributeValues: {
              ":inc": 1,
              ":limit": input.globalDailyLimit,
              ":expiresAt": expiresAt,
            },
          },
        },
      ],
    });

    try {
      await this.client.send(command);
      return { allowed: true };
    } catch (error) {
      const reasons = getTransactionCancellationReasons(error);

      if (!reasons) {
        throw error;
      }

      const retryAfterSeconds = getSecondsUntilNextUtcMidnight(now);

      if (reasons[0]?.Code === "ConditionalCheckFailed") {
        return {
          allowed: false,
          scope: "ip",
          retryAfterSeconds,
        };
      }

      if (reasons[1]?.Code === "ConditionalCheckFailed") {
        return {
          allowed: false,
          scope: "global",
          retryAfterSeconds,
        };
      }

      throw error;
    }
  }
}

/**
 * In-memory atomic usage counter for local development and tests.
 * Mirrors DynamoDemoUsageStore transactional semantics and idempotency keys.
 */
export class MemoryDemoUsageStore implements DemoUsageStore {
  private readonly counts = new Map<string, number>();
  private readonly idempotencyResults = new Map<string, DemoUsageLimitResult>();
  private readonly hashSalt: string | undefined;

  constructor(options?: { hashSalt?: string }) {
    this.hashSalt = options?.hashSalt;
  }

  async consume(input: ConsumeDemoUsageInput): Promise<DemoUsageLimitResult> {
    const token = formatClientRequestToken(input.idempotencyKey);
    if (token) {
      const cached = this.idempotencyResults.get(token);
      if (cached) {
        return cached;
      }
    }

    const now = input.now ?? new Date();
    const dateKey = getUtcDateKey(now);
    const ipHash = hashClientIp(input.clientIp, this.hashSalt);
    const ipPk = `IP#${ipHash}#${dateKey}`;
    const globalPk = `GLOBAL#${dateKey}`;

    const ipCount = this.counts.get(ipPk) ?? 0;
    const globalCount = this.counts.get(globalPk) ?? 0;
    const retryAfterSeconds = getSecondsUntilNextUtcMidnight(now);

    if (ipCount >= input.ipDailyLimit) {
      return {
        allowed: false,
        scope: "ip",
        retryAfterSeconds,
      };
    }

    if (globalCount >= input.globalDailyLimit) {
      return {
        allowed: false,
        scope: "global",
        retryAfterSeconds,
      };
    }

    this.counts.set(ipPk, ipCount + 1);
    this.counts.set(globalPk, globalCount + 1);

    const result: DemoUsageLimitResult = { allowed: true };
    if (token) {
      this.idempotencyResults.set(token, result);
    }

    return result;
  }
}

let demoUsageStore: DemoUsageStore | undefined;

export function getDemoUsageStore(): DemoUsageStore {
  if (demoUsageStore) {
    return demoUsageStore;
  }

  const hashSalt =
    process.env.USAGE_IP_HASH_SALT || process.env.API_ACCESS_TOKEN;

  if (process.env.NODE_ENV === "production") {
    const tableName = process.env.USAGE_TABLE_NAME;

    if (!tableName) {
      throw new Error("USAGE_TABLE_NAME is required in production.");
    }

    demoUsageStore = new DynamoDemoUsageStore({
      tableName,
      ...(hashSalt ? { hashSalt } : {}),
    });
    return demoUsageStore;
  }

  if (process.env.USAGE_TABLE_NAME) {
    demoUsageStore = new DynamoDemoUsageStore({
      tableName: process.env.USAGE_TABLE_NAME,
      ...(hashSalt ? { hashSalt } : {}),
    });
    return demoUsageStore;
  }

  demoUsageStore = new MemoryDemoUsageStore(
    hashSalt ? { hashSalt } : undefined,
  );
  return demoUsageStore;
}
