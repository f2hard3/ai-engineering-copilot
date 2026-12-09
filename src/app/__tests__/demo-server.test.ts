import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import {
  createAppRequestListener,
  type AppServerOptions,
} from "../create-server.js";
import { MemoryDemoUsageStore } from "../../services/demo-usage-store.js";
import { runBugWorkflow } from "../../services/bug-workflow.js";

function createMockWorkflow() {
  return async (bugReport: string) => ({
    bugReport,
    investigation: {
      summary: "Mock investigation summary",
      searchEvidence: [],
      ragEvidence: [],
    },
    ticket: {
      title: "Mock ticket title",
      description: "Mock ticket description",
      priority: "medium" as const,
    },
    validation: {
      findings: [],
      summary: "Mock validation summary",
    },
  });
}

async function invokeRequest(
  listener: ReturnType<typeof createAppRequestListener>,
  params: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
    remoteAddress?: string;
  },
): Promise<{ status: number; json: () => unknown }> {
  const socketStream = new PassThrough() as PassThrough & {
    remoteAddress?: string;
  };
  socketStream.remoteAddress = params.remoteAddress ?? "203.0.113.50";

  const req = new IncomingMessage(socketStream as unknown as Socket);
  req.method = params.method;
  req.url = params.url;
  req.headers = Object.fromEntries(
    Object.entries(params.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );

  if (params.body !== undefined) {
    req.push(params.body);
  }
  req.push(null);

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const resSocket = new PassThrough();
  resSocket.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.assignSocket(resSocket as unknown as Socket);

  const finished = new Promise<void>((resolve) => {
    res.on("finish", () => resolve());
  });

  await listener(req, res);
  await finished;
  res.detachSocket(resSocket as unknown as Socket);
  resSocket.destroy();
  socketStream.destroy();

  const raw = Buffer.concat(chunks).toString("utf8");
  const bodyStart = raw.indexOf("\r\n\r\n");
  const bodyText = bodyStart >= 0 ? raw.slice(bodyStart + 4) : raw;

  return {
    status: res.statusCode,
    json: () => JSON.parse(bodyText),
  };
}

function createListener(options: AppServerOptions) {
  return createAppRequestListener(options);
}

test("public demo endpoints work without Bearer auth while admin endpoints still return 401", async () => {
  const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  const listener = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    trustProxy: false,
    demoDeps: {
      usageStore,
      runWorkflow: createMockWorkflow(),
      ipDailyLimit: 5,
      globalDailyLimit: 25,
    },
  });

  const configRes = await invokeRequest(listener, {
    method: "GET",
    url: "/demo/config",
  });
  assert.equal(configRes.status, 200);
  assert.deepEqual(configRes.json(), {
    publicDemoMode: true,
    jiraExecutionEnabled: false,
    slackNotificationEnabled: false,
  });

  const demoRes = await invokeRequest(listener, {
    method: "POST",
    url: "/demo/investigate",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bugReport: "Login button throws 500 error in Safari browser.",
    }),
  });
  assert.equal(demoRes.status, 200);
  const demoBody = demoRes.json() as { demo: boolean };
  assert.equal(demoBody.demo, true);

  const adminBugRes = await invokeRequest(listener, {
    method: "POST",
    url: "/bugs/investigate",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bugReport: "Login button throws 500 error in Safari browser.",
    }),
  });
  assert.equal(adminBugRes.status, 401);

  const adminApprovalGet = await invokeRequest(listener, {
    method: "GET",
    url: "/approvals/some-id",
  });
  assert.equal(adminApprovalGet.status, 401);

  const adminExecute = await invokeRequest(listener, {
    method: "POST",
    url: "/approvals/some-id/execute",
  });
  assert.equal(adminExecute.status, 401);
});

test("spoofed X-Forwarded-For is ignored when trustProxy is disabled", async () => {
  const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  const listener = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    trustProxy: false,
    demoDeps: {
      usageStore,
      runWorkflow: createMockWorkflow(),
      ipDailyLimit: 1,
      globalDailyLimit: 10,
    },
  });

  const first = await invokeRequest(listener, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "203.0.113.99",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "1.1.1.1",
    },
    body: JSON.stringify({
      bugReport: "First bug report with spoofed header 1.",
    }),
  });
  assert.equal(first.status, 200);

  const second = await invokeRequest(listener, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "203.0.113.99",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "2.2.2.2",
    },
    body: JSON.stringify({
      bugReport: "Second bug report with different spoofed header.",
    }),
  });
  assert.equal(second.status, 429);
});

