import type { TFunction } from "i18next";
import {
  CLIENT_ID_PLACEHOLDER,
  MCP_CALLBACK_PORT,
  MCP_SERVER_ID,
  type McpClientKind,
  mcpInstallSnippet,
} from "./mcpInstall";

export interface AgentInstructionsInput {
  client: McpClientKind;
  // The client's name as the message says it ("your MCP client" for Other).
  clientName: string;
  url: string;
  // `dcrEnabled` of /v1/mcp/me/info. Off, a client signs in only with an ID a super admin registered.
  selfRegistration: boolean;
}

const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

// Codex ends its callback path in the first 9 bytes of the SHA-256 of the server's URL, in URL-safe
// base64, for a server that does not advertise RFC 9207 (oauth/metadata.ts says why ours does not).
// It prints the address only once it has the ID, which the super admin gives after registering the
// address, so the agent works the code out first.
const codexCallbackCode = (url: string) =>
  `printf %s '${url}' | openssl dgst -sha256 -binary | head -c 9 | base64 | tr '+/' '-_'`;

// The redirect URI each client sends when it has a registered ID. Null when the client publishes
// none, and the agent has to find it.
function callbackOf(client: McpClientKind): string | null {
  switch (client) {
    case "claude":
      return `http://localhost:${MCP_CALLBACK_PORT}/callback`;
    case "hermes":
      return `http://127.0.0.1:${MCP_CALLBACK_PORT}/callback`;
    case "cursor":
      return "http://localhost:8787/callback";
    case "antigravity":
      return "https://antigravity.google/oauth-callback";
    default:
      return null;
  }
}

function clientIdSteps(
  t: TFunction,
  { client, clientName, url }: AgentInstructionsInput,
): string[] {
  const steps: string[] = [];
  let callback = callbackOf(client);
  if (client === "codex") {
    steps.push(
      `${t(
        "mcp.agent.codexCallbackPort",
        "Codex's return address changes at every sign-in, and this server needs a fixed one. Put {{setting}} at the top of ~/.codex/config.toml, before any [section], and run this, which prints the CODE that ends the address:",
        { setting: `mcp_oauth_callback_port = ${MCP_CALLBACK_PORT}` },
      )}\n\n${fence(codexCallbackCode(url))}`,
    );
    callback = t(
      "mcp.agent.codexCallback",
      "{{address}}, with the code in place of CODE",
      { address: `http://127.0.0.1:${MCP_CALLBACK_PORT}/callback/CODE` },
    );
  }
  callback ??= t(
    "mcp.agent.ownCallback",
    "the one {{client}} uses, which you find in its documentation and tell me",
    { client: clientName },
  );
  steps.push(
    t(
      "mcp.agent.askClientId",
      "Ask me for the client ID of {{client}}: this server only lets in clients a super admin registered, and signing in without the ID fails. If I do not have one, tell me to ask a super admin to register {{client}} at {{page}}, with this redirect URI: {{callback}}. The ID is not a secret. Go on only once you have it.",
      {
        client: clientName,
        page: `${new URL(url).origin}/settings/mcp`,
        callback,
      },
    ),
  );
  return steps;
}

function addStep(
  t: TFunction,
  { client, clientName, url, selfRegistration }: AgentInstructionsInput,
): string {
  const snippet = mcpInstallSnippet(client, url, !selfRegistration);
  let where: string;
  if (client === "other") {
    where = t("mcp.agent.whereConfig", "in its MCP servers");
  } else if (snippet.location === "terminal") {
    where = t("mcp.agent.whereTerminal", "in the terminal");
  } else {
    where = t("mcp.agent.whereFile", "in {{file}}", { file: snippet.location });
  }
  const add = `${t(
    "mcp.agent.addServer",
    "Add the server to {{client}} ({{where}}), keeping the servers already there:",
    { client: clientName, where },
  )}\n\n${fence(snippet.code)}`;
  if (selfRegistration) return add;
  if (client === "other") {
    return `${add}\n\n${t(
      "mcp.agent.includeClientId",
      "Add {{placeholder}} to that entry as the OAuth client ID, in the field your MCP client has for it, and put the ID I gave you in its place.",
      { placeholder: CLIENT_ID_PLACEHOLDER },
    )}`;
  }
  return `${add}\n\n${t(
    "mcp.agent.replaceClientId",
    "Put the ID I gave you in place of {{placeholder}}.",
    { placeholder: CLIENT_ID_PLACEHOLDER },
  )}`;
}

