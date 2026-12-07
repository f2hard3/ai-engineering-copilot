
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { canCreateJiraTicket } from "../ticket-approval.js";
import type { TicketValidationResult } from "../jira-ticket.js";

describe("canCreateJiraTicket", () => {
  it("allows ticket creation when all findings are supported", () => {
    const validation: TicketValidationResult = {
      summary: "All claims are supported.",
      findings: [
        {
          findingType: "claim",
          claim: "The API returns 500 responses.",
          status: "supported",
          reason: "Confirmed by investigation.",
          evidence: "GitHub evidence",
        },
      ],
    };

    assert.equal(canCreateJiraTicket(validation), true);
  });

  it("allows ticket creation when findings need human review", () => {
    const validation: TicketValidationResult = {
      summary: "Some findings need review.",
      findings: [
        {
          findingType: "claim",
          claim: "The root cause is connection pool exhaustion.",
          status: "needs_review",
          reason: "Insufficient evidence.",
          evidence: "No direct confirmation",
        },
      ],
    };

    assert.equal(canCreateJiraTicket(validation), true);
  });

  it("blocks ticket creation when any finding is unsupported", () => {
    const validation: TicketValidationResult = {
      summary: "An unsupported claim was found.",
      findings: [
        {
          findingType: "claim",
          claim: "The API returns 500 responses.",
          status: "supported",
          reason: "Confirmed.",
          evidence: "GitHub evidence",
        },
        {
          findingType: "claim",
          claim: "A deployment caused the regression.",
          status: "unsupported",
          reason: "No deployment evidence.",
          evidence: "No supporting evidence",
        },
      ],
    };

    assert.equal(canCreateJiraTicket(validation), false);
  });

  it("allows ticket creation when there are no findings", () => {
    const validation: TicketValidationResult = {
      summary: "No findings.",
      findings: [],
    };

    assert.equal(canCreateJiraTicket(validation), true);
  });
});