test("demo investigate validates input schema and enforces global concurrent limits", async () => {
  const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  const listener = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    trustProxy: true,
    demoDeps: {
      usageStore,
      runWorkflow: createMockWorkflow(),
      ipDailyLimit: 5,
      globalDailyLimit: 2,
      maxConcurrency: 4,
    },
  });

  const rejectedField = await invokeRequest(listener, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "172.18.0.2",
    headers: {
      "Content-Type": "application/json",
      "X-Real-IP": "198.51.100.1",
    },
    body: JSON.stringify({
      bugReport: "Valid bug report length for validation.",
      repo: "evil/repo",
    }),
  });
  assert.equal(rejectedField.status, 400);

  const responses = await Promise.all(
    [1, 2, 3, 4].map((index) =>
      invokeRequest(listener, {
        method: "POST",
        url: "/demo/investigate",
        remoteAddress: "172.18.0.2",
        headers: {
          "Content-Type": "application/json",
          "X-Real-IP": `198.51.100.${index}`,
        },
        body: JSON.stringify({
          bugReport: `Concurrent bug investigation request number ${index}.`,
        }),
      }),
    ),
  );

  const statuses = responses.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, 2);
  assert.equal(statuses.filter((s) => s === 429).length, 2);
});

test("usage counters persist across backend server restarts when backed by shared store", async () => {
  const sharedUsageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });

  const listener1 = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    demoDeps: {
      usageStore: sharedUsageStore,
      runWorkflow: createMockWorkflow(),
      ipDailyLimit: 1,
      globalDailyLimit: 10,
    },
  });

  const res1 = await invokeRequest(listener1, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "203.0.113.77",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bugReport: "Bug report before backend container restart.",
    }),
  });
  assert.equal(res1.status, 200);

  const listener2 = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    demoDeps: {
      usageStore: sharedUsageStore,
      runWorkflow: createMockWorkflow(),
      ipDailyLimit: 1,
      globalDailyLimit: 10,
    },
  });

  const res2 = await invokeRequest(listener2, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "203.0.113.77",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bugReport: "Bug report after backend container restart.",
    }),
  });
  assert.equal(res2.status, 429);
});

test("TRUSTED_PROXY_IPS allowlist trusts only listed proxy IPs and ignores unlisted private IPs", async () => {
  const prevTrustProxy = process.env.TRUST_PROXY;
  const prevTrustedProxyIps = process.env.TRUSTED_PROXY_IPS;

  process.env.TRUST_PROXY = "true";
  process.env.TRUSTED_PROXY_IPS = " 172.18.0.10 , , 172.18.0.11 ";

  try {
    const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
    const listener = createListener({
      isPublicDemoMode: () => true,
      getApiAccessToken: () => "super-secret-admin-token",
      demoDeps: {
        usageStore,
        runWorkflow: createMockWorkflow(),
        ipDailyLimit: 1,
        globalDailyLimit: 10,
      },
    });

    // Allowed proxy IP (172.18.0.10) forwards distinct client IPs via X-Real-IP
    const fromAllowed1 = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "172.18.0.10",
      headers: {
        "Content-Type": "application/json",
        "X-Real-IP": "198.51.100.10",
      },
      body: JSON.stringify({
        bugReport: "Bug report via allowlisted proxy IP 1.",
      }),
    });
    assert.equal(fromAllowed1.status, 200);

    const fromAllowed2 = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "172.18.0.10",
      headers: {
        "Content-Type": "application/json",
        "X-Real-IP": "198.51.100.11",
      },
      body: JSON.stringify({
        bugReport: "Bug report via allowlisted proxy IP 2.",
      }),
    });
    assert.equal(fromAllowed2.status, 200);

    // Unlisted private IP (172.18.0.99) spoofs X-Real-IP and X-Forwarded-For: headers must be ignored
    const fromUnlisted1 = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "172.18.0.99",
      headers: {
        "Content-Type": "application/json",
        "X-Real-IP": "198.51.100.20",
        "X-Forwarded-For": "198.51.100.20",
      },
      body: JSON.stringify({
        bugReport: "First bug report from unlisted private IP.",
      }),
    });
    assert.equal(fromUnlisted1.status, 200);

    const fromUnlisted2 = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "172.18.0.99",
      headers: {
        "Content-Type": "application/json",
        "X-Real-IP": "198.51.100.21",
        "X-Forwarded-For": "198.51.100.21",
      },
      body: JSON.stringify({
        bugReport: "Second bug report from same unlisted private IP.",
      }),
    });
    assert.equal(fromUnlisted2.status, 429);
  } finally {
    if (prevTrustProxy === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = prevTrustProxy;
    }

    if (prevTrustedProxyIps === undefined) {
      delete process.env.TRUSTED_PROXY_IPS;
    } else {
      process.env.TRUSTED_PROXY_IPS = prevTrustedProxyIps;
    }
  }
});

