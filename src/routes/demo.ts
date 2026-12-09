import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { logError, logInfo } from "../lib/logger.js";
import { runBugWorkflow } from "../services/bug-workflow.js";
import {
  getDemoUsageStore,
  type DemoUsageStore,
} from "../services/demo-usage-store.js";

const MAX_DEMO_BODY_SIZE = 16 * 1024;
const DEFAULT_IP_DAILY_LIMIT = 5;
const DEFAULT_GLOBAL_DAILY_LIMIT = 25;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 45_000;

class InvalidJsonError extends Error {
  constructor() {
    super("Invalid JSON request body");
    this.name = "InvalidJsonError";
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "PayloadTooLargeError";
  }
}

class InvestigationTimeoutError extends Error {
  constructor() {
    super("Demo investigation timed out");
    this.name = "InvestigationTimeoutError";
  }
}

const DemoInvestigateBodySchema = z
  .object({
    bugReport: z
      .string()
      .trim()
      .min(10, "bugReport must be at least 10 characters")
      .max(2000, "bugReport must be at most 2000 characters"),
  })
  .strict();

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function readDemoJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalSize = 0;

  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    totalSize += buffer.length;

    if (totalSize > MAX_DEMO_BODY_SIZE) {
      throw new PayloadTooLargeError();
    }

    chunks.push(buffer);
  }

  const body = Buffer.concat(chunks).toString("utf8");
  if (!body) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new InvalidJsonError();
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new InvestigationTimeoutError());
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export type DemoRouteDependencies = {
  usageStore?: DemoUsageStore;
  runWorkflow?: (
    bugReport: string,
    options?: { signal?: AbortSignal; validationMode?: "llm" | "local" },
  ) => ReturnType<typeof runBugWorkflow>;
  ipDailyLimit?: number;
  globalDailyLimit?: number;
  maxConcurrency?: number;
  timeoutMs?: number;
};

/** Handles GET /demo/config when PUBLIC_DEMO_MODE=true. */
export function handleDemoConfigRoute(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): void {
  if (req.method !== "GET") {
    logInfo("Demo config method not allowed", {
      requestId,
      method: req.method,
      statusCode: 405,
    });
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  sendJson(res, 200, {
    publicDemoMode: true,
    jiraExecutionEnabled: false,
    slackNotificationEnabled: false,
  });
}

/** Creates a hardened POST /demo/investigate handler with concurrency, timeout, and usage limits. */
export function createDemoInvestigateHandler(deps?: DemoRouteDependencies) {
  let activeInvestigations = 0;

  return async function handleDemoInvestigateRoute(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
    clientIp: string,
  ): Promise<void> {
    const startedAt = Date.now();

    if (req.method !== "POST") {
      logInfo("Demo investigate method not allowed", {
        requestId,
        method: req.method,
        statusCode: 405,
      });
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const maxConcurrency =
      deps?.maxConcurrency ??
      parsePositiveInt(
        process.env.PUBLIC_DEMO_MAX_CONCURRENCY,
        DEFAULT_MAX_CONCURRENCY,
      );

    if (activeInvestigations >= maxConcurrency) {
      logInfo("Demo concurrency limit reached", {
        requestId,
        statusCode: 503,
      });
      sendJson(
        res,
        503,
        { error: "Demo service is busy. Please try again shortly." },
        { "Retry-After": "10" },
      );
      return;
    }

    activeInvestigations += 1;
    let slotReleasedByWorkflow = false;

    try {
      const rawBody = await readDemoJsonBody(req);
      const parsed = DemoInvestigateBodySchema.safeParse(rawBody);

      if (!parsed.success) {
        logInfo("Invalid demo investigation request", {
          requestId,
          statusCode: 400,
        });
        sendJson(res, 400, {
          error:
            parsed.error.issues[0]?.message ||
            "Invalid bug investigation request",
        });
        return;
      }

      const ipDailyLimit =
        deps?.ipDailyLimit ??
        parsePositiveInt(
          process.env.PUBLIC_DEMO_IP_LIMIT,
          DEFAULT_IP_DAILY_LIMIT,
        );
      const globalDailyLimit =
        deps?.globalDailyLimit ??
        parsePositiveInt(
          process.env.PUBLIC_DEMO_DAILY_LIMIT,
          DEFAULT_GLOBAL_DAILY_LIMIT,
        );

      const idempotencyHeader = req.headers["idempotency-key"];
      const idempotencyKey =
        typeof idempotencyHeader === "string" ? idempotencyHeader : undefined;

      const usageStore = deps?.usageStore ?? getDemoUsageStore();
      const usageResult = await usageStore.consume({
        clientIp,
        ipDailyLimit,
        globalDailyLimit,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });

      if (!usageResult.allowed) {
        logInfo("Demo usage limit exceeded", {
          requestId,
          scope: usageResult.scope,
          statusCode: 429,
        });
        sendJson(
          res,
          429,
          {
            error:
              usageResult.scope === "global"
                ? "Daily public demo capacity reached. Please try again after UTC midnight."
                : "Daily per-visitor demo limit reached. Please try again after UTC midnight.",
          },
          { "Retry-After": String(usageResult.retryAfterSeconds) },
        );
        return;
      }

      const timeoutMs =
        deps?.timeoutMs ??
        parsePositiveInt(
          process.env.DEMO_INVESTIGATION_TIMEOUT_MS,
          DEFAULT_TIMEOUT_MS,
        );
      const executeWorkflow = deps?.runWorkflow ?? runBugWorkflow;
      const abortController = new AbortController();
      let timedOut = false;

      slotReleasedByWorkflow = true;
      const workflowPromise = executeWorkflow(parsed.data.bugReport, {
        signal: abortController.signal,
        validationMode: "local",
      })
        .then(
          (result) => {
            if (timedOut) {
              logInfo("Demo workflow finished after timeout", {
                requestId,
                aborted: abortController.signal.aborted,
                durationMs: Date.now() - startedAt,
              });
            }
            return result;
          },
          (error) => {
            if (timedOut) {
              logInfo("Demo workflow stopped after timeout", {
                requestId,
                aborted: abortController.signal.aborted,
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
              });
              return undefined as never;
            }
            throw error;
          },
        )
        .finally(() => {
          activeInvestigations -= 1;
        });

      const workflow = await withTimeout(workflowPromise, timeoutMs, () => {
        timedOut = true;
        abortController.abort(new InvestigationTimeoutError());
      });

      logInfo("Demo bug investigation completed", {
        requestId,
        statusCode: 200,
        durationMs: Date.now() - startedAt,
      });

      sendJson(res, 200, {
        ...workflow,
        demo: true,
      });
    } catch (error) {
      if (error instanceof InvalidJsonError) {
        sendJson(res, 400, { error: "Invalid JSON request body" });
        return;
      }

      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "Request body too large" });
        return;
      }

      if (error instanceof InvestigationTimeoutError) {
        logInfo("Demo bug investigation timed out", {
          requestId,
          statusCode: 504,
          durationMs: Date.now() - startedAt,
        });
        sendJson(res, 504, { error: "Investigation timed out" });
        return;
      }

      logError("Demo bug investigation failed", error, {
        requestId,
        durationMs: Date.now() - startedAt,
      });
      sendJson(res, 500, { error: "Demo investigation failed" });
    } finally {
      if (!slotReleasedByWorkflow) {
        activeInvestigations -= 1;
      }
    }
  };
}
