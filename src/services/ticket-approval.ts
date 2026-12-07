import type { TicketValidationResult } from "./jira-ticket.js";

export function canCreateJiraTicket(
  validation: TicketValidationResult,
): boolean {
  return !validation.findings.some(
    (finding) => finding.status === "unsupported",
  );
}