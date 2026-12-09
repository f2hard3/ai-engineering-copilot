import assert from "node:assert/strict";
import { test } from "node:test";
import type OpenAI from "openai";

import { investigateBug } from "../bug-investigation.js";

function makeFunctionCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
): OpenAI.Responses.ResponseFunctionToolCall {
  return {
    id: `fc_${callId}`,
    type: "function_call",
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
}

function makeResponse(
  id: string,
  output: OpenAI.Responses.ResponseOutputItem[],
  outputText = "",
): OpenAI.Responses.Response {
  return {
    id,
    output,
    output_text: outputText,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 120,
    },
  } as unknown as OpenAI.Responses.Response;
}

test("investigateBug enables parallel_tool_calls, executes MCP tools concurrently, preserves partial failures, and maps call_ids", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  let activeTools = 0;
  let maxConcurrentTools = 0;
  const executedTools: string[] = [];

  const result = await investigateBug("Bug with content-type validation.", {
    deps: {
      callMcpTool: async (name, args) => {
        if (name === "search_knowledge_base") {
          return {
            results: [
              {
                id: "rag-1",
                source: "https://github.com/fastify/fastify/issues/7038",
                score: 0.88,
                content: "RAG chunk content",
              },
            ],
          };
        }

        executedTools.push(name);
        activeTools += 1;
        maxConcurrentTools = Math.max(maxConcurrentTools, activeTools);

        try {
          if (name === "search_github_code") {
            await new Promise((r) => setTimeout(r, 30));
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 1,
              incompleteResults: false,
              results: [
                {
                  file: "lib/handle-request.js",
                  url: "https://github.com/fastify/fastify/blob/main/lib/handle-request.js",
                  repository: "fastify/fastify",
                  snippets: ["handleRequest(request, reply)"],
                },
              ],
            };
          }

          if (name === "search_github_issues") {
            await new Promise((r) => setTimeout(r, 10));
            throw new Error("Simulated GitHub issue API failure");
          }

          if (name === "search_github_pull_requests") {
            await new Promise((r) => setTimeout(r, 15));
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 1,
              incompleteResults: false,
              pullRequests: [
                {
                  number: 6957,
                  title: "fix content-type",
                  url: "https://github.com/fastify/fastify/pull/6957",
                  state: "open",
                  body: "Fix body",
                  draft: false,
                  mergedAt: null,
                },
              ],
            };
          }

          throw new Error(`Unexpected tool: ${name}`);
        } finally {
          activeTools -= 1;
        }
      },
      createResponse: async (body) => {
        openAiBodies.push(body);
        if (openAiBodies.length === 1) {
          return makeResponse("resp_1", [
            makeFunctionCall("call_code", "search_github_code", {
              query: "content-type",
            }),
            makeFunctionCall("call_issues", "search_github_issues", {
              query: "content-type",
            }),
            makeFunctionCall("call_prs", "search_github_pull_requests", {
              query: "content-type",
            }),
          ]);
        }

        return makeResponse("resp_2", [], "Root cause summary with evidence.");
      },
    },
  });

  assert.equal(openAiBodies.length, 2);
  assert.equal(openAiBodies[0]?.parallel_tool_calls, true);
  assert.equal(maxConcurrentTools, 3, "All 3 MCP tools should run in parallel");
  assert.deepEqual(executedTools.sort(), [
    "search_github_code",
    "search_github_issues",
    "search_github_pull_requests",
  ]);

  const followUpInput = openAiBodies[1]?.input as Array<{
    call_id: string;
    output: string;
  }>;
  assert.equal(followUpInput.length, 3);

  const byCallId = new Map(
    followUpInput.map((item) => [
      item.call_id,
      JSON.parse(item.output) as { success: boolean; error?: string },
    ]),
  );
  assert.equal(byCallId.get("call_code")?.success, true);
  assert.equal(byCallId.get("call_issues")?.success, false);
  assert.match(
    byCallId.get("call_issues")?.error ?? "",
    /Simulated GitHub issue API failure/,
  );
  assert.equal(byCallId.get("call_prs")?.success, true);

  assert.equal(result.ragEvidence.length, 1);
  assert.equal(result.searchEvidence.length, 3);
  assert.equal(result.summary, "Root cause summary with evidence.");
});

