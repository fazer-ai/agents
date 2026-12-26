import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { resolveGraphThreadId } from "@/graph/checkpointer";
import { isTurnRunning } from "@/graph/inflight";
import { runAgentNudge } from "@/graph/nudge";
import { runAgentTurn } from "@/graph/runtime";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { flowLogRows } from "../utils/flowlog";
import { outboundUrl } from "../utils/outbound";

// The per-conversation turn limit, end to end through the real turn: a conversation whose agent
// already answered `limit` times in the last hour is handed to a person instead of answered, with a
// private note and an `error` line, and the count starts again after that hand-over. The Chatwoot
// double records what the turn asked of it, so "not answered" is read where the customer would see
// it: no `sendMessage`.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
let instanceId = 0n;
let limitedAgentId = 0n;
let messageId = 9000;

const LIMIT = 3;
const LIMITED_INBOX = 7;
const UNLIMITED_INBOX = 8;
const REPLY = "Claro, já verifico.";

class StubModel {
  constructor(private readonly text: string) {}
  async invoke(_messages: BaseMessage[]): Promise<AIMessage> {
    return new AIMessage(this.text);
  }
  bindTools(_tools: unknown) {
    return { invoke: (m: BaseMessage[]) => this.invoke(m) };
  }
}

interface Calls {
  sent: string[];
  notes: string[];
  status: string[];
  // Every method the turn called, in order, when the test asks for it.
  methods?: string[];
}

// Every method the turn may call answers like Chatwoot would, and the three that matter here are
// recorded. A create returns an id, as the real one does, so the turn's own send ledger fills.
function chatwootDouble(
  calls: Calls,
  onToggle?: () => Promise<void>,
  failToggle = false,
): () => Promise<ChatwootClient> {
  let nextId = 1;
  const client = new Proxy(
    {},
    {
      get(_t, prop) {
        // NOTE: Not a method: a muted transport sends no ack, and a function here would read as true.
        if (prop === "then" || prop === "muted") return undefined;
        return async (...args: unknown[]) => {
          calls.methods?.push(String(prop));
          if (prop === "sendMessage") calls.sent.push(String(args[1]));
          if (prop === "sendPrivateNote") calls.notes.push(String(args[1]));
          if (prop === "toggleStatus") {
            calls.status.push(String(args[1]));
            await onToggle?.();
          }
          if (prop === "toggleStatus" && failToggle)
            throw new Error("chatwoot unavailable");
          // NOTE: Reads (labels, attributes) answer an empty list; creates answer an id.
          return String(prop).startsWith("send") ? { id: nextId++ } : [];
        };
      },
    },
  ) as unknown as ChatwootClient;
  return async () => client;
}

const incoming = (
  conversationId: number,
  inboxId: number,
  contactInboxId: number | null = null,
): NormalizedChatwootEvent => ({
  event: "message_created",
  conversationId,
  inboxId,
  status: "pending",
  assigneeType: null,
  assigneeId: null,
  assigneeName: null,
  contactInboxId,
  message: {
    id: ++messageId,
    content: "oi, tudo bem?",
    messageType: "incoming",
    private: false,
  },
});

async function seedConversation(
  convId: number,
  contactInboxId: number | null = null,
): Promise<bigint> {
  const row = await suDb.conversation.create({
    data: {
      tenantId,
      contactInboxId,
      chatwootInstanceId: instanceId,
      chatwootConversationId: convId,
      status: "pending",
      threadId: `${tenantId}:${instanceId}:${convId}`,
      lastEventAt: new Date(),
    },
    select: { id: true },
  });
  return row.id;
}

async function seedDeliveries(convDbId: bigint, at: Date[]): Promise<void> {
  for (const deliveredAt of at) {
    await suDb.agentTurnDelivery.create({
      data: { tenantId, conversationId: convDbId, deliveredAt },
    });
  }
}

const deliveries = (convDbId: bigint) =>
  suDb.agentTurnDelivery.count({ where: { conversationId: convDbId } });

async function turn(
  convId: number,
  calls: Calls,
  opts: {
    inbox?: number;
    reply?: string;
    base?: PrismaClient;
    contactInboxId?: number;
    onToggle?: () => Promise<void>;
    failToggle?: boolean;
  } = {},
) {
  return runAgentTurn({
    tenantId,
    instanceId,
    agentBotId: 9,
    event: incoming(
      convId,
      opts.inbox ?? LIMITED_INBOX,
      opts.contactInboxId ?? null,
    ),
    base: opts.base ?? appDb,
    deps: {
      makeModel: () =>
        new StubModel(opts.reply ?? REPLY) as unknown as BaseChatModel,
      makeClient: chatwootDouble(calls, opts.onToggle, opts.failToggle),
      checkpointer: new MemorySaver(),
    },
  });
}

