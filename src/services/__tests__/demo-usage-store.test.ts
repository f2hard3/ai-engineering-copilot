import assert from "node:assert/strict";
import { test } from "node:test";
import type { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";

import {
  DynamoDemoUsageStore,
  MemoryDemoUsageStore,
  getUtcDateKey,
  hashClientIp,
} from "../demo-usage-store.js";

test("DynamoDemoUsageStore sends single TransactWriteCommand with hashed IP and ClientRequestToken", async () => {
  const sentCommands: TransactWriteCommand[] = [];
  const store = new DynamoDemoUsageStore({
    tableName: "copilot-demo-usage",
    hashSalt: "test-salt",
    client: {
      async send(command) {
        sentCommands.push(command);
        return {};
      },
    },
  });

  const now = new Date("2026-12-07T12:00:00.000Z");
  const result = await store.consume({
    clientIp: "203.0.113.10",
    ipDailyLimit: 5,
    globalDailyLimit: 25,
    idempotencyKey: "req-123",
    now,
  });

  assert.deepEqual(result, { allowed: true });
  assert.equal(sentCommands.length, 1);

  const input = sentCommands[0]!.input;
  assert.ok(input.ClientRequestToken);
  assert.equal(input.TransactItems?.length, 2);

  const ipUpdate = input.TransactItems?.[0]?.Update;
  const globalUpdate = input.TransactItems?.[1]?.Update;
  const expectedHash = hashClientIp("203.0.113.10", "test-salt");

  assert.equal(ipUpdate?.Key?.pk, `IP#${expectedHash}#2026-12-07`);
  assert.equal((ipUpdate?.Key?.pk as string).includes("203.0.113.10"), false);
  assert.equal(ipUpdate?.ExpressionAttributeValues?.[":limit"], 5);
  assert.equal(globalUpdate?.Key?.pk, "GLOBAL#2026-12-07");
  assert.equal(globalUpdate?.ExpressionAttributeValues?.[":limit"], 25);
});

test("DynamoDemoUsageStore returns ip limit failure when first transaction item fails", async () => {
  const store = new DynamoDemoUsageStore({
    tableName: "copilot-demo-usage",
    client: {
      async send() {
        const err = new Error("Transaction cancelled") as Error & {
          CancellationReasons?: Array<{ Code?: string }>;
        };
        err.name = "TransactionCanceledException";
        err.CancellationReasons = [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ];
        throw err;
      },
    },
  });

  const result = await store.consume({
    clientIp: "203.0.113.10",
    ipDailyLimit: 5,
    globalDailyLimit: 25,
    now: new Date("2026-12-07T23:59:00.000Z"),
  });

  assert.deepEqual(result, {
    allowed: false,
    scope: "ip",
    retryAfterSeconds: 60,
  });
});

test("DynamoDemoUsageStore returns global limit failure when second transaction item fails", async () => {
  const store = new DynamoDemoUsageStore({
    tableName: "copilot-demo-usage",
    client: {
      async send() {
        const err = new Error("Transaction cancelled") as Error & {
          CancellationReasons?: Array<{ Code?: string }>;
        };
        err.name = "TransactionCanceledException";
        err.CancellationReasons = [
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ];
        throw err;
      },
    },
  });

  const result = await store.consume({
    clientIp: "203.0.113.10",
    ipDailyLimit: 5,
    globalDailyLimit: 25,
    now: new Date("2026-12-07T23:59:30.000Z"),
  });

  assert.deepEqual(result, {
    allowed: false,
    scope: "global",
    retryAfterSeconds: 30,
  });
});

test("MemoryDemoUsageStore resets daily counters at UTC midnight and honors idempotency keys", async () => {
  const store = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  const day1 = new Date("2026-12-07T23:59:59.000Z");
  const day2 = new Date("2026-12-08T00:00:00.000Z");

  assert.equal(getUtcDateKey(day1), "2026-12-07");
  assert.equal(getUtcDateKey(day2), "2026-12-08");

  const first = await store.consume({
    clientIp: "198.51.100.1",
    ipDailyLimit: 1,
    globalDailyLimit: 5,
    idempotencyKey: "same-key",
    now: day1,
  });
  const retry = await store.consume({
    clientIp: "198.51.100.1",
    ipDailyLimit: 1,
    globalDailyLimit: 5,
    idempotencyKey: "same-key",
    now: day1,
  });
  const blocked = await store.consume({
    clientIp: "198.51.100.1",
    ipDailyLimit: 1,
    globalDailyLimit: 5,
    now: day1,
  });
  const nextUtcDay = await store.consume({
    clientIp: "198.51.100.1",
    ipDailyLimit: 1,
    globalDailyLimit: 5,
    now: day2,
  });

  assert.deepEqual(first, { allowed: true });
  assert.deepEqual(retry, { allowed: true });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(nextUtcDay, { allowed: true });
});

test("MemoryDemoUsageStore enforces exact limits under concurrent requests", async () => {
  const store = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  const now = new Date("2026-12-07T12:00:00.000Z");

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      store.consume({
        clientIp: `198.51.100.${index % 2}`,
        ipDailyLimit: 3,
        globalDailyLimit: 4,
        now,
      }),
    ),
  );

  const allowedCount = results.filter((item) => item.allowed).length;
  const rejectedCount = results.filter((item) => !item.allowed).length;

  assert.equal(allowedCount, 4);
  assert.equal(rejectedCount, 6);
});