// A plain restart opens a new conversation, which has none of this message, so the restart commands
// reopen this one from the same folder. And a step done by hand does not give the agent its turn
// back, hence the "continue".
function signInSteps(
  t: TFunction,
  { client, clientName }: AgentInstructionsInput,
): string[] {
  switch (client) {
    case "claude":
      return [
        t(
          "mcp.agent.claudeSignIn",
          'Ask me to restart Claude Code in this same folder with {{command}}, which reopens this conversation, then run /mcp, pick {{id}} and choose Authenticate: the browser opens, and I sign in and approve your access. Then I send you "continue".',
          { command: "claude --continue", id: MCP_SERVER_ID },
        ),
      ];
    case "codex":
      return [
        t(
          "mcp.agent.codexSignIn",
          'Adding it opens the browser, where I sign in and approve your access. If it did not open, run {{command}}. If the command ends before I finish, I send you "continue" when I am done.',
          { command: `codex mcp login ${MCP_SERVER_ID}` },
        ),
        t(
          "mcp.agent.codexRestart",
          'Ask me to restart Codex in this same folder with {{command}}, which reopens this conversation with the server loaded, and to send you "continue".',
          { command: "codex resume --last" },
        ),
      ];
    case "hermes":
      return [
        t(
          "mcp.agent.hermesSignIn",
          'Ask me to run {{command}} in a new terminal, which opens the browser, where I sign in and approve your access, then to run /reload-mcp in Hermes and send you "continue".',
          { command: `hermes mcp login ${MCP_SERVER_ID}` },
        ),
      ];
    default:
      return [
        t(
          "mcp.agent.genericSignIn",
          'On the first connection {{client}} opens the browser, where I sign in and approve your access. Tell me what I have to do for {{client}} to load the server and start the sign-in, and ask me to come back to this same conversation and send you "continue" once it is done.',
          { client: clientName },
        ),
      ];
  }
}

// The message Settings > MCP copies for a person to paste into their agent's conversation, in the
// language of the screen: what the agent runs, what it asks the person to do by hand, and a whoami
// to check. docs/mcp.md, "The copied instructions".
export function agentInstructions(
  t: TFunction,
  input: AgentInstructionsInput,
): string {
  const { origin } = new URL(input.url);
  const steps = [
    ...(input.selfRegistration ? [] : clientIdSteps(t, input)),
    addStep(t, input),
    ...signInSteps(t, input),
    t(
      "mcp.agent.whoami",
      "Once connected, call the whoami tool of this server and tell me which account you act as and what you may do. If I say it is the wrong account, stop.",
    ),
  ];
  return `${[
    t(
      "mcp.agent.intro",
      "Connect yourself to the app at {{origin}} through its MCP server, called {{id}}. Run the commands yourself and ask me only for what you cannot do.",
      { origin, id: MCP_SERVER_ID },
    ),
    steps.map((step, index) => `${index + 1}. ${step}`).join("\n\n"),
    t(
      "mcp.agent.noSecrets",
      "Never ask me for a password or an API key in this conversation.",
    ),
    t(
      "mcp.agent.noBrowser",
      "If this machine has no browser for me to sign in, stop and tell me. The other way in is an API key, created at {{page}}, which I put in the client's configuration myself, as the header {{header}}.",
      { page: `${origin}/api-keys`, header: "Authorization: Bearer" },
    ),
  ].join("\n\n")}\n`;
}
