import assert from "node:assert/strict";
import { test } from "node:test";

import { buildMcpServerEnv, resolveMcpServerConfig } from "../client.js";

test("resolveMcpServerConfig defaults to npx tsx in development", () => {
  const config = resolveMcpServerConfig({ NODE_ENV: "development" });

  assert.deepEqual(config, {
    command: "npx",
    args: ["tsx", "src/mcp/server.ts"],
  });
});

test("resolveMcpServerConfig defaults to node dist/mcp/server.js in production", () => {
  const config = resolveMcpServerConfig({ NODE_ENV: "production" });

  assert.deepEqual(config, {
    command: "node",
    args: ["dist/mcp/server.js"],
  });
});

test("resolveMcpServerConfig respects explicit MCP_SERVER_COMMAND and MCP_SERVER_ARGS", () => {
  const config = resolveMcpServerConfig({
    NODE_ENV: "development",
    MCP_SERVER_COMMAND: "node",
    MCP_SERVER_ARGS: '["dist/mcp/server.js"]',
  });

  assert.deepEqual(config, {
    command: "node",
    args: ["dist/mcp/server.js"],
  });
});

test("resolveMcpServerConfig rejects non-string-array MCP_SERVER_ARGS", () => {
  assert.throws(
    () =>
      resolveMcpServerConfig({
        MCP_SERVER_ARGS: '{"invalid":true}',
      }),
    /MCP_SERVER_ARGS must be a JSON array of strings/,
  );
});

test("buildMcpServerEnv passes GitHub, ChromaDB, and OpenAI vars while excluding API_ACCESS_TOKEN", () => {
  const childEnv = buildMcpServerEnv({
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/node",
    NODE_ENV: "production",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-4.1-mini",
    GITHUB_TOKEN: "ghp-test",
    GITHUB_REPO: "owner/repo",
    CHROMA_HOST: "chroma.internal",
    CHROMA_PORT: "8000",
    CHROMA_COLLECTION: "fastify_issues_basic",
    API_ACCESS_TOKEN: "secret-api-token",
    JIRA_API_TOKEN: "secret-jira-token",
    SLACK_BOT_TOKEN: "xoxb-secret",
  });

  assert.deepEqual(childEnv, {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/node",
    NODE_ENV: "production",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-4.1-mini",
    GITHUB_TOKEN: "ghp-test",
    GITHUB_REPO: "owner/repo",
    CHROMA_HOST: "chroma.internal",
    CHROMA_PORT: "8000",
    CHROMA_COLLECTION: "fastify_issues_basic",
  });
  assert.equal("API_ACCESS_TOKEN" in childEnv, false);
  assert.equal("JIRA_API_TOKEN" in childEnv, false);
  assert.equal("SLACK_BOT_TOKEN" in childEnv, false);
  assert.equal("NODE_OPTIONS" in childEnv, false);
});

test("buildMcpServerEnv forwards NODE_OPTIONS when configured", () => {
  const childEnv = buildMcpServerEnv({
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/node",
    NODE_ENV: "production",
    NODE_OPTIONS: "--max-old-space-size=128",
  });

  assert.equal(childEnv.NODE_OPTIONS, "--max-old-space-size=128");
});
