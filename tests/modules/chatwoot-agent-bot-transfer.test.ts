import { describe, expect, test } from "bun:test";
import {
  type ChatwootApiError,
  ChatwootClient,
  ChatwootStatusConflictError,
} from "@/modules/chatwoot/client";

// The conditional hand-over to a bot, as the fork answers it.

const EXPECTED = {
  status: "pending",
  assigneeType: "AgentBot",
  assigneeId: 7,
};

async function transfer(
  answers: (path: string) => { status: number; body: unknown },
) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v1/accounts/1", "");
    calls.push({
      path,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const a = answers(path);
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  const client = new ChatwootClient(
    {
      baseUrl: "https://93.184.215.14",
      accountId: 1,
      botToken: "BOT",
      adminToken: "ADMIN",
    },
    fetchImpl,
  );
  const result = await client
    .transferToAgentBot(55, 12, EXPECTED)
    .catch((e: unknown) => e);
  return { result, calls };
}

const holder = (type: string | null, id: number | null) => ({
  current_status: "pending",
  current_assignee_type: type,
  current_assignee_id: id,
});

describe("transferToAgentBot", () => {
  test("sends what the caller read, and 200 with the bot is done", async () => {
    const { result, calls } = await transfer(() => ({
      status: 200,
      body: holder("AgentBot", 12),
    }));
    expect(result).toBe(true);
    expect(calls).toEqual([
      {
        path: "/conversations/55/agent_bot_transfer",
        body: {
          agent_bot_id: 12,
          expected_status: "pending",
          expected_assignee_type: "AgentBot",
          expected_assignee_id: 7,
        },
      },
    ]);
  });

  test("409 is a conversation that changed", async () => {
    const { result } = await transfer(() => ({
      status: 409,
      body: { error: "conversation changed", ...holder("User", 5) },
    }));
    expect(result).toBeInstanceOf(ChatwootStatusConflictError);
  });

  for (const [type, id] of [
    ["User", 12],
    ["AgentBot", 7],
  ] as const) {
    test(`200 naming ${type} ${id} is not taken as done`, async () => {
      const { result } = await transfer(() => ({
        status: 200,
        body: holder(type, id),
      }));
      expect(result).toBeInstanceOf(ChatwootStatusConflictError);
    });
  }

  test("404 on the route of a conversation that exists: this Chatwoot lacks it", async () => {
    const { result } = await transfer((path) =>
      path.endsWith("agent_bot_transfer")
        ? { status: 404, body: {} }
        : { status: 200, body: { id: 55 } },
    );
    expect(result).toBe(false);
  });

  test("404 on both is a conversation that is gone, not a missing route", async () => {
    const { result } = await transfer(() => ({ status: 404, body: {} }));
    expect((result as ChatwootApiError).status).toBe(404);
  });

  test("422 is an error, never a reason to assign without the condition", async () => {
    const { result } = await transfer(() => ({ status: 422, body: {} }));
    expect((result as ChatwootApiError).status).toBe(422);
  });
});
