import { createServer, type IncomingMessage } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { handleBugRoute } from "../routes/bug.js";
import {
  handleApprovalRoute,
  handleApprovalActionRoute,
} from "../routes/approval.js";
import { logInfo } from "../lib/logger.js";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;

type RateLimitEntry = {
  count: number;
  windowStartedAt: number;
};

const rateLimitStore = new Map<string, RateLimitEntry>();

function getClientKey(req: IncomingMessage): string {
  const forwardedFor = req.headers["x-forwarded-for"];

  if (typeof forwardedFor === "string" && forwardedFor.length > 0) {
    return forwardedFor.split(",").at(-1)?.trim() || "unknown";
  }

  return req.socket.remoteAddress || "unknown";
}

function isRateLimited(clientKey: string): boolean {
  const now = Date.now();
  const entry = rateLimitStore.get(clientKey);

  if (!entry || now - entry.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
    rateLimitStore.set(clientKey, {
      count: 1,
      windowStartedAt: now,
    });

    return false;
  }

  entry.count += 1;

  return entry.count > RATE_LIMIT_MAX_REQUESTS;
}

const rateLimitCleanup = setInterval(() => {
  const now = Date.now();

  for (const [clientKey, entry] of rateLimitStore) {
    if (now - entry.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
      rateLimitStore.delete(clientKey);
    }
  }
}, RATE_LIMIT_WINDOW_MS);

rateLimitCleanup.unref();

const server = createServer(async (req, res) => {
  const requestId = randomUUID();

  res.setHeader("X-Request-Id", requestId);

  const clientKey = getClientKey(req);

  if (isRateLimited(clientKey)) {
    logInfo("Rate limit exceeded", {
      requestId,
      method: req.method,
      path: req.url,
      statusCode: 429,
    });

    res.writeHead(429, {
      "Content-Type": "application/json",
      "Retry-After": "60",
    });

    res.end(JSON.stringify({ error: "Too Many Requests" }));
    return;
  }

  const expectedToken = process.env.API_ACCESS_TOKEN;
  const authorization = req.headers.authorization;

  if (process.env.NODE_ENV === "production" && !expectedToken) {
    logInfo("API access token is not configured", {
      requestId,
      statusCode: 500,
    });

    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Server configuration error" }));
    return;
  }

  if (expectedToken) {
    const providedToken = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    const expected = Buffer.from(expectedToken);
    const provided = Buffer.from(providedToken);

    const valid =
      expected.length === provided.length &&
      timingSafeEqual(expected, provided);

    if (!valid) {
      logInfo("Unauthorized API request", {
        requestId,
        method: req.method,
        path: req.url,
        statusCode: 401,
      });

      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": "Bearer",
      });

      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
  }

  if (req.url === "/bugs/investigate") {
    await handleBugRoute(req, res, requestId);
    return;
  }

  if (req.url?.match(/^\/approvals\/[^/]+\/(approve|reject|execute)$/)) {
    await handleApprovalActionRoute(req, res, requestId);
    return;
  }

  if (req.url?.match(/^\/approvals\/[^/]+$/)) {
    await handleApprovalRoute(req, res, requestId);
    return;
  }

  logInfo("Route not found", {
    requestId,
    method: req.method,
    path: req.url,
    statusCode: 404,
  });

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

const port = Number(process.env.PORT || 3000);

server.listen(port, () => {
  logInfo("Server started", {
    port,
    environment: process.env.NODE_ENV || "development",
  });
});
