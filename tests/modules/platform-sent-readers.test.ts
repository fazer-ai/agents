import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { MemorySaver } from "@langchain/langgraph";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { RuntimeDeps } from "@/graph/runtime";
import { normalizeChatwootEvent } from "@/modules/chatwoot/normalize";
import { reconcileFromChatwoot } from "@/modules/chatwoot/reconcile-sweep";
import { recoverStrandedDelivery } from "@/modules/chatwoot/recover-delivery";
import { processChatwootDelivery } from "@/modules/chatwoot/webhook";
import { reengageConversation } from "@/modules/conversations/reengage";
import { returnConversationToAgent } from "@/modules/conversations/service";
import {
  announceDeadDebounceFlush,
  flushDebounceJob,
} from "@/modules/debounce/handler";
import {
  claimDueDebounceJobs,
  MAX_ATTEMPTS,
} from "@/modules/scheduler/service";
import {
  getDeadLetterHandler,
  getJobHandler,
  registerDeadLetterHandler,
  registerJobHandler,
  runClaimed,
  unregisterDeadLetterHandler,
  unregisterJobHandler,
} from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  dropReengageWorld,
  type ReengageWorld,
  reengageCtx,
  seedReengageWorld,
} from "../utils/reengage";

// The customer asks, an automatic message goes out, and the question is still owed: by the button that
// answers the unanswered tail, and by the sweep that finds a message whose delivery was lost. Chatwoot
// is the only double: it keeps the messages and the status, and every read and write is an HTTP call.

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

const BASE_URL = "https://203.0.113.41:9";
const INBOX = 7;
const BOT = 9;
const ANSWER = "Chega hoje até as 18h.";
const QUESTION = "que horas chega?";
const now = () => Math.floor(Date.now() / 1000);

interface Row {
  id: number;
  content: string;
  message_type: number;
  private: boolean;
  created_at: number;
  inbox_id: number;
  sender: Record<string, unknown> | null;
  content_attributes: Record<string, unknown>;
}
interface Live {
  status: string;
  version: number;
  messages: Row[];
}
const live = new Map<number, Live>();
let nextId = 50_000;
let nextConv = 100;
let version = now();

const liveOf = (conv: number): Live => {
  const found = live.get(conv);
  if (found) return found;
  const made = { status: "pending", version: ++version, messages: [] };
  live.set(conv, made);
  return made;
};

const say = (
  conv: number,
  type: 0 | 1,
  content: string,
  over: Partial<Row> = {},
): Row => {
  const row: Row = {
    id: ++nextId,
    content,
    message_type: type,
    private: false,
    created_at: now(),
    inbox_id: INBOX,
    sender: null,
    content_attributes: {},
    ...over,
  };
  liveOf(conv).messages.push(row);
  return row;
};

const customer = { id: 77, name: "Cliente", type: "contact" };
const bot = { id: BOT, name: "Atendente", type: "agent_bot" };
// What can follow the question: an outside system posting on a user's token under the platform's mark,
// a person in Chatwoot's composer, and a person on the phone paired to the inbox's number.
const AFTER = {
  notice: {
    sender: { id: 5, name: "Sistema", type: "user" },
    content_attributes: { fazer_ai_platform_sent: true },
  },
  person: { sender: { id: 5, name: "Ana", type: "user" } },
  phone: {
    sender: null,
    content_attributes: { external_sender_name: "WhatsApp" },
  },
};

const serialized = (conv: number) => {
  const c = liveOf(conv);
  return {
    id: conv,
    inbox_id: INBOX,
    status: c.status,
    channel: "Channel::Whatsapp",
    contact_inbox: { id: 90_000 + conv },
    meta: {
      assignee_type: "AgentBot",
      assignee: { id: BOT, name: "Atendente" },
      sender: { id: 77, name: "Cliente" },
    },
    last_activity_at: c.messages.at(-1)?.created_at ?? now(),
    timestamp: c.messages.at(-1)?.created_at ?? now(),
    updated_at: c.version + 0.5,
  };
};

