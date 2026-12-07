import type { IncomingMessage, ServerResponse } from "node:http";
import { createBugApproval } from "../services/approval-service.js";
import { logError, logInfo } from "../lib/logger.js";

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

const MAX_REQUEST_BODY_SIZE = 1024 * 1024;

async function readJsonBody(
  req: IncomingMessage,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalSize = 0;

  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);

    totalSize += buffer.length;

    if (totalSize > MAX_REQUEST_BODY_SIZE) {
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

export async function handleBugRoute(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): Promise<void> {
  const startedAt = Date.now();

  if (req.method !== "POST") {
    logInfo("Method not allowed", {
      requestId,
      method: req.method,
      path: req.url,
      statusCode: 405,
    });

    res.writeHead(405, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "Method not allowed",
      }),
    );

    return;
  }

  try {
    const body = await readJsonBody(req);

    if (
      typeof body !== "object" ||
      body === null ||
      !("bugReport" in body) ||
      typeof body.bugReport !== "string" ||
      body.bugReport.trim().length === 0
    ) {
      logInfo("Invalid bug investigation request", {
        requestId,
        statusCode: 400,
        reason: "bugReport is missing or invalid",
      });

      res.writeHead(400, {
        "Content-Type": "application/json",
      });

      res.end(
        JSON.stringify({
          error: "bugReport is required",
        }),
      );

      return;
    }

    logInfo("Bug investigation started", {
      requestId,
    });

    const approvalRecord = await createBugApproval(
      body.bugReport,
    );

    logInfo("Bug investigation completed and approval created", {
      requestId,
      approvalId: approvalRecord.approvalId,
      statusCode: 200,
      durationMs: Date.now() - startedAt,
    });

    res.writeHead(200, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        approvalId: approvalRecord.approvalId,
        status: approvalRecord.status,
      }),
    );
  } catch (error) {
    if (error instanceof InvalidJsonError) {
      logInfo("Invalid JSON request body", {
        requestId,
        statusCode: 400,
        durationMs: Date.now() - startedAt,
      });

      res.writeHead(400, {
        "Content-Type": "application/json",
      });

      res.end(
        JSON.stringify({
          error: "Invalid JSON request body",
        }),
      );

      return;
    }

    if (error instanceof PayloadTooLargeError) {
      logInfo("Request body too large", {
        requestId,
        statusCode: 413,
        durationMs: Date.now() - startedAt,
      });

      res.writeHead(413, {
        "Content-Type": "application/json",
      });

      res.end(
        JSON.stringify({
          error: "Request body too large",
        }),
      );

      return;
    }

    logError("Bug workflow failed", error, {
      requestId,
      durationMs: Date.now() - startedAt,
    });

    res.writeHead(500, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "Bug workflow failed",
      }),
    );
  }
}