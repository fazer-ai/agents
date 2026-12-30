import type { TFunction } from "i18next";
import {
  CLIENT_ID_PLACEHOLDER,
  CODEX_CALLBACK_SETTING,
  codexCallbackCode,
  MCP_SERVER_ID,
  type McpClientKind,
  mcpInstallSnippet,
  redirectUriOf,
} from "./mcpInstall";

export interface AgentInstructionsInput {
  client: McpClientKind;
  // The client's name as the message says it ("your MCP client" for Other).
  clientName: string;
  url: string;
  // `dcrEnabled` of /v1/mcp/me/info. Off, a client signs in only with an ID a super admin registered.
  selfRegistration: boolean;
}

// PUBLIC_URL is not validated by the server, and this runs while the page renders, so an address that
// does not parse is shown as it is.
function appAddress(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.replace(/\/api\/v1\/mcp$/, "");
  }
}

const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

// The two texts below also stand in "Set it up by hand", which needs the same facts.
export function codexCallbackPortText(t: TFunction): string {
  return t(
    "mcp.agent.codexCallbackPort",
    "Codex's return address changes at every sign-in, and this server needs a fixed one. Put {{setting}} at the top of ~/.codex/config.toml, before any [section], and run this, which prints the CODE that ends the address:",
    { setting: CODEX_CALLBACK_SETTING },
  );
}

export function redirectUriText(
  t: TFunction,
  client: McpClientKind,
): string | null {
  const address = redirectUriOf(client);
  if (client !== "codex") return address;
  return t(
    "mcp.agent.codexCallback",
    "{{address}}, with the code in place of CODE",
    { address },
  );
}

function clientIdSteps(
  t: TFunction,
  { client, clientName, url }: AgentInstructionsInput,
): string[] {
  const steps: string[] = [];
  if (client === "codex") {
    steps.push(
      `${codexCallbackPortText(t)}\n\n${fence(codexCallbackCode(url))}`,
    );
  }
  const callback =
    redirectUriText(t, client) ??
    t(
      "mcp.agent.ownCallback",
      "the one {{client}} uses, which you find in its documentation and tell me (if it gives none, stop and tell me the way in is an API key)",
      { client: clientName },
    );
  steps.push(
    t(
      "mcp.agent.askClientId",
      "Ask me for the client ID of {{client}}: this server only lets in clients a super admin registered, and signing in without the ID fails. If I do not have one, tell me to ask a super admin to register {{client}} at {{page}}, with this redirect URI: {{callback}}. The ID is not a secret. Go on only once you have it.",
      {
        client: clientName,
        page: `${appAddress(url)}/settings/mcp`,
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
          'Ask me to restart Claude Code in this same folder with {{command}}, which reopens this conversation (if another one opens, I pick this one with /resume), then run /mcp, pick {{id}} and choose Authenticate: the browser opens, and I sign in and approve your access. Then I send you "continue".',
          { command: "claude --continue", id: MCP_SERVER_ID },
        ),
      ];
    case "codex":
      return [
        t(
          "mcp.agent.codexSignIn",
          'Adding it opens the browser, where I sign in and approve your access, and then I send you "continue". If it did not open, or if the command ended before I approved, run {{command}} and wait for it to say the login worked before going on.',
          { command: `codex mcp login ${MCP_SERVER_ID}` },
        ),
        t(
          "mcp.agent.codexRestart",
          'Ask me to restart Codex in this same folder with {{command}}, which reopens this conversation with the server loaded (if another one opens, I pick this one with /resume), and to send you "continue".',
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
  const origin = appAddress(input.url);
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
      'If this machine has no browser for me to sign in, stop and tell me. The other way in is an API key, which an admin creates at {{page}} and I put in the client\'s configuration myself, as the header {{header}}. Then I reload you on this same conversation and send you "continue", and you go to the whoami step.',
      { page: `${origin}/api-keys`, header: "Authorization: Bearer" },
    ),
  ].join("\n\n")}\n`;
}