test("createAppRequestListener fails at startup in production when TRUST_PROXY=true without TRUSTED_PROXY_IPS", () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevTrustProxy = process.env.TRUST_PROXY;
  const prevTrustedProxyIps = process.env.TRUSTED_PROXY_IPS;

  process.env.NODE_ENV = "production";
  process.env.TRUST_PROXY = "true";

  try {
    delete process.env.TRUSTED_PROXY_IPS;
    assert.throws(
      () => createAppRequestListener(),
      /TRUSTED_PROXY_IPS is required when TRUST_PROXY=true in production/,
    );

    process.env.TRUSTED_PROXY_IPS = " ,  ";
    assert.throws(
      () => createAppRequestListener(),
      /TRUSTED_PROXY_IPS is required when TRUST_PROXY=true in production/,
    );
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }

    if (prevTrustProxy === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = prevTrustProxy;
    }

    if (prevTrustedProxyIps === undefined) {
      delete process.env.TRUSTED_PROXY_IPS;
    } else {
      process.env.TRUSTED_PROXY_IPS = prevTrustedProxyIps;
    }
  }
});

test("demo investigate aborts workflow signal on timeout, keeps concurrency slot until settled, and prevents unhandledRejection", async () => {
  const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  let capturedSignal: AbortSignal | undefined;
  let releaseLateReject!: () => void;
  const lateRejectGate = new Promise<void>((resolve) => {
    releaseLateReject = resolve;
  });

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);

  try {
    const listener = createListener({
      isPublicDemoMode: () => true,
      getApiAccessToken: () => "super-secret-admin-token",
      demoDeps: {
        usageStore,
        maxConcurrency: 1,
        timeoutMs: 25,
        runWorkflow: async (bugReport, options) => {
          capturedSignal = options?.signal;
          if (bugReport.includes("slow-reject")) {
            await lateRejectGate;
            throw new Error("Late background workflow failure");
          }
          return createMockWorkflow()(bugReport);
        },
      },
    });

    const timedOutRes = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "198.51.100.50",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bugReport: "This is a slow-reject bug report to trigger timeout.",
      }),
    });

    assert.equal(timedOutRes.status, 504);
    assert.deepEqual(timedOutRes.json(), { error: "Investigation timed out" });
    assert.ok(capturedSignal, "runWorkflow should receive an AbortSignal");
    assert.equal(capturedSignal.aborted, true);

    // Concurrency slot must remain held until the background workflow promise settles
    const busyRes = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "198.51.100.51",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bugReport: "Second request while timed-out workflow is still settling.",
      }),
    });
    assert.equal(busyRes.status, 503);

    // Settle the background workflow with a late rejection
    releaseLateReject();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(
      unhandledRejections.length,
      0,
      "Late workflow rejection after timeout must not trigger unhandledRejection",
    );

    // Concurrency slot must now be released and normal completion preserves existing response
    const okRes = await invokeRequest(listener, {
      method: "POST",
      url: "/demo/investigate",
      remoteAddress: "198.51.100.52",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bugReport: "Normal fast bug report after slot release.",
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = okRes.json() as { demo: boolean; bugReport: string };
    assert.equal(okBody.demo, true);
    assert.equal(
      okBody.bugReport,
      "Normal fast bug report after slot release.",
    );
    assert.equal(capturedSignal?.aborted, false);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
});

test("demo investigate passes validationMode=local to runWorkflow", async () => {
  const usageStore = new MemoryDemoUsageStore({ hashSalt: "test-salt" });
  let capturedValidationMode: string | undefined;

  const listener = createListener({
    isPublicDemoMode: () => true,
    getApiAccessToken: () => "super-secret-admin-token",
    demoDeps: {
      usageStore,
      runWorkflow: async (bugReport, options) => {
        capturedValidationMode = options?.validationMode;
        return createMockWorkflow()(bugReport);
      },
    },
  });

  const res = await invokeRequest(listener, {
    method: "POST",
    url: "/demo/investigate",
    remoteAddress: "198.51.100.60",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bugReport: "Bug report verifying local validation mode in demo route.",
    }),
  });

  assert.equal(res.status, 200);
  assert.equal(capturedValidationMode, "local");
});

test("runBugWorkflow rejects immediately when passed an already-aborted AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort(new Error("Cancelled before start"));

  await assert.rejects(
    () =>
      runBugWorkflow("Bug report that should abort immediately.", {
        signal: controller.signal,
      }),
    /Cancelled before start/,
  );
});
