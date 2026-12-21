// The product documentation lives at docs.fazer.ai. Portuguese is the
// docs' default language and has no prefix, English is under /en, and any other interface language
// opens the English page.
export const DOCS_ORIGIN = "https://docs.fazer.ai";

// One page per task: a screen links the page that walks through what that screen does.
export const DOCS_PATHS = {
  agents: "/docs/agents",
  agentsChatwoot: "/docs/agents/chatwoot",
  agentsLangfuse: "/docs/agents/langfuse",
  agentsProAccess: "/docs/agents/pro-access",
  agentsUpdates: "/docs/agents/updates",
  agentsFirstAccess: "/docs/agents/first-access",
  agentsGoogle: "/docs/agents/google",
} as const;

// The sections of the Google page a failed connection test links, one per fix. The page keeps these
// anchors, the same in both languages.
export const GOOGLE_DOCS_ANCHORS = {
  enableApis: "#enable-apis",
  aiAgentClient: "#ai-agent-client",
  workspacePolicy: "#workspace-policy",
  personalAccount: "#personal-account",
  reconnect: "#reconnect",
} as const;

export function docsUrl(path: string, language: string): string {
  if (language.toLowerCase().startsWith("pt")) return `${DOCS_ORIGIN}${path}`;
  return `${DOCS_ORIGIN}/en${path}`;
}
