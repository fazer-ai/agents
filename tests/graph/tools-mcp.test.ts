import { describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { isEffectFreeTool } from "@/graph/tools/effect-free";
import {
  AMBIGUOUS_MCP_NAME,
  buildConnConfig,
  buildMcpContextSection,
  filterAllowed,
  loadMcpToolsForAgent,
  type McpSelection,
  mcpServerSlug,
  namespacedToolName,
} from "@/graph/tools/mcp";
import { isReadOnlyTool, isReadTool } from "@/graph/tools/reads";
import { normalizeToolName } from "@/graph/tools/toolName";

const PUBLIC = "8.8.8.8"; // public IP literal: no DNS lookup, not SSRF-blocked

function sel(over: Partial<McpSelection> = {}): McpSelection {
  return {
    connId: 1n,
    name: "asaas-mcp",
    transport: "streamableHttp",
    url: `https://${PUBLIC}/mcp`,
    command: null,
    secret: null,
    credentialBaseUrl: null,
    enabledTools: ["a", "b"],
    ...over,
  };
}

function fakeTool(name: string): StructuredToolInterface {
  return { name } as unknown as StructuredToolInterface;
}

describe("buildConnConfig", () => {
  test("http with secret → Authorization header", async () => {
    const c = (await buildConnConfig(sel({ secret: "tok" }), {
      stdioEnabled: false,
    })) as { url: string; transport: string; headers: Record<string, string> };
    expect(c.url).toBe(`https://${PUBLIC}/mcp`);
    expect(c.transport).toBe("http");
    expect(c.headers.Authorization).toBe("Bearer tok");
  });

  test("bearer_token credential → Authorization: Bearer", async () => {
    const c = (await buildConnConfig(
      sel({ secret: "tok", credentialKind: "bearer_token" }),
      { stdioEnabled: false },
    )) as { headers: Record<string, string> };
    expect(c.headers.Authorization).toBe("Bearer tok");
  });

  test("basic_auth credential → Authorization: Basic <secret>", async () => {
    const c = (await buildConnConfig(
      sel({ secret: "dXNlcjpwYXNz", credentialKind: "basic_auth" }),
      { stdioEnabled: false },
    )) as { headers: Record<string, string> };
    expect(c.headers.Authorization).toBe("Basic dXNlcjpwYXNz");
  });

  test("header credential → custom header named by paramName", async () => {
    const c = (await buildConnConfig(
      sel({
        secret: "abc123",
        credentialKind: "header",
        credentialParamName: "X-API-Key",
      }),
      { stdioEnabled: false },
    )) as { headers: Record<string, string> };
    expect(c.headers["X-API-Key"]).toBe("abc123");
    expect(c.headers.Authorization).toBeUndefined();
  });

  test("mcp_oauth (resolved access token) → Authorization: Bearer", async () => {
    const c = (await buildConnConfig(
      sel({ secret: "access-tok", credentialKind: "mcp_oauth" }),
      { stdioEnabled: false },
    )) as { headers: Record<string, string> };
    expect(c.headers.Authorization).toBe("Bearer access-tok");
  });

  test("header credential without a paramName → legacy Bearer fallback", async () => {
    const c = (await buildConnConfig(
      sel({ secret: "abc123", credentialKind: "header" }),
      { stdioEnabled: false },
    )) as { headers: Record<string, string> };
    expect(c.headers.Authorization).toBe("Bearer abc123");
  });

  test("sse transport is preserved", async () => {
    const c = (await buildConnConfig(sel({ transport: "sse" }), {
      stdioEnabled: false,
    })) as { transport: string };
    expect(c.transport).toBe("sse");
  });

  test("stdio is rejected unless explicitly enabled", async () => {
    await expect(
      buildConnConfig(
        sel({ transport: "stdio", command: "node srv.js", url: null }),
        {
          stdioEnabled: false,
        },
      ),
    ).rejects.toThrow(/stdio transport disabled/);
  });

  test("stdio (when enabled) splits command into command + args", async () => {
    const c = (await buildConnConfig(
      sel({ transport: "stdio", command: "uvx srv --port 3", url: null }),
      { stdioEnabled: true },
    )) as { command: string; args: string[] };
    expect(c.command).toBe("uvx");
    expect(c.args).toEqual(["srv", "--port", "3"]);
  });

  test("stdio mcp_env credential injects the secret as the named env var", async () => {
    const c = (await buildConnConfig(
      sel({
        transport: "stdio",
        command: "bunx -p hostinger-api-mcp@latest hostinger-hosting-mcp",
        url: null,
        credentialKind: "mcp_env",
        credentialParamName: "HOSTINGER_API_TOKEN",
        secret: "tok-123",
      }),
      { stdioEnabled: true },
    )) as { command: string; args: string[]; env?: Record<string, string> };
    expect(c.command).toBe("bunx");
    expect(c.args).toEqual([
      "-p",
      "hostinger-api-mcp@latest",
      "hostinger-hosting-mcp",
    ]);
    expect(c.env).toEqual({ HOSTINGER_API_TOKEN: "tok-123" });
  });

  test("stdio rejects a non-launcher command at the exec point (import-bypass guard)", async () => {
    await expect(
      buildConnConfig(
        sel({ transport: "stdio", command: "rm -rf /", url: null }),
        { stdioEnabled: true },
      ),
    ).rejects.toThrow(/not an allowed launcher/);
  });

  test("stdio rejects shell metacharacters at the exec point", async () => {
    await expect(
      buildConnConfig(
        sel({ transport: "stdio", command: "bunx; shutdown now", url: null }),
        { stdioEnabled: true },
      ),
    ).rejects.toThrow(/not an allowed launcher/);
  });

  test("stdio with a non-mcp_env credential injects no env", async () => {
    const c = (await buildConnConfig(
      sel({
        transport: "stdio",
        command: "bunx srv",
        url: null,
        credentialKind: "bearer_token",
        secret: "tok-123",
      }),
      { stdioEnabled: true },
    )) as { env?: Record<string, string> };
    expect(c.env).toBeUndefined();
  });

  test("stdio mcp_env without a param name injects no env", async () => {
    const c = (await buildConnConfig(
      sel({
        transport: "stdio",
        command: "bunx srv",
        url: null,
        credentialKind: "mcp_env",
        credentialParamName: null,
        secret: "tok-123",
      }),
      { stdioEnabled: true },
    )) as { env?: Record<string, string> };
    expect(c.env).toBeUndefined();
  });

  test("http missing url → throws", async () => {
    await expect(
      buildConnConfig(sel({ url: null }), { stdioEnabled: false }),
    ).rejects.toThrow(/requires a url/);
  });

  test("SSRF guard blocks a loopback MCP url", async () => {
    await expect(
      buildConnConfig(sel({ url: "https://127.0.0.1/mcp" }), {
        stdioEnabled: false,
      }),
    ).rejects.toThrow();
  });

  test("credentialBaseUrl overrides sel.url when present", async () => {
    const c = (await buildConnConfig(
      sel({
        url: `https://${PUBLIC}/old`,
        credentialBaseUrl: `https://${PUBLIC}/mcp-from-cred`,
      }),
      { stdioEnabled: false },
    )) as { url: string };
    expect(c.url).toBe(`https://${PUBLIC}/mcp-from-cred`);
  });

  test("credentialBaseUrl alone (null url) is sufficient", async () => {
    const c = (await buildConnConfig(
      sel({ url: null, credentialBaseUrl: `https://${PUBLIC}/mcp` }),
      { stdioEnabled: false },
    )) as { url: string };
    expect(c.url).toBe(`https://${PUBLIC}/mcp`);
  });
});

describe("filterAllowed", () => {
  test("keeps only allowlisted tool names; empty allow → none", () => {
    const tools = [fakeTool("a"), fakeTool("b"), fakeTool("c")];
    expect(filterAllowed(tools, ["a", "c"]).map((t) => t.name)).toEqual([
      "a",
      "c",
    ]);
    expect(filterAllowed(tools, [])).toEqual([]);
  });
});

describe("mcpServerSlug", () => {
  test("slugifies the connection name (ASCII-safe, capped)", () => {
    expect(mcpServerSlug("app.fazer.ai")).toBe("app_fazer_ai");
    expect(mcpServerSlug("Açaí Söder")).toBe("acai_soder");
  });

  test("falls back to a digest of the name when it has no usable chars", () => {
    // NOTE: The shape, not the literal digest: asserting the eight characters would make this a test of
    // sha256 and would have to be rewritten by anyone touching the fallback for a real reason.
    expect(mcpServerSlug("***")).toMatch(/^mcp_[0-9a-f]{8}$/);
  });

  test("and that fallback is the same for the same name, and different for a different one", () => {
    // NOTE: the agent transfer depends on the slug being a function of the name alone (a row id
    // would not survive into another tenant). Two names that both sanitize to nothing must still land
    // on two slugs, so the digest is taken over the raw name, not over the (empty) sanitized one.
    expect(mcpServerSlug("🎯")).toBe(mcpServerSlug("🎯"));
    expect(mcpServerSlug("🎯")).not.toBe(mcpServerSlug("🚀"));
  });
});

describe("namespacedToolName", () => {
  test("builds mcp__<slug>__<tool> and is collision-free within the set", () => {
    const used = new Set<string>();
    expect(namespacedToolName("hub", "whoami", used)).toBe("mcp__hub__whoami");
    // a second identical (slug, tool) gets a deterministic numeric suffix
    expect(namespacedToolName("hub", "whoami", used)).toBe(
      "mcp__hub__whoami_2",
    );
  });

  test("stays within the 64-char limit, trimming the slug before the tool name", () => {
    const used = new Set<string>();
    const longSlug = "a".repeat(60);
    const name = namespacedToolName(longSlug, "do_something", used);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name.endsWith("__do_something")).toBe(true);
  });
});

