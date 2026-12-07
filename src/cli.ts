import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import {
  approveApproval,
  createBugApproval,
  executeApprovedWorkflow,
  rejectApproval,
} from "./services/approval-service.js";
import { closeMcpClient } from "./mcp/client.js";
import { canCreateJiraTicket } from "./services/ticket-approval.js";
import { logError } from "./lib/logger.js";


async function confirmAction(message: string): Promise<boolean> {
  const rl = createInterface({ input, output });

  try {
    const answer = await rl.question(`${message} (y/N): `);

    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const bugReport = process.argv.slice(2).join(" ").trim();

  if (!bugReport) {
    console.error("Usage: npx tsx src/cli.ts <bug report>");
    process.exitCode = 1;
    return;
  }

  console.log("Step 1: Investigating the bug...");

  const approvalRecord = await createBugApproval(bugReport);
  const { workflow, approvalId } = approvalRecord;

  console.log(workflow.investigation.summary);

  console.log("\nJira ticket validation:");
  console.log(workflow.validation.summary);

  for (const finding of workflow.validation.findings) {
    console.log(`[${finding.status}] ${finding.claim}`);
  }

  if (!canCreateJiraTicket(workflow.validation)) {
    console.log(
      "\nJira ticket creation blocked because validation found unsupported claims.",
    );

    for (const finding of workflow.validation.findings) {
      if (finding.status === "unsupported") {
        console.log(`- ${finding.claim}`);
        console.log(`  Reason: ${finding.reason}`);
      }
    }

    await rejectApproval(approvalId);

    process.exitCode = 1;
    return;
  }

  const approved = await confirmAction("Create this Jira ticket?");

  if (!approved) {
    await rejectApproval(approvalId);
    console.log("\nJira ticket creation rejected by human.");
    return;
  }

  await approveApproval(approvalId);

  const result = await executeApprovedWorkflow(approvalId);

  console.log("\nFinal result:");
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    logError("Application error", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await closeMcpClient();
    } catch (error) {
      logError("Failed to close MCP client", error);
      process.exitCode = 1;
    }
  });
