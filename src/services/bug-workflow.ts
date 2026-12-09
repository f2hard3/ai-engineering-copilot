import { investigateBug } from "./bug-investigation.js";
import {
  proposeJiraTicket,
  validateJiraTicket,
  validateJiraTicketLocally,
} from "./jira-ticket.js";
import { logInfo } from "../lib/logger.js";
import { throwIfAborted } from "../lib/abort.js";

export type BugWorkflowValidationMode = "llm" | "local";

export type BugWorkflowOptions = {
  signal?: AbortSignal;
  validationMode?: BugWorkflowValidationMode;
  deps?: {
    investigateBug?: typeof investigateBug;
    proposeJiraTicket?: typeof proposeJiraTicket;
    validateJiraTicket?: typeof validateJiraTicket;
    validateJiraTicketLocally?: typeof validateJiraTicketLocally;
  };
};

export async function runBugWorkflow(
  bugReport: string,
  options?: BugWorkflowOptions,
) {
  const signal = options?.signal;
  const callOptions = signal ? { signal } : undefined;
  const validationMode = options?.validationMode ?? "llm";
  const runInvestigation = options?.deps?.investigateBug ?? investigateBug;
  const runProposal = options?.deps?.proposeJiraTicket ?? proposeJiraTicket;
  const runLlmValidation =
    options?.deps?.validateJiraTicket ?? validateJiraTicket;
  const runLocalValidation =
    options?.deps?.validateJiraTicketLocally ?? validateJiraTicketLocally;

  throwIfAborted(signal);

  const investigationStartedAt = Date.now();

  const investigation = await runInvestigation(bugReport, callOptions);

  logInfo("Bug investigation service completed", {
    durationMs: Date.now() - investigationStartedAt,
  });

  throwIfAborted(signal);

  const ticketProposalStartedAt = Date.now();

  const proposalInvestigationInput = JSON.stringify({
    summary: investigation.summary,
    searchEvidence: investigation.searchEvidence.map((item) => ({
      tool: item.tool,
      arguments: item.arguments,
    })),
    ragEvidence: investigation.ragEvidence.map((item) => ({
      source: item.source,
      score: item.score,
    })),
  });

  const ticket = await runProposal(
    bugReport,
    proposalInvestigationInput,
    callOptions,
  );

  logInfo("Jira ticket proposal completed", {
    durationMs: Date.now() - ticketProposalStartedAt,
  });

  throwIfAborted(signal);

  const ticketValidationStartedAt = Date.now();

  const validation =
    validationMode === "local"
      ? runLocalValidation(ticket, investigation)
      : await runLlmValidation(ticket, bugReport, investigation, callOptions);

  logInfo(
    validationMode === "local"
      ? "Jira ticket local validation completed"
      : "Jira ticket validation completed",
    {
      durationMs: Date.now() - ticketValidationStartedAt,
    },
  );

  return {
    bugReport,
    investigation,
    ticket,
    validation,
  };
}