test("investigateBug enforces MAX_SEARCH_CALLS=3 and blocks duplicate calls in parallel batches", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  let mcpSearchCount = 0;

  await investigateBug("Bug report testing search limit and dedupe.", {
    deps: {
      callMcpTool: async (name, args) => {
        if (name === "search_knowledge_base") {
          return { results: [] };
        }
        mcpSearchCount += 1;
        if (name === "search_github_issues") {
          return {
            success: true,
            repository: "fastify/fastify",
            query: String(args.query),
            totalCount: 0,
            incompleteResults: false,
            issues: [],
          };
        }
        if (name === "search_github_pull_requests") {
          return {
            success: true,
            repository: "fastify/fastify",
            query: String(args.query),
            totalCount: 0,
            incompleteResults: false,
            pullRequests: [],
          };
        }
        return {
          success: true,
          repository: "fastify/fastify",
          query: String(args.query),
          totalCount: 0,
          incompleteResults: false,
          results: [],
        };
      },
      createResponse: async (body) => {
        openAiBodies.push(body);
        if (openAiBodies.length === 1) {
          return makeResponse("resp_1", [
            makeFunctionCall("c1", "search_github_code", { query: "q1" }),
            // Duplicate of c1: must be skipped without consuming search budget
            makeFunctionCall("c1_dup", "search_github_code", { query: "q1" }),
            makeFunctionCall("c2", "search_github_issues", { query: "q2" }),
            makeFunctionCall("c3", "search_github_pull_requests", {
              query: "q3",
            }),
            // 4th distinct search: exceeds MAX_SEARCH_CALLS = 3
            makeFunctionCall("c4_over", "search_github_code", { query: "q4" }),
          ]);
        }

        return makeResponse("resp_2", [], "Summary after search limits.");
      },
    },
  });

  assert.equal(mcpSearchCount, 3);

  const outputs = new Map(
    (
      openAiBodies[1]?.input as Array<{ call_id: string; output: string }>
    ).map((item) => [
      item.call_id,
      JSON.parse(item.output) as { success: boolean; error?: string },
    ]),
  );

  assert.equal(outputs.get("c1")?.success, true);
  assert.equal(outputs.get("c1_dup")?.success, false);
  assert.match(outputs.get("c1_dup")?.error ?? "", /Duplicate tool call/);
  assert.equal(outputs.get("c2")?.success, true);
  assert.equal(outputs.get("c3")?.success, true);
  assert.equal(outputs.get("c4_over")?.success, false);
  assert.match(
    outputs.get("c4_over")?.error ?? "",
    /Maximum GitHub search limit reached/,
  );
});

test("investigateBug stops at MAX_FOLLOW_UP_TURNS=4 and requests a tool-less final summary", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  let fileFetchCount = 0;

  const result = await investigateBug("Bug report that keeps requesting files.", {
    deps: {
      callMcpTool: async (name, args) => {
        if (name === "search_knowledge_base") {
          return { results: [] };
        }
        fileFetchCount += 1;
        return {
          success: true,
          repository: "fastify/fastify",
          path: String(args.path),
          url: "https://github.com/fastify/fastify/blob/main/a.js",
          content: "console.log(1);",
        };
      },
      createResponse: async (body) => {
        openAiBodies.push(body);
        const turn = openAiBodies.length;
        if (body.tool_choice === "none") {
          return makeResponse(
            `resp_${turn}`,
            [],
            "Final summary after reaching turn limit.",
          );
        }
        return makeResponse(`resp_${turn}`, [
          makeFunctionCall(`file_${turn}`, "get_github_file", {
            path: `lib/file-${turn}.js`,
          }),
        ]);
      },
    },
  });

  // 1 initial + 4 follow-ups + 1 tool_choice="none" final summary = 6 OpenAI calls
  assert.equal(openAiBodies.length, 6);
  // 5th turn's tool call must NOT be executed
  assert.equal(fileFetchCount, 4);
  assert.equal(openAiBodies[5]?.tool_choice, "none");
  assert.equal(result.summary, "Final summary after reaching turn limit.");
});

test("investigateBug does not call OpenAI again when AbortSignal aborts during parallel MCP execution", async () => {
  const controller = new AbortController();
  let openAiCalls = 0;

  await assert.rejects(
    () =>
      investigateBug("Bug report aborted mid-flight.", {
        signal: controller.signal,
        deps: {
          callMcpTool: async (name) => {
            if (name === "search_knowledge_base") {
              return { results: [] };
            }
            controller.abort(new Error("Timed out during MCP"));
            return {
              success: true,
              query: "q",
              totalCount: 0,
              items: [],
            };
          },
          createResponse: async () => {
            openAiCalls += 1;
            return makeResponse("resp_1", [
              makeFunctionCall("c1", "search_github_code", { query: "q" }),
            ]);
          },
        },
      }),
    /Timed out during MCP/,
  );

  assert.equal(
    openAiCalls,
    1,
    "No follow-up OpenAI call should happen after abort",
  );
});