describe("buildMcpContextSection", () => {
  function metaTool(name: string, server: unknown): StructuredToolInterface {
    return {
      name,
      metadata: { mcpServer: server },
    } as unknown as StructuredToolInterface;
  }

  test("returns null when there are no MCP tools", () => {
    expect(buildMcpContextSection([fakeTool("a")])).toBeNull();
  });

  test("groups tools by server and emits the native instructions when present", () => {
    const section = buildMcpContextSection([
      metaTool("mcp__hub__whoami", {
        label: "Hub",
        instructions: "Manages licenses.",
      }),
      metaTool("mcp__hub__list", {
        label: "Hub",
        instructions: "Manages licenses.",
      }),
      metaTool("mcp__crm__search", { label: "CRM", instructions: null }),
    ]);
    expect(section).toContain("## Ferramentas externas (MCP)");
    expect(section).toContain("### Hub");
    expect(section).toContain("Manages licenses.");
    expect(section).toContain("mcp__hub__whoami, mcp__hub__list");
    expect(section).toContain("### CRM");
    expect(section).toContain("mcp__crm__search");
  });
});

describe("loadMcpToolsForAgent", () => {
  test("filters by allowlist and namespaces the exposed name (allowlist stays bare)", async () => {
    const tools = await loadMcpToolsForAgent(
      7n,
      [sel({ enabledTools: ["a"] })],
      {
        connect: async () => [fakeTool("a"), fakeTool("b")],
      },
    );
    // The allowlist matches the bare server name "a"; the model sees the namespaced name.
    // normalizeToolName keeps hyphens, so "asaas-mcp" → slug "asaas-mcp".
    expect(tools.map((t) => t.name)).toEqual(["mcp__asaas-mcp__a"]);
  });

  // Nothing in a server's declaration says read or write, so an observation reads the result of
  // every MCP tool (tools/reads.ts); the cached original stays unmarked.
  test("marks the exposed tool as a read, not the server's cached one", async () => {
    const original = fakeTool("a");
    const tools = await loadMcpToolsForAgent(
      7n,
      [sel({ enabledTools: ["a"] })],
      { connect: async () => [original] },
    );
    expect(tools.map(isReadTool)).toEqual([true]);
    expect(isReadTool(original)).toBe(false);
    // Nothing says a server's tool only reads, so it is never read-only.
    expect(tools.map(isReadOnlyTool)).toEqual([false]);
  });

  test("invokes onDiscoverError for each failing connection, still loading the rest", async () => {
    const failures: Array<{ name: string; message: string }> = [];
    const tools = await loadMcpToolsForAgent(
      7n,
      [
        sel({ name: "down", enabledTools: ["a"] }),
        sel({ name: "up", enabledTools: ["x"] }),
      ],
      {
        connect: async (s) => {
          if (s.name === "down") throw new Error("ECONNREFUSED");
          return [fakeTool("x")];
        },
        onDiscoverError: (s, err) =>
          failures.push({
            name: s.name,
            message: err instanceof Error ? err.message : String(err),
          }),
      },
    );
    // The healthy connection still loads (fail-open preserved)...
    expect(tools.map((t) => t.name)).toEqual(["mcp__up__x"]);
    // ...and exactly the failing one is surfaced to the callback, with its selection + error.
    expect(failures).toEqual([{ name: "down", message: "ECONNREFUSED" }]);
  });

  test("selection with an empty allowlist contributes nothing (fail-closed)", async () => {
    let connectCalls = 0;
    const tools = await loadMcpToolsForAgent(7n, [sel({ enabledTools: [] })], {
      connect: async () => {
        connectCalls++;
        return [fakeTool("a")];
      },
    });
    expect(tools).toEqual([]);
    expect(connectCalls).toBe(0);
  });

  test("same tool name on two servers gets distinct namespaced names (no collision)", async () => {
    const tools = await loadMcpToolsForAgent(
      7n,
      [
        sel({ connId: 1n, name: "alpha", enabledTools: ["search"] }),
        sel({ connId: 2n, name: "beta", enabledTools: ["search"] }),
      ],
      { connect: async () => [fakeTool("search")] },
    );
    expect(tools.map((t) => t.name)).toEqual([
      "mcp__alpha__search",
      "mcp__beta__search",
    ]);
  });

  // A decisions rule names a tool by name alone: a name whose owner depends on the reading order is
  // marked, and a rule on it does not run (agents#1223).
  test("a name two servers may answer to is marked ambiguous; a name only one has is not", async () => {
    const tools = await loadMcpToolsForAgent(
      7n,
      [
        sel({ connId: 1n, name: "CRM", enabledTools: ["create"] }),
        sel({ connId: 2n, name: "crm", enabledTools: ["create"] }),
        sel({ connId: 3n, name: "sheets", enabledTools: ["append"] }),
      ],
      {
        connect: async (s) =>
          s.name === "sheets" ? [fakeTool("append")] : [fakeTool("create")],
      },
    );
    const marked = Object.fromEntries(
      tools.map((t) => [
        t.name,
        (t as { [AMBIGUOUS_MCP_NAME]?: true })[AMBIGUOUS_MCP_NAME] === true,
      ]),
    );
    expect(marked).toEqual({
      mcp__crm__create: true,
      mcp__crm__create_2: true,
      mcp__sheets__append: false,
    });
  });

  test("stamps mcpServer metadata (label + instructions) for the prompt section", async () => {
    const tools = await loadMcpToolsForAgent(
      7n,
      [sel({ name: "Hub", enabledTools: ["a"] })],
      {
        connect: async () => [fakeTool("a")],
        instructionsFor: async () => "Manages licenses and instances.",
      },
    );
    const meta = (tools[0] as { metadata?: { mcpServer?: unknown } }).metadata
      ?.mcpServer;
    expect(meta).toEqual({
      label: "Hub",
      instructions: "Manages licenses and instances.",
      connectionId: String(sel({}).connId),
    });
  });
});