const newCalls = (): Calls => ({ sent: [], notes: [], status: [] });
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe.skipIf(!dbUp)("the per-conversation turn limit", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "TL", slug: `tl-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 9,
      baseUrl: "https://chat.example.com",
      adminToken: encryptJson("ADMIN"),
    });
    instanceId = inst.id;
    const llmKey = await suDb.vaultEntry.create({
      data: { tenantId, name: "llm-key", secret: encryptJson("sk-test") },
      select: { id: true },
    });
    const agent = async (name: string, limits: { maxTurnsPerHour: number }) =>
      suDb.agent.create({
        data: {
          tenantId,
          name,
          systemPrompt: "Você é uma secretária prestativa.",
          modelConfig: {
            provider: "openai",
            model: "gpt-5.4-mini",
            credentialRef: `vault:${llmKey.id}`,
          },
          settings: { split: { enabled: false }, limits },
        },
      });
    const limited = await agent("Limitado", { maxTurnsPerHour: LIMIT });
    const unlimited = await agent("Sem limite", { maxTurnsPerHour: 0 });
    limitedAgentId = limited.id;
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        agentId: limited.id,
        chatwootAgentBotId: 9,
        accessToken: encryptJson("BOT"),
        webhookSecret: encryptJson("S"),
        webhookRouteTokenHash: `tl-route-${process.pid}`,
        name: "Limitado",
      },
    });
    for (const [chatwootInboxId, a] of [
      [LIMITED_INBOX, limited],
      [UNLIMITED_INBOX, unlimited],
    ] as const) {
      await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId,
          name: `Inbox ${chatwootInboxId}`,
          agentId: a.id,
        },
      });
    }
  });

  afterAll(async () => {
    if (tenantId) {
      for (const table of [
        "execution_logs",
        "llm_usage",
        "agent_turn_deliveries",
        "message_reply_claims",
        "agent_threads",
        "conversations",
        "contacts",
        "inboxes",
        "chatwoot_agent_bots",
        "agents",
        "vault_entries",
        "chatwoot_instances",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        );
      }
      await suDb.$executeRawUnsafe(
        `DELETE FROM tenants WHERE id = ${tenantId}`,
      );
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("the limit-th turn is answered, the next one goes to a person with a note and an error line", async () => {
    const convId = 8201;
    const convDbId = await seedConversation(convId);

    for (let i = 1; i <= LIMIT; i++) {
      const calls = newCalls();
      expect(await turn(convId, calls)).toBe("posted");
      expect(calls.sent).toEqual([REPLY]);
      expect(calls.status).toEqual([]);
      expect(await deliveries(convDbId)).toBe(i);
    }

    await suDb.conversation.update({
      where: { id: convDbId },
      data: { chatwootOwnershipChangedAt: 1_700_000_000.5 },
    });
    const calls = newCalls();
    expect(await turn(convId, calls)).toBe("blocked");
    // NOTE: Nothing reached the customer: the turn over the limit is never answered.
    expect(calls.sent).toEqual([]);
    expect(calls.status).toEqual(["open"]);
    expect(calls.notes).toHaveLength(1);
    const note = calls.notes[0] as string;
    expect(note).toContain(`respondeu ${LIMIT} vezes`);
    expect(note).toContain(`limite: ${LIMIT}`);
    expect(note).toContain("é seguro devolvê-la ao agente");
    expect(note).toContain(
      `/agents/${limitedAgentId}/behavior?focus=limits&switchTenant=${tenantId}`,
    );
    expect(await deliveries(convDbId)).toBe(LIMIT);
    const row = await suDb.conversation.findUnique({
      where: { id: convDbId },
      select: { turnLimitTrippedAt: true, turnLimitTripMark: true },
    });
    expect(row?.turnLimitTrippedAt).not.toBeNull();
    // The version the transfer handed over from, read before it: a hand-back is the mark moving past it.
    expect(row?.turnLimitTripMark).toBe(1_700_000_000.5);

    const lines = await flowLogRows(suDb, {
      orderBy: { id: "asc" },
      where: { tenantId, stage: "turn_limit", conversationId: convDbId },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("error");
    expect(lines[0]?.detail).toMatchObject({
      outcome: "handed_off",
      limit: LIMIT,
      count: LIMIT,
    });
    expect(lines[0]?.errorMessage).toContain(`limit ${LIMIT}`);
  });

  // A base that records, at each delivery insert, whether the thread is still held: the in-process
  // mark a queued turn on this process waits on, and the durable lease one on another replica reads.
  // A row written after the release is a row a queued turn's gate can miss.
  function heldAtInsert(convId: number, contactInboxId: number) {
    const gid = resolveGraphThreadId(
      tenantId,
      instanceId,
      convId,
      contactInboxId,
    );
    const seen: boolean[] = [];
    const held = async () => {
      const lease = await suDb.$queryRaw<{ live: boolean }[]>`
        SELECT turn_held_until > now() AS live FROM agent_threads
         WHERE tenant_id = ${tenantId} AND chatwoot_instance_id = ${instanceId}
           AND contact_inbox_id = ${contactInboxId}`;
      return isTurnRunning(gid) && lease[0]?.live === true;
    };
    const base = appDb.$extends({
      query: {
        // NOTE: The writes that make a turn count: a delivery inserted, or the proactive limit's
        // reservation confirmed. The reservation itself is pending, which the turn limit skips.
        agentTurnDelivery: {
          async create({ args, query }) {
            if (args.data.pending !== true) seen.push(await held());
            return query(args);
          },
          async updateMany({ args, query }) {
            if (args.data.pending === false) seen.push(await held());
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
    return { base, seen };
  }

  // The turn that answers writes its delivery before it lets go of the thread, so the next message,
  // queued on that hold, is gated on a count that already includes it.
  test("a reply's delivery is written while the thread is still held", async () => {
    const convId = 8207;
    // A contact-inbox thread, the one whose turns take the durable claim and wait on it.
    await seedConversation(convId, 7207);
    const { base, seen } = heldAtInsert(convId, 7207);

    expect(await turn(convId, newCalls(), { base, contactInboxId: 7207 })).toBe(
      "posted",
    );
    expect(seen).toEqual([true]);
  });

  // The same for a follow-up whose only send was a tool's ack: it records that send before its graph
  // lets go of the thread, though its outcome is decided only after.
  test("a follow-up's tool send is written while the thread is still held", async () => {
    const convId = 8209;
    const convDbId = await seedConversation(convId, 7209);
    // A nudge finds its agent through the conversation's inbox; a reply finds it in the event.
    const inbox = await suDb.inbox.findFirstOrThrow({
      where: { tenantId, chatwootInboxId: LIMITED_INBOX },
      select: { id: true },
    });
    await suDb.conversation.update({
      where: { id: convDbId },
      data: { inboxId: inbox.id },
    });
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "consulta_lenta",
        label: "Consulta lenta",
        method: "GET",
        urlTemplate: outboundUrl("/v1/slow"),
        allowedHosts: [new URL(outboundUrl()).hostname],
        ackEnabled: true,
        ackMessage: "Só um momento!",
      },
    });
    const selection = await suDb.agentToolSelection.create({
      data: {
        tenantId,
        agentId: limitedAgentId,
        source: "HTTP",
        toolDefinitionId: tool.id,
        enabledTools: [],
        knowledgeBaseIds: [],
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch;
    const { base, seen } = heldAtInsert(convId, 7209);
    let n = 0;
    const ackThenSilence = {
      invoke: async () => new AIMessage(""),
      bindTools: () => ({
        invoke: async () => {
          n++;
          if (n === 1)
            return new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "consulta_lenta",
                  args: { __wait_message: "Só um momento!" },
                  id: "call_slow",
                },
              ],
            });
          if (n === 2)
            return new AIMessage({
              content: "",
              tool_calls: [
                {
                  name: "skip_reply",
                  args: { reason: "acknowledged" },
                  id: "call_skip",
                },
              ],
            });
          return new AIMessage("");
        },
      }),
    };
    try {
      const nudgeCalls = newCalls();
      await runAgentNudge({
        ifNotOurs: "note",
        tenantId,
        threadId: `${tenantId}:${instanceId}:${convId}`,
        nudge: { source: "followup", kind: "inactivity", step: 1 },
        base,
        deps: {
          makeModel: () => ackThenSilence as never,
          makeClient: chatwootDouble(nudgeCalls),
          checkpointer: new MemorySaver(),
          persistUsage: async () => {},
        },
      });
      expect(nudgeCalls.sent).toEqual(["Só um momento!"]);
      expect(seen).toEqual([true]);
    } finally {
      globalThis.fetch = realFetch;
      await suDb.agentToolSelection.delete({ where: { id: selection.id } });
      await suDb.toolDefinition.delete({ where: { id: tool.id } });
    }
  });

  // A hand-over that did not reach Chatwoot leaves the customer with neither a reply nor a person, so
  // the turn fails and the message stays owed instead of being settled as answered.
  test("a hand-over that fails keeps the message owed", async () => {
    const convId = 8210;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(30),
      minutesAgo(20),
      minutesAgo(10),
    ]);

    const calls = newCalls();
    await expect(turn(convId, calls, { failToggle: true })).rejects.toThrow(
      "turn-limit hand-over did not reach Chatwoot",
    );
    expect(calls.sent).toEqual([]);
    const row = await suDb.conversation.findUnique({
      where: { id: convDbId },
      select: { turnLimitTrippedAt: true },
    });
    expect(row?.turnLimitTrippedAt).toBeNull();
  });

  // A person who took the conversation while the turn prepared gets it with the message unread, so
  // the receiver folds it into memory rather than settling it as handled.
  test("a takeover seen at the gate leaves the message unread", async () => {
    const convId = 8211;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(30),
      minutesAgo(20),
      minutesAgo(10),
    ]);
    await suDb.conversation.update({
      where: { id: convDbId },
      data: { status: "open" },
    });

    const calls = newCalls();
    expect(await turn(convId, calls)).toBe("taken-over-unread");
    expect(calls.sent).toEqual([]);
    expect(calls.status).toEqual([]);
    expect(calls.notes).toEqual([]);
  });

  // A /reset that lands while the conversation is being handed over gives it back to the agent, so
  // the note announcing the hand-over would be false and is not posted.
  test("a /reset during the hand-over leaves no note", async () => {
    const convId = 8208;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(30),
      minutesAgo(20),
      minutesAgo(10),
    ]);

    const calls = newCalls();
    const outcome = await turn(convId, calls, {
      onToggle: async () => {
        await suDb.conversation.update({
          where: { id: convDbId },
          data: { resetAtMessageId: messageId + 1 },
        });
      },
    });
    expect(outcome).toBe("stale");
    expect(calls.sent).toEqual([]);
    expect(calls.status).toEqual(["open"]);
    expect(calls.notes).toEqual([]);
  });

  test("a delivery older than an hour has left the window", async () => {
    const convId = 8202;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(61),
      minutesAgo(30),
      minutesAgo(5),
    ]);

    const calls = newCalls();
    expect(await turn(convId, calls)).toBe("posted");
    expect(calls.sent).toEqual([REPLY]);
  });

  test("deliveries inside the hour reach the limit", async () => {
    const convId = 8203;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(59),
      minutesAgo(30),
      minutesAgo(5),
    ]);

    const calls = newCalls();
    expect(await turn(convId, calls)).toBe("blocked");
    expect(calls.sent).toEqual([]);
  });

  // A turn the limit refuses hands the conversation over without reading the message, so it sends no
  // read receipt; the same agent under the limit does.
  test("a turn the limit refuses sends no read receipt", async () => {
    const over = await seedConversation(8292);
    await seedDeliveries(over, [
      minutesAgo(30),
      minutesAgo(20),
      minutesAgo(10),
    ]);
    const refused = { ...newCalls(), methods: [] as string[] };
    expect(await turn(8292, refused)).toBe("blocked");
    expect(refused.methods).not.toContain("markRead");

    await seedConversation(8293);
    const answered = { ...newCalls(), methods: [] as string[] };
    expect(await turn(8293, answered)).toBe("posted");
    expect(answered.methods).toContain("markRead");
  });

  // The other-inbox block reads Chatwoot and can arm billed summaries; a turn the limit refuses never
  // uses it, so it is not built.
  test("a turn the limit refuses does not read the contact's other inboxes", async () => {
    const agent = await suDb.agent.findUniqueOrThrow({
      where: { id: limitedAgentId },
      select: { settings: true },
    });
    const contact = await suDb.contact.create({
      data: {
        tenantId,
        chatwootInstanceId: instanceId,
        chatwootContactId: 555,
      },
    });
    await suDb.agent.update({
      where: { id: limitedAgentId },
      data: {
        settings: {
          ...(agent.settings as object),
          otherInboxes: {
            enabled: true,
            inboxes: [{ instanceId: Number(instanceId), inboxId: 99 }],
          },
        },
      },
    });
    try {
      const over = await seedConversation(8290);
      await suDb.conversation.update({
        where: { id: over },
        data: { contactId: contact.id },
      });
      await seedDeliveries(over, [
        minutesAgo(30),
        minutesAgo(20),
        minutesAgo(10),
      ]);
      const refused = { ...newCalls(), methods: [] as string[] };
      expect(await turn(8290, refused)).toBe("blocked");
      expect(refused.methods).not.toContain(
        "listContactConversationsByActivity",
      );

      // The same agent and contact under the limit does read them: the assertion above is the gate's.
      const under = await seedConversation(8291);
      await suDb.conversation.update({
        where: { id: under },
        data: { contactId: contact.id },
      });
      const answered = { ...newCalls(), methods: [] as string[] };
      expect(await turn(8291, answered)).toBe("posted");
      expect(answered.methods).toContain("listContactConversationsByActivity");
    } finally {
      await suDb.agent.update({
        where: { id: limitedAgentId },
        data: { settings: agent.settings as object },
      });
    }
  });

  test("a conversation handed back after a trip counts from zero", async () => {
    const convId = 8204;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, [
      minutesAgo(20),
      minutesAgo(15),
      minutesAgo(10),
    ]);
    await suDb.conversation.update({
      where: { id: convDbId },
      data: { turnLimitTrippedAt: minutesAgo(8) },
    });

    const calls = newCalls();
    expect(await turn(convId, calls)).toBe("posted");
    expect(calls.sent).toEqual([REPLY]);
  });

  // The trip stamp alone restarts nothing: the hand-over's own status webhook can still be on its
  // way, and a turn queued behind the trip would read a bot-owned mirror and an empty window. The
  // question is asked in source versions: the mark the trip handed over from, and the mark now.
  async function tripped(
    convId: number,
    deliveredMinutesAgo: number[],
    marks: { from: number; now: number },
  ) {
    const convDbId = await seedConversation(convId);
    await seedDeliveries(convDbId, deliveredMinutesAgo.map(minutesAgo));
    await suDb.conversation.update({
      where: { id: convDbId },
      data: {
        turnLimitTrippedAt: minutesAgo(1),
        turnLimitTripMark: marks.from,
        chatwootOwnershipChangedAt: marks.now,
      },
    });
    return convDbId;
  }

  test("before the hand-over reaches the mirror, a queued turn stands down quietly", async () => {
    await tripped(8212, [20, 15, 10], {
      from: 1_700_000_000.5,
      now: 1_700_000_000.5,
    });
    const calls = newCalls();
    expect(await turn(8212, calls)).toBe("taken-over-unread");
    expect(calls.sent).toEqual([]);
    expect(calls.status).toEqual([]);
    expect(calls.notes).toEqual([]);
  });

  // Under the limit too: a delivery that ages out while the webhook lags does not hand the
  // conversation back to the bot.
  test("a hand-over still in flight holds even when the count fell under the limit", async () => {
    await tripped(8214, [10], { from: 1_700_000_000.5, now: 1_700_000_000.5 });
    const calls = newCalls();
    expect(await turn(8214, calls)).toBe("taken-over-unread");
    expect(calls.sent).toEqual([]);
  });

  test("a hand-back the mirror saw after the trip restarts the count", async () => {
    await tripped(8213, [20, 15, 10], {
      from: 1_700_000_000.5,
      now: 1_700_000_300.25,
    });
    const calls = newCalls();
    expect(await turn(8213, calls)).toBe("posted");
    expect(calls.sent).toEqual([REPLY]);
  });

  // A hand-back that landed while the transfer was still assigning, so before the trip was stamped
  // here, or on a Chatwoot whose clock is behind ours: the version moved, and that is the answer.
  test("a hand-back whose source time precedes the local trip stamp still counts", async () => {
    const tripLocalSeconds = Date.now() / 1000 - 60;
    await tripped(8215, [20, 15, 10], {
      from: tripLocalSeconds - 600,
      now: tripLocalSeconds - 300,
    });
    const calls = newCalls();
    expect(await turn(8215, calls)).toBe("posted");
  });

  test("a stored 0 is no limit", async () => {
    const convId = 8205;
    const convDbId = await seedConversation(convId);
    await seedDeliveries(
      convDbId,
      Array.from({ length: 10 }, (_, i) => minutesAgo(i + 1)),
    );

    const calls = newCalls();
    expect(await turn(convId, calls, { inbox: UNLIMITED_INBOX })).toBe(
      "posted",
    );
    expect(calls.notes).toEqual([]);
    expect(await deliveries(convDbId)).toBe(11);
  });

  test("a turn that put nothing in front of the customer is not counted", async () => {
    const convId = 8206;
    const convDbId = await seedConversation(convId);

    const calls = newCalls();
    await turn(convId, calls, { reply: "" });
    expect(calls.sent).toEqual([]);
    expect(await deliveries(convDbId)).toBe(0);
  });
});
