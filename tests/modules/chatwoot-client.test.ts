import { describe, expect, spyOn, test } from "bun:test";
import logger from "@/api/lib/logger";
import {
  ChatwootApiError,
  ChatwootMissingTokenError,
  createChatwootClient,
  isTransientAttachmentFailure,
} from "@/modules/chatwoot/client";
import { CHATWOOT_AUTH_HEADER } from "@/modules/chatwoot/constants";

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function stub(status = 200, payload: unknown = {}) {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(payload),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const passthroughSafe = async (u: string) => new URL(u);
const baseConfig = {
  baseUrl: "https://chat.example.com",
  accountId: 5,
  adminToken: "ADMIN_TOK",
  botToken: "BOT_TOK",
};

describe("ChatwootClient", () => {
  test("createChatwootClient rejects an SSRF baseUrl", async () => {
    await expect(
      createChatwootClient({
        ...baseConfig,
        baseUrl: "https://169.254.169.254",
      }),
      // NOTE: real SSRF guard (no assertSafe override)
    ).rejects.toThrow();
  });

  // `after` is the fork's catch-up read, which lists by id with no reaction window, and
  // `before` the page walk. Each is its own query string, and neither is the default page.
  test("getMessages spells the default page, before and after", async () => {
    const { fetchImpl, calls } = stub(200, { payload: [] });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.getMessages(42);
    await client.getMessages(42, { before: 7 });
    await client.getMessages(42, { after: 3 });
    const base =
      "https://chat.example.com/api/v1/accounts/5/conversations/42/messages";
    expect(calls.map((c) => c.url)).toEqual([
      base,
      `${base}?before=7`,
      `${base}?after=3`,
    ]);
    expect(calls[2]?.headers["api-access-token"]).toBe("ADMIN_TOK");
  });

  test("listContactConversations reads the number a conversation is of off its last message", async () => {
    const message = (source_id: string) => ({
      conversation: { contact_inbox: { source_id } },
    });
    const { fetchImpl } = stub(200, {
      payload: [
        { id: 1, inbox_id: 2, messages: [{}, message("5521999990000")] },
        { id: 2, inbox_id: 2, messages: [] },
        { id: 3, inbox_id: 2, messages: [{ conversation: null }] },
        { id: 4, inbox_id: 2 },
      ],
    });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const refs = await client.listContactConversations(77);
    expect(refs.map((r) => r.sourceId)).toEqual([
      "5521999990000",
      null,
      null,
      null,
    ]);
  });

  test("listContactSourceIds answers the contact's pairings on the inbox asked for, and refuses an answer without them", async () => {
    const ask = async (payload: unknown) => {
      const { fetchImpl } = stub(200, { payload });
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      return client.listContactSourceIds(77, 2);
    };
    expect(
      await ask({
        id: 77,
        contact_inboxes: [
          { source_id: "5521999990000", inbox: { id: 2 } },
          { source_id: "5521988887777", inbox: { id: 2 } },
          { source_id: "5521977776666", inbox: { id: 3 } },
        ],
      }),
    ).toEqual(["5521999990000", "5521988887777"]);
    await expect(ask({ id: 77 })).rejects.toThrow("contact_inboxes");
  });

  // The filter compares `last_activity_at` with a whole date, so the bound is the day BEFORE the
  // instant asked for: a conversation active on that same day past the instant is still returned.
  test("listContactConversationsByActivity asks the filter for the contact's picked inboxes since the day before", async () => {
    const { fetchImpl, calls } = stub(200, {
      payload: [
        { id: 31, inbox_id: 2, status: "open", last_activity_at: 1791800000 },
        {
          id: 7,
          inbox_id: 3,
          status: "resolved",
          last_activity_at: 1791700000,
        },
      ],
    });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const refs = await client.listContactConversationsByActivity({
      contactId: 77,
      inboxIds: [2, 3],
      activeSince: new Date("2026-09-12T00:30:00Z"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(
      "https://chat.example.com/api/v1/accounts/5/conversations/filter",
    );
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[0]?.body).toEqual({
      page: 1,
      per_page: 25,
      sort_by: "last_activity_at_desc",
      payload: [
        {
          attribute_key: "contact_id",
          filter_operator: "equal_to",
          values: [77],
          query_operator: "and",
        },
        {
          attribute_key: "inbox_id",
          filter_operator: "equal_to",
          values: [2, 3],
          query_operator: "and",
        },
        {
          attribute_key: "last_activity_at",
          filter_operator: "is_greater_than",
          values: ["2026-09-11"],
          query_operator: null,
        },
      ],
    });
    expect(refs.map((r) => [r.id, r.inboxId])).toEqual([
      [31, 2],
      [7, 3],
    ]);
    expect(refs[0]?.lastActivityAt?.getTime()).toBe(1791800000 * 1000);
  });

  // The filter leads with the admin token's pinned conversations, so a full first page of old pinned
  // ones does not end the read: the recently active one on the next page is still returned.
  test("listContactConversationsByActivity reads past a full page until one comes back short", async () => {
    const pinned = Array.from({ length: 25 }, (_, i) => ({
      id: 100 + i,
      inbox_id: 2,
      last_activity_at: 1791000000,
    }));
    const pages: unknown[][] = [
      pinned,
      [{ id: 7, inbox_id: 2, last_activity_at: 1791800000 }, pinned[0]],
    ];
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { page: number };
      bodies.push(body.page);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ payload: pages[body.page - 1] ?? [] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const refs = await client.listContactConversationsByActivity({
      contactId: 77,
      inboxIds: [2],
      activeSince: new Date("2026-09-12T00:30:00Z"),
    });
    expect(bodies).toEqual([1, 2]);
    expect(refs).toHaveLength(26);
    expect(refs.some((r) => r.id === 7)).toBe(true);
  });

  test("listContactConversationsByActivity stops at four full pages", async () => {
    const bodies: number[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const page = (JSON.parse(init?.body as string) as { page: number }).page;
      bodies.push(page);
      const payload = Array.from({ length: 25 }, (_, i) => ({
        id: page * 100 + i,
        inbox_id: 2,
        last_activity_at: 1791000000,
      }));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ payload }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const refs = await client.listContactConversationsByActivity({
      contactId: 77,
      inboxIds: [2],
      activeSince: new Date("2026-09-12T00:30:00Z"),
    });
    expect(bodies).toEqual([1, 2, 3, 4]);
    expect(refs).toHaveLength(100);
  });

  // A filter answer without a list is not "no conversations": the block reports the listing unread.
  test("listContactConversationsByActivity throws on an answer with no payload array", async () => {
    const { fetchImpl } = stub(200, { meta: {} });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await expect(
      client.listContactConversationsByActivity({
        contactId: 77,
        inboxIds: [2],
        activeSince: new Date("2026-09-12T00:30:00Z"),
      }),
    ).rejects.toThrow("no payload array");
  });

  test("sendMessage uses the bot token and the right URL/body", async () => {
    const { fetchImpl, calls } = stub(200, { id: 1 });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendMessage(42, "olá");
    expect(calls[0]?.url).toBe(
      "https://chat.example.com/api/v1/accounts/5/conversations/42/messages",
    );
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers["api-access-token"]).toBe("BOT_TOK");
    expect(calls[0]?.body).toMatchObject({
      content: "olá",
      private: false,
      message_type: "outgoing",
    });
  });

  // THE NAME TRAVELS OUT WITH THE REQUEST, because the send that fails never returns anything: an
  // id assigned by the response cannot help the attempt that timed out. The fork persists the
  // `content_attributes` handed to the create verbatim and returns them on the read.
  test("sendMessage carries the send id in content_attributes when asked", async () => {
    const { fetchImpl, calls } = stub(200, { id: 1 });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendMessage(42, "olá", { sendId: "abc-123" });
    expect(calls[0]?.body).toMatchObject({
      content: "olá",
      content_attributes: { fazer_ai_send_id: "abc-123" },
    });
  });

  // And OMITTED otherwise, rather than sent empty: the fork stores the bag verbatim, so an
  // always-present key would be written on every message whether or not anything reads it.
  // Every create carries a send name, so a message from the managed bot without one is known not to
  // be the engine's (foreignBotMessageOf).
  test("sendMessage names the send even when no id was asked for", async () => {
    const { fetchImpl, calls } = stub(200, { id: 1 });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendMessage(42, "olá");
    await client.sendPrivateNote(42, "nota");
    for (const c of calls) {
      const ca = (c.body as { content_attributes?: Record<string, unknown> })
        .content_attributes;
      expect(Object.keys(ca ?? {})).toEqual(["fazer_ai_send_id"]);
      expect(String(ca?.fazer_ai_send_id)).toMatch(/^engine:[0-9a-f-]{36}$/);
    }
  });

  test("sendTemplate and sendFileAttachment name the send", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      bodies.push(
        init?.body instanceof FormData
          ? JSON.parse(String(init.body.get("content_attributes")))
          : JSON.parse(String(init?.body)).content_attributes,
      );
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendTemplate(42, {
      content: "Oi",
      name: "lembrete",
      category: "UTILITY",
      language: "pt_BR",
      processedParams: {},
    });
    await client.sendFileAttachment(
      42,
      new ArrayBuffer(4),
      "a.pdf",
      "application/pdf",
    );
    for (const ca of bodies) {
      expect(String((ca as Record<string, unknown>)?.fazer_ai_send_id)).toMatch(
        /^engine:[0-9a-f-]{36}$/,
      );
    }
    expect(bodies).toHaveLength(2);
  });

  test("sendPrivateNote sets private:true", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendPrivateNote(42, "resumo para o humano");
    expect(calls[0]?.body).toMatchObject({ private: true });
  });

  test("handoff/assign and toggleStatus use the bot token", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.assignToAgent(42, 99);
    await client.toggleStatus(42, "open");
    expect(calls[0]?.url).toContain("/conversations/42/assignments");
    expect(calls[0]?.body).toMatchObject({ assignee_id: 99 });
    expect(calls[1]?.url).toContain("/conversations/42/toggle_status");
    expect(calls[1]?.headers["api-access-token"]).toBe("BOT_TOK");
  });

  test("asAdmin routes assign/unassign/toggleStatus through the admin token", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    // NOTE: operator-initiated actions must be attributed to the instance admin, not the persona bot.
    await client.assignToAgent(42, 99, { asAdmin: true });
    await client.unassignConversation(42, { asAdmin: true });
    await client.toggleStatus(42, "pending", { asAdmin: true });
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[1]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[2]?.headers["api-access-token"]).toBe("ADMIN_TOK");
  });

  test("unassignConversation posts assignee_id 0 with the bot token", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.unassignConversation(42);
    expect(calls[0]?.url).toContain("/conversations/42/assignments");
    expect(calls[0]?.body).toMatchObject({ assignee_id: 0 });
    expect(calls[0]?.headers["api-access-token"]).toBe("BOT_TOK");
  });

  test("assignAgentBot names the bot by type and says who the answer names", async () => {
    const answers: Array<[unknown, "bot" | "user" | null]> = [
      // The fork's `agent_bot_slim`: the bot it assigned.
      [{ id: 501, name: "Bot", bot_type: "webhook" }, "bot"],
      // A Chatwoot that ignores `assignee_type` reads the id as a USER's.
      [
        { id: 501, name: "Ana", email: "ana@example.com", role: "agent" },
        "user",
      ],
      // A bot the fork cannot find renders null.
      [null, null],
      // Another bot is not this one.
      [{ id: 502, name: "Other", bot_type: "webhook" }, null],
    ];
    for (const [payload, expected] of answers) {
      const { fetchImpl, calls } = stub(200, payload);
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      expect(await client.assignAgentBot(42, 501, { asAdmin: true })).toBe(
        expected,
      );
      expect(calls[0]?.url).toContain("/conversations/42/assignments");
      expect(calls[0]?.body).toEqual({
        assignee_id: 501,
        assignee_type: "AgentBot",
      });
      expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    }
  });

  test("toggleTyping uses the bot token (toggle_typing_status is bot-accessible)", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.toggleTyping(42, true);
    expect(calls[0]?.url).toContain("/conversations/42/toggle_typing_status");
    expect(calls[0]?.body).toMatchObject({ typing_status: "on" });
    expect(calls[0]?.headers["api-access-token"]).toBe("BOT_TOK");
  });

  test("markRead uses the bot token (read_receipt is bot-accessible)", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.markRead(42, [7, 9]);
    expect(calls[0]?.url).toContain("/conversations/42/read_receipt");
    expect(calls[0]?.body).toMatchObject({ message_ids: [7, 9] });
    expect(calls[0]?.headers["api-access-token"]).toBe("BOT_TOK");
  });

  // An empty list is the endpoint's "I processed nothing", which acknowledges nothing. Sending it
  // would be a wasted round trip on every turn that has no ids to name, so the call never happens.
  test("markRead sends nothing when there are no message ids", async () => {
    const { fetchImpl, calls } = stub();
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.markRead(42, []);
    expect(calls.length).toBe(0);
  });

  // A Chatwoot older than the endpoint answers 401 (the bot allowlist has no `read_receipt`) or 404
  // (no route at all). The client reports it like any other failure; swallowing it is the caller's
  // job, and every call site does exactly that.
  test("markRead surfaces the failure of a Chatwoot without the endpoint", async () => {
    for (const status of [401, 404]) {
      const { fetchImpl } = stub(status, { error: "nope" });
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      await expect(client.markRead(42, [7])).rejects.toBeInstanceOf(
        ChatwootApiError,
      );
    }
  });

  test("read methods use the admin token", async () => {
    const { fetchImpl, calls } = stub(200, { id: 42 });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.getConversation(42);
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[0]?.method).toBe("GET");
  });

  test("Kanban driver uses the admin token and wraps the Rails root keys", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.createKanbanBoard({ name: "Funil" });
    await client.createKanbanStep(3, { name: "Lead" });
    await client.setBoardInboxes(3, [7, 8]);
    await client.setBoardAgents(3, [1]);
    await client.moveKanbanTask(99, 5, 100);

    expect(calls[0]?.url).toBe(
      "https://chat.example.com/api/v1/accounts/5/kanban/boards",
    );
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[0]?.body).toMatchObject({ board: { name: "Funil" } });
    expect(calls[1]?.url).toContain("/kanban/boards/3/steps");
    expect(calls[1]?.body).toMatchObject({ step: { name: "Lead" } });
    expect(calls[2]?.url).toContain("/kanban/boards/3/update_inboxes");
    expect(calls[2]?.body).toMatchObject({ inbox_ids: [7, 8] });
    expect(calls[3]?.body).toMatchObject({ agent_ids: [1] });
    expect(calls[4]?.url).toContain("/kanban/tasks/99/move");
    expect(calls[4]?.body).toMatchObject({
      board_step_id: 5,
      insert_before_task_id: 100,
    });
  });

  test("updateKanbanTask PATCHes only the provided fields (camel→snake) with the admin token", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.updateKanbanTask(99, {
      title: "Maria Souza",
      priority: "high",
      dueDate: "2026-06-20",
    });
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.url).toContain("/kanban/tasks/99");
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
    expect(calls[0]?.body).toEqual({
      task: { title: "Maria Souza", priority: "high", due_date: "2026-06-20" },
    });
  });

  test("listLabels returns the payload titles (admin token)", async () => {
    const { fetchImpl, calls } = stub(200, {
      payload: [{ title: "lead" }, { title: "vip" }, { id: 3 }],
    });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await client.listLabels()).toEqual(["lead", "vip"]);
    expect(calls[0]?.url).toContain("/api/v1/accounts/5/labels");
    expect(calls[0]?.headers["api-access-token"]).toBe("ADMIN_TOK");
  });

  test("listCustomAttributeDefinitions maps the fork shape", async () => {
    const { fetchImpl } = stub(200, [
      {
        attribute_key: "plano",
        attribute_display_name: "Plano",
        attribute_model: "contact_attribute",
        attribute_display_type: "list",
        attribute_values: ["Free", "Pro"],
      },
      { attribute_display_name: "no key" },
    ]);
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const defs = await client.listCustomAttributeDefinitions();
    expect(defs).toEqual([
      {
        key: "plano",
        displayName: "Plano",
        model: "contact_attribute",
        displayType: "list",
        values: ["Free", "Pro"],
        regexPattern: null,
        regexCue: null,
      },
    ]);
  });

  test("kanbanTaskIdForConversation reads the embedded kanban_task object's id", async () => {
    const withCard = await createChatwootClient(baseConfig, {
      fetchImpl: stub(200, { id: 1, kanban_task: { id: 11 } }).fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await withCard.kanbanTaskIdForConversation(7)).toBe(11);
    const noCard = await createChatwootClient(baseConfig, {
      fetchImpl: stub(200, { id: 1, kanban_task: null }).fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await noCard.kanbanTaskIdForConversation(7)).toBeNull();
  });

  test("kanbanTaskForConversation returns the embedded card object, or null", async () => {
    const withCard = await createChatwootClient(baseConfig, {
      fetchImpl: stub(200, {
        id: 1,
        kanban_task: { id: 11, board_id: 2, title: "Card" },
      }).fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await withCard.kanbanTaskForConversation(7)).toMatchObject({
      id: 11,
      board_id: 2,
      title: "Card",
    });
    const noCard = await createChatwootClient(baseConfig, {
      fetchImpl: stub(200, { id: 1 }).fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await noCard.kanbanTaskForConversation(7)).toBeNull();
  });

  test("listMessageTemplates maps approved templates, drops non-approved", async () => {
    const { fetchImpl, calls } = stub(200, {
      message_templates: [
        {
          name: "reengajamento",
          category: "MARKETING",
          language: "pt_BR",
          status: "approved",
        },
        {
          name: "rejeitado",
          category: "UTILITY",
          language: "pt_BR",
          status: "rejected",
        },
        { category: "UTILITY" },
      ],
    });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await client.listMessageTemplates(8)).toEqual([
      { name: "reengajamento", category: "MARKETING", language: "pt_BR" },
    ]);
    expect(calls[0]?.url).toContain("/inboxes/8");
  });

  // Chatwoot puts the attachment's data_url in the message_created payload BEFORE ActiveStorage has
  // written the file, so the eager STT/vision download races it and gets a 404 on a fresh voice note.
  // The retry is opt-in: the interactive media proxy must still fail fast on a genuinely missing file.
  describe("downloadAttachment write race", () => {
    // A public documentation IP (RFC 5737) passes the real anti-SSRF guard without a DNS
    // lookup: downloadAttachment always uses the real guard, never deps.assertSafe.
    const HOST = "https://203.0.113.10";
    const URL_ = `${HOST}/rails/active_storage/blobs/redirect/abc/audio.ogg`;

    function downloadStub(statuses: number[]) {
      const slept: number[] = [];
      let calls = 0;
      const fetchImpl = (async () => {
        const status = statuses[calls++] ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          arrayBuffer: async () => new ArrayBuffer(3),
          headers: { get: () => "audio/ogg" },
        } as unknown as Response;
      }) as unknown as typeof fetch;
      return {
        fetchImpl,
        slept,
        sleep: async (ms: number) => {
          slept.push(ms);
        },
        count: () => calls,
      };
    }

    const clientFor = (fetchImpl: typeof fetch) =>
      createChatwootClient(
        { ...baseConfig, baseUrl: HOST },
        { fetchImpl, assertSafe: passthroughSafe },
      );

    test("retries a 404 on the backoff and returns the file once it lands", async () => {
      const s = downloadStub([404, 404, 200]);
      const client = await clientFor(s.fetchImpl);
      const out = await client.downloadAttachment(URL_, {
        retryOnMissing: true,
        sleep: s.sleep,
      });
      expect(out.bytes.byteLength).toBe(3);
      expect(out.contentType).toBe("audio/ogg");
      expect(s.count()).toBe(3);
      expect(s.slept).toEqual([250, 750]);
    });

    test("reports each 404 it will ask again before the backoff", async () => {
      const s = downloadStub([404, 404, 200]);
      const client = await clientFor(s.fetchImpl);
      const events: string[] = [];
      await client.downloadAttachment(URL_, {
        retryOnMissing: true,
        sleep: async (ms) => {
          events.push(`sleep ${ms}`);
        },
        onMissing: () => events.push("missing"),
      });
      expect(events).toEqual(["missing", "sleep 250", "missing", "sleep 750"]);
    });

    test("does not retry by default (interactive media proxy fails fast)", async () => {
      const s = downloadStub([404, 200]);
      const client = await clientFor(s.fetchImpl);
      const err = await client.downloadAttachment(URL_).catch((e) => e);
      expect(err).toBeInstanceOf(ChatwootApiError);
      expect((err as ChatwootApiError).status).toBe(404);
      expect(s.count()).toBe(1);
    });

    test("does not retry a non-404 even when opted in", async () => {
      const s = downloadStub([403, 200]);
      const client = await clientFor(s.fetchImpl);
      const err = await client
        .downloadAttachment(URL_, { retryOnMissing: true, sleep: s.sleep })
        .catch((e) => e);
      expect((err as ChatwootApiError).status).toBe(403);
      expect(s.count()).toBe(1);
      expect(s.slept).toEqual([]);
    });

    test("gives up after the bounded backoff", async () => {
      const s = downloadStub([404, 404, 404, 404, 404, 404]);
      const client = await clientFor(s.fetchImpl);
      const err = await client
        .downloadAttachment(URL_, { retryOnMissing: true, sleep: s.sleep })
        .catch((e) => e);
      expect((err as ChatwootApiError).status).toBe(404);
      expect(s.count()).toBe(5);
      expect(s.slept).toEqual([250, 750, 1500, 3000]);
    });

    // A file on external object storage lands after the disk-sized window.
    test("returns a file that lands only on the last step of the window", async () => {
      const s = downloadStub([404, 404, 404, 404, 200]);
      const client = await clientFor(s.fetchImpl);
      const out = await client.downloadAttachment(URL_, {
        retryOnMissing: true,
        sleep: s.sleep,
      });
      expect(out.bytes.byteLength).toBe(3);
      expect(s.slept).toEqual([250, 750, 1500, 3000]);
    });

    // The reply's media wait has a ceiling: a retry admitted just before it stops there.
    test("stops asking again once the next backoff would pass the caller's deadline", async () => {
      const s = downloadStub([404, 404, 404, 200]);
      const client = await clientFor(s.fetchImpl);
      let clock = 0;
      const err = await client
        .downloadAttachment(URL_, {
          retryOnMissing: true,
          retryUntil: 900,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
            await s.sleep(ms);
          },
        })
        .catch((e) => e);
      expect((err as ChatwootApiError).status).toBe(404);
      expect(s.count()).toBe(2);
      expect(s.slept).toEqual([250]);
    });

    test("a backoff that wakes past the caller's deadline does not ask again", async () => {
      const s = downloadStub([404, 200]);
      const client = await clientFor(s.fetchImpl);
      let clock = 0;
      const err = await client
        .downloadAttachment(URL_, {
          retryOnMissing: true,
          retryUntil: 900,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms + 2_000;
            await s.sleep(ms);
          },
        })
        .catch((e) => e);
      expect((err as ChatwootApiError).status).toBe(404);
      expect(s.count()).toBe(1);
    });

    test("past the caller's deadline the file is asked for once and not again", async () => {
      const s = downloadStub([404, 200]);
      const client = await clientFor(s.fetchImpl);
      const err = await client
        .downloadAttachment(URL_, {
          retryOnMissing: true,
          retryUntil: 100,
          now: () => 500,
          sleep: s.sleep,
        })
        .catch((e) => e);
      expect((err as ChatwootApiError).status).toBe(404);
      expect(s.count()).toBe(1);
      expect(s.slept).toEqual([]);
    });

    test("a request in flight is cut at the caller's deadline", async () => {
      const hanging = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        })) as unknown as typeof fetch;
      const client = await clientFor(hanging);
      const started = Date.now();
      const err = await client
        .downloadAttachment(URL_, {
          retryOnMissing: true,
          retryUntil: started + 60,
        })
        .catch((e) => e);
      expect(err).not.toBeInstanceOf(ChatwootApiError);
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });

  describe("isTransientAttachmentFailure", () => {
    const cases: Array<[string, unknown, boolean]> = [
      [
        "404 on the attachment",
        new ChatwootApiError(404, "GET attachment"),
        true,
      ],
      ["408", new ChatwootApiError(408, "GET attachment"), true],
      ["429", new ChatwootApiError(429, "GET attachment"), true],
      ["500", new ChatwootApiError(500, "GET attachment"), true],
      ["503", new ChatwootApiError(503, "GET attachment"), true],
      ["400 (bad url)", new ChatwootApiError(400, "GET attachment"), false],
      ["401", new ChatwootApiError(401, "GET attachment"), false],
      ["403", new ChatwootApiError(403, "GET attachment"), false],
      ["413 (too large)", new ChatwootApiError(413, "GET attachment"), false],
      [
        "404 on another endpoint",
        new ChatwootApiError(404, "GET /conversations/1"),
        false,
      ],
      ["a plain error", new Error("boom"), false],
    ];
    for (const [name, err, expected] of cases)
      test(name, () => {
        expect(isTransientAttachmentFailure(err)).toBe(expected);
      });
  });

  test("throws ChatwootApiError (without body) on a non-auth non-2xx", async () => {
    const { fetchImpl } = stub(422, { error: "message content here" });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const err = await client.sendMessage(42, "x").catch((e) => e);
    expect(err).toBeInstanceOf(ChatwootApiError);
    expect((err as ChatwootApiError).status).toBe(422);
    expect((err as ChatwootApiError).message).not.toContain(
      "message content here",
    );
  });

  // Chatwoot answers BOTH "the token is blank/wrong" and "this endpoint is not open to bots" with
  // 401 + a fixed string, so without the reason the two are one identical log line and two very
  // different operator actions.
  describe("auth failures name the reason", () => {
    const authError = async (status: number, payload: unknown) => {
      const { fetchImpl } = stub(status, payload);
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      return (await client
        .sendMessage(42, "x")
        .catch((e) => e)) as ChatwootApiError;
    };

    test("401 carries Chatwoot's error string", async () => {
      const err = await authError(401, { error: "Invalid Access Token" });
      expect(err.status).toBe(401);
      expect(err.message).toContain("Invalid Access Token");
    });

    test("403 carries it too", async () => {
      const err = await authError(403, {
        error: "API access is not enabled for this account",
      });
      expect(err.message).toContain("API access is not enabled");
    });

    test("a body that is not the expected shape is dropped, not guessed at", async () => {
      const err = await authError(401, { detail: { nested: "shape" } });
      expect(err.message).toBe(
        "Chatwoot API 401 for POST /conversations/42/messages",
      );
    });

    test("a body that is not JSON at all never reaches the message", async () => {
      // A proxy in front of Chatwoot can answer anything; whatever it is, it did not come from
      // Chatwoot's renderer, so nothing is known about what is inside it.
      const raw = "<html>token 4b3a9f customer Maria</html>";
      const client = await createChatwootClient(baseConfig, {
        fetchImpl: (async () =>
          ({
            ok: false,
            status: 401,
            text: async () => raw,
          }) as unknown as Response) as unknown as typeof fetch,
        assertSafe: passthroughSafe,
      });
      const err = (await client
        .sendMessage(42, "x")
        .catch((e) => e)) as ChatwootApiError;
      expect(err.message).not.toContain("Maria");
      expect(err.message).not.toContain("4b3a9f");
      expect(err.message).toContain("unrecognized reason");
    });

    // Parsing as JSON does not prove the answer came from Chatwoot: the base URL is tenant-configured
    // and whatever sits in front of it can answer `{"error": <anything>}`.
    test("a reason that is not one of Chatwoot's own is never repeated", async () => {
      const err = await authError(403, {
        error: "customer Maria Souza, cpf 123.456.789-00",
      });
      expect(err.message).not.toContain("Maria");
      expect(err.message).not.toContain("123.456");
      expect(err.message).toContain("unrecognized reason");
    });
  });

  // A client built without the token a call needs refuses locally: sending the empty string would
  // read Chatwoot's 401 back and report a local wiring mistake as a remote rejection.
  test("refuses to call with an empty token instead of sending it", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(
      { ...baseConfig, botToken: "" },
      { fetchImpl, assertSafe: passthroughSafe },
    );
    const err = await client.sendMessage(42, "x").catch((e) => e);
    expect(err).toBeInstanceOf(ChatwootMissingTokenError);
    expect(calls).toHaveLength(0);
  });

  // The multipart senders build their own fetch instead of going through request(), so the guard has
  // to be on both of them too, otherwise the empty token still goes out on the wire.
  test("the multipart senders refuse an empty token as well", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(
      { ...baseConfig, botToken: "" },
      { fetchImpl, assertSafe: passthroughSafe },
    );
    const audioErr = await client
      .sendAudioMessage(42, new ArrayBuffer(4), "a.ogg", "audio/ogg")
      .catch((e) => e);
    const fileErr = await client
      .sendFileAttachment(42, new ArrayBuffer(4), "a.pdf", "application/pdf")
      .catch((e) => e);
    expect(audioErr).toBeInstanceOf(ChatwootMissingTokenError);
    expect(fileErr).toBeInstanceOf(ChatwootMissingTokenError);
    expect(calls).toHaveLength(0);
  });

  // O NOME DO ARQUIVO TEM QUE SOBREVIVER À SERIALIZAÇÃO: o fork casa o metadado do anexo POR NOME
  // (`uploaded_filename(attachment)` no `message_builder`), e uma parte chamada `blob` perde o
  // `transcribed_text` e o `is_recorded_audio`. Sob o preload deste repo (`tests/dom-setup.ts`, com
  // o FormData do happy-dom), um `Blob` com o nome no terceiro argumento do `append` sai
  // `filename="blob"`; um `File` leva o nome nos dois ambientes. A asserção é sobre o corpo
  // SERIALIZADO porque `form.get()` devolve um File com o nome certo mesmo quando o fio o perde.
  test("o nome do arquivo viaja no corpo serializado, no áudio e no anexo comum", async () => {
    const bodies: BodyInit[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      if (init?.body) bodies.push(init.body);
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendAudioMessage(
      42,
      new ArrayBuffer(4),
      "reply.ogg",
      "audio/ogg",
      {
        transcribedText: "Confirmei para quinta às 14h",
      },
    );
    await client.sendFileAttachment(
      42,
      new ArrayBuffer(4),
      "orcamento.pdf",
      "application/pdf",
    );
    const wire = await Promise.all(
      bodies.map((b) =>
        new Request("https://chat.example.com/x", {
          method: "POST",
          body: b,
        }).text(),
      ),
    );
    expect(wire).toHaveLength(2);
    expect(wire[0]).toContain('filename="reply.ogg"');
    expect(wire[0]).not.toContain('filename="blob"');
    // NOTE: e a chave do metadado casa o nome que viajou, que é a outra metade do acordo com o fork.
    expect(wire[0]).toContain(
      "attachments_metadata[reply.ogg][transcribed_text]",
    );
    expect(wire[1]).toContain('filename="orcamento.pdf"');
    expect(wire[1]).not.toContain('filename="blob"');
  });

  // A voice note whose speech left a URL out carries the whole reply in its bag, as the JSON
  // string the builder parses on a multipart create; one with nothing left out carries no bag.
  test("the whole reply rides content_attributes only when the speech is not it", async () => {
    const bodies: BodyInit[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      if (init?.body) bodies.push(init.body);
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const whole = "Acompanhe em https://x.com.br/p/1 a qualquer momento";
    await client.sendAudioMessage(
      42,
      new ArrayBuffer(4),
      "r.ogg",
      "audio/ogg",
      {
        transcribedText: "Acompanhe em a qualquer momento",
        replyText: whole,
      },
    );
    await client.sendAudioMessage(
      42,
      new ArrayBuffer(4),
      "s.ogg",
      "audio/ogg",
      {
        transcribedText: "Confirmei para quinta",
      },
    );
    await client.sendAudioMessage(
      42,
      new ArrayBuffer(4),
      "t.ogg",
      "audio/ogg",
      { transcribedText: "Confirmei para quinta", sendId: "reply:k:1" },
    );
    const forms = bodies as FormData[];
    const bag = (i: number) =>
      JSON.parse(String(forms[i]?.get("content_attributes")));
    expect(bag(0).fazer_ai_reply_text).toBe(whole);
    expect(bag(1)).not.toHaveProperty("fazer_ai_reply_text");
    expect(bag(1).fazer_ai_send_id).toMatch(/^engine:/);
    // The voice note's name, so its refusal can tell the text after it is the same reply.
    expect(forms[2]?.get("content_attributes")).toBe(
      JSON.stringify({ fazer_ai_send_id: "reply:k:1" }),
    );
  });

  // A voice note of the operator's words says so in the same bag, with or without the whole reply.
  test("the operator's words are marked in content_attributes", async () => {
    const bodies: BodyInit[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      if (init?.body) bodies.push(init.body);
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendAudioMessage(
      42,
      new ArrayBuffer(4),
      "o.ogg",
      "audio/ogg",
      {
        transcribedText: "Olá",
        byOperator: true,
      },
    );
    const bag = JSON.parse(
      String((bodies[0] as FormData).get("content_attributes")),
    );
    expect(bag.fazer_ai_reply_by_operator).toBe(true);
    expect(bag).not.toHaveProperty("fazer_ai_reply_text");
  });

  // THE SHAPE THIS ENDPOINT ACTUALLY ANSWERS. The fork's view is `json.agent_bot do ... if
  // @agent_bot.present?`, and Jbuilder drops a key whose block wrote nothing, so an inbox with no bot
  // answers `{}` (measured on the fork, 4.18). A parser that read `res.id` would report "no bot" for
  // every attached bot, and a stub handing back a bare number cannot catch that, so the shapes are
  // driven through the real client here.
  describe("the inbox's attached agent bot", () => {
    const read = async (payload: unknown) => {
      const { fetchImpl, calls } = stub(200, payload);
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      const got = await client.inboxAgentBotId(9);
      return { got, calls };
    };
    test("an attached bot answers its id, off the nested object", async () => {
      const { got, calls } = await read({
        agent_bot: { id: 501, name: "Ops" },
      });
      expect(got).toBe(501);
      expect(calls[0]?.method).toBe("GET");
      expect(calls[0]?.url).toContain("/inboxes/9/agent_bot");
      expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
    });
    test("an empty agent_bot is a definite none", async () => {
      expect((await read({ agent_bot: {} })).got).toBeNull();
      expect((await read({ agent_bot: null })).got).toBeNull();
    });
    test("an object without the key is the real answer for an inbox with no bot", async () => {
      expect((await read({})).got).toBeNull();
    });
    // Not `null`: any other shape without the key is one we do not recognise, and a caller must not
    // read that as "there is no bot".
    test("any other shape without the key is unknown, not none", async () => {
      expect((await read({ something_else: 1 })).got).toBeUndefined();
      expect((await read({ error: "nope" })).got).toBeUndefined();
      expect((await read({ agent_bot: { id: "555" } })).got).toBeUndefined();
      expect((await read({ agent_bot: { name: "Menu" } })).got).toBeUndefined();
      expect((await read({ agent_bot: 7 })).got).toBeUndefined();
      expect((await read("<html>")).got).toBeUndefined();
      expect((await read([])).got).toBeUndefined();
    });
  });

  describe("getContactEmail", () => {
    test("reads the contact's email with the admin token; blank or missing is null", async () => {
      for (const [email, want] of [
        [" ana@example.com ", "ana@example.com"],
        ["", null],
        [null, null],
        [undefined, null],
      ] as const) {
        const { fetchImpl, calls } = stub(200, { payload: { email } });
        const client = await createChatwootClient(baseConfig, {
          fetchImpl,
          assertSafe: passthroughSafe,
        });
        expect(await client.getContactEmail(7)).toBe(want);
        expect(calls[0]?.method).toBe("GET");
        expect(calls[0]?.url).toBe(
          "https://chat.example.com/api/v1/accounts/5/contacts/7",
        );
        expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
      }
    });

    // The Calendar invite reads the address an update_contact of the same turn may still be writing.
    // On the contact's queue the read waits for the PUT, so it cannot answer with the old address.
    test("waits behind an update of the same contact that is still in flight", async () => {
      const order: string[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let stored = "old@example.com";
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        order.push(`${method} start`);
        if (method === "PUT") {
          await gate;
          stored = (JSON.parse(init?.body as string) as { email: string })
            .email;
        }
        order.push(`${method} end`);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ payload: { email: stored, id: 7, url } }),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });
      const put = client.updateContact(7, { email: "new@example.com" });
      const read = client.getContactEmail(7);
      await new Promise((r) => setTimeout(r, 20));
      expect(order).toEqual(["PUT start"]);
      release();
      await put;
      expect(await read).toBe("new@example.com");
      expect(order).toEqual(["PUT start", "PUT end", "GET start", "GET end"]);
    });
  });

  test("updateContact can clear an identifier with null", async () => {
    // The unique index is `(identifier, account_id)` with no partial predicate, so an empty string is
    // a value like any other and a second contact cleared that way would collide with the first.
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.updateContact(7, { identifier: null });
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.body).toEqual({ identifier: null });
  });

  // Chatwoot names whoever made the request on the activity line it writes, so the token this write
  // carries decides whether the timeline reads "Observadora added cancelamento" or the name of the
  // person whose token provisioned the instance.
  describe("conversation labels are written by the persona", () => {
    test("the write carries the bot token and the read stays on the admin one", async () => {
      const { fetchImpl, calls } = stub(200, { payload: ["cancelamento"] });
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });

      await client.getConversationLabels(42);
      await client.setConversationLabels(42, ["cancelamento"]);

      expect(calls[0]?.method).toBe("GET");
      expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
      expect(calls[1]?.method).toBe("POST");
      expect(calls[1]?.url).toBe(
        "https://chat.example.com/api/v1/accounts/5/conversations/42/labels",
      );
      expect(calls[1]?.headers[CHATWOOT_AUTH_HEADER]).toBe("BOT_TOK");
      expect(calls[1]?.body).toEqual({ labels: ["cancelamento"] });
    });

    test("asAdmin writes as the admin, for an operator-initiated clear", async () => {
      const { fetchImpl, calls } = stub(200, {});
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });

      await client.setConversationLabels(42, [], { asAdmin: true });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
    });

    // A 401 whose reason is the bot token being refused ON THIS ENDPOINT, which is what a Chatwoot
    // without `conversations/labels` in BOT_ACCESSIBLE_ENDPOINTS (before 2026-06-05) answers. The
    // label is the observer's whole product, so it is written anyway, by the admin: the attribution
    // is what is lost, never the label.
    function refusingBot(reason: string) {
      const calls: Captured[] = [];
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
          url,
          method: init?.method ?? "GET",
          headers,
          body: init?.body ? JSON.parse(init.body as string) : undefined,
        });
        const refused = headers[CHATWOOT_AUTH_HEADER] === "BOT_TOK";
        return {
          ok: !refused,
          status: refused ? 401 : 200,
          text: async () =>
            refused ? JSON.stringify({ error: reason }) : "{}",
        } as unknown as Response;
      }) as unknown as typeof fetch;
      return { fetchImpl, calls };
    }

    test("an instance that does not open the endpoint to bots falls back to the admin token", async () => {
      const { fetchImpl, calls } = refusingBot(
        "Access to this endpoint is not authorized for bots",
      );
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });

      await client.setConversationLabels(42, ["cancelamento"]);

      expect(calls).toHaveLength(2);
      expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("BOT_TOK");
      expect(calls[1]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
      expect(calls[1]?.body).toEqual({ labels: ["cancelamento"] });
    });

    // A BROKEN CREDENTIAL IS ALSO 401, and falling back on it would hide it behind a write that
    // succeeds under a person's name, with nothing left to notice it. Both of Chatwoot's credential
    // refusals are raised instead.
    test.each([
      ["Invalid Access Token"],
      ["Bot is not authorized to access this account"],
    ])(
      "a 401 that means the bot's token is no good is raised: %s",
      async (reason) => {
        const { fetchImpl, calls } = refusingBot(reason);
        const client = await createChatwootClient(baseConfig, {
          fetchImpl,
          assertSafe: passthroughSafe,
        });

        await expect(
          client.setConversationLabels(42, ["cancelamento"]),
        ).rejects.toBeInstanceOf(ChatwootApiError);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("BOT_TOK");
      },
    );

    // The warning names the instance, and the instance is the operator's configured base URL: a URL
    // carrying userinfo would keep it all the way into the log line.
    test("the fallback warning carries no credential from the base URL", async () => {
      const { fetchImpl } = refusingBot(
        "Access to this endpoint is not authorized for bots",
      );
      const client = await createChatwootClient(
        { ...baseConfig, baseUrl: "https://user:s3cr3t@chat.example.com" },
        { fetchImpl, assertSafe: passthroughSafe },
      );
      const warn = spyOn(logger, "warn");

      try {
        await client.setConversationLabels(42, ["cancelamento"]);

        expect(warn).toHaveBeenCalled();
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain("s3cr3t");
        expect(logged).not.toContain("user:");
        // NOTE: still says WHICH instance, which is what the field is for.
        expect(logged).toContain("chat.example.com");
      } finally {
        warn.mockRestore();
      }
    });

    // A 401 Chatwoot did not name (an intermediary, a body that does not parse) is not evidence that
    // the endpoint is closed to bots, so it is raised too.
    test("a 401 with no reason Chatwoot recognizes is raised", async () => {
      const { fetchImpl, calls } = refusingBot("something else entirely");
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });

      await expect(
        client.setConversationLabels(42, ["cancelamento"]),
      ).rejects.toBeInstanceOf(ChatwootApiError);
      expect(calls).toHaveLength(1);
    });

    test("a client built outside a persona has no bot token and still writes", async () => {
      const { fetchImpl, calls } = stub(200, {});
      const client = await createChatwootClient(
        { ...baseConfig, botToken: "" },
        { fetchImpl, assertSafe: passthroughSafe },
      );

      await client.setConversationLabels(42, ["cancelamento"]);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
    });

    // Only the two refusals above fall back: anything else is a real failure and must not be turned
    // into a write by somebody else.
    test("any other failure is raised, not written as the admin", async () => {
      const { fetchImpl, calls } = stub(500, {});
      const client = await createChatwootClient(baseConfig, {
        fetchImpl,
        assertSafe: passthroughSafe,
      });

      await expect(
        client.setConversationLabels(42, ["cancelamento"]),
      ).rejects.toBeInstanceOf(ChatwootApiError);
      expect(calls).toHaveLength(1);
    });
  });

  test("findContactIdByIdentifier filters on the whole identifier, not a substring search", async () => {
    const { fetchImpl, calls } = stub(200, { payload: [{ id: 42 }] });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await client.findContactIdByIdentifier("fazer-ai-client:1")).toBe(
      42,
    );
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(
      "https://chat.example.com/api/v1/accounts/5/contacts/filter",
    );
    expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
    expect(calls[0]?.body).toEqual({
      payload: [
        {
          attribute_key: "identifier",
          filter_operator: "equal_to",
          values: ["fazer-ai-client:1"],
          query_operator: null,
        },
      ],
    });
  });

  test("findContactIdByIdentifier answers null when no contact has it", async () => {
    const { fetchImpl } = stub(200, { payload: [] });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await client.findContactIdByIdentifier("x")).toBeNull();
  });

  test("createContact sends only the fields it has and reads the fork's nested contact", async () => {
    const { fetchImpl, calls } = stub(200, {
      payload: { contact: { id: 77 }, contact_inbox: {} },
    });
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(
      await client.createContact({
        name: "Ana",
        email: "ana@exemplo.com",
        phone_number: null,
        identifier: "fazer-ai-client:1",
      }),
    ).toBe(77);
    expect(calls[0]?.body).toEqual({
      name: "Ana",
      email: "ana@exemplo.com",
      identifier: "fazer-ai-client:1",
    });
    expect(calls[0]?.headers[CHATWOOT_AUTH_HEADER]).toBe("ADMIN_TOK");
  });

  test("sendMessageAsAdmin carries fixed email recipients only when asked", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.sendMessageAsAdmin(9, "oi", {
      private: false,
      toEmails: ["a@b.co", "c@d.co"],
    });
    await client.sendMessageAsAdmin(9, "nota", { private: true });
    expect(calls.map((c) => c.body)).toEqual([
      {
        content: "oi",
        private: false,
        message_type: "outgoing",
        to_emails: "a@b.co,c@d.co",
        content_attributes: { fazer_ai_platform_sent: true },
      },
      {
        content: "nota",
        private: true,
        message_type: "outgoing",
        content_attributes: { fazer_ai_platform_sent: true },
      },
    ]);
  });

  test("Agent Bot writes send bot_config only when given, and a rename leaves it out", async () => {
    const { fetchImpl, calls } = stub(200, {});
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    await client.createAgentBot({
      name: "Vendas",
      outgoingUrl: "https://agents/hook",
      botConfig: { console_url: "https://console.example.com" },
    });
    await client.createAgentBot({ name: "Vendas", outgoingUrl: "https://a/h" });
    await client.updateAgentBot(9, {
      botConfig: { a: 1, console_url: "https://console.example.com" },
    });
    await client.updateAgentBot(9, { name: "Suporte" });
    expect(calls.map((c) => c.body)).toEqual([
      {
        name: "Vendas",
        description: "fazer.ai agents",
        outgoing_url: "https://agents/hook",
        bot_config: { console_url: "https://console.example.com" },
      },
      {
        name: "Vendas",
        description: "fazer.ai agents",
        outgoing_url: "https://a/h",
      },
      { bot_config: { a: 1, console_url: "https://console.example.com" } },
      { name: "Suporte" },
    ]);
  });

  test("listAgentBots states bot_config only when Chatwoot answered an object there", async () => {
    const { fetchImpl } = stub(200, [
      { id: 1, name: "A", outgoing_url: "https://a", bot_config: { x: 1 } },
      { id: 2, name: "B", bot_config: null },
      { id: 3, name: "C", bot_config: [] },
      { id: 4, name: "D" },
    ]);
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    expect(await client.listAgentBots()).toEqual([
      { id: 1, name: "A", outgoingUrl: "https://a", botConfig: { x: 1 } },
      { id: 2, name: "B" },
      { id: 3, name: "C" },
      { id: 4, name: "D" },
    ]);
  });
});

