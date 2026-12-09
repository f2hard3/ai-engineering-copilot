import type OpenAI from "openai";

import { openai, model } from "../lib/openai.js";
import { throwIfAborted, toOpenAiRequestOptions } from "../lib/abort.js";
import { logInfo } from "../lib/logger.js";
import { logError } from "../lib/logger.js";
import {
  GitHubCodeToolResultSchema,
  GitHubFileToolResultSchema,
  GitHubIssuesToolResultSchema,
  GitHubPullRequestsToolResultSchema,
  type GitHubCodeToolResult,
  type GitHubFileToolResult,
  type GitHubIssuesToolResult,
  type GitHubPullRequestsToolResult,
} from "../integrations/github/client.js";
import type { RetrievedChunk } from "../rag/retrieval.js";
import { callMcpTool } from "../mcp/client.js";

export type InvestigationEvidence = {
  tool:
    | "search_github_code"
    | "search_github_issues"
    | "search_github_pull_requests"
    | "get_github_file";
  arguments: string;
  result:
    | GitHubCodeToolResult
    | GitHubIssuesToolResult
    | GitHubPullRequestsToolResult
    | GitHubFileToolResult;
};

export type InvestigationResult = {
  summary: string;
  searchEvidence: InvestigationEvidence[];
  ragEvidence: RetrievedChunk[];
};

const MAX_SEARCH_CALLS = 3;
const MAX_FOLLOW_UP_TURNS = 4;

const SUPPORTED_TOOLS = new Set<InvestigationEvidence["tool"]>([
  "search_github_code",
  "search_github_issues",
  "search_github_pull_requests",
  "get_github_file",
]);

function isSupportedTool(name: string): name is InvestigationEvidence["tool"] {
  return SUPPORTED_TOOLS.has(name as InvestigationEvidence["tool"]);
}

function isSearchToolName(name: InvestigationEvidence["tool"]): boolean {
  return (
    name === "search_github_code" ||
    name === "search_github_issues" ||
    name === "search_github_pull_requests"
  );
}

function buildToolDedupeKey(name: string, rawArguments: string): string {
  try {
    const parsed = JSON.parse(rawArguments) as Record<string, unknown>;
    const sortedEntries = Object.keys(parsed)
      .sort()
      .map((key) => [key, parsed[key]]);
    return `${name}:${JSON.stringify(Object.fromEntries(sortedEntries))}`;
  } catch {
    return `${name}:${rawArguments.trim()}`;
  }
}

function parseToolResult(name: InvestigationEvidence["tool"], result: unknown) {
  switch (name) {
    case "search_github_code":
      return GitHubCodeToolResultSchema.safeParse(result);
    case "search_github_issues":
      return GitHubIssuesToolResultSchema.safeParse(result);
    case "search_github_pull_requests":
      return GitHubPullRequestsToolResultSchema.safeParse(result);
    case "get_github_file":
      return GitHubFileToolResultSchema.safeParse(result);
  }
}

export type InvestigateBugOptions = {
  signal?: AbortSignal;
  deps?: {
    createResponse?: (
      body: OpenAI.Responses.ResponseCreateParamsNonStreaming,
      options?: { signal?: AbortSignal },
    ) => Promise<OpenAI.Responses.Response>;
    callMcpTool?: typeof callMcpTool;
  };
};