const realFetch = globalThis.fetch;
const chatwoot = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input.toString());
  const method = init?.method ?? "GET";
  const body =
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const path = url.pathname;
  const messages = path.match(/\/conversations\/(\d+)\/messages$/);
  if (messages) {
    const c = liveOf(Number(messages[1]));
    if (method === "POST")
      return Response.json(
        say(Number(messages[1]), 1, String(body.content ?? ""), {
          private: body.private === true,
          sender: bot,
          content_attributes: body.content_attributes ?? {},
        }),
      );
    const after = Number(url.searchParams.get("after") ?? 0);
    const before = Number(url.searchParams.get("before") ?? Infinity);
    return Response.json({
      payload: c.messages.filter((m) => m.id > after && m.id < before),
    });
  }
  const toggle = path.match(/\/conversations\/(\d+)\/toggle_status$/);
  if (toggle) {
    const c = liveOf(Number(toggle[1]));
    c.status = String(body.status);
    c.version = ++version;
    return Response.json({
      payload: { success: true, current_status: c.status },
    });
  }
  if (/\/conversations\/pins$/.test(path)) return Response.json([]);
  if (/\/inboxes\/\d+\/agent_bot$/.test(path))
    return Response.json({ agent_bot: { id: BOT, name: "Atendente" } });
  const one = path.match(/\/conversations\/(\d+)$/);
  if (one && method === "GET") return Response.json(serialized(Number(one[1])));
  if (/\/conversations$/.test(path) && method === "GET") {
    const wanted = url.searchParams.get("status");
    const listed = [...live.keys()].filter(
      (id) => liveOf(id).status === wanted,
    );
    return Response.json({
      data: {
        payload:
          url.searchParams.get("page") === "1" ? listed.map(serialized) : [],
      },
    });
  }
  return Response.json({});
}) as typeof fetch;

let world: ReengageWorld;
const deps = (over: Partial<RuntimeDeps> = {}): Partial<RuntimeDeps> => ({
  makeModel: () =>
    new FakeListChatModel({ responses: [ANSWER] }) as unknown as BaseChatModel,
  checkpointer: new MemorySaver(),
  persistUsage: async () => {},
  sleep: async () => {},
  ...over,
});
const failing = deps({
  makeModel: () => {
    throw new Error("the provider is down");
  },
});

let deliveries = 0;
async function deliver(conv: number, row: Row, over = deps()) {
  const n = normalizeChatwootEvent({
    event: "message_created",
    ...row,
    message_type: row.message_type === 0 ? "incoming" : "outgoing",
    conversation: serialized(conv),
  });
  if (!n) throw new Error("payload did not normalize");
  const delivery = await suDb.chatwootWebhookDelivery.create({
    data: {
      tenantId: world.tenantId,
      chatwootInstanceId: world.instanceId,
      deliveryId: `psr-${process.pid}-${++deliveries}`,
      event: "message_created",
      status: "PENDING",
    },
    select: { id: true },
  });
  return processChatwootDelivery({
    tenantId: world.tenantId,
    instanceId: world.instanceId,
    deliveryRowId: delivery.id,
    agentBotId: BOT,
    normalized: n,
    deps: over as RuntimeDeps,
    base: appDb,
  });
}

const answers = (conv: number) =>
  liveOf(conv).messages.filter((m) => m.content === ANSWER && !m.private);
const dbId = async (conv: number) =>
  (
    await suDb.conversation.findFirstOrThrow({
      where: { tenantId: world.tenantId, chatwootConversationId: conv },
      select: { id: true },
    })
  ).id;
const configure = (settings: { debounce?: { enabled: boolean } }) =>
  suDb.agent.update({ where: { id: world.agentId }, data: { settings } });

// Runs the pending burst the way the worker does, to its end: the answer, or the last failed attempt,
// which gives the conversation to the team. Answers how many runs it took.
let burstDeps = failing;
async function runBurst(): Promise<number> {
  for (let runs = 0; ; runs++) {
    await suDb.schedulerJob.updateMany({
      where: { tenantId: world.tenantId, kind: "DEBOUNCE", status: "PENDING" },
      data: { runAt: new Date(Date.now() - 1000) },
    });
    const [job] = await claimDueDebounceJobs(
      1,
      appDb,
      new Date(),
      world.tenantId,
    );
    if (!job) return runs;
    await runClaimed(job, appDb);
  }
}

