
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { retrieveFromChroma } from "../rag/chroma-retrieval.js";
import {
  getGitHubFile,
  searchGitHubCode,
  searchGitHubIssues,
  searchGitHubPullRequests,
  GitHubCodeToolResultSchema,
  GitHubFileToolResultSchema,
  GitHubIssuesToolResultSchema,
  GitHubPullRequestsToolResultSchema,
} from "../integrations/github/client.js";

const server = new McpServer({
  name: "ai-engineering-copilot",
  version: "1.0.0",
});

server.registerTool(
  "get_project_info",
  {
    description: "Return basic information about the AI Engineering Copilot project.",
    inputSchema: {
      includeGoals: z.boolean().default(true),
    },
  },
  async ({ includeGoals }) => {
    const project = {
      name: "AI Engineering Copilot",
      purpose: "Investigate software bugs and assist with engineering workflows.",
      goals: includeGoals
        ? [
            "Search GitHub issues, code, and pull requests",
            "Prepare Jira ticket proposals",
            "Integrate external tools through MCP",
          ]
        : undefined,
    };

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(project, null, 2),
        },
      ],
    };
  },
);

server.registerTool(
  "search_github_issues",
  {
    description:
      "Search GitHub issues for bug reports and related problems in the configured repository.",
    inputSchema: {
      query: z.string().min(1).describe("Keywords describing the bug or problem."),
    },
  },
  async ({ query }) => {
    const rawResult = await searchGitHubIssues(
      JSON.stringify({ query }),
    );

    const result =
      GitHubIssuesToolResultSchema.safeParse(rawResult);

    if (!result.success) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              error: "Unexpected GitHub integration result.",
            }),
          },
        ],
        isError: true,
      };
    }

    if (!result.data.success) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result.data, null, 2),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.data, null, 2),
        },
      ],
    };
  },
);

server.registerTool(
  "search_github_code",
  {
    description:
      "Search GitHub source code for relevant implementation details in the configured repository.",
    inputSchema: {
      query: z
        .string()
        .min(1)
        .describe("Keywords describing the code or implementation to find."),
    },
  },
  async ({ query }) => {
    const rawResult = await searchGitHubCode(
      JSON.stringify({ query }),
    );

    const result = GitHubCodeToolResultSchema.safeParse(rawResult);

    if (!result.success) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              error: "Unexpected GitHub code search result.",
            }),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.data, null, 2),
        },
      ],
      isError: !result.data.success,
    };
  },
);

server.registerTool(
  "get_github_file",
  {
    description:
      "Retrieve a source file from the configured GitHub repository.",
    inputSchema: {
      path: z
        .string()
        .min(1)
        .describe("Repository-relative path of the file."),
      ref: z
        .string()
        .optional()
        .describe("Optional Git reference such as a branch or commit."),
    },
  },
  async ({ path, ref }) => {
    const rawResult = await getGitHubFile(
      JSON.stringify({
        path,
        ...(ref ? { ref } : {}),
      }),
    );

    const result = GitHubFileToolResultSchema.safeParse(rawResult);

    if (!result.success) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              error: "Unexpected GitHub file result.",
            }),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.data, null, 2),
        },
      ],
      isError: !result.data.success,
    };
  },
);

server.registerTool(
  "search_github_pull_requests",
  {
    description:
      "Search GitHub pull requests related to the investigated bug or implementation.",
    inputSchema: {
      query: z
        .string()
        .min(1)
        .describe("Keywords describing the pull request or related change."),
    },
  },
  async ({ query }) => {
    const rawResult = await searchGitHubPullRequests(
      JSON.stringify({ query }),
    );

    const result =
      GitHubPullRequestsToolResultSchema.safeParse(rawResult);

    if (!result.success) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              error: "Unexpected GitHub pull request result.",
            }),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result.data, null, 2),
        },
      ],
      isError: !result.data.success,
    };
  },
);

server.registerTool(
  "search_knowledge_base",
  {
    description:
      "Search the project's knowledge base for relevant technical information using semantic vector search.",
    inputSchema: {
      query: z
        .string()
        .min(1)
        .describe("The technical question or problem to search for."),
      topK: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(3)
        .describe("Maximum number of relevant chunks to retrieve."),
    },
  },
  async ({ query, topK }) => {
    try {
      const results = await retrieveFromChroma(query, topK);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                query,
                resultCount: results.length,
                results: results.map((result) => ({
                  id: result.id,
                  source: result.source,
                  score: result.score,
                  content: result.content,
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              success: false,
              error:
                "Failed to search the knowledge base. Check that Chroma is running and the collection is available.",
            }),
          },
        ],
        isError: true,
      };
    }
  },
);

const transport = new StdioServerTransport();

await server.connect(transport);