describe("loadMcpToolsForAgent — a credential the current key cannot decrypt", () => {
  test("offers the selected tools without dialling, each call answers the connection is unavailable", async () => {
    let connectCalls = 0;
    let refreshCalls = 0;
    const discoverErrors: string[] = [];
    const tools = await loadMcpToolsForAgent(
      7n,
      [
        sel({
          connId: 1n,
          name: "crm",
          enabledTools: ["lookup", "create"],
          credentialKind: "mcp_oauth",
          credentialRef: "vault:9",
          credentialUnreadable: true,
        }),
        sel({ connId: 2n, name: "sheets", enabledTools: ["append"] }),
      ],
      {
        connect: async () => {
          connectCalls++;
          return [fakeTool("append")];
        },
        refreshCredential: async () => {
          refreshCalls++;
          return "fresh-token";
        },
        onDiscoverError: (s, err) =>
          discoverErrors.push(
            `${s.name}: ${err instanceof Error ? err.message : String(err)}`,
          ),
      },
    );
    expect(tools.map((t) => t.name)).toEqual([
      "mcp__crm__lookup",
      "mcp__crm__create",
      "mcp__sheets__append",
    ]);
    // Only the healthy connection is dialled, and the unreadable OAuth blob is never refreshed.
    expect({ connectCalls, refreshCalls }).toEqual({
      connectCalls: 1,
      refreshCalls: 0,
    });
    const answer = await tools[0]?.invoke({ order: "42" });
    expect(String(answer)).toContain(
      'The MCP connection "crm" is unavailable: its credential cannot be read',
    );
    expect(
      (tools[0] as { metadata?: { mcpServer?: { label?: string } } }).metadata
        ?.mcpServer?.label,
    ).toBe("crm");
    expect(discoverErrors).toHaveLength(1);
    expect(discoverErrors[0]).toContain("crm: credential vault:9");
  });

  test("the error reaches the model as a failed tool result", async () => {
    const [stub] = await loadMcpToolsForAgent(
      7n,
      [
        sel({
          name: "crm",
          enabledTools: ["lookup"],
          credentialUnreadable: true,
        }),
      ],
      { connect: async () => [] },
    );
    const msg = await stub?.invoke({
      id: "call_1",
      name: "mcp__crm__lookup",
      args: {},
      type: "tool_call",
    });
    expect(msg).toMatchObject({
      status: "error",
      tool_call_id: "call_1",
      name: "mcp__crm__lookup",
    });
    // NOTE: The allowlisted name stays the server's, as for a tool that was discovered.
    expect(
      (stub as { metadata?: { mcpTool?: string } } | undefined)?.metadata
        ?.mcpTool,
    ).toBe("lookup");
    // NOTE: It reaches no server, so an observer may run it again once the credential is repaired.
    expect(stub && isEffectFreeTool(stub)).toBe(true);
  });
});

// THE NAMESPACE IS THE SERVERS' ALONE: an HTTP or code tool's name goes through normalizeToolName,
// which collapses runs of underscores, so no local tool can take an `mcp__` name. The decisions save
// and the rule editor rely on it to read such a name as a server's (agents#1223).
describe("an HTTP or code tool never takes an MCP name", () => {
  test("whatever the operator types", () => {
    for (const typed of [
      "mcp__crm__open",
      "MCP__CRM__OPEN",
      "mcp___crm",
      "mcp  crm",
      "mcp_ _crm",
      "mcp.-_crm",
    ]) {
      expect(normalizeToolName(typed).startsWith("mcp__"), typed).toBe(false);
    }
  });
});