describe.skipIf(!dbUp)("a question behind an automatic message", () => {
  // Put back at the end: `registerDebounceHandler` registers once per process, so the pair another
  // file installed does not come back by itself.
  let previousHandler: ReturnType<typeof getJobHandler>;
  let previousHook: ReturnType<typeof getDeadLetterHandler>;

  beforeAll(async () => {
    previousHandler = getJobHandler("DEBOUNCE");
    previousHook = getDeadLetterHandler("DEBOUNCE");
    globalThis.fetch = chatwoot;
    registerJobHandler("DEBOUNCE", (job, base) =>
      flushDebounceJob({ job, base, deps: burstDeps as RuntimeDeps }),
    );
    registerDeadLetterHandler("DEBOUNCE", announceDeadDebounceFlush);
    world = await seedReengageWorld(suDb, `psr-${process.pid}`);
    await suDb.chatwootDeployment.updateMany({
      where: { instances: { some: { id: world.instanceId } } },
      data: { baseUrl: BASE_URL },
    });
    await suDb.inbox.update({
      where: { id: world.inboxDbId },
      data: { provider: "baileys" },
    });
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (previousHandler) registerJobHandler("DEBOUNCE", previousHandler);
    else unregisterJobHandler("DEBOUNCE");
    if (previousHook) registerDeadLetterHandler("DEBOUNCE", previousHook);
    else unregisterDeadLetterHandler("DEBOUNCE");
    if (world) {
      for (const table of [
        "execution_logs",
        "scheduler_jobs",
        "chatwoot_webhook_deliveries",
      ])
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${table} WHERE tenant_id = ${world.tenantId}`,
        );
      await dropReengageWorld(suDb, world.tenantId);
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  // The turn fails and hands the conversation to the team, the message goes out, and the operator gives
  // the conversation back and presses the button the console then offers. Grouped is the default.
  const REENGAGE = [
    ["nothing", null, "posted"],
    ["the marked message", "notice", "posted"],
    ["a person's reply", "person", "empty"],
    ["a reply from the paired phone", "phone", "empty"],
  ] as const;
  test.each(
    [true, false].flatMap((grouped) =>
      REENGAGE.map(([name, kind, ends]) => ({ grouped, name, kind, ends })),
    ),
  )(
    "re-engaging after $name, grouping $grouped: $ends",
    async ({ grouped, kind, ends }) => {
      const conv = ++nextConv;
      burstDeps = failing;
      await configure(grouped ? {} : { debounce: { enabled: false } });
      await deliver(
        conv,
        say(conv, 0, QUESTION, { sender: customer }),
        failing,
      );
      expect(await runBurst()).toBe(grouped ? MAX_ATTEMPTS : 0);
      expect(liveOf(conv).status).toBe("open");
      if (kind)
        await deliver(conv, say(conv, 1, "Pedido em rota", AFTER[kind]));
      await returnConversationToAgent(
        reengageCtx(world),
        await dbId(conv),
        {},
        appDb,
      );
      expect(liveOf(conv).status).toBe("pending");
      const { outcome } = await reengageConversation(
        reengageCtx(world),
        await dbId(conv),
        deps() as RuntimeDeps,
        appDb,
      );
      expect([outcome, answers(conv).length]).toEqual([
        ends,
        ends === "posted" ? 1 : 0,
      ]);
    },
  );

  // The question's delivery never reached us. `told` says whether the message's after it did: a
  // person's lost too, since one that arrives takes the conversation before the sweep looks.
  test.each([
    ["nothing", null, false, 1],
    ["the marked message", "notice", true, 1],
    ["the marked message, lost too", "notice", false, 1],
    ["a person's reply", "person", false, 0],
    ["a reply from the paired phone", "phone", false, 0],
  ] as const)("the sweep, after %s", async (_name, kind, told, answered) => {
    live.clear();
    const conv = ++nextConv;
    await configure({});
    await suDb.chatwootInstance.update({
      where: { id: world.instanceId },
      data: { reconciledUntil: new Date(Date.now() - 40 * 60_000) },
    });
    say(conv, 0, QUESTION, { sender: customer, created_at: now() - 25 * 60 });
    if (kind) {
      const row = say(conv, 1, "Pedido em rota", {
        ...AFTER[kind],
        created_at: now() - 20 * 60,
      });
      if (told) await deliver(conv, row);
    }
    await reconcileFromChatwoot({ tenantId: world.tenantId, base: appDb });
    const owed = await suDb.chatwootWebhookDelivery.findFirst({
      where: {
        chatwootInstanceId: world.instanceId,
        conversationId: conv,
        deliveryId: { startsWith: "reconcile:" },
      },
      select: { id: true },
    });
    if (owed)
      await recoverStrandedDelivery({
        tenantId: world.tenantId,
        deliveryRowId: owed.id,
        base: appDb,
        deps: deps() as RuntimeDeps,
      });
    // Grouping is on, so the recovered question is answered by the burst it opens.
    burstDeps = deps();
    await runBurst();
    // The phone's reply has no sender, so the sweep hands it on and the recovery tells it apart.
    expect(owed !== null).toBe(answered === 1 || kind === "phone");
    expect([liveOf(conv).status, answers(conv).length]).toEqual([
      "pending",
      answered,
    ]);
  });
});
