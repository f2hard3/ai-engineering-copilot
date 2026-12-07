import assert from "node:assert/strict";
import { test } from "node:test";

import { formatJiraSlackMessage } from "../slack-message.js";

test("formats Jira Slack notification consistently", () => {
  const message = formatJiraSlackMessage({
    ticket: {
      title: "500 Error on Login Button Click in Safari Only",
      description: "Login fails in Safari",
      priority: "high",
    },
    jiraResult: {
      success: true,
      ticketId: "SCRUM-9",
      url: "https://example.atlassian.net/browse/SCRUM-9",
    },
    bugReport: "Login fails only in Safari",
  });

  assert.equal(
    message,
    [
      "Jira ticket created successfully",
      "Ticket: <https://example.atlassian.net/browse/SCRUM-9|SCRUM-9>",
      "Priority: high",
      "Summary: 500 Error on Login Button Click in Safari Only",
      "Human approval: approved",
      "Bug: Login fails only in Safari",
    ].join("\n"),
  );
});