import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { parseTrustedProxyIps, resolveClientIp } from "../lib/client-ip.js";
import { logInfo } from "../lib/logger.js";
import {
  handleApprovalActionRoute,
  handleApprovalRoute,
} from "../routes/approval.js";
import { handleBugRoute } from "../routes/bug.js";
import {
  createDemoInvestigateHandler,
  handleDemoConfigRoute,
  type DemoRouteDependencies,
} from "../routes/demo.js";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;

type RateLimitEntry = {
  count: number;
  windowStartedAt: number;
};

export type AppServerOptions = {
  demoDeps?: DemoRouteDependencies;
  isPublicDemoMode?: () => boolean;
  trustProxy?: boolean;
  trustedProxies?: string[];
  getApiAccessToken?: () => string | undefined;
};

/** Creates the HTTP request listener with burst rate limiting, optional public demo routes, and Bearer auth. */
export function createAppRequestListener(options?: AppServerOptions) {
  const isProduction = process.env.NODE_ENV === "production";
  const trustProxy =
    options?.trustProxy ?? process.env.TRUST_PROXY === "true";
  const trustedProxies =
    options?.trustedProxies !== undefined
      ? options.trustedProxies
      : process.env.TRUSTED_PROXY_IPS !== undefined
        ? parseTrustedProxyIps(process.env.TRUSTED_PROXY_IPS)
        : undefined;

  if (
    isProduction &&
    trustProxy &&
    (!trustedProxies || trustedProxies.length === 0)
  ) {
    throw new Error(
      "TRUSTED_PROXY_IPS is required when TRUST_PROXY=true in production.",
    );
  }

  const rateLimitStore = new Map<string, RateLimitEntry>();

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

  const handleDemoInvestigateRoute = createDemoInvestigateHandler(
    options?.demoDeps,
  );

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = randomUUID();

    res.setHeader("X-Request-Id", requestId);

    const clientKey = resolveClientIp(req, {
      trustProxy,
      allowPrivateFallback: !isProduction,
      ...(trustedProxies !== undefined ? { trustedProxies } : {}),
    });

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

    const publicDemoMode =
      options?.isPublicDemoMode?.() ??
      process.env.PUBLIC_DEMO_MODE === "true";

    if (publicDemoMode && req.url === "/demo/config") {
      handleDemoConfigRoute(req, res, requestId);
      return;
    }

    if (publicDemoMode && req.url === "/demo/investigate") {
      await handleDemoInvestigateRoute(req, res, requestId, clientKey);
      return;
    }

    const expectedToken =
      options?.getApiAccessToken !== undefined
        ? options.getApiAccessToken()
        : process.env.API_ACCESS_TOKEN;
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
  };
}

/** Creates the HTTP server wrapping createAppRequestListener. */
export function createAppServer(options?: AppServerOptions): Server {
  return createServer(createAppRequestListener(options));
}
