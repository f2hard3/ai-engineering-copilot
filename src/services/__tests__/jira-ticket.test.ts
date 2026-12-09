import assert from "node:assert/strict";
import { test } from "node:test";

import type { InvestigationResult } from "../bug-investigation.js";
import { runBugWorkflow } from "../bug-workflow.js";
import { validateJiraTicketLocally } from "../jira-ticket.js";

function createInvestigation(withEvidence: boolean): InvestigationResult {
  return {
    summary: "Likely caused by missing content-type guard.",
    searchEvidence: withEvidence
      ? [
          {
            tool: "search_github_code",
            arguments: "{\"query\":\"content-type\"}",
            result: {
              success: true,
              query: "content-type",
              totalCount: 1,
              items: [{ path: "lib/contentTypeParser.js" }],
            },
          },
        ]
      : [],
    ragEvidence: withEvidence
      ? [
          {
            id: "chunk-1",
            source: "fastify/issues/123",
            score: 0.85,
            content: "Very long raw RAG chunk content that should not be duplicated.",
          },
        ]
      : [],
  };
}

test("validateJiraTicketLocally returns needs_review and never supported even when evidence exists", () => {
  const result = validateJiraTicketLocally(
    {
      title: "Fix unexpected content-type handling",
      description: "Validate content-type header before parsing request body.",
      priority: "medium",
    },
    createInvestigation(true),
  );

  assert.equal(
    result.findings.some((f) => f.status === "supported"),
    false,
  );
  assert.equal(
    result.findings.some((f) => f.status === "unsupported"),
    false,
  );
  assert.equal(
    result.findings.some((f) => f.status === "needs_review"),
    true,
  );
  assert.match(result.summary, /Demo mode: LLM fact-checking skipped/);
});

test("validateJiraTicketLocally returns needs_review when investigation has zero evidence", () => {
  const result = validateJiraTicketLocally(
    {
      title: "Fix unexpected content-type handling",
      description: "Validate content-type header before parsing request body.",
      priority: "high",
    },
    createInvestigation(false),
  );

  assert.equal(
    result.findings.some((f) => f.status === "supported"),
    false,
  );
  const reviewFinding = result.findings.find(
    (f) => f.status === "needs_review",
  );
  assert.ok(reviewFinding);
  assert.match(reviewFinding.reason, /No GitHub search results or RAG chunks/);
  assert.equal(reviewFinding.evidence, "searchEvidence=0, ragEvidence=0");
});

test("validateJiraTicketLocally marks schema violations as unsupported", () => {
  const result = validateJiraTicketLocally(
    {
      title: "   ",
      description: "",
      priority: "medium",
    },
    createInvestigation(false),
  );

  const unsupported = result.findings.filter(
    (f) => f.status === "unsupported",
  );
  assert.equal(unsupported.length, 2);
  assert.equal(
    result.findings.some((f) => f.status === "needs_review"),
    true,
  );
});

test("runBugWorkflow defaults to LLM validation and optimizes proposal input", async () => {
  let llmValidationCalled = false;
  let localValidationCalled = false;
  let capturedProposalInput = "";

  const result = await runBugWorkflow("Bug report for default LLM mode.", {
    deps: {
      investigateBug: async () => createInvestigation(true),
      proposeJiraTicket: async (_bugReport, investigationInput) => {
        capturedProposalInput = investigationInput;
        return {
          title: "Proposed ticket",
          description: "Detailed description",
          priority: "medium",
        };
      },
      validateJiraTicket: async () => {
        llmValidationCalled = true;
        return {
          findings: [],
          summary: "LLM validation summary",
        };
      },
      validateJiraTicketLocally: () => {
        localValidationCalled = true;
        return {
          findings: [],
          summary: "Local validation summary",
        };
      },
    },
  });

  assert.equal(llmValidationCalled, true);
  assert.equal(localValidationCalled, false);
  assert.equal(result.validation.summary, "LLM validation summary");

  const parsedProposalInput = JSON.parse(capturedProposalInput) as {
    summary: string;
    searchEvidence: Array<{ tool: string; result?: unknown }>;
    ragEvidence: Array<{ source: string; content?: unknown }>;
  };
  assert.equal(
    parsedProposalInput.summary,
    "Likely caused by missing content-type guard.",
  );
  assert.equal(parsedProposalInput.searchEvidence[0]?.result, undefined);
  assert.equal(parsedProposalInput.ragEvidence[0]?.content, undefined);
});

test("runBugWorkflow skips LLM validation only when validationMode is local", async () => {
  let llmValidationCalled = false;
  let localValidationCalled = false;

  const result = await runBugWorkflow("Bug report for local demo mode.", {
    validationMode: "local",
    deps: {
      investigateBug: async () => createInvestigation(true),
      proposeJiraTicket: async () => ({
        title: "Proposed ticket",
        description: "Detailed description",
        priority: "medium",
      }),
      validateJiraTicket: async () => {
        llmValidationCalled = true;
        return {
          findings: [],
          summary: "LLM validation summary",
        };
      },
      validateJiraTicketLocally: (ticket, investigation) => {
        localValidationCalled = true;
        return validateJiraTicketLocally(ticket, investigation);
      },
    },
  });

  assert.equal(llmValidationCalled, false);
  assert.equal(localValidationCalled, true);
  assert.match(
    result.validation.summary,
    /Demo mode: LLM fact-checking skipped/,
  );
});