test("investigateBug throws when MAX_FOLLOW_UP_TURNS=4 final tool-less summary returns empty output_text", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];

  await assert.rejects(
    () =>
      investigateBug("Bug report where final summary is empty.", {
        deps: {
          callMcpTool: async (name, args) => {
            if (name === "search_knowledge_base") {
              return { results: [] };
            }
            return {
              success: true,
              repository: "fastify/fastify",
              path: String(args.path),
              url: "https://github.com/fastify/fastify/blob/main/a.js",
              content: "console.log(1);",
            };
          },
          createResponse: async (body) => {
            openAiBodies.push(body);
            const turn = openAiBodies.length;
            if (body.tool_choice === "none") {
              return makeResponse(`resp_${turn}`, [], "");
            }
            return makeResponse(`resp_${turn}`, [
              makeFunctionCall(`file_${turn}`, "get_github_file", {
                path: `lib/file-${turn}.js`,
              }),
            ]);
          },
        },
      }),
    /Investigation reached follow-up limit without a complete summary/,
  );

  assert.equal(openAiBodies.length, 6);
  assert.equal(openAiBodies[5]?.tool_choice, "none");
});

test("investigateBug allows parallel get_github_file follow-ups after MAX_SEARCH_CALLS=3 and includes conditional file-retrieval guidance", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  const fetchedPaths: string[] = [];

  const result = await investigateBug(
    "Unexpected content-type response bug; propose minimal regression test.",
    {
      deps: {
        callMcpTool: async (name, args) => {
          if (name === "search_knowledge_base") {
            return { results: [] };
          }
          if (name === "search_github_code") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 1,
              incompleteResults: false,
              results: [
                {
                  file: "lib/handle-request.js",
                  url: "https://github.com/fastify/fastify/blob/main/lib/handle-request.js",
                  repository: "fastify/fastify",
                  snippets: ["handleRequest"],
                },
              ],
            };
          }
          if (name === "search_github_issues") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 0,
              incompleteResults: false,
              issues: [],
            };
          }
          if (name === "search_github_pull_requests") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 0,
              incompleteResults: false,
              pullRequests: [],
            };
          }
          if (name === "get_github_file") {
            const filePath = String(args.path);
            fetchedPaths.push(filePath);
            return {
              success: true,
              repository: "fastify/fastify",
              path: filePath,
              url: `https://github.com/fastify/fastify/blob/main/${filePath}`,
              content: "function handleRequest() {}",
            };
          }
          throw new Error(`Unexpected tool: ${name}`);
        },
        createResponse: async (body) => {
          openAiBodies.push(body);
          if (openAiBodies.length === 1) {
            return makeResponse("resp_1", [
              makeFunctionCall("s1", "search_github_code", { query: "content-type" }),
              makeFunctionCall("s2", "search_github_issues", { query: "content-type" }),
              makeFunctionCall("s3", "search_github_pull_requests", { query: "content-type" }),
            ]);
          }
          if (openAiBodies.length === 2) {
            return makeResponse("resp_2", [
              makeFunctionCall("f1", "get_github_file", { path: "lib/handle-request.js" }),
              makeFunctionCall("f2", "get_github_file", { path: "lib/request.js" }),
            ]);
          }
          return makeResponse("resp_3", [], "Concrete root cause and regression test summary.");
        },
      },
    },
  );

  assert.equal(openAiBodies.length, 3);
  assert.deepEqual(fetchedPaths.sort(), [
    "lib/handle-request.js",
    "lib/request.js",
  ]);
  assert.equal(result.searchEvidence.length, 5);
  assert.match(openAiBodies[0]?.instructions ?? "", /get_github_file/);
  assert.match(openAiBodies[1]?.instructions ?? "", /get_github_file/);
  assert.match(openAiBodies[1]?.instructions ?? "", /regression test/);
});

