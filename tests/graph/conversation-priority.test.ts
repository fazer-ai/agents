import { describe, expect, test } from "bun:test";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { ConversationPriorityValue } from "@/graph/tools/catalog";
import { buildNativeTools } from "@/graph/tools/native";
import { BEHAVIOR_PATCH_SHAPE } from "@/modules/agents/settings-schema";
import { readAllowedPriorities } from "@/modules/agents/tool-guidance";
import { renameGroundingSourceTools } from "@/modules/agents/transfer";
import {
  type ChatwootClient,
  createChatwootClient,
} from "@/modules/chatwoot/client";

// The native tool that sets the current conversation's Chatwoot priority, with the operator's
// optional list of the priorities it may set.

function priorityTool(
  over: Partial<Parameters<typeof buildNativeTools>[0]> = {},
) {
  const writes: Array<[number, string | null]> = [];
  const calls: Array<{ priority: ConversationPriorityValue; outcome: string }> =
    [];
  const client = {
    togglePriority: async (id: number, priority: string | null) => {
      writes.push([id, priority]);
    },
  } as unknown as ChatwootClient;
  const tool = buildNativeTools({
    client,
    conversationId: 41,
    onPriorityCall: (c) => calls.push(c),
    ...over,
  }).find((t) => t.name === "set_conversation_priority") as
    | StructuredToolInterface
    | undefined;
  return { tool, writes, calls };
}

describe("set_conversation_priority", () => {
  test("writes the priority on the turn's conversation and reports it", async () => {
    const { tool, writes, calls } = priorityTool();
    const out = String(await tool?.invoke({ priority: "urgent" }));
    expect(writes).toEqual([[41, "urgent"]]);
    expect(calls).toEqual([{ priority: "urgent", outcome: "set" }]);
    expect(out).toContain("urgent");
  });

  test("none clears the priority instead of sending the word", async () => {
    const { tool, writes } = priorityTool();
    await tool?.invoke({ priority: "none" });
    expect(writes).toEqual([[41, null]]);
  });

  test("a value outside the allowed list is refused, named back, and not written", async () => {
    const { tool, writes, calls } = priorityTool({
      allowedPriorities: ["urgent", "none"],
    });
    const out = String(await tool?.invoke({ priority: "high" }));
    expect(writes).toEqual([]);
    expect(calls).toEqual([{ priority: "high", outcome: "refused" }]);
    expect(out).toContain('"high"');
    expect(out).toContain("urgent, none");
  });

  test("a value inside the allowed list goes through", async () => {
    const { tool, writes } = priorityTool({ allowedPriorities: ["urgent"] });
    await tool?.invoke({ priority: "urgent" });
    expect(writes).toEqual([[41, "urgent"]]);
  });

  test("the description carries the allowed list and the operator's note", () => {
    const { tool } = priorityTool({
      allowedPriorities: ["urgent", "none"],
      toolInstructions: {
        set_conversation_priority: "Urgent only for clinical cases.",
      },
    });
    expect(tool?.description).toContain(
      "The only priorities you may set are: urgent, none.",
    );
    expect(tool?.description).toContain(
      "Operator guidance: Urgent only for clinical cases.",
    );
  });

  test("an allowlist without it does not offer it", () => {
    const client = {} as unknown as ChatwootClient;
    const names = buildNativeTools({ client, conversationId: 1 }, [
      "set_labels",
    ]).map((t) => t.name);
    expect(names).not.toContain("set_conversation_priority");
    const granted = buildNativeTools({ client, conversationId: 1 }, [
      "set_conversation_priority",
    ]).map((t) => t.name);
    expect(granted).toEqual(["set_conversation_priority"]);
  });
});

describe("the allowed list", () => {
  test("reads the catalog values in catalog order and drops the rest", () => {
    expect(
      readAllowedPriorities({
        setConversationPriority: { allowed: ["none", "bogus", "urgent", 3] },
      }),
    ).toEqual(["urgent", "none"]);
    expect(readAllowedPriorities({})).toEqual([]);
    expect(
      readAllowedPriorities({ setConversationPriority: { allowed: "urgent" } }),
    ).toEqual([]);
  });

  test("the write boundary refuses a value outside the catalog", () => {
    const block = BEHAVIOR_PATCH_SHAPE.setConversationPriority;
    expect(block.safeParse({ allowed: ["urgent", "none"] }).success).toBe(true);
    expect(block.safeParse({ allowed: ["critical"] }).success).toBe(false);
  });
});

describe("ChatwootClient.togglePriority", () => {
  test("posts to toggle_priority with the bot token, null for none", async () => {
    const calls: Array<{ url: string; token: string; body: unknown }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        token:
          ((init?.headers ?? {}) as Record<string, string>)[
            "api-access-token"
          ] ?? "",
        body: JSON.parse(init?.body as string),
      });
      return {
        ok: true,
        status: 200,
        text: async () => "",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(
      {
        baseUrl: "https://chat.example.com",
        accountId: 5,
        adminToken: "ADMIN_TOK",
        botToken: "BOT_TOK",
      },
      { fetchImpl, assertSafe: async (u: string) => new URL(u) },
    );
    await client.togglePriority(42, "urgent");
    await client.togglePriority(42, null);
    expect(calls).toEqual([
      {
        url: "https://chat.example.com/api/v1/accounts/5/conversations/42/toggle_priority",
        token: "BOT_TOK",
        body: { priority: "urgent" },
      },
      {
        url: "https://chat.example.com/api/v1/accounts/5/conversations/42/toggle_priority",
        token: "BOT_TOK",
        body: { priority: null },
      },
    ]);
  });
});

describe("an imported bundle whose tool is stored under another name", () => {
  test("its grounding source follows the stored name", () => {
    const bag = {
      guardrails: {
        factualGrounding: {
          sourceTools: ["set_conversation_priority", "lookup", 7],
        },
      },
    };
    const out = renameGroundingSourceTools(
      bag,
      new Map([["set_conversation_priority", "set_conversation_priority_2"]]),
    );
    expect(
      (out.guardrails as { factualGrounding: { sourceTools: unknown[] } })
        .factualGrounding.sourceTools,
    ).toEqual(["set_conversation_priority_2", "lookup", 7]);
    expect(renameGroundingSourceTools(bag, new Map())).toBe(bag);
  });
});