describe("parseLiveConversation states the assignee only when the payload does", () => {
  // The REST show renders `meta` on every conversation and leaves `assignee_type` out of it when
  // nobody holds the conversation, so a `meta` without the key is the unassigned shape.
  test("a meta without an assignee says nobody; a payload without meta says nothing", async () => {
    const { parseLiveConversation } = await import(
      "@/modules/chatwoot/normalize"
    );
    const stated = parseLiveConversation({
      id: 1,
      status: "pending",
      meta: { assignee_type: null, assignee: null },
    });
    const unassigned = parseLiveConversation({
      id: 1,
      status: "pending",
      meta: { channel: "Channel::Api" },
    });
    const omittedMeta = parseLiveConversation({ id: 1, status: "pending" });
    expect(stated?.assigneeStated).toBe(true);
    expect([unassigned?.assigneeStated, unassigned?.assigneeType]).toEqual([
      true,
      null,
    ]);
    expect(omittedMeta?.assigneeStated).toBe(false);
  });
});

// The flag the split path reads to resend a reply: whether the origin asked for the request again.
describe("ChatwootApiError carries whether the response asked for a retry", () => {
  test.each([
    ["with Retry-After", { "retry-after": "5" }, true],
    ["without it", {}, false],
  ])("a 503 %s", async (_label, headers, expected) => {
    const fetchImpl = (async () =>
      ({
        ok: false,
        status: 503,
        headers: new Headers(headers),
        text: async () => "{}",
      }) as unknown as Response) as unknown as typeof fetch;
    const client = await createChatwootClient(baseConfig, {
      fetchImpl,
      assertSafe: passthroughSafe,
    });
    const err = await client.sendMessage(1, "oi").catch((e) => e);
    expect(err).toBeInstanceOf(ChatwootApiError);
    expect((err as ChatwootApiError).status).toBe(503);
    expect((err as ChatwootApiError).retryAfter).toBe(expected);
  });
});