const searchTool: OpenAI.Responses.Tool = {
  type: "function",
  name: "search_github_code",
  description:
    "Search repository code for information relevant to a software bug.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Keywords to search for in the code repository.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

const searchIssuesTool: OpenAI.Responses.Tool = {
  type: "function",
  name: "search_github_issues",
  description:
    "Search real GitHub issues for bug reports and related problems in the target repository.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Keywords describing the bug or problem.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

const searchPullRequestsTool = {
  type: "function" as const,
  name: "search_github_pull_requests",
  description:
    "Search GitHub pull requests in the configured repository. Use this to find related fixes, existing implementations, and merged or closed pull requests.",
  parameters: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description:
          "Search terms describing the bug, error message, related code, or possible fix.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  strict: true,
};

const getGitHubFileTool: OpenAI.Responses.Tool = {
  type: "function",
  name: "get_github_file",
  description:
    "Retrieve the contents of a file from the configured GitHub repository. Use a file path returned by GitHub code search whenever possible.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Repository-relative file path, such as lib/handle-request.js.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  strict: true,
};

async function executeTool(
  name: string,
  rawArguments: string,
  runMcpTool: typeof callMcpTool = callMcpTool,
): Promise<unknown> {
  const args = JSON.parse(rawArguments) as Record<string, unknown>;

  return runMcpTool(name, args);
}

export async function investigateBug(
  bugReport: string,
  options?: InvestigateBugOptions,
): Promise<InvestigationResult> {
  const signal = options?.signal;
  const createResponse =
    options?.deps?.createResponse ??
    ((
      body: OpenAI.Responses.ResponseCreateParamsNonStreaming,
      reqOptions?: { signal?: AbortSignal },
    ) => openai.responses.create(body, reqOptions));
  const runMcpTool = options?.deps?.callMcpTool ?? callMcpTool;

  throwIfAborted(signal);

  let searchCalls = 0;
  let followUpTurns = 0;
  const seenToolCalls = new Set<string>();
  const searchEvidence: InvestigationResult["searchEvidence"] = [];

  const openaiStartedAt = Date.now();

  let ragEvidence: RetrievedChunk[] = [];

  const ragStartedAt = Date.now();

  try {
    const ragResult = await runMcpTool("search_knowledge_base", {
      query: bugReport,
      limit: 3,
      minScore: 0.4,
    });

    if (
      typeof ragResult !== "object" ||
      ragResult === null ||
      !("results" in ragResult) ||
      !Array.isArray(ragResult.results)
    ) {
      throw new Error("Invalid RAG result returned by MCP.");
    }

    ragEvidence = ragResult.results as RetrievedChunk[];

    logInfo("RAG retrieval completed", {
      resultCount: ragEvidence.length,
      durationMs: Date.now() - ragStartedAt,
    });
  } catch (error) {
    throwIfAborted(signal);
    logError(
      "RAG retrieval failed; continuing without RAG evidence",
      error,
      {
        durationMs: Date.now() - ragStartedAt,
      },
    );
  }

  throwIfAborted(signal);

  let response = await createResponse({
    model,
    max_output_tokens: 1200,
    instructions: `
      You are a software investigation assistant.
      Use GitHub code search to investigate the reported bug.
      Avoid repeating searches that are unlikely to provide new information.
      Summarize findings using only the information returned by the tools.

      If GitHub search returns zero results, explicitly state
      that no matching code was found.
      Do not present unverified hypotheses as findings.
      Clearly separate evidence, hypotheses, and next steps.
      Do not claim that mock search results are verified repository findings.

      Use both GitHub code search and GitHub issue search when relevant.
      Search issues for related bug reports and prior discussions.
      Do not treat issue titles alone as proof of a root cause.
      Clearly distinguish repository evidence, issue evidence,
      user-reported facts, and hypotheses.

      Use GitHub pull request search when relevant.
      Search for pull requests related to the reported bug, including
      open, closed, and merged pull requests.
      Inspect pull request titles and bodies for relevance.
      Use merged pull requests as evidence of prior changes, but do not
      assume that a merged change fixed the reported bug without supporting evidence.
      If a relevant pull request is found, retrieve and inspect related code
      or tests when useful.

      A search returning zero results only means that no matches were
      found for that specific query. It does not prove that no related
      pull requests exist.

      When the initial pull request search returns zero results, consider
      a second, more specific query using the issue number or distinctive
      terms from the issue title, if the search budget allows.

      Never claim that no related pull requests exist unless the available
      search evidence justifies that conclusion.

      Search strategy:
      - Start with a concise query using the core technical terms.
      - Avoid repeating the same search with only minor wording changes.
      - If results are unrelated, try a different technical term or concept.
      - Evaluate relevance using the issue title and body, not just the issue number.
      - Treat unrelated search results as non-evidence.
      - Stop searching when the remaining search attempts are unlikely
        to provide new information.
      - When code search returns only documentation or lacks implementation
        details, check relevant PR/issue descriptions (or refine code search if
        search budget remains) for referenced .js/.ts implementation or test
        file paths, then call get_github_file (which does not count against the
        search limit) to inspect the actual source code.
      - Use the exact repository-relative path returned or referenced in
        search results.
      - Do not retrieve files when search results are unrelated, no relevant
        implementation path is identified, or existing code evidence is already
        sufficient.
      - Connect retrieved source code with RAG, PR, and issue evidence when
        identifying the root cause. If actual source code was not retrieved,
        explicitly separate verified facts from hypotheses and do not invent
        unverified APIs or behavior.
      - When a minimal regression test is requested for a Fastify bug, directly
        include a minimal runnable fastify.inject() code block in the response
        without asking the user whether to provide code (Fastify instance,
        verified route/parser/schema setup, fastify.inject() request with
        Content-Type and body, expected HTTP status and response assertion).
        Use only APIs verified in retrieved code or tests; if reproduction
        details are incomplete, write code only for the verified parts and
        explicitly note what remains unverified.
    `,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: `
    Bug report:
    ${bugReport}

    Internal knowledge retrieved from the RAG system:
    ${
      ragEvidence.length > 0
        ? ragEvidence
            .map(
              (evidence, index) => `
    [${index + 1}]
    Source: ${evidence.source}
    Score: ${evidence.score.toFixed(4)}
    Content:
    ${evidence.content}
    `,
            )
            .join("\n")
        : "No relevant internal knowledge was found."
    }

    Use the internal knowledge as supporting evidence only.
    Do not treat it as verified repository evidence.
    Distinguish internal knowledge from GitHub evidence and hypotheses.
            `.trim(),
          },
        ],
      },
    ],
    tools: [
      searchTool,
      searchIssuesTool,
      searchPullRequestsTool,
      getGitHubFileTool,
    ],
    tool_choice: "auto",
    parallel_tool_calls: true,
  }, toOpenAiRequestOptions(signal));

  logInfo("OpenAI investigation call completed", {
    durationMs: Date.now() - openaiStartedAt,
    inputTokens: response.usage?.input_tokens,
    outputTokens: response.usage?.output_tokens,
    totalTokens: response.usage?.total_tokens,
  });

  while (true) {
    const functionCalls = response.output.filter(
      (item) => item.type === "function_call",
    );

    if (functionCalls.length === 0) {
      if (!response.output_text || !response.output_text.trim()) {
        throw new Error("Investigation completed with an empty summary.");
      }

      return {
        summary: response.output_text,
        searchEvidence,
        ragEvidence,
      };
    }

    if (followUpTurns >= MAX_FOLLOW_UP_TURNS) {
      logInfo("Investigation follow-up turn limit reached; requesting final summary", {
        followUpTurns,
        pendingToolCalls: functionCalls.length,
      });
      throwIfAborted(signal);

      const limitOutputs: OpenAI.Responses.ResponseInputItem.FunctionCallOutput[] =
        functionCalls.map((call) => ({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify({
            success: false,
            error: "Follow-up turn limit reached.",
          }),
        }));

      const finalResponse = await createResponse(
        {
          model,
          max_output_tokens: 1200,
          instructions:
            "Follow-up tool limit reached. Summarize the investigation using only the evidence already gathered, clearly stating any unverified hypotheses or remaining gaps.",
          previous_response_id: response.id,
          input: limitOutputs,
          tool_choice: "none",
        },
        toOpenAiRequestOptions(signal),
      );

      if (!finalResponse.output_text || !finalResponse.output_text.trim()) {
        throw new Error(
          "Investigation reached follow-up limit without a complete summary.",
        );
      }

      return {
        summary: finalResponse.output_text,
        searchEvidence,
        ragEvidence,
      };
    }

    throwIfAborted(signal);

    type PlannedToolCall =
      | {
          kind: "immediate";
          callId: string;
          output: Record<string, unknown>;
        }
      | {
          kind: "execute";
          call: OpenAI.Responses.ResponseFunctionToolCall;
          toolName: InvestigationEvidence["tool"];
          promise: Promise<unknown>;
        };

    const plannedCalls: PlannedToolCall[] = [];

    for (const call of functionCalls) {
      if (!isSupportedTool(call.name)) {
        plannedCalls.push({
          kind: "immediate",
          callId: call.call_id,
          output: {
            success: false,
            error: `Unsupported search tool: ${call.name}`,
          },
        });
        continue;
      }

      const dedupeKey = buildToolDedupeKey(call.name, call.arguments);
      if (seenToolCalls.has(dedupeKey)) {
        plannedCalls.push({
          kind: "immediate",
          callId: call.call_id,
          output: {
            success: false,
            error: "Duplicate tool call skipped.",
          },
        });
        continue;
      }

      const isSearchTool = isSearchToolName(call.name);
      if (isSearchTool && searchCalls >= MAX_SEARCH_CALLS) {
        plannedCalls.push({
          kind: "immediate",
          callId: call.call_id,
          output: {
            success: false,
            error: "Maximum GitHub search limit reached.",
          },
        });
        continue;
      }

      seenToolCalls.add(dedupeKey);
      if (isSearchTool) {
        searchCalls += 1;
      }

      plannedCalls.push({
        kind: "execute",
        call,
        toolName: call.name,
        promise: executeTool(call.name, call.arguments, runMcpTool),
      });
    }

    const executableCalls = plannedCalls.filter(
      (item): item is Extract<PlannedToolCall, { kind: "execute" }> =>
        item.kind === "execute",
    );

    const settledResults = await Promise.allSettled(
      executableCalls.map((item) => item.promise),
    );

    const toolOutputs: OpenAI.Responses.ResponseInputItem.FunctionCallOutput[] =
      [];

    for (const item of plannedCalls) {
      if (item.kind === "immediate") {
        toolOutputs.push({
          type: "function_call_output",
          call_id: item.callId,
          output: JSON.stringify(item.output),
        });
      }
    }

    for (let index = 0; index < executableCalls.length; index += 1) {
      const { call, toolName } = executableCalls[index]!;
      const settled = settledResults[index]!;

      let result: unknown;
      if (settled.status === "fulfilled") {
        result = settled.value;
      } else {
        logError("GitHub tool execution failed", settled.reason, {
          toolName,
        });
        result = {
          success: false,
          error:
            settled.reason instanceof Error
              ? settled.reason.message
              : "Unexpected tool error.",
        };
      }

      const validation = parseToolResult(toolName, result);

      if (!validation.success) {
        console.error(`Invalid result returned by ${toolName}`);

        toolOutputs.push({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify({
            success: false,
            error: "Tool returned an invalid result format.",
          }),
        });

        continue;
      }

      searchEvidence.push({
        tool: toolName,
        arguments: call.arguments,
        result: validation.data,
      });

      toolOutputs.push({
        type: "function_call_output",
        call_id: call.call_id,
        output: JSON.stringify(validation.data),
      });
    }

    const followUpStartedAt = Date.now();
    throwIfAborted(signal);
    followUpTurns += 1;

    response = await createResponse({
      model,
      max_output_tokens: 1200,
      instructions: `
        You are a software investigation assistant.
        Use search results to summarize the investigation.
        If the search limit has been reached, stop issuing search_* calls,
        but you may still call get_github_file (in parallel if multiple
        paths are needed; it does not count against the search limit) when
        relevant .js/.ts implementation or test paths were found in code, PR,
        or issue results and code-level evidence is still insufficient.
        Do not retrieve files unnecessarily when existing code evidence is
        already sufficient or when no relevant implementation path was found.
        If GitHub search returns zero results, explicitly state
        that no matching code was found.
        Do not present unverified hypotheses as findings.
        Clearly separate evidence, hypotheses, and next steps.
        Do not claim that mock search results are verified repository findings.

        Use both GitHub code search and GitHub issue search when relevant.
        Search issues for related bug reports and prior discussions.
        Do not treat issue titles alone as proof of a root cause.
        Clearly distinguish repository evidence, issue evidence,
        user-reported facts, and hypotheses.

        Use GitHub pull request search results when evaluating prior fixes.
        Distinguish open, closed, and merged pull requests.
        Do not claim that a pull request fixed the reported bug unless
        the available evidence supports that conclusion.
        Mention relevant pull requests with their numbers and URLs.

        When reporting search results, describe exactly what was searched
        and what the search returned.

        Distinguish "no results found for this query" from
        "no related pull requests exist."

        Do not describe tests or files as missing merely because a file
        retrieval attempt returned 404. Verify the repository path before
        drawing conclusions about file availability.

        When summarizing:
        - Mention only issues that are relevant to the reported problem.
        - If all issue results are unrelated, explicitly say so.
        - Never infer that an issue is relevant merely because it was returned.
        - Connect retrieved source code with RAG, PR, and issue evidence; if
          source files were not retrieved, clearly distinguish verified facts
          from hypotheses and never fabricate unverified APIs or behavior.
        - When proposing a Fastify regression test, directly include a minimal
          runnable fastify.inject() code block in the summary without asking
          the user if they want code (Fastify instance, verified
          route/parser/schema setup, fastify.inject() request with Content-Type
          and body, expected HTTP status and response assertion). Use only
          APIs verified in retrieved files or tests; do not invent unverified
          plugins or options, and if reproduction details are incomplete, show
          code only for the verified parts while noting unverified assumptions.
      `,
      previous_response_id: response.id,
      input: toolOutputs,
      tools: [
        searchTool,
        searchIssuesTool,
        searchPullRequestsTool,
        getGitHubFileTool,
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
    }, toOpenAiRequestOptions(signal));

    logInfo("OpenAI follow-up call completed", {
      durationMs: Date.now() - followUpStartedAt,
      inputTokens: response.usage?.input_tokens,
      outputTokens: response.usage?.output_tokens,
      totalTokens: response.usage?.total_tokens,
    });
  }
}