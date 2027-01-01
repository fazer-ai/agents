/// <reference lib="dom" />

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { ToastProvider } from "@/client/components";
import { McpInstall } from "@/client/components/mcp/McpInstall";
import {
  MCP_CLIENTS,
  type McpClientKind,
  mcpInstallSnippet,
} from "@/client/lib/mcpInstall";
import enUS from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";
import { createTestI18n, withI18n } from "@/tests/utils/i18n";

const URL = "https://agents.example.test/api/v1/mcp";
const PAGE = "https://agents.example.test/settings/mcp";
const NAMES: Record<McpClientKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  hermes: "Hermes",
  copilot: "GitHub Copilot",
  antigravity: "Antigravity",
  other: "Other",
};

const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
let copied: string[] = [];
let write: (text: string) => Promise<void>;

beforeEach(() => {
  copied = [];
  write = async (text) => {
    copied.push(text);
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text: string) => write(text) },
  });
});
afterEach(cleanup);
afterAll(() => {
  if (realClipboard)
    Object.defineProperty(navigator, "clipboard", realClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

// The real catalogs, because the message is what the person pastes: a key missing in one of them
// would reach the agent in the wrong language.
function show(
  selfRegistration = true,
  language: "en" | "pt-BR" = "en",
  url = URL,
) {
  const i18n = createTestI18n(language, {
    en: { translation: enUS },
    "pt-BR": { translation: ptBR },
  });
  render(
    withI18n(
      <ToastProvider>
        <McpInstall url={url} selfRegistration={selfRegistration}>
          <p>{"more by hand"}</p>
        </McpInstall>
      </ToastProvider>,
      i18n,
    ),
  );
  return i18n;
}

const mainButton = () =>
  screen.getByRole("button", {
    name: /^(Copy instructions|Copiar instruções|Copied|Copiado)$/,
  });

async function copyFor(kind: McpClientKind): Promise<string> {
  fireEvent.click(screen.getByRole("button", { name: NAMES[kind] }));
  await act(async () => {
    fireEvent.click(mainButton());
  });
  return copied.at(-1) ?? "";
}

test("the message carries the chosen client's own command or entry, and ends its steps in whoami", async () => {
  show();
  for (const kind of MCP_CLIENTS) {
    const text = await copyFor(kind);
    const { code, location } = mcpInstallSnippet(kind, URL);
    expect(text).toContain(code);
    if (location.startsWith("~/")) expect(text).toContain(location);
    expect(text).toContain('"continue"');
    const lastStep = text.match(/^\d+\. .*/gm)?.at(-1);
    expect(lastStep).toContain("whoami");
    expect(lastStep).toContain("which account you act as");
    expect(text).toContain(
      "which an admin creates at https://agents.example.test/api-keys",
    );
    expect(text).toContain("Never ask me for a password or an API key");
    expect(text).not.toContain("YOUR_CLIENT_ID");
    expect(text).not.toContain(PAGE);
    expect(text).not.toMatch(/\{\{|undefined|mcp\.agent\./);
  }
});

test("a terminal client is reopened on the same conversation, by its own command", async () => {
  show();
  expect(await copyFor("claude")).toContain("claude --continue");
  const codex = await copyFor("codex");
  expect(codex).toContain("codex resume --last");
  expect(codex).toContain("codex mcp login fazer-ai-agents");
  expect(codex).not.toContain("claude");
  // The command itself listens for the browser to come back, so an ended one has to run again.
  expect(codex).toContain("ended before I approved, run codex mcp login");
  expect(await copyFor("hermes")).toContain("hermes mcp login fazer-ai-agents");
  expect(await copyFor("cursor")).not.toMatch(/claude|codex|hermes/i);
});

// A person may have several fazer.ai servers in the same client, so a sign-in note that kept another
// name would send them to a server the command beside it did not add.
test("the page and the message call the server fazer-ai-agents, in both languages", async () => {
  for (const language of ["en", "pt-BR"] as const) {
    for (const selfRegistration of [true, false]) {
      show(selfRegistration, language);
      for (const kind of MCP_CLIENTS) {
        const name = kind === "other" ? /^(Other|Outro)$/ : NAMES[kind];
        fireEvent.click(screen.getByRole("button", { name }));
        await act(async () => {
          fireEvent.click(mainButton());
        });
        const page = document.body.textContent ?? "";
        for (const text of [page, copied.at(-1) ?? ""]) {
          expect(text).toContain("fazer-ai-agents");
          expect(text).not.toMatch(/fazer-ai(?!-agents)/);
          expect(text).not.toContain("{{");
        }
        if (kind === "codex" || kind === "hermes")
          expect(page).toContain(`${kind} mcp login fazer-ai-agents`);
      }
      cleanup();
    }
  }
});

test("with self-registration closed, the message asks for the client ID before adding the server", async () => {
  show(false);
  for (const kind of MCP_CLIENTS) {
    const text = await copyFor(kind);
    const asks = text.indexOf(PAGE);
    expect(asks).toBeGreaterThan(-1);
    const { code } = mcpInstallSnippet(kind, URL, true);
    expect(text.indexOf(code)).toBeGreaterThan(asks);
    expect(text.lastIndexOf("YOUR_CLIENT_ID")).toBeGreaterThan(asks);
  }
});

// Each address is the one the client sends, so a wrong one is a client the super admin registers
// and the server refuses.
test("with self-registration closed, the message names the redirect URI of each client", async () => {
  show(false);
  expect(await copyFor("claude")).toContain("http://localhost:3118/callback");
  expect(await copyFor("claude")).toContain("--callback-port 3118");
  expect(await copyFor("hermes")).toContain("http://127.0.0.1:3118/callback.");
  expect(await copyFor("hermes")).toContain("redirect_port: 3118");
  expect(await copyFor("cursor")).toContain("http://localhost:8787/callback");
  expect(await copyFor("antigravity")).toContain(
    "https://antigravity.google/oauth-callback",
  );
  const codex = await copyFor("codex");
  expect(codex).toContain("mcp_oauth_callback_port = 3118");
  expect(codex).toContain("http://127.0.0.1:3118/callback/CODE");
  expect(codex).toContain(
    `printf %s '${URL}' | openssl dgst -sha256 -binary | head -c 9 | base64 | tr '+/' '-_'`,
  );
  expect(await copyFor("copilot")).toMatch(
    /the one GitHub Copilot uses.*the way in is an API key/,
  );
});

test("the message follows the language of the screen, and Copied does not outlive the change", async () => {
  const i18n = show(true, "pt-BR");
  const text = await copyFor("claude");
  expect(text).toContain('"continuar"');
  expect(text).not.toMatch(/browser|continue"/);
  expect(mainButton().textContent).toBe("Copiado");
  await act(async () => {
    await i18n.changeLanguage("en");
  });
  expect(mainButton().textContent).toBe("Copy instructions");
});

test("Copied does not outlive a change of client, not even when the copy ends after it", async () => {
  show();
  await copyFor("claude");
  expect(mainButton().textContent).toBe("Copied");
  fireEvent.click(screen.getByRole("button", { name: "Codex" }));
  expect(mainButton().textContent).toBe("Copy instructions");

  let finish: () => void = () => {};
  write = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  fireEvent.click(mainButton());
  fireEvent.click(screen.getByRole("button", { name: "Cursor" }));
  await act(async () => finish());
  expect(mainButton().textContent).toBe("Copy instructions");
});

test("a browser that refuses the clipboard says so instead of Copied", async () => {
  show();
  write = async () => {
    throw new Error("denied");
  };
  await act(async () => {
    fireEvent.click(mainButton());
  });
  expect(screen.getByText("Could not copy to the clipboard")).toBeTruthy();
  expect(mainButton().textContent).toBe("Copy instructions");
  // Nowhere else on the screen has the message, so it shows up to be selected.
  expect(
    screen.getByText(/^Connect yourself to the app at/).textContent,
  ).toContain("whoami");
  write = async () => {};
  await act(async () => {
    fireEvent.click(mainButton());
  });
  expect(screen.queryByText(/^Connect yourself to the app at/)).toBeNull();
});

test("an address without a scheme does not take the page down", async () => {
  show(false, "en", "agents.example.test/api/v1/mcp");
  const text = await copyFor("claude");
  expect(text).toContain("agents.example.test/settings/mcp");
  expect(text).toContain("app at agents.example.test through");
});

test("with self-registration closed, the steps by hand say what to register and where the ID goes", () => {
  show(false);
  const manual = screen.getByText("Set it up by hand").closest("details");
  const pick = (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    return manual?.textContent ?? "";
  };
  expect(pick("Claude Code")).toContain("http://localhost:3118/callback");
  const codex = pick("Codex");
  expect(codex).toContain("mcp_oauth_callback_port = 3118");
  expect(codex).toContain("openssl dgst -sha256");
  expect(codex).toContain("http://127.0.0.1:3118/callback/CODE");
  fireEvent.click(
    screen.getByLabelText("Copy the command that prints the CODE"),
  );
  expect(copied.at(-1)).toMatch(/^printf .*openssl/);
  expect(pick("Cursor")).not.toContain("openssl");
  expect(pick("GitHub Copilot")).toContain("its documentation gives");
  expect(pick("Other")).toContain("Add the client ID to this entry");
  cleanup();
  show(true);
  expect(document.querySelector("details")?.textContent).not.toMatch(
    /redirect URI|client ID/i,
  );
});

test("the steps by hand wait in a closed section, with the snippet of the chosen client", async () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: "Cursor" }));
  const manual = screen.getByText("Set it up by hand").closest("details");
  expect(manual?.open).toBe(false);
  expect(manual?.contains(mainButton())).toBe(false);
  expect(manual?.contains(screen.getByText("more by hand"))).toBe(true);
  const { code } = mcpInstallSnippet("cursor", URL);
  expect(manual?.querySelector("pre")?.textContent).toBe(code);
  await act(async () => {
    fireEvent.click(screen.getByLabelText("Copy the command or entry"));
  });
  expect(copied).toEqual([code]);
});

test("self-registration closed is said outside the closed section, and only then", () => {
  show(false);
  const notice = screen.getByText(/Clients cannot register themselves/);
  expect(notice.closest("details")).toBeNull();
  cleanup();
  show(true);
  expect(screen.queryByText(/cannot register themselves/)).toBeNull();
});