describe("one queue per target across a base URL move", () => {
  test("clients loaded before and after a move merge into the same contact, not over each other", async () => {
    // One Chatwoot behind two addresses: the contact's attributes live in one place.
    let stored: Record<string, unknown> = {};
    let gets = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        gets += 1;
        const snapshot = { ...stored };
        // The first read is slow: an unserialized second write would read the same empty hash.
        if (gets === 1) await new Promise((r) => setTimeout(r, 30));
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ payload: { custom_attributes: snapshot } }),
        } as unknown as Response;
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        custom_attributes?: Record<string, unknown>;
      };
      stored = body.custom_attributes ?? {};
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const deps = { fetchImpl, assertSafe: passthroughSafe };
    const before = await createChatwootClient(
      {
        ...baseConfig,
        baseUrl: "http://10.0.0.5:3000",
        identity: "chatwoot-deployment:9",
      },
      deps,
    );
    const after = await createChatwootClient(
      {
        ...baseConfig,
        baseUrl: "https://chat.example.com",
        identity: "chatwoot-deployment:9",
      },
      deps,
    );
    await Promise.all([
      before.setContactCustomAttributes(77, { a: 1 }),
      after.setContactCustomAttributes(77, { b: 2 }),
    ]);
    expect(JSON.stringify(stored)).toBe(JSON.stringify({ a: 1, b: 2 }));
  });
});