test("investigateBug supports PR-referenced source file retrieval when code search returns docs only and includes fastify.inject guidance", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];
  const fetchedPaths: string[] = [];

  const result = await investigateBug(
    "Fastify unexpected content-type response; propose minimal regression test.",
    {
      deps: {
        callMcpTool: async (name, args) => {
          if (name === "search_knowledge_base") {
            return { results: [] };
          }
          if (name === "search_github_code") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 1,
              incompleteResults: false,
              results: [
                {
                  file: "docs/Reference/Request.md",
                  url: "https://github.com/fastify/fastify/blob/main/docs/Reference/Request.md",
                  repository: "fastify/fastify",
                  snippets: ["Request content-type docs"],
                },
              ],
            };
          }
          if (name === "search_github_issues") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 0,
              incompleteResults: false,
              issues: [],
            };
          }
          if (name === "search_github_pull_requests") {
            return {
              success: true,
              repository: "fastify/fastify",
              query: String(args.query),
              totalCount: 1,
              incompleteResults: false,
              pullRequests: [
                {
                  number: 6957,
                  title: "fix: return 415 on unmatched content-type",
                  url: "https://github.com/fastify/fastify/pull/6957",
                  state: "open",
                  body: "Updates lib/validation.js and test/content-type.test.js",
                  draft: false,
                  mergedAt: null,
                },
              ],
            };
          }
          if (name === "get_github_file") {
            const filePath = String(args.path);
            fetchedPaths.push(filePath);
            return {
              success: true,
              repository: "fastify/fastify",
              path: filePath,
              url: `https://github.com/fastify/fastify/blob/main/${filePath}`,
              content: "// verified implementation",
            };
          }
          throw new Error(`Unexpected tool: ${name}`);
        },
        createResponse: async (body) => {
          openAiBodies.push(body);
          if (openAiBodies.length === 1) {
            return makeResponse("resp_1", [
              makeFunctionCall("c1", "search_github_code", { query: "content-type" }),
              makeFunctionCall("i1", "search_github_issues", { query: "content-type" }),
              makeFunctionCall("p1", "search_github_pull_requests", { query: "content-type" }),
            ]);
          }
          if (openAiBodies.length === 2) {
            return makeResponse("resp_2", [
              makeFunctionCall("f1", "get_github_file", { path: "lib/validation.js" }),
            ]);
          }
          return makeResponse("resp_3", [], "Grounded root cause with fastify.inject regression test.");
        },
      },
    },
  );

  assert.deepEqual(fetchedPaths, ["lib/validation.js"]);
  assert.equal(result.searchEvidence.length, 4);
  assert.match(openAiBodies[0]?.instructions ?? "", /fastify\.inject/);
  assert.match(openAiBodies[1]?.instructions ?? "", /fastify\.inject/);
  assert.match(openAiBodies[1]?.instructions ?? "", /never fabricate unverified APIs/i);
});

test("investigateBug does not force get_github_file when no relevant implementation path is found", async () => {
  let getFileCount = 0;

  const result = await investigateBug("Unrelated query with no matching code.", {
    deps: {
      callMcpTool: async (name, args) => {
        if (name === "search_knowledge_base") {
          return { results: [] };
        }
        if (name === "get_github_file") {
          getFileCount += 1;
        }
        return {
          success: true,
          repository: "fastify/fastify",
          query: String(args.query),
          totalCount: 0,
          incompleteResults: false,
          results: [],
        };
      },
      createResponse: async (body) => {
        if (!body.previous_response_id) {
          return makeResponse("resp_1", [
            makeFunctionCall("c1", "search_github_code", { query: "nonexistent" }),
          ]);
        }
        return makeResponse(
          "resp_2",
          [],
          "No matching implementation files were found; root cause remains unverified.",
        );
      },
    },
  });

  assert.equal(getFileCount, 0);
  assert.equal(result.searchEvidence.length, 1);
});

test("investigateBug instructions require direct fastify.inject() code block output without asking and forbid inventing unverified APIs", async () => {
  const openAiBodies: OpenAI.Responses.ResponseCreateParamsNonStreaming[] = [];

  await investigateBug(
    "Fastify bug with unexpected content-type; propose minimal regression test.",
    {
      deps: {
        callMcpTool: async (name) => {
          if (name === "search_knowledge_base") {
            return { results: [] };
          }
          return {
            success: true,
            repository: "fastify/fastify",
            path: "lib/handle-request.js",
            url: "https://github.com/fastify/fastify/blob/main/lib/handle-request.js",
            content: "function handleRequest() {}",
          };
        },
        createResponse: async (body) => {
          openAiBodies.push(body);
          if (openAiBodies.length === 1) {
            return makeResponse("resp_1", [
              makeFunctionCall("f1", "get_github_file", {
                path: "lib/handle-request.js",
              }),
            ]);
          }
          return makeResponse("resp_2", [], "Summary with fastify.inject() code block.");
        },
      },
    },
  );

  assert.equal(openAiBodies.length, 2);
  assert.match(openAiBodies[0]?.instructions ?? "", /fastify\.inject\(\) code block/);
  assert.match(openAiBodies[0]?.instructions ?? "", /without asking/);
  assert.match(openAiBodies[1]?.instructions ?? "", /fastify\.inject\(\) code block/);
  assert.match(openAiBodies[1]?.instructions ?? "", /without asking/);
  assert.match(openAiBodies[1]?.instructions ?? "", /do not invent unverified/i);
});
