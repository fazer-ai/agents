// The MCP server id in the client's configuration: the tool namespace prefix the agent sees.
export const MCP_SERVER_ID = "fazer-ai";

export const MCP_CLIENTS = [
  "claude",
  "codex",
  "cursor",
  "hermes",
  "copilot",
  "antigravity",
  "other",
] as const;
export type McpClientKind = (typeof MCP_CLIENTS)[number];

// Stands where the client ID goes, on an installation with self-registration closed. Not
// `CLIENT_ID`, which is also the name of a field in Cursor's entry.
export const CLIENT_ID_PLACEHOLDER = "YOUR_CLIENT_ID";

// /authorize matches a redirect URI exactly, port included, so a client that can fix its loopback
// port gets this one, the port in the address the super admin registers.
export const MCP_CALLBACK_PORT = 3118;

// Where a snippet goes: a shell command ("terminal") or a literal config-file path.
export interface McpSnippet {
  location: string;
  code: string;
}

function jsonEntry(entry: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_ID]: entry } }, null, 2);
}

// The command or configuration entry of each client for the live MCP endpoint. No secret is ever in
// it: the client discovers the login from the endpoint. With `registered` it also carries the place
// of the client ID, which a client needs when it cannot register itself.
export function mcpInstallSnippet(
  client: McpClientKind,
  url: string,
  registered = false,
): McpSnippet {
  const id = CLIENT_ID_PLACEHOLDER;
  switch (client) {
    case "claude": {
      const flags = registered
        ? `--client-id ${id} --callback-port ${MCP_CALLBACK_PORT} `
        : "";
      return {
        location: "terminal",
        code: `claude mcp add --transport http ${flags}${MCP_SERVER_ID} ${url}`,
      };
    }
    case "codex":
      return {
        location: "terminal",
        code: `codex mcp add ${MCP_SERVER_ID} --url ${url}${registered ? ` --oauth-client-id ${id}` : ""}`,
      };
    case "cursor":
      return {
        location: "~/.cursor/mcp.json",
        code: jsonEntry({
          url,
          ...(registered ? { auth: { CLIENT_ID: id } } : {}),
        }),
      };
    case "hermes": {
      const oauth = registered
        ? `\n    oauth:\n      client_id: "${id}"\n      redirect_port: ${MCP_CALLBACK_PORT}`
        : "";
      return {
        location: "~/.hermes/config.yaml",
        code: `mcp_servers:\n  ${MCP_SERVER_ID}:\n    url: "${url}"\n    auth: oauth${oauth}`,
      };
    }
    case "copilot":
      // NOTE: `copilot mcp add` has no option for a client ID, only the configuration file does.
      if (registered) {
        return {
          location: "~/.copilot/mcp-config.json",
          code: jsonEntry({
            type: "http",
            url,
            tools: ["*"],
            oauthClientId: id,
          }),
        };
      }
      return {
        location: "terminal",
        code: `copilot mcp add --transport http ${MCP_SERVER_ID} ${url}`,
      };
    case "antigravity":
      return {
        location: "~/.gemini/config/mcp_config.json",
        code: jsonEntry({
          serverUrl: url,
          ...(registered ? { oauth: { clientId: id } } : {}),
        }),
      };
    default:
      return { location: "mcp.json", code: jsonEntry({ url }) };
  }
}
