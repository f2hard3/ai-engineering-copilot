import type { IncomingMessage, ServerResponse } from "node:http";

import { getApprovalStore } from "../services/approval-store.js";
import {
  approveApproval,
  rejectApproval,
  executeApprovedWorkflow,
} from "../services/approval-service.js";
import { logError, logInfo } from "../lib/logger.js";

export async function handleApprovalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): Promise<void> {
  if (req.method !== "GET") {
    logInfo("Approval method not allowed", {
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

  const match = req.url?.match(/^\/approvals\/([^/]+)$/);

  if (!match) {
    res.writeHead(400, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "approvalId is required",
      }),
    );

    return;
  }

  const approvalId = match[1];

  if (!approvalId) {
    res.writeHead(400, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "approvalId is required",
      }),
    );

    return;
  }

  try {
    const store = getApprovalStore();
    const record = await store.get(approvalId);

    if (!record) {
      logInfo("Approval not found", {
        requestId,
        approvalId,
        statusCode: 404,
      });

      res.writeHead(404, {
        "Content-Type": "application/json",
      });

      res.end(
        JSON.stringify({
          error: "Approval not found",
        }),
      );

      return;
    }

    logInfo("Approval retrieved", {
      requestId,
      approvalId,
      statusCode: 200,
    });

    res.writeHead(200, {
      "Content-Type": "application/json",
    });

    res.end(JSON.stringify(record));
  } catch (error) {
    logError("Approval retrieval failed", error, {
      requestId,
      approvalId,
    });

    res.writeHead(500, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "Approval retrieval failed",
      }),
    );
  }
}

export async function handleApprovalActionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): Promise<void> {
  const match = req.url?.match(
    /^\/approvals\/([^/]+)\/(approve|reject|execute)$/,
  );

  const approvalId = match?.[1];
  const action = match?.[2];

  if (!approvalId || !action) {
    res.writeHead(400, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: "Invalid approval action request",
      }),
    );

    return;
  }

  if (req.method !== "POST") {
    logInfo("Approval action method not allowed", {
      requestId,
      method: req.method,
      path: req.url,
      approvalId,
      action,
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
    const record =
      action === "approve"
        ? await approveApproval(approvalId)
        : action === "reject"
          ? await rejectApproval(approvalId)
          : await executeApprovedWorkflow(approvalId);

    logInfo("Approval action completed", {
      requestId,
      approvalId,
      action,
      status: record.status,
      statusCode: 200,
    });

    res.writeHead(200, {
      "Content-Type": "application/json",
    });

    res.end(JSON.stringify(record));
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown error";

    const statusCode =
      message === "Approval not found." ? 404 : 409;

    logError("Approval action failed", error, {
      requestId,
      approvalId,
      action,
      statusCode,
    });

    res.writeHead(statusCode, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        error: message,
      }),
    );
  }
}