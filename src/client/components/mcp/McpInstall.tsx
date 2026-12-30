import { MoreHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AntigravityIcon } from "@/client/components/icons/AntigravityIcon";
import { ClaudeIcon } from "@/client/components/icons/ClaudeIcon";
import { CodexIcon } from "@/client/components/icons/CodexIcon";
import { CopilotIcon } from "@/client/components/icons/CopilotIcon";
import { CursorIcon } from "@/client/components/icons/CursorIcon";
import { HermesIcon } from "@/client/components/icons/HermesIcon";
import {
  agentInstructions,
  codexCallbackPortText,
  redirectUriText,
} from "@/client/lib/agentInstructions";
import {
  codexCallbackCode,
  MCP_CLIENTS,
  MCP_SERVER_ID,
  type McpClientKind,
  mcpInstallSnippet,
} from "@/client/lib/mcpInstall";
import { cn } from "@/client/lib/utils";
import { McpCopyButton } from "./McpCopyButton";

// Brand mark per client; the generic "Other" tile and Hermes (no public brand mark) fall back to
// neutral lucide glyphs. Sizing/color come from the className the tile passes in.
function ClientTileIcon({
  id,
  className,
}: {
  id: McpClientKind;
  className: string;
}) {
  switch (id) {
    case "claude":
      return <ClaudeIcon className={className} aria-hidden="true" />;
    case "codex":
      return <CodexIcon className={className} aria-hidden="true" />;
    case "cursor":
      return <CursorIcon className={className} aria-hidden="true" />;
    case "copilot":
      return <CopilotIcon className={className} aria-hidden="true" />;
    case "antigravity":
      return <AntigravityIcon className={className} aria-hidden="true" />;
    case "hermes":
      return <HermesIcon className={className} aria-hidden="true" />;
    default:
      return <MoreHorizontal className={className} aria-hidden="true" />;
  }
}

interface McpInstallProps {
  // The MCP endpoint, from /v1/mcp/me/info.
  url: string;
  // `dcrEnabled` of the same answer.
  selfRegistration: boolean;
  // What else belongs to setting it up by hand, shown under the snippet in the closed section.
  children?: ReactNode;
}

// The client picker of Settings > MCP. The main action copies a message the person pastes into the
// chosen agent's conversation, so the agent connects itself; the command or entry alone waits in
// "Set it up by hand". Pure projection over `url`: no backend call, no secret.
export function McpInstall({
  url,
  selfRegistration,
  children,
}: McpInstallProps) {
  const { t, i18n } = useTranslation();
  const [selected, setSelected] = useState<McpClientKind>("claude");
  // Once the browser refuses the clipboard it refuses it on this page for good, so the text stays.
  const [clipboardRefused, setClipboardRefused] = useState(false);

  // Proper nouns stay literal; only the generic "Other" tile is translated.
  const labels: Record<McpClientKind, string> = {
    claude: "Claude Code",
    codex: "Codex",
    cursor: "Cursor",
    hermes: "Hermes",
    copilot: "GitHub Copilot",
    antigravity: "Antigravity",
    other: t("mcp.my.installOther", "Other"),
  };
  const isOther = selected === "other";
  const instructions = agentInstructions(t, {
    client: selected,
    clientName: isOther
      ? t("mcp.my.yourClient", "your MCP client")
      : labels[selected],
    url,
    selfRegistration,
  });

  const snippet = mcpInstallSnippet(selected, url, !selfRegistration);
  const locationLabel =
    snippet.location === "terminal"
      ? t("mcp.my.installRunInTerminal", "Run in your terminal")
      : t("mcp.my.installAddToFile", "Add to {{file}}", {
          file: snippet.location,
        });

  // Static t() per client (no dynamic key), so i18n:extract keeps them.
  let postNote: string | null = null;
  if (selected === "claude") {
    postNote = t(
      "mcp.my.installClaudePost",
      "Then run /mcp inside Claude Code to sign in.",
    );
  } else if (selected === "codex") {
    postNote = t(
      "mcp.my.installCodexPost",
      "Then run codex mcp login fazer-ai to sign in.",
    );
  } else if (isOther && !selfRegistration) {
    postNote = t(
      "mcp.my.installOtherClientId",
      "Add the client ID to this entry, in the field your client has for it.",
    );
  } else if (selected === "hermes") {
    postNote = t(
      "mcp.my.installHermesLoginPost",
      "Then run {{command}} in a new terminal to sign in, and /reload-mcp in Hermes.",
      { command: `hermes mcp login ${MCP_SERVER_ID}` },
    );
  }

  const redirectUri = redirectUriText(t, selected);

  return (
    <div className="space-y-4">
      <p className="text-text-muted text-sm">
        {t("mcp.my.installPick", "Pick the client you use.")}
      </p>

      <div className="flex flex-wrap items-end justify-center gap-4 sm:gap-6">
        {MCP_CLIENTS.map((kind) => (
          <button
            key={kind}
            type="button"
            onClick={() => setSelected(kind)}
            aria-pressed={selected === kind}
            className={cn(
              "group focus-visible:ring-accent rounded-lg p-2 transition-[transform,opacity] duration-150 ease-out hover:scale-110 focus:outline-none focus-visible:ring-2 motion-reduce:transition-none",
              {
                "opacity-100": selected === kind,
                "opacity-40 hover:opacity-70": selected !== kind,
              },
            )}
          >
            <span className="flex flex-col items-center gap-2 transition-transform duration-150 ease-out group-active:scale-95 motion-reduce:transition-none">
              <ClientTileIcon id={kind} className="text-text-primary h-9 w-9" />
              <span className="text-text-primary text-center text-xs font-medium">
                {labels[kind]}
              </span>
            </span>
          </button>
        ))}
      </div>

      <div className="border-border bg-bg-secondary flex flex-col items-start gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="text-text-primary text-sm font-medium">
            {isOther
              ? t(
                  "mcp.my.pasteTitleOther",
                  "Paste the instructions into your conversation with your agent",
                )
              : t(
                  "mcp.my.pasteTitle",
                  "Paste the instructions into your conversation with {{client}}",
                  { client: labels[selected] },
                )}
          </p>
          <p className="text-text-secondary text-sm">
            {t(
              "mcp.my.pasteHint",
              "It connects by itself and asks you only for what needs you, like signing in through the browser.",
            )}
          </p>
        </div>
        <McpCopyButton
          key={`${selected}-${i18n.language}`}
          variant="primary"
          value={instructions}
          text={t("mcp.my.copyInstructions", "Copy instructions")}
          onRefused={() => setClipboardRefused(true)}
        />
      </div>

      {clipboardRefused && (
        <div className="space-y-1.5">
          <p className="text-text-secondary text-sm">
            {t(
              "mcp.my.copyByHand",
              "The browser did not allow the copy. Select the instructions and copy them:",
            )}
          </p>
          <pre className="border-border bg-bg-tertiary text-text-primary max-h-80 overflow-y-auto rounded-lg border px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap select-all">
            {instructions}
          </pre>
        </div>
      )}

      {!selfRegistration && (
        <p className="text-warning text-sm">
          {t(
            "mcp.my.selfRegistrationClosed",
            "Clients cannot register themselves on this installation. A super admin has to register yours on this page and give you its client ID. The instructions already ask for it.",
          )}
        </p>
      )}

      <details>
        <summary className="text-text-primary focus-visible:ring-accent w-fit cursor-pointer rounded-sm text-sm font-medium focus:outline-none focus-visible:ring-2">
          {t("mcp.my.manual", "Set it up by hand")}
        </summary>
        <div className="mt-3 space-y-5">
          {!selfRegistration && (
            <div className="text-text-secondary space-y-1.5 text-sm">
              {selected === "codex" && (
                <>
                  <p>{codexCallbackPortText(t)}</p>
                  <div className="flex items-start gap-2">
                    <pre className="border-border bg-bg-tertiary text-text-primary min-w-0 flex-1 overflow-x-auto rounded-lg border px-3 py-2 font-mono text-xs">
                      <code>{codexCallbackCode(url)}</code>
                    </pre>
                    <McpCopyButton
                      value={codexCallbackCode(url)}
                      label={t(
                        "mcp.my.copyCodeCommand",
                        "Copy the command that prints the CODE",
                      )}
                    />
                  </div>
                </>
              )}
              <p className="break-words">
                {redirectUri
                  ? t(
                      "mcp.my.redirectUri",
                      "Redirect URI for the super admin to register: {{address}}",
                      { address: redirectUri },
                    )
                  : t(
                      "mcp.my.redirectUriOwn",
                      "The super admin also needs your client's redirect URI, which its documentation gives. If it gives none, connect with an API key instead.",
                    )}
              </p>
            </div>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-text-muted text-xs">{locationLabel}</span>
              <McpCopyButton
                key={selected}
                value={snippet.code}
                label={t("mcp.my.copySnippet", "Copy the command or entry")}
              />
            </div>
            <pre className="border-border bg-bg-tertiary text-text-primary overflow-x-auto rounded-lg border px-3 py-2 font-mono text-xs">
              <code>{snippet.code}</code>
            </pre>
            {postNote && <p className="text-text-muted text-xs">{postNote}</p>}
          </div>
          {children}
        </div>
      </details>
    </div>
  );
}
