
import type { JiraTicketInput } from "../integrations/jira/client.js";

type JiraTicketResult = {
  success: boolean;
  ticketId: string;
  url: string;
};

type FormatJiraSlackMessageInput = {
  ticket: JiraTicketInput;
  jiraResult: JiraTicketResult;
  bugReport: string;
};

export function formatJiraSlackMessage({
  ticket,
  jiraResult,
  bugReport,
}: FormatJiraSlackMessageInput): string {
  return [
    "Jira ticket created successfully",
    `Ticket: <${jiraResult.url}|${jiraResult.ticketId}>`,
    `Priority: ${ticket.priority}`,
    `Summary: ${ticket.title}`,
    "Human approval: approved",
    `Bug: ${bugReport}`,
  ].join("\n");
}