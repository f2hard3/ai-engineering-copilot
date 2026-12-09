import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let clientPromise: Promise<Client> | undefined;

const OPTIONAL_MCP_ENV_KEYS = [
  "NODE_OPTIONS",
  "OPENAI_API_KEY",
  "GITHUB_TOKEN",
  "GITHUB_REPO",
  "CHROMA_HOST",
  "CHROMA_PORT",
  "CHROMA_COLLECTION",
] as const;

function parseMcpServerArgs(rawArgs: string): string[] {
  const parsed: unknown = JSON.parse(rawArgs);

  if (
    !Array.isArray(parsed) ||
    !parsed.every((item): item is string => typeof item === "string")
  ) {
    throw new Error("MCP_SERVER_ARGS must be a JSON array of strings");
  }

  return parsed;
}

/** Resolves the MCP server command and arguments for the current runtime environment. */
export function resolveMcpServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
  const isProduction = env.NODE_ENV === "production";
  const command = env.MCP_SERVER_COMMAND || (isProduction ? "node" : "npx");
  const args = env.MCP_SERVER_ARGS
    ? parseMcpServerArgs(env.MCP_SERVER_ARGS)
    : isProduction
      ? ["dist/mcp/server.js"]
      : ["tsx", "src/mcp/server.ts"];

  return { command, args };
}

/** Builds an allowlisted environment map for the MCP child process, excluding API_ACCESS_TOKEN. */
export function buildMcpServerEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const childEnv: Record<string, string> = {
    PATH: env.PATH || "",
    HOME: env.HOME || "",
    NODE_ENV: env.NODE_ENV || "development",
    OPENAI_MODEL: env.OPENAI_MODEL || "gpt-4.1-mini",
  };

  for (const key of OPTIONAL_MCP_ENV_KEYS) {
    const value = env[key];
    if (value) {
      childEnv[key] = value;
    }
  }

  return childEnv;
}

async function getClient(): Promise<Client> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const client = new Client({
        name: "ai-engineering-copilot",
        version: "1.0.0",
      });

      const { command, args } = resolveMcpServerConfig();
      const transport = new StdioClientTransport({
        command,
        args,
        env: buildMcpServerEnv(),
      });

      await client.connect(transport);

      return client;
    })();
  }

  return clientPromise;
}

export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const client = await getClient();

  const result = await client.callTool({
    name,
    arguments: args,
  });

  const content = result.content as unknown;

  const textItems = Array.isArray(content)
    ? content.filter(
        (item): item is { type: "text"; text: string } =>
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          "text" in item &&
          (item as { type?: unknown }).type === "text" &&
          typeof (item as { text?: unknown }).text === "string",
      )
    : [];

  if (result.isError) {
    throw new Error(
      textItems.map((item) => item.text).join("\n") ||
        `MCP tool failed: ${name}`,
    );
  }

  const textContent = textItems[0];

  if (!textContent) {
    throw new Error(`MCP tool returned no text content: ${name}`);
  }

  return JSON.parse(textContent.text);
}

export async function closeMcpClient(): Promise<void> {
  const currentClientPromise = clientPromise;

  if (!currentClientPromise) {
    return;
  }

  try {
    const client = await currentClientPromise;
    await client.close();
  } finally {
    if (clientPromise === currentClientPromise) {
      clientPromise = undefined;
    }
  }
}