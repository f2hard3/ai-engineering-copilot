
import type {
  ApprovalRecord,
  CreateApprovalResponse,
  DemoConfigResponse,
  DemoInvestigationResponse,
} from "./types";

const ACCESS_TOKEN_KEY = "api_access_token";

export function getApiAccessToken(): string {
  return sessionStorage.getItem(ACCESS_TOKEN_KEY) ?? "";
}

export function setApiAccessToken(token: string): void {
  sessionStorage.setItem(ACCESS_TOKEN_KEY, token);
}

export function clearApiAccessToken(): void {
  sessionStorage.removeItem(ACCESS_TOKEN_KEY);
}

async function request<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const token = getApiAccessToken();

  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options?.headers,
    },
  });

  const data: unknown = await response.json().catch(() => null);

  if (!response.ok) {
    const message =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof data.error === "string"
        ? data.error
        : `Request failed: ${response.status}`;

    throw new Error(message);
  }

  return data as T;
}

export function createBugApproval(
  bugReport: string,
): Promise<CreateApprovalResponse> {
  return request<CreateApprovalResponse>("/bugs/investigate", {
    method: "POST",
    body: JSON.stringify({ bugReport }),
  });
}

export function getApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>(`/approvals/${approvalId}`);
}

export function approveApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>(`/approvals/${approvalId}/approve`, {
    method: "POST",
  });
}

export function rejectApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>(`/approvals/${approvalId}/reject`, {
    method: "POST",
  });
}

export function executeApproval(
  approvalId: string,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>(`/approvals/${approvalId}/execute`, {
    method: "POST",
  });
}

export async function getDemoConfig(): Promise<DemoConfigResponse> {
  try {
    const response = await fetch("/demo/config");
    if (!response.ok) {
      return {
        publicDemoMode: false,
        jiraExecutionEnabled: false,
        slackNotificationEnabled: false,
      };
    }

    return (await response.json()) as DemoConfigResponse;
  } catch {
    return {
      publicDemoMode: false,
      jiraExecutionEnabled: false,
      slackNotificationEnabled: false,
    };
  }
}

export async function investigateBugDemo(
  bugReport: string,
): Promise<DemoInvestigationResponse> {
  const response = await fetch("/demo/investigate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ bugReport }),
  });

  const data: unknown = await response.json().catch(() => null);

  if (!response.ok) {
    const message =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof data.error === "string"
        ? data.error
        : `Request failed: ${response.status}`;

    throw new Error(message);
  }

  return data as DemoInvestigationResponse;
}
