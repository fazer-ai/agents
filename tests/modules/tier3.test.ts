import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { type AppError, ConflictError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  getKpis,
  getTimeseries,
  normalizeTimeZone,
} from "@/modules/analytics/service";
import { listAudit, recordAudit } from "@/modules/audit/service";
import {
  ChatwootApiError,
  type ChatwootClient,
} from "@/modules/chatwoot/client";
import {
  bindInbox,
  getChatwootDeployment,
  getChatwootInstance,
  listAgentsAndTeams,
  listInboxes,
  reconcileInboxBots,
  syncInboxes,
} from "@/modules/chatwoot/management";
import {
  assertConversationReturnable,
  getConversationDetail,
  getConversationMedia,
  getConversationMessages,
  handoffConversation,
  requireAnsweringResponder,
  returnConversationToAgent,
} from "@/modules/conversations/service";
import {
  listIssuedDocuments,
  revokeIssuedDocument,
} from "@/modules/documents/issue";
import { dbProbeFailed } from "@/tests/db-gate";
import { syntheticAction } from "../utils/audit-action";
import { seedChatwootInstance } from "../utils/chatwoot";
import { until } from "../utils/poll";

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

function ctx(t: bigint): TenantContext {
  return { tenantId: t, userId: null, role: "TENANT_ADMIN" };
}

// Stub ChatwootClient recording the calls the ops make (no network).
// `live` is what GET /conversations/:id answers — the hand-back reads it before unassigning, so a
// stub without it is a Chatwoot that cannot be asked who is holding the conversation. Defaults to
// nobody, which is the shape that lets the unassign proceed.
function makeStub(
  live: {
    assigneeType?: string | null;
    assigneeId?: number | null;
    // The bot Chatwoot reports on the inbox. Omitted = attached (501, the fixture's own); `null` is
    // the drift the hand-back refuses on.
    // Keyed by inbox NUMBER when a test moves the conversation, so "attached on the inbox it left,
    // nothing on the one it arrived at" is expressible; a bare value answers for every inbox.
    attachedBotId?: number | null | Record<number, number | null>;
    // The inbox Chatwoot renders on the conversation. Omitted = the payload names none, the only
    // shape that falls back to the mirror.
    inboxId?: number;
    // ...and the inbox it MOVES to, from `movedFromRead` on: a transfer landing after the baseline
    // was read and while the probes were awaiting.
    movedTo?: number;
    movedFromRead?: number;
    // `false` answers a bot assignment the way a deleted bot does (no bot in the answer), which is
    // the case the hand-back falls back to a plain unassign on.
    botAssignable?: boolean;
    // ...and, refused, read the bot's id as a USER's, the way a Chatwoot that ignores `assignee_type`
    // would, so every later read names that user.
    botMisreadAsUser?: boolean;
    // ...or, refused, cleared the person anyway (an older Chatwoot), so later reads say nobody.
    botRefusedButCleared?: boolean;
    botCleared?: boolean;
    // From the bot assignment on, reads come back without `meta`: a payload that says nothing about
    // the assignee, which is not one that says nobody holds it.
    metaOmittedAfterWrite?: boolean;
    // ...carrying a version, which is what would send the read down the reconcile path.
    metaOmittedVersion?: number;
  } = {},
  // A holder that appears only from the SECOND live read on. The hand-back reads the conversation
  // twice — once to decide whether the unassign is aimed at somebody who is still there, once inside
  // the mirror write — and a takeover landing between them is visible only to the second. It carries
  // `updated_at` because that is what makes the mirror write take the versioned path and return a
  // stored row at all. Omitting it is a case in its own right rather than a broken fixture: the write
  // then goes unversioned, and what the caller has left is the OBSERVATION, which is the half that
  // must survive not being versionable.
  lateLive: {
    assigneeType: string;
    // Null renders the payload shape Chatwoot can send and `parseLiveConversation` accepts: a type
    // naming a person, with no assignee object to identify them.
    assigneeId: number | null;
    updatedAt?: number;
    // Which live read it first appears on. The hand-back reads the conversation FOUR times, and the
    // windows between them are different defects: 1 the baseline before the status call, 2 the
    // move-confirmation immediately before it (it looks only at `inbox_id`, so a holder appearing
    // there is invisible to it), 3 the check after the unassign,
    // and 4 the mirror write's own.
    fromRead?: number;
  } | null = null,
) {
  let liveReads = 0;
  // Set by the unassign below, and overridden by a `lateLive` holder whose read has come round:
  // somebody who claims the conversation AFTER the clear is holding it again.
  let cleared = false;
  // Set by a bot assignment the double accepted: like the fork, it removes the person and names the
  // bot, so every later read reports the bot until a late holder claims it back.
  let botHolder: number | null = null;
  let omitMeta = false;
  const calls = {
    getMessages: 0,
    sendMessage: [] as { content: string; isPrivate: boolean }[],
    assignToAgent: [] as number[],
    unassignConversation: 0,
    assignAgentBot: [] as number[],
    toggleStatus: [] as string[],
    downloadAttachment: [] as string[],
    inboxAgentBotId: [] as number[],
  };
  const client = {
    // NOTE: the attachment Chatwoot actually has. Attached by default:
    // the hand-back's happy path is an inbox whose bot is where it was put; `attachedBotId` is what
    // a test sets to say otherwise, and `null` is the drift the refusal is about.
    inboxAgentBotId: async (inboxId: number) => {
      calls.inboxAgentBotId.push(inboxId);
      const a = live.attachedBotId;
      if (a === undefined) return 501;
      if (a === null || typeof a === "number") return a;
      return inboxId in a ? a[inboxId] : null;
    },
    getMessages: async () => {
      calls.getMessages += 1;
      return {
        payload: [
          {
            id: 1,
            content: "hello there",
            message_type: 0,
            private: false,
            created_at: 111,
            sender: { name: "Customer", type: "contact" },
          },
          {
            id: 2,
            content: "",
            message_type: 0,
            private: false,
            created_at: 112,
            sender: { name: "Customer", type: "contact" },
            attachments: [
              {
                id: 9,
                file_type: "audio",
                data_url: "https://chat.example.com/rails/a.ogg",
                transcribed_text: "oi, tudo bem?",
              },
            ],
          },
        ],
      };
    },
    downloadAttachment: async (url: string) => {
      calls.downloadAttachment.push(url);
      return { bytes: new ArrayBuffer(4), contentType: "audio/ogg" };
    },
    sendMessage: async (
      _cid: number,
      content: string,
      opts: { private?: boolean } = {},
    ) => {
      calls.sendMessage.push({ content, isPrivate: opts.private ?? false });
      return {};
    },
    assignToAgent: async (_cid: number, assigneeId: number) => {
      calls.assignToAgent.push(assigneeId);
      return {};
    },
    unassignConversation: async (_cid: number) => {
      calls.unassignConversation += 1;
      // NOTE: the endpoint REMOVES whoever is holding the conversation, so the double has to as well:
      // an inert unassign would hide a hand-back that sweeps away a human who arrived in the round
      // trip, because every read after the write would still report them.
      cleared = true;
      return {};
    },
    assignAgentBot: async (_cid: number, botId: number) => {
      calls.assignAgentBot.push(botId);
      if (live.botMisreadAsUser) {
        live.assigneeType = "User";
        live.assigneeId = botId;
        return "user";
      }
      if (live.botRefusedButCleared) {
        cleared = true;
        botHolder = null;
        return null;
      }
      if (live.botAssignable === false) return null;
      cleared = true;
      // `botCleared`: Chatwoot took the bot, and something cleared it again before the next read.
      botHolder = live.botCleared ? null : botId;
      if (live.metaOmittedAfterWrite) omitMeta = true;
      return "bot";
    },
    toggleStatus: async (_cid: number, status: string) => {
      calls.toggleStatus.push(status);
      return {};
    },
    getConversation: async (cid: number) => {
      liveReads += 1;
      const late =
        lateLive !== null && liveReads >= (lateLive.fromRead ?? 2)
          ? lateLive
          : null;
      const moved =
        live.movedTo !== undefined && liveReads >= (live.movedFromRead ?? 2);
      const shown = moved ? live.movedTo : live.inboxId;
      const on = shown === undefined ? {} : { inbox_id: shown };
      return late
        ? {
            id: cid,
            status: "pending",
            ...on,
            ...(late.updatedAt != null ? { updated_at: late.updatedAt } : {}),
            meta: {
              assignee_type: late.assigneeType,
              assignee:
                late.assigneeId === null
                  ? null
                  : { id: late.assigneeId, name: "Bea" },
            },
          }
        : omitMeta
          ? {
              id: cid,
              status: "pending",
              ...on,
              ...(live.metaOmittedVersion != null
                ? { updated_at: live.metaOmittedVersion }
                : {}),
            }
          : cleared
            ? {
                id: cid,
                status: "pending",
                ...on,
                meta:
                  botHolder === null
                    ? { assignee_type: null, assignee: null }
                    : {
                        assignee_type: "AgentBot",
                        assignee: { id: botHolder, name: "Bot" },
                      },
              }
            : {
                id: cid,
                status: "pending",
                ...on,
                meta: {
                  assignee_type: live.assigneeType ?? null,
                  assignee:
                    live.assigneeId != null
                      ? { id: live.assigneeId, name: "Ana" }
                      : null,
                },
              };
    },
  };
  return {
    calls,
    makeClient: async () => client as unknown as ChatwootClient,
  };
}

// Stub for the network-aware bindInbox: records the lazy createAgentBot + each set_agent_bot call
// (botId on connect, null on disconnect). createAgentBot returns a fixed bot 77.
function makeBindStub() {
  const calls = {
    createAgentBot: 0,
    setInbox: [] as Array<[number, number | null]>,
  };
  const client = {
    createAgentBot: async () => {
      calls.createAgentBot += 1;
      return { id: 77, access_token: "tok-77", secret: "sec-77" };
    },
    inboxAgentBotId: async () => null,
    setInboxAgentBot: async (inboxId: number, botId: number | null) => {
      calls.setInbox.push([inboxId, botId]);
      return {};
    },
  };
  return {
    calls,
    makeClient: async () => client as unknown as ChatwootClient,
  };
}

describe.skipIf(!dbUp)("tier-3 chatwoot management + inbox binding", () => {
  let tenant = 0n;
  let other = 0n;
  let instanceId = 0n;
  let otherAgentId = 0n;

  beforeAll(async () => {
    tenant = (
      await suDb.tenant.create({
        data: { name: "T3A", slug: `t3a-${process.pid}` },
      })
    ).id;
    other = (
      await suDb.tenant.create({
        data: { name: "T3O", slug: `t3o-${process.pid}` },
      })
    ).id;
    otherAgentId = (
      await suDb.agent.create({
        data: { tenantId: other, name: "OtherAgent", systemPrompt: "x" },
      })
    ).id;
  });

  afterAll(async () => {
    for (const tid of [tenant, other]) {
      if (!tid) continue;
      for (const tbl of [
        "inboxes",
        "agents",
        "chatwoot_instances",
        "chatwoot_deployments",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${tbl} WHERE tenant_id = ${tid}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
  });

  test("deployment masks the token; account DTO exposes only presence flags", async () => {
    const inst = await seedChatwootInstance(suDb, {
      tenantId: tenant,
      baseUrl: "https://203.0.113.10",
      accountId: 42,
      adminToken: encryptJson("admintok"),
    });
    instanceId = BigInt(inst.id);
    const { deployment, accounts } = await getChatwootDeployment(
      ctx(tenant),
      appDb,
    );
    expect(deployment?.hasAdminToken).toBe(true);
    // neither the deployment nor the account DTOs ever carry the raw token
    expect(JSON.stringify({ deployment, accounts })).not.toContain("admintok");
    const got = await getChatwootInstance(ctx(tenant), instanceId, appDb);
    expect(got.accountId).toBe(42);
  });

  test("binding provisions+connects the bot; cross-tenant agent rejected; unbind disconnects", async () => {
    const inbox = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 7,
        name: "WhatsApp",
      },
    });
    const agent = await suDb.agent.create({
      data: { tenantId: tenant, name: "Sales", systemPrompt: "x" },
    });
    const stub = makeBindStub();

    // none → agent: lazily provisions the instance bot and connects it to this inbox on Chatwoot.
    const bound = await bindInbox(
      ctx(tenant),
      inbox.id,
      agent.id,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(bound.agentId).toBe(String(agent.id));
    expect(stub.calls.createAgentBot).toBe(1);
    expect(stub.calls.setInbox).toEqual([[7, 77]]);
    // the persona's bot is now persisted (lazy provisioning ran)
    const persisted = await suDb.chatwootAgentBot.findFirstOrThrow({
      where: { chatwootInstanceId: instanceId, agentId: agent.id },
    });
    expect(persisted.chatwootAgentBotId).toBe(77);

    // cross-tenant agent → rejected BEFORE any network (no extra bot/connect calls)
    await expect(
      bindInbox(
        ctx(tenant),
        inbox.id,
        otherAgentId,
        { makeClient: stub.makeClient },
        appDb,
      ),
    ).rejects.toThrow();

    // agent → none: disconnects the bot from this inbox (agent_bot: null), no new bot created.
    const detached = await bindInbox(
      ctx(tenant),
      inbox.id,
      null,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(detached.agentId).toBeNull();
    expect(stub.calls.createAgentBot).toBe(1);
    expect(stub.calls.setInbox).toEqual([
      [7, 77],
      [7, null],
    ]);
    expect(await listInboxes(ctx(tenant), appDb)).toHaveLength(1);
  });

  test("syncInboxes upserts the mirror and PRESERVES the agent binding", async () => {
    // Bind the existing inbox 7 (left detached by the prior test) so we can prove
    // sync refreshes its name without clearing the local binding.
    const agent = await suDb.agent.create({
      data: { tenantId: tenant, name: "SyncAgent", systemPrompt: "x" },
    });
    const inbox7 = await suDb.inbox.findFirstOrThrow({
      where: { tenantId: tenant, chatwootInboxId: 7 },
      select: { id: true },
    });
    await bindInbox(
      ctx(tenant),
      inbox7.id,
      agent.id,
      { makeClient: makeBindStub().makeClient },
      appDb,
    );

    // Stub the admin-token GET /inboxes (the live shape: { payload: [...] }).
    const stub = {
      listInboxes: async () => ({
        payload: [
          { id: 7, name: "WhatsApp Renamed", channel_type: "Channel::Api" },
          { id: 8, name: "Site Widget", channel_type: "Channel::WebWidget" },
        ],
      }),
    };
    const result = await syncInboxes(
      ctx(tenant),
      instanceId,
      { makeClient: async () => stub as unknown as ChatwootClient },
      appDb,
    );
    expect(result).toEqual({ total: 2, created: 1, updated: 1 });

    const inboxes = await listInboxes(ctx(tenant), appDb);
    const by = new Map(inboxes.map((i) => [i.chatwootInboxId, i]));
    // existing inbox updated in place, binding preserved
    expect(by.get(7)?.name).toBe("WhatsApp Renamed");
    expect(by.get(7)?.agentId).toBe(String(agent.id));
    // new inbox created, unbound
    expect(by.get(8)?.name).toBe("Site Widget");
    expect(by.get(8)?.channelType).toBe("Channel::WebWidget");
    expect(by.get(8)?.agentId).toBeNull();
  });

  test("reconcileInboxBots flags a bound inbox whose persona bot is gone on Chatwoot", async () => {
    const agentLive = await suDb.agent.create({
      data: { tenantId: tenant, name: "Live", systemPrompt: "x" },
    });
    const agentGone = await suDb.agent.create({
      data: { tenantId: tenant, name: "Gone", systemPrompt: "x" },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        agentId: agentLive.id,
        chatwootAgentBotId: 100,
        accessToken: encryptJson("t"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `rec-live-${process.pid}`,
        name: "Live",
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        agentId: agentGone.id,
        chatwootAgentBotId: 200,
        accessToken: encryptJson("t"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `rec-gone-${process.pid}`,
        name: "Gone",
      },
    });
    const inboxLive = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 20,
        name: "Live inbox",
        agentId: agentLive.id,
      },
    });
    const inboxGone = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 21,
        name: "Gone inbox",
        agentId: agentGone.id,
      },
    });
    // Only bot 100 is live on Chatwoot; 200 was deleted out-of-band.
    const stub = { listAgentBots: async () => [{ id: 100, name: "Live" }] };
    const statuses = await reconcileInboxBots(
      ctx(tenant),
      { makeClient: async () => stub as unknown as ChatwootClient },
      appDb,
    );
    expect(statuses.inboxes[String(inboxLive.id)]).toBe("active");
    expect(statuses.inboxes[String(inboxGone.id)]).toBe("missing");

    // The observer's half of the same reading: the binding is a pair, so an agent whose bot is gone
    // reports missing on the inbox it observes even though that inbox's responder is alive.
    await suDb.inboxObserver.create({
      data: { tenantId: tenant, inboxId: inboxLive.id, agentId: agentGone.id },
    });
    const withObserver = await reconcileInboxBots(
      ctx(tenant),
      { makeClient: async () => stub as unknown as ChatwootClient },
      appDb,
    );
    expect(withObserver.inboxes[String(inboxLive.id)]).toBe("active");
    expect(withObserver.observers[`${inboxLive.id}:${agentGone.id}`]).toBe(
      "missing",
    );

    // ...AND A ROW CHATWOOT NEVER CONFIRMED IS NOT ACTIVE EITHER. A process dying between the
    // pending insert and the stamp leaves a row nothing settles, and the persona's BOT still exists
    // (for its other inbox). Reported active, the console would show the binding healthy and offer
    // no repair, while the observe tick retries against a binding that never landed.
    const stuck = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 22,
        name: "Attach interrompido",
      },
    });
    await suDb.inboxObserver.create({
      data: {
        tenantId: tenant,
        inboxId: stuck.id,
        agentId: agentLive.id,
        attachedAt: null,
      },
    });
    // NOTE: the same persona, confirmed on another inbox: its bot is alive, which is what could make
    // the pending row read as healthy.
    await suDb.inboxObserver.create({
      data: { tenantId: tenant, inboxId: inboxGone.id, agentId: agentLive.id },
    });
    const withPending = await reconcileInboxBots(
      ctx(tenant),
      { makeClient: async () => stub as unknown as ChatwootClient },
      appDb,
    );
    expect(withPending.observers[`${stuck.id}:${agentLive.id}`]).toBe(
      "missing",
    );
    expect(withPending.observers[`${inboxGone.id}:${agentLive.id}`]).toBe(
      "active",
    );
  });

  test("listAgentsAndTeams is agent-scoped: lists only for a single-account agent", async () => {
    const maria = { id: 9, name: "Maria" };
    const bruno = { id: 10, name: "Bruno" };
    // Members per Chatwoot inbox id. The account roster (`GET /agents`) also carries the token's
    // owner, who is a member of no inbox and must never be listed.
    const members: Record<number, Array<{ id: number; name: string }>> = {
      101: [maria],
      102: [maria, bruno],
      103: [maria],
      201: [],
      202: [bruno],
      301: [maria],
      401: [],
    };
    const stub = {
      listAgents: async () => [maria, bruno, { id: 1, name: "Dono do token" }],
      listInboxMembers: async (inboxId: number) => members[inboxId] ?? [],
      listTeams: async () => [{ id: 3, name: "Suporte" }],
    };
    const makeClient = async () => stub as unknown as ChatwootClient;

    // No bound inbox → no accounts, empty lists (the client is never loaded).
    const lonely = await suDb.agent.create({
      data: { tenantId: tenant, name: "Lonely", systemPrompt: "x" },
    });
    const r0 = await listAgentsAndTeams(
      ctx(tenant),
      lonely.id,
      { makeClient },
      appDb,
    );
    expect(r0.accounts).toHaveLength(0);
    expect(r0.agents).toHaveLength(0);

    // Two inboxes in the SAME account → one account, agents/teams populated.
    const single = await suDb.agent.create({
      data: { tenantId: tenant, name: "Single", systemPrompt: "x" },
    });
    for (const cw of [101, 102]) {
      await suDb.inbox.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootInboxId: cw,
          name: `i${cw}`,
          agentId: single.id,
        },
      });
    }
    const r1 = await listAgentsAndTeams(
      ctx(tenant),
      single.id,
      { makeClient },
      appDb,
    );
    expect(r1.accounts).toHaveLength(1);
    // The members of its two inboxes, each once, and nobody else.
    expect(r1.agents.map((a) => a.name)).toEqual(["Maria", "Bruno"]);
    expect(r1.teams.map((tm) => tm.name)).toEqual(["Suporte"]);
    expect(r1.inboxesWithoutMembers).toEqual([]);

    // ONE DEADLINE for the whole listing: a member read that never answers is unreadable once it
    // passes, while the teams, read at the same time, still list. Read one after the other, the teams
    // would wait behind the hung read and never start.
    let teamsAsked = false;
    const hung = {
      ...stub,
      listInboxMembers: (inboxId: number) =>
        inboxId === 102
          ? new Promise<never>(() => {})
          : Promise.resolve(members[inboxId] ?? []),
      listTeams: async () => {
        teamsAsked = true;
        return [{ id: 3, name: "Suporte" }];
      },
    };
    // The deadline is the client's own `expiresOn`: once the listing stops waiting, the hung read
    // is aborted instead of running on for an answer nobody uses.
    let expiresOn: AbortSignal | undefined;
    const late = await listAgentsAndTeams(
      ctx(tenant),
      single.id,
      {
        makeClient: async (cfg) => {
          expiresOn = cfg.expiresOn;
          return hung as unknown as ChatwootClient;
        },
        deadline: until("the teams read", () => teamsAsked).then(() => {}),
      },
      appDb,
    );
    expect(expiresOn?.aborted).toBe(true);
    expect(late.unreadable).toEqual(["members"]);
    expect(late.agents).toEqual([]);
    expect(late.teams.map((tm) => tm.name)).toEqual(["Suporte"]);
    // Bruno is a member of i102 only: pinned, he would still get every transfer from i101, which he
    // does not see, so the editor names that inbox next to him. Maria is in both.
    expect(r1.pinGaps).toEqual({ "10": ["i101"] });

    // Inboxes across TWO accounts → ambiguous: empty lists, both accounts reported. Both accounts
    // share the tenant's single deployment (seedChatwootInstance upserts it).
    const inst2 = await seedChatwootInstance(suDb, {
      tenantId: tenant,
      baseUrl: "https://203.0.113.20",
      accountId: 43,
      accountName: "Conta B",
      adminToken: encryptJson("t"),
    });
    const multi = await suDb.agent.create({
      data: { tenantId: tenant, name: "Multi", systemPrompt: "x" },
    });
    await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 201,
        name: "a",
        agentId: multi.id,
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: inst2.id,
        chatwootInboxId: 202,
        name: "b",
        agentId: multi.id,
      },
    });
    const r2 = await listAgentsAndTeams(
      ctx(tenant),
      multi.id,
      { makeClient },
      appDb,
    );
    expect(r2.accounts).toHaveLength(2);
    expect(r2.agents).toHaveLength(0);
    expect(r2.teams).toHaveLength(0);
    // The hint still names the inbox nobody is a member of, in any account.
    expect(r2.inboxesWithoutMembers.map((i) => i.name)).toEqual(["a"]);

    // ONE INBOX ASKED FOR: its account alone, so its teams list although the agent serves two. An
    // inbox that is not this agent's lists nothing.
    const teamsByAccount = async (inboxId: bigint) =>
      listAgentsAndTeams(
        ctx(tenant),
        multi.id,
        {
          inboxId,
          makeClient: async (cfg) =>
            ({
              ...stub,
              listTeams: async () => [
                { id: cfg.accountId, name: `Time ${cfg.accountId}` },
              ],
            }) as unknown as ChatwootClient,
        },
        appDb,
      );
    const inboxOf = async (chatwootInboxId: number) =>
      (
        await suDb.inbox.findFirstOrThrow({
          where: { tenantId: tenant, chatwootInboxId },
          select: { id: true },
        })
      ).id;
    const onB = await teamsByAccount(await inboxOf(202));
    expect(onB.accounts.map((a) => a.accountId)).toEqual([43]);
    expect(onB.teams.map((tm) => tm.name)).toEqual(["Time 43"]);
    const onA = await teamsByAccount(await inboxOf(201));
    expect(onA.accounts).toHaveLength(1);
    expect(onA.teams).toHaveLength(1);
    expect(onA.teams).not.toEqual(onB.teams);
    const alien = await teamsByAccount(await inboxOf(101));
    expect(alien.accounts).toEqual([]);
    expect(alien.teams).toEqual([]);

    // A watcher answers no inbox and OBSERVES one: its handoff target is picked from that inbox's
    // account, the same scope its labels and attributes are listed from.
    const watcher = await suDb.agent.create({
      data: {
        tenantId: tenant,
        name: "Watcher",
        systemPrompt: "x",
        mode: "monitoring",
      },
    });
    const watched = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 301,
        name: "observed",
      },
    });
    await suDb.inboxObserver.create({
      data: { tenantId: tenant, inboxId: watched.id, agentId: watcher.id },
    });
    const r3 = await listAgentsAndTeams(
      ctx(tenant),
      watcher.id,
      { makeClient },
      appDb,
    );
    expect(r3.accounts).toHaveLength(1);
    expect(r3.agents.map((a) => a.name)).toEqual(["Maria"]);
    expect(r3.teams.map((tm) => tm.name)).toEqual(["Suporte"]);

    // An inbox with no members: no agent at all (no fallback to the roster), teams unchanged, and
    // the inbox named for the editor's hint.
    const empty = await suDb.agent.create({
      data: { tenantId: tenant, name: "Empty", systemPrompt: "x" },
    });
    const emptyInbox = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 401,
        name: "Sem ninguém",
        agentId: empty.id,
      },
    });
    const r4 = await listAgentsAndTeams(
      ctx(tenant),
      empty.id,
      { makeClient },
      appDb,
    );
    expect(r4.agents).toEqual([]);
    expect(r4.teams.map((tm) => tm.name)).toEqual(["Suporte"]);
    expect(r4.inboxesWithoutMembers).toEqual([
      { id: String(emptyInbox.id), name: "Sem ninguém" },
    ]);

    // A 404 on a bound inbox's members says nothing certain about the inbox, so it is unreadable like
    // any other failure: the agents are withheld, the teams still list, and it is not named as an
    // inbox without members. Removing the inbox in Channels is the action for a deleted one.
    const gone = await suDb.agent.create({
      data: { tenantId: tenant, name: "Gone", systemPrompt: "x" },
    });
    for (const cw of [103, 199]) {
      await suDb.inbox.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootInboxId: cw,
          name: `g${cw}`,
          agentId: gone.id,
        },
      });
    }
    const deleted = {
      ...stub,
      listInboxMembers: async (inboxId: number) => {
        if (inboxId === 199)
          throw new ChatwootApiError(404, "inbox_members/199");
        return members[inboxId] ?? [];
      },
    };
    const r5 = await listAgentsAndTeams(
      ctx(tenant),
      gone.id,
      { makeClient: async () => deleted as unknown as ChatwootClient },
      appDb,
    );
    expect(r5.agents).toEqual([]);
    expect(r5.unreadable).toEqual(["members"]);
    expect(r5.teams.map((tm) => tm.name)).toEqual(["Suporte"]);
    expect(r5.inboxesWithoutMembers).toEqual([]);

    // The reads are independent. A member list Chatwoot does not answer withholds the agents (a
    // partial list would make a member of the unread inbox look like an outsider) and keeps the
    // teams; teams Chatwoot does not answer keep the agents. Each is named in `unreadable`.
    const down = async () => {
      throw new Error("chatwoot down");
    };
    const membersDown = {
      ...stub,
      listInboxMembers: async (inboxId: number) => {
        if (inboxId === 102) throw new Error("chatwoot down");
        return members[inboxId] ?? [];
      },
    };
    const r6 = await listAgentsAndTeams(
      ctx(tenant),
      single.id,
      { makeClient: async () => membersDown as unknown as ChatwootClient },
      appDb,
    );
    expect(r6.accounts).toHaveLength(1);
    expect(r6.agents).toEqual([]);
    expect(r6.teams.map((tm) => tm.name)).toEqual(["Suporte"]);
    expect(r6.unreadable).toEqual(["members"]);
    const teamsDown = { ...stub, listTeams: down };
    const r7 = await listAgentsAndTeams(
      ctx(tenant),
      single.id,
      { makeClient: async () => teamsDown as unknown as ChatwootClient },
      appDb,
    );
    expect(r7.agents.map((a) => a.name)).toEqual(["Maria", "Bruno"]);
    expect(r7.teams).toEqual([]);
    expect(r7.unreadable).toEqual(["teams"]);
    expect(r1.unreadable).toEqual([]);

    // A binding to an inbox Chatwoot deleted in ANOTHER account still counts: the accounts come from
    // the local bindings, the 404 is unreadable, and the editor's incomplete-list warning is what
    // sends the operator to remove that inbox.
    const stale = await suDb.agent.create({
      data: { tenantId: tenant, name: "Stale", systemPrompt: "x" },
    });
    await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 104,
        name: "viva",
        agentId: stale.id,
      },
    });
    await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: inst2.id,
        chatwootInboxId: 299,
        name: "apagada",
        agentId: stale.id,
      },
    });
    const staleClient = {
      ...stub,
      listInboxMembers: async (inboxId: number) => {
        if (inboxId === 299)
          throw new ChatwootApiError(404, "inbox_members/299");
        return inboxId === 104 ? [maria] : [];
      },
    };
    const r8 = await listAgentsAndTeams(
      ctx(tenant),
      stale.id,
      { makeClient: async () => staleClient as unknown as ChatwootClient },
      appDb,
    );
    expect(r8.accounts.map((a) => a.instanceId)).toEqual([
      String(instanceId),
      String(inst2.id),
    ]);
    expect(r8.unreadable).toEqual(["members"]);
    // The runtime's own count for a contact-auth team saved without its account still sees both.
    expect(r8.responderAccountCount).toBe(2);
    expect(r1.responderAccountCount).toBe(1);
    // A watcher answers no inbox.
    expect(r3.responderAccountCount).toBe(0);
    expect(r8.agents).toEqual([]);
    expect(r8.teams).toEqual([]);
    // An account that does not answer at all is kept: its inboxes may well exist.
    const r9 = await listAgentsAndTeams(
      ctx(tenant),
      stale.id,
      {
        makeClient: async () =>
          ({ ...stub, listInboxMembers: down }) as unknown as ChatwootClient,
      },
      appDb,
    );
    expect(r9.accounts).toHaveLength(2);
    // With several accounts nothing is listed, but a member read that failed is still reported, so
    // the editor does not take the inboxes without members it names for all of them.
    expect(r9.unreadable).toEqual(["members"]);
    const multiOneDown = {
      ...stub,
      listInboxMembers: async (inboxId: number) => {
        if (inboxId === 202) throw new Error("chatwoot down");
        return members[inboxId] ?? [];
      },
    };
    const r10 = await listAgentsAndTeams(
      ctx(tenant),
      multi.id,
      { makeClient: async () => multiOneDown as unknown as ChatwootClient },
      appDb,
    );
    expect(r10.accounts).toHaveLength(2);
    expect(r10.unreadable).toEqual(["members"]);
    expect(r2.unreadable).toEqual([]);
  });
});

describe.skipIf(!dbUp)("tier-3 conversation ops (stub client)", () => {
  let tenant = 0n;
  let instanceId = 0n;
  let convId = 0n;
  // The conversation's inbox and the responder answering it: a hand-back is refused on an inbox
  // nothing answers, so the fixture carries one that does.
  let inboxId = 0n;
  let responderId = 0n;

  beforeAll(async () => {
    tenant = (
      await suDb.tenant.create({
        data: { name: "T3C", slug: `t3c-${process.pid}` },
      })
    ).id;
    instanceId = (
      await seedChatwootInstance(suDb, {
        tenantId: tenant,
        baseUrl: "https://203.0.113.10",
        accountId: 99,
        adminToken: encryptJson("admintok"),
      })
    ).id;
    responderId = (
      await suDb.agent.create({
        data: {
          tenantId: tenant,
          name: "Ops",
          systemPrompt: "x",
          // NOTE: a RUNNABLE configuration, which the hand-back asks for: an `openai-compatible`
          // endpoint authenticates by its URL, so it needs no vault entry. An agent with no model
          // config at all is not runnable, which is the state the probe refuses.
          modelConfig: {
            provider: "openai-compatible",
            model: "local",
            baseURL: "https://llm.example.invalid/v1",
          },
        },
      })
    ).id;
    inboxId = (
      await suDb.inbox.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootInboxId: 9,
          name: "Ops inbox",
          agentId: responderId,
        },
      })
    ).id;
    // The persona's bot on THIS deployment. A binding is not an identity, and the hand-back is one
    // of the calls docs/chatwoot.md requires it before.
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        agentId: responderId,
        chatwootAgentBotId: 501,
        accessToken: encryptJson("t"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `tier3-return-${process.pid}`,
        name: "Ops",
      },
    });
    convId = (
      await suDb.conversation.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 500,
          status: "pending",
          threadId: `${tenant}:${instanceId}:500`,
          inboxId,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (!tenant) return;
    for (const tbl of [
      "conversations",
      "inboxes",
      "chatwoot_agent_bots",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
    ]) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM ${tbl} WHERE tenant_id = ${tenant}`,
      );
    }
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenant}`);
  });

  test("the console's Chatwoot link uses the connection's public address when it has one", async () => {
    const before = await getConversationDetail(ctx(tenant), convId, appDb);
    const dep = await suDb.chatwootDeployment.findFirstOrThrow({
      where: { tenantId: tenant },
    });
    expect(before.chatwootBaseUrl).toBe(dep.baseUrl);
    await suDb.chatwootDeployment.update({
      where: { id: dep.id },
      data: { publicUrl: "https://desk.example.com" },
    });
    try {
      const after = await getConversationDetail(ctx(tenant), convId, appDb);
      expect(after.chatwootBaseUrl).toBe("https://desk.example.com");
    } finally {
      await suDb.chatwootDeployment.update({
        where: { id: dep.id },
        data: { publicUrl: null },
      });
    }
  });

  test("detail returns the metadata shell with NO network call", async () => {
    const stub = makeStub();
    const detail = await getConversationDetail(ctx(tenant), convId, appDb);
    // metadata-only: the thread is a separate fetch, so getMessages is NOT called here.
    expect(stub.calls.getMessages).toBe(0);
    expect(detail.chatwootConversationId).toBe(500);
    expect(detail.status).toBe("pending");
    expect(detail).not.toHaveProperty("messages");
    // NOTE: the observers, by name and by id: none on this inbox.
    expect(detail.observerNames).toEqual([]);
    expect(detail.observers).toEqual([]);
  });

  // NOTE: the hand-back's own success state. `toggle_status -> pending` (or a concurrent assignment)
  // can leave the conversation on the INBOX'S OWN agent bot, which is what the caller asked for (the
  // gate reads it as the AI holding it). Reported as "taken-over", the console would warn that
  // somebody claimed it and take the re-engage offer away.
  test("landing on the inbox's own bot is a return, not a takeover", async () => {
    const inbox = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 4343,
        name: "Own",
      },
    });
    const ours = await suDb.agent.create({
      data: {
        tenantId: tenant,
        name: "OursBack",
        systemPrompt: "x",
        // NOTE: runnable, like the fixture responder.
        modelConfig: {
          provider: "openai-compatible",
          model: "local",
          baseURL: "https://llm.example.invalid/v1",
        },
      },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        agentId: ours.id,
        chatwootAgentBotId: 950,
        accessToken: encryptJson("t"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `own-${process.pid}`,
        name: "OursBack",
      },
    });
    await suDb.inbox.update({
      where: { id: inbox.id },
      data: { agentId: ours.id },
    });
    // Its OWN row, not the shared `convId`. `reconcileMirrorFromLive` stores the version it wrote, so
    // a test that leaves a future timestamp behind makes the next test's older read lose on version
    // and its assertion fail for a reason that has nothing to do with the code.
    const ownConv = (
      await suDb.conversation.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 561,
          status: "pending",
          inboxId: inbox.id,
          threadId: `${tenant}:${instanceId}:561`,
        },
      })
    ).id;
    try {
      // Chatwoot answers with our own bot on the read the mirror write makes, which is the shape a
      // successful hand-back leaves behind.
      const stub = makeStub(
        // NOTE: this inbox's own bot is 950, not the fixture's 501, and the attachment check compares
        // the id.
        { attachedBotId: 950 },
        {
          assigneeType: "AgentBot",
          assigneeId: 950,
          updatedAt: Math.floor(Date.now() / 1000) + 60,
          fromRead: 4,
        },
      );
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        ownConv,
        { makeClient: stub.makeClient },
        appDb,
      );
      expect(outcome).toBe("returned");

      // And a DIFFERENT bot on the same shape is still a takeover, so the rule above is the id
      // comparison rather than "any AgentBot is fine".
      const other = makeStub(
        { attachedBotId: 950 },
        {
          assigneeType: "AgentBot",
          assigneeId: 951,
          updatedAt: Math.floor(Date.now() / 1000) + 120,
          fromRead: 4,
        },
      );
      expect(
        await returnConversationToAgent(
          ctx(tenant),
          ownConv,
          { makeClient: other.makeClient },
          appDb,
        ),
      ).toBe("taken-over");
    } finally {
      await suDb.conversation.delete({ where: { id: ownConv } });
      await suDb.chatwootAgentBot.deleteMany({
        where: { tenantId: tenant, agentId: ours.id },
      });
      await suDb.inbox.delete({ where: { id: inbox.id } });
      await suDb.agent.delete({ where: { id: ours.id } });
    }
  });

  // The wiring behind that flag, which is the half a pure test cannot reach: the console gets one
  // boolean, and it is only worth anything if the server actually resolved the bound persona's bot id
  // to compare against. Driven with a DIFFERENT bot holding the conversation, because that is the
  // case the browser cannot decide for itself and the one an `assigneeType === "User"` test calls
  // "the AI has it".
  test("detail names another persona's bot as an external holder", async () => {
    const inbox = await suDb.inbox.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        chatwootInboxId: 4242,
        name: "Held",
      },
    });
    const ours = await suDb.agent.create({
      data: { tenantId: tenant, name: "Ours", systemPrompt: "x" },
    });
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: tenant,
        chatwootInstanceId: instanceId,
        agentId: ours.id,
        chatwootAgentBotId: 900,
        accessToken: encryptJson("t"),
        webhookSecret: encryptJson("s"),
        webhookRouteTokenHash: `held-${process.pid}`,
        name: "Ours",
      },
    });
    await suDb.inbox.update({
      where: { id: inbox.id },
      data: { agentId: ours.id },
    });
    try {
      await suDb.conversation.update({
        where: { id: convId },
        // Another persona's bot, and the status the AI's own conversations sit in — so status alone
        // says "the AI has this" and only the id comparison disagrees.
        data: {
          inboxId: inbox.id,
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: 901,
        },
      });
      const held = await getConversationDetail(ctx(tenant), convId, appDb);
      expect(held.heldByAnotherParty).toBe(true);

      // And our own bot on the same row is not: without this the flag could be true for every
      // AgentBot, which is the same wrong answer pointing the other way.
      await suDb.conversation.update({
        where: { id: convId },
        data: { assigneeId: 900 },
      });
      const mine = await getConversationDetail(ctx(tenant), convId, appDb);
      expect(mine.heldByAnotherParty).toBe(false);
    } finally {
      // Back on the fixture's own inbox (the one a responder answers), not on none.
      await suDb.conversation.update({
        where: { id: convId },
        data: {
          inboxId,
          assigneeType: null,
          assigneeId: null,
          status: "pending",
        },
      });
      await suDb.chatwootAgentBot.deleteMany({
        where: { tenantId: tenant, agentId: ours.id },
      });
      await suDb.inbox.delete({ where: { id: inbox.id } });
      await suDb.agent.delete({ where: { id: ours.id } });
    }
  });

  test("messages fetches + normalizes the thread on demand", async () => {
    const stub = makeStub();
    const thread = await getConversationMessages(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.getMessages).toBe(1);
    expect(thread.messages).toHaveLength(2);
    expect(thread.messages[0]?.content).toBe("hello there");
    expect(thread.messages[0]?.senderType).toBe("contact");
    expect(thread.messages[0]?.attachments).toEqual([]);
    // The voice note: the attachment + its STT transcription propagate from the payload.
    expect(thread.messages[1]?.attachments).toHaveLength(1);
    expect(thread.messages[1]?.attachments[0]).toMatchObject({
      fileType: "audio",
      dataUrl: "https://chat.example.com/rails/a.ogg",
      transcribedText: "oi, tudo bem?",
    });
    expect(thread.messagesUnavailable).toBe(false);
    // A short (2-message) page is below the fork's page size → no older history → button hidden.
    expect(thread.hasMoreOlder).toBe(false);
  });

  test("hasMoreOlder is true when the fork returns a full page (older history likely)", async () => {
    const stub = makeStub();
    // A full page (20 rows) is the signal that older messages may exist before it.
    stub.makeClient = async () =>
      ({
        getMessages: async () => ({
          payload: Array.from({ length: 20 }, (_, i) => ({
            id: i + 1,
            content: `m${i + 1}`,
            message_type: 0,
            private: false,
            created_at: 100 + i,
          })),
        }),
      }) as unknown as ChatwootClient;
    const thread = await getConversationMessages(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(thread.hasMoreOlder).toBe(true);
  });

  test("media proxies a same-origin attachment, refuses a foreign origin", async () => {
    const stub = makeStub();
    // The instance baseUrl is https://203.0.113.10 → a same-origin attachment url proxies through.
    const blob = await getConversationMedia(
      ctx(tenant),
      convId,
      "https://203.0.113.10/rails/a.ogg",
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(blob?.contentType).toBe("audio/ogg");
    expect(stub.calls.downloadAttachment).toEqual([
      "https://203.0.113.10/rails/a.ogg",
    ]);
    // A different origin is refused (never an open proxy) without ever calling the client.
    const foreign = makeStub();
    await expect(
      getConversationMedia(
        ctx(tenant),
        convId,
        "https://evil.example.net/x.ogg",
        { makeClient: foreign.makeClient },
        appDb,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(foreign.calls.downloadAttachment).toEqual([]);
  });

  test("media admits Chatwoot's public data_url only when the base is a declared internal target", async () => {
    const url = "https://chat.example.com/rails/active_storage/blobs/x/a.ogg";
    const refused = makeStub();
    await expect(
      getConversationMedia(
        ctx(tenant),
        convId,
        url,
        { makeClient: refused.makeClient },
        appDb,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    const saved = config.ssrf.internalTargets;
    config.ssrf.internalTargets = [{ host: "203.0.113.10", port: 443 }];
    try {
      const stub = makeStub();
      await getConversationMedia(
        ctx(tenant),
        convId,
        url,
        { makeClient: stub.makeClient },
        appDb,
      );
      expect(stub.calls.downloadAttachment).toEqual([url]);
      // Outside Active Storage the declared base does not widen anything.
      const other = makeStub();
      await expect(
        getConversationMedia(
          ctx(tenant),
          convId,
          "https://chat.example.com/files/a.ogg",
          { makeClient: other.makeClient },
          appDb,
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
    } finally {
      config.ssrf.internalTargets = saved;
    }
  });

  test("messages degrade gracefully when the live thread fetch fails", async () => {
    // A slow/unreachable Chatwoot (the live timeout the operator hit) must NOT 500: the thread comes
    // back empty with messagesUnavailable=true so the UI shows a retry in the messages area only.
    const thread = await getConversationMessages(
      ctx(tenant),
      convId,
      {
        makeClient: async () =>
          ({
            getMessages: async () => {
              throw new Error("The operation timed out.");
            },
          }) as unknown as ChatwootClient,
      },
      appDb,
    );
    expect(thread.messagesUnavailable).toBe(true);
    expect(thread.messages).toEqual([]);
  });

  test("handoff assigns + opens + updates the mirror", async () => {
    const stub = makeStub();
    await handoffConversation(
      ctx(tenant),
      convId,
      7,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignToAgent).toEqual([7]);
    expect(stub.calls.toggleStatus).toEqual(["open"]);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { status: true, assigneeType: true, assigneeId: true },
    });
    expect(row?.status).toBe("open");
    expect(row?.assigneeType).toBe("User");
    expect(row?.assigneeId).toBe(7);
  });

  test("return sets pending and hands the conversation to the inbox's bot", async () => {
    // A human is holding it, which is what makes this a hand-back with a write to perform. The bot
    // assignment removes them and names the bot, so the conversation is not left in "Unassigned".
    const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    // The control the takeover test needs: an outcome that were always "taken-over" would pass it.
    expect(outcome).toBe("returned");
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(0);
    // The assignment sets `pending` itself, in the same write.
    expect(stub.calls.toggleStatus).toEqual([]);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { status: true, assigneeType: true },
    });
    expect(row?.status).toBe("pending");
    expect(row?.assigneeType).toBe("AgentBot");
  });

  test("a conversation nobody holds is handed to the bot too", async () => {
    // An empty assignee is the state the hand-back exists to fix: no person to remove, and nobody
    // owning it either. Its bot is assigned, and no unassign is sent at nobody.
    const stub = makeStub({ assigneeType: null, assigneeId: null });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(outcome).toBe("returned");
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(0);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["AgentBot", 501]);
  });

  test("a conversation its bot already holds is not written again", async () => {
    const stub = makeStub({ assigneeType: "AgentBot", assigneeId: 501 });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(outcome).toBe("returned");
    expect(stub.calls.assignAgentBot).toEqual([]);
    expect(stub.calls.unassignConversation).toBe(0);
    expect(stub.calls.toggleStatus).toEqual(["pending"]);
  });

  test("a bot assignment that came back naming a user is followed by an unassign, even when nobody held it", async () => {
    // A Chatwoot that ignores `assignee_type` reads the bot's id as a USER's, so the empty read
    // taken before the write no longer says nobody is there.
    const stub = makeStub({
      assigneeType: null,
      assigneeId: null,
      botMisreadAsUser: true,
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(1);
  });

  test("a bot cleared again before the read after the write is not reported as the holder", async () => {
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      botCleared: true,
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignAgentBot).toEqual([501]);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual([null, null]);
  });

  test("a read after the write that omits the assignee keeps the bot that was confirmed", async () => {
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      metaOmittedAfterWrite: true,
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["AgentBot", 501]);
  });

  test("a versioned read after the write that omits the assignee does not reconcile it away", async () => {
    // Marks below the read's version, so the reconcile applies it rather than deferring to the
    // unversioned write: the holder it applies is the bot this hand-back asked for.
    const version = Math.floor(Date.now() / 1000) + 3600;
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      metaOmittedAfterWrite: true,
      metaOmittedVersion: version,
    });
    await suDb.conversation.update({
      where: { id: convId },
      data: {
        assigneeType: "User",
        assigneeId: 7,
        chatwootStatusAt: version - 60,
        chatwootAssigneeAt: version - 60,
      },
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["AgentBot", 501]);
  });

  test("a versioned read that omits the assignee does not outrank a newer stored holder", async () => {
    // A human assignment the mirror already holds at a later version than the read: the omitted
    // assignee must not turn the read into an unversioned write that puts the bot back.
    const version = Math.floor(Date.now() / 1000);
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      metaOmittedAfterWrite: true,
      metaOmittedVersion: version,
    });
    await suDb.conversation.update({
      where: { id: convId },
      data: {
        status: "open",
        assigneeType: "User",
        assigneeId: 8,
        chatwootStatusAt: version + 60,
        chatwootAssigneeAt: version + 60,
      },
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["User", 8]);
  });

  test("a human who claims it during the fallback's status call keeps it", async () => {
    // The fourth read is the one taken after the status call, which the unassign is decided on.
    const stub = makeStub(
      { assigneeType: "User", assigneeId: 7, botAssignable: false },
      { assigneeType: "User", assigneeId: 55, fromRead: 4 },
    );
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.toggleStatus).toEqual(["pending"]);
    expect(stub.calls.unassignConversation).toBe(0);
    expect(outcome).toBe("taken-over");
  });

  test("a human sharing the bot's id who claims it during the fallback keeps it", async () => {
    // User and AgentBot ids are separate namespaces: only an answer that NAMED a user makes that id
    // the assignment's own doing. Here Chatwoot answered nothing.
    const stub = makeStub(
      { assigneeType: "User", assigneeId: 7, botAssignable: false },
      { assigneeType: "User", assigneeId: 501, fromRead: 4 },
    );
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.unassignConversation).toBe(0);
    expect(outcome).toBe("taken-over");
  });

  test("a refused assignment that already cleared the person sends no unassign at nobody", async () => {
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      botRefusedButCleared: true,
    });
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.toggleStatus).toEqual(["pending"]);
    expect(stub.calls.unassignConversation).toBe(0);
  });

  test("an answer naming a user is unassigned even when the read after it fails", async () => {
    // Nobody held it before, and the read after the status call is the one that would show the user
    // the assignment named; with it unreadable, the answer itself is the evidence.
    const stub = makeStub({
      assigneeType: null,
      assigneeId: null,
      botMisreadAsUser: true,
    });
    const client = await stub.makeClient();
    const real = client.getConversation.bind(client);
    let n = 0;
    (client as { getConversation: unknown }).getConversation = async (
      cid: number,
    ) => {
      n += 1;
      if (n === 4) throw new Error("chatwoot 502");
      return real(cid);
    };
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: async () => client },
      appDb,
    );
    expect(stub.calls.unassignConversation).toBe(1);
  });

  test("a bot assignment Chatwoot does not take falls back to removing the person", async () => {
    // A bot deleted in Chatwoot, or a Chatwoot that predates bot assignees, answers without a bot.
    // The person still has to go, or the hand-back leaves them holding a pending conversation.
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      botAssignable: false,
    });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(outcome).toBe("returned");
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(1);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { status: true, assigneeType: true },
    });
    expect(row?.status).toBe("pending");
    expect(row?.assigneeType).toBeNull();
  });

  // NOTE: a hand-back needs somebody to hand back TO: on an inbox with no responder, or one
  // whose responder is switched off or only observes, the same `pending` + unassign strands the
  // conversation — nothing picks it up again, and the person who had it is gone. Refused before any
  // write, with the reason named, whichever of the three it is.
  for (const [title, arrange, key] of [
    [
      "the responder only observes",
      async () =>
        suDb.agent.update({
          where: { id: responderId },
          data: { mode: "monitoring" },
        }),
      "errors.returnAgentObserves",
    ],
    [
      "the responder is switched off",
      async () =>
        suDb.agent.update({
          where: { id: responderId },
          data: { enabled: false },
        }),
      "errors.returnAgentOff",
    ],
    [
      "nothing is bound to the inbox",
      async () =>
        suDb.inbox.update({ where: { id: inboxId }, data: { agentId: null } }),
      "errors.returnNoResponder",
    ],
    [
      // NOTE: A BINDING IS NOT AN IDENTITY. The row can be gone (instance reconnected, bot deleted
      // upstream, reconcile not run), leaving the runtime no token and no route, which docs/chatwoot.md
      // requires before anything is claimed. Read as bound, the hand-back would park the conversation
      // pending with nobody able to pick it up.
      "the responder has no bot on this Chatwoot",
      async () =>
        suDb.chatwootAgentBot.deleteMany({
          where: { tenantId: tenant, agentId: responderId },
        }),
      "errors.returnAgentNoBot",
    ],
  ] as const) {
    test(`return is refused, nothing written, when ${title}`, async () => {
      await suDb.conversation.update({
        where: { id: convId },
        data: { status: "open", assigneeType: "User", assigneeId: 7 },
      });
      await arrange();
      try {
        const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
        let caught: unknown = null;
        try {
          await returnConversationToAgent(
            ctx(tenant),
            convId,
            { makeClient: stub.makeClient },
            appDb,
          );
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(ConflictError);
        expect((caught as ConflictError).translationKey).toBe(key);
        // Refused BEFORE the status write: the conversation is exactly as it was.
        expect(stub.calls.toggleStatus).toEqual([]);
        expect(stub.calls.unassignConversation).toBe(0);
        const row = await suDb.conversation.findUnique({
          where: { id: convId },
          select: { status: true, assigneeType: true, assigneeId: true },
        });
        expect(row?.status).toBe("open");
        expect(row?.assigneeType).toBe("User");
        expect(row?.assigneeId).toBe(7);
      } finally {
        await suDb.agent.update({
          where: { id: responderId },
          data: { mode: "production", enabled: true },
        });
        await suDb.inbox.update({
          where: { id: inboxId },
          data: { agentId: responderId },
        });
        await suDb.chatwootAgentBot.upsert({
          where: {
            tenantId_chatwootInstanceId_agentId: {
              tenantId: tenant,
              chatwootInstanceId: instanceId,
              agentId: responderId,
            },
          },
          create: {
            tenantId: tenant,
            chatwootInstanceId: instanceId,
            agentId: responderId,
            chatwootAgentBotId: 501,
            accessToken: encryptJson("t"),
            webhookSecret: encryptJson("s"),
            webhookRouteTokenHash: `tier3-return-${process.pid}`,
            name: "Ops",
          },
          update: {},
        });
      }
    });
  }

  // NOTE: THE ROW IS NOT THE ATTACHMENT. Our `ChatwootAgentBot` says a bot was created and attached
  // once; a bot deleted or detached in the Chatwoot UI leaves it behind, and `reconcileInboxBots`
  // asks whether the BOT exists, not whether it is attached. Handing back would set the conversation
  // pending with no delivery route at all.
  test("return is refused when Chatwoot has no bot on the inbox", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      attachedBotId: null,
    });
    let caught: unknown = null;
    try {
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: stub.makeClient },
        appDb,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnAgentNotAttached",
    );
    expect(stub.calls.toggleStatus).toEqual([]);
    expect(stub.calls.unassignConversation).toBe(0);
  });

  // NOTE: BOUND, ON, ANSWERING AND WITH A BOT IS STILL NOT "WOULD ANSWER". A credential deleted, pending or rotated makes every reactive turn end as `agent-unavailable`, so
  // the hand-back would park the conversation pending on an agent that cannot run. Asked with the
  // runtime's own loader, so the two cannot drift about what runnable means.
  test("return is refused when the responder's config cannot be built", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responderId },
      select: { modelConfig: true },
    });
    try {
      await suDb.agent.update({
        where: { id: responderId },
        data: {
          modelConfig: {
            provider: "openai",
            model: "gpt-5.4-mini",
            credentialRef: "vault:missing-on-purpose",
          },
        },
      });
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnAgentNotRunnable",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
      expect(stub.calls.unassignConversation).toBe(0);
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { modelConfig: before.modelConfig ?? {} },
      });
    }
  });

  // NOTE: A DIFFERENT BOT IS NOT OUR BOT. An out-of-band rebind, or a local
  // persistence that failed after the remote call, leaves another persona receiving the inbox: some
  // bot is attached, so a null-only check passes, and the hand-back gives the conversation to one
  // this workspace never validated.
  test("return is refused when Chatwoot has a different bot on the inbox", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const stub = makeStub({
      assigneeType: "User",
      assigneeId: 7,
      // Ours is 501.
      attachedBotId: 4242,
    });
    let caught: unknown = null;
    try {
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: stub.makeClient },
        appDb,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnAgentNotAttached",
    );
    expect(stub.calls.toggleStatus).toEqual([]);
  });

  // NOTE: THE COMMONEST NON-RUNNABLE STATE OF ALL: an agent nobody has configured. `modelConfig: {}`
  // makes the loader THROW rather than answer null, and that is not "unreadable": the fail-open rule
  // is for a vault that could not answer, not for an answer saying the configuration is invalid.
  for (const [title, modelConfig] of [
    ["it has no model configuration at all", {}],
    [
      // Refused by `createChatModel` and by nothing before it.
      "it is openai-compatible with no endpoint",
      { provider: "openai-compatible", model: "local" },
    ],
    [
      // NOTE: loads AND builds (the `ChatOpenAI` constructors accept an empty key), and every request
      // the vendor sees is rejected.
      "its provider needs a key and it has none",
      { provider: "openai", model: "gpt-5.4-mini" },
    ],
  ] as const) {
    test(`return is refused when ${title}`, async () => {
      await suDb.conversation.update({
        where: { id: convId },
        data: { status: "open", assigneeType: "User", assigneeId: 7 },
      });
      const before = await suDb.agent.findUniqueOrThrow({
        where: { id: responderId },
        select: { modelConfig: true },
      });
      try {
        await suDb.agent.update({
          where: { id: responderId },
          data: { modelConfig },
        });
        const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
        let caught: unknown = null;
        try {
          await returnConversationToAgent(
            ctx(tenant),
            convId,
            { makeClient: stub.makeClient },
            appDb,
          );
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(ConflictError);
        expect((caught as ConflictError).translationKey).toBe(
          "errors.returnAgentNotRunnable",
        );
        expect(stub.calls.toggleStatus).toEqual([]);
      } finally {
        await suDb.agent.update({
          where: { id: responderId },
          data: { modelConfig: before.modelConfig ?? {} },
        });
      }
    });
  }

  // NOTE: THE INBOX IS READ OFF CHATWOOT, NOT OFF THE MIRROR. A transfer
  // reaches this side by webhook, so for the length of that delivery the local row still names the
  // inbox the conversation LEFT — and every rule above, asked of that row, answers about an inbox
  // the conversation is no longer on.
  describe("transferred before the hand-back", () => {
    // Same instance, no responder: the destination a transfer into an unstaffed inbox lands on.
    let bare = 0n;
    // The responder of that third inbox.
    let other = 0n;
    // Same instance, same healthy responder: a transfer that changes nothing about the answer.
    let staffed = 0n;
    // ...and one staffed by a DIFFERENT responder, with its own bot: the destination whose own bot
    // holding the conversation afterwards is the SUCCESS state, not a takeover.
    let elsewhere = 0n;

    beforeAll(async () => {
      bare = (
        await suDb.inbox.create({
          data: {
            tenantId: tenant,
            chatwootInstanceId: instanceId,
            chatwootInboxId: 91,
            name: "Sem responder",
          },
        })
      ).id;
      staffed = (
        await suDb.inbox.create({
          data: {
            tenantId: tenant,
            chatwootInstanceId: instanceId,
            chatwootInboxId: 92,
            name: "Com responder",
            agentId: responderId,
          },
        })
      ).id;
      other = (
        await suDb.agent.create({
          data: {
            tenantId: tenant,
            name: "Ops 2",
            systemPrompt: "x",
            modelConfig: {
              provider: "openai-compatible",
              model: "local",
              baseURL: "https://llm.example.invalid/v1",
            },
          },
        })
      ).id;
      await suDb.chatwootAgentBot.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          agentId: other,
          chatwootAgentBotId: 950,
          accessToken: encryptJson("t"),
          webhookSecret: encryptJson("s"),
          webhookRouteTokenHash: `tier3-moved-${process.pid}`,
          name: "Ops 2",
        },
      });
      elsewhere = (
        await suDb.inbox.create({
          data: {
            tenantId: tenant,
            chatwootInstanceId: instanceId,
            chatwootInboxId: 93,
            name: "Outro responder",
            agentId: other,
          },
        })
      ).id;
    });

    afterAll(async () => {
      // NOTE: the hand-back CORRECTS the mirror's inbox when the transfer was real, so the successful
      // cases above leave the conversation on the destination, which is the point, and which the
      // rest of this file does not expect.
      await suDb.conversation.update({
        where: { id: convId },
        data: { inboxId },
      });
      await suDb.inbox.deleteMany({
        where: { id: { in: [bare, staffed, elsewhere] } },
      });
      await suDb.chatwootAgentBot.deleteMany({ where: { agentId: other } });
      await suDb.agent.deleteMany({ where: { id: other } });
    });

    const held = async () => {
      await suDb.conversation.update({
        where: { id: convId },
        data: { status: "open", assigneeType: "User", assigneeId: 7 },
      });
    };

    test("an inbox with no responder refuses, though the mirror's has one", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 91,
      });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnNoResponder",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
      // The mirror's inbox is bound and attached; had the old row been trusted, this would have
      // returned "returned" and parked the conversation on an inbox nobody answers.
      const mirrored = await suDb.conversation.findUniqueOrThrow({
        where: { id: convId },
        select: { inboxId: true },
      });
      expect(mirrored.inboxId).toBe(inboxId);
    });

    // An inbox this runtime has never synced is not a reason to fall back to the stale row: it is an
    // inbox with no responder of ours, which is the refusal, not an unreadable answer.
    test("an inbox this side does not know refuses", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 4096,
      });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnNoResponder",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
    });

    // NOTE: ...and the attachment is asked about the inbox it ARRIVED at: a bot attached to the one
    // it left says nothing about the destination, and reading the old number would pass a hand-back
    // into an inbox with a detached bot.
    test("a staffed destination returns, and is probed on its own number", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 92,
        attachedBotId: { 92: 501 },
      });
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: stub.makeClient },
        appDb,
      );
      expect(outcome).toBe("returned");
      // Handed back through the bot assignment, which sets `pending` in the same write.
      expect(stub.calls.assignAgentBot).toHaveLength(1);
      expect(stub.calls.inboxAgentBotId).toEqual([92]);
      // ...AND THE MIRROR LEARNS WHERE IT IS. The reconcile after a hand-back writes status and
      // assignee, never `inboxId`, so a delayed or lost transfer webhook would leave the row naming
      // the inbox the conversation LEFT, and the console's "Respond now" would have the ORIGIN inbox's
      // persona reply on a conversation that is not its own.
      const moved = await suDb.conversation.findUniqueOrThrow({
        where: { id: convId },
        select: { inboxId: true },
      });
      expect(moved.inboxId).toBe(staffed);
    });

    // The preview reads the destination as the apply does.
    test("the preview of a hand-back is judged on the inbox Chatwoot names", async () => {
      await suDb.conversation.update({
        where: { id: convId },
        data: { inboxId },
      });
      await held();
      const preview = (chatwootInboxId: number) =>
        assertConversationReturnable(
          ctx(tenant),
          convId,
          {
            makeClient: makeStub({
              assigneeType: "User",
              assigneeId: 7,
              inboxId: chatwootInboxId,
              attachedBotId: { [chatwootInboxId]: 501 },
            }).makeClient,
          },
          appDb,
        ).then(
          () => "returnable",
          (e) => (e as ConflictError).translationKey,
        );
      expect(await preview(92)).toBe("returnable");
      expect(await preview(91)).toBe("errors.returnNoResponder");
    });

    // The move is a fact read live, so the mirror learns it even when a hand-back write then fails.
    test("the mirror learns the destination even when the fallback unassign fails", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 92,
        attachedBotId: { 92: 501 },
        botAssignable: false,
      });
      const client = await stub.makeClient();
      (client as { unassignConversation: unknown }).unassignConversation =
        async () => {
          throw new Error("Chatwoot API 502 for POST /assignments");
        };
      await expect(
        returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: async () => client },
          appDb,
        ),
      ).rejects.toThrow("502");
      const moved = await suDb.conversation.findUniqueOrThrow({
        where: { id: convId },
        select: { inboxId: true },
      });
      expect(moved.inboxId).toBe(staffed);
    });

    // ...and a destination whose bot is NOT attached is refused there, on the destination's own
    // reading — the same map, answering `null` for 92 while 9 is still attached.
    test("a destination with no attached bot refuses", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 92,
        attachedBotId: { 9: 501 },
      });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnAgentNotAttached",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
    });

    // NOTE: ...AND THE MOVE CAN LAND *AFTER* THE BASELINE. Between that read and the toggle sit the
    // locked row read, the runnable probe's vault round trip and the attachment GET; a transfer
    // landing there would validate the OLD inbox only, parking the conversation on an inbox nothing
    // answers and taking it from the person holding it.
    test("a move after the baseline is caught before the write", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 9,
        movedTo: 91,
        // From the confirmation read on, which is the one taken immediately before the toggle.
        movedFromRead: 2,
      });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnConversationMoved",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
      expect(stub.calls.unassignConversation).toBe(0);
    });

    // A transfer landing after the last check that could refuse is still seen by the read the write
    // is decided on, which withholds the origin inbox's bot; the plain unassign removes the person.
    test("a move seen by the last read does not hand it to the origin inbox's bot", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 9,
        movedTo: 91,
        movedFromRead: 3,
      });
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: stub.makeClient },
        appDb,
      );
      expect(stub.calls.toggleStatus).toEqual(["pending"]);
      expect(stub.calls.assignAgentBot).toEqual([]);
      expect(stub.calls.unassignConversation).toBe(1);
    });

    // ...and an unreadable confirmation is a blip, not a move: it fails open like every other live
    // answer on this path.
    test("an unreadable confirmation still hands back", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 9,
      });
      const client = await stub.makeClient();
      const real = client.getConversation.bind(client);
      let n = 0;
      (client as { getConversation: unknown }).getConversation = async (
        cid: number,
      ) => {
        n += 1;
        if (n === 2) throw new Error("chatwoot 502");
        return real(cid);
      };
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: async () => client },
        appDb,
      );
      expect(outcome).toBe("returned");
      // Handed back through the bot assignment, which sets `pending` in the same write.
      expect(stub.calls.assignAgentBot).toHaveLength(1);
    });

    // NOTE: ...AND THE FINAL OWNERSHIP CHECK IS ASKED OF THE RESOLVED INBOX TOO. Asked of the row
    // loaded at the top, a conversation transferred to an inbox with ANOTHER responder, held by that
    // responder's own bot (the success state), would be reported and audited as `taken-over`, taking
    // the re-engage offer away from an operator whose hand-back worked.
    test("the destination's own bot holding it is a return, not a takeover", async () => {
      await held();
      const stub = makeStub(
        {
          assigneeType: "User",
          assigneeId: 7,
          inboxId: 93,
          attachedBotId: { 93: 950 },
        },
        {
          assigneeType: "AgentBot",
          assigneeId: 950,
          updatedAt: Math.floor(Date.now() / 1000) + 60,
          // From the read after the unassign: where the hand-back's own outcome is decided.
          fromRead: 3,
        },
      );
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: stub.makeClient },
        appDb,
      );
      expect(outcome).toBe("returned");
      expect(stub.calls.toggleStatus).toEqual(["pending"]);
    });

    // PREVIEW AND APPLY ANSWER THE SAME THING (docs/mcp.md): the transfer had already happened when
    // the preview ran, so a preview reading the mirror approves what the apply refuses one call
    // later with no state change in between.
    test("the dry-run refuses what the apply refuses", async () => {
      await held();
      const stub = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        inboxId: 91,
      });
      let caught: unknown = null;
      try {
        await assertConversationReturnable(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnNoResponder",
      );
    });
  });

  // NOTE: THE READING THAT DECIDES IS THE LAST ONE TAKEN. A local check before the attachment GET
  // and the move confirmation (two round trips) would miss an administrator switching the agent off
  // inside that window, and the hand-back would remove the human for an agent that will not answer.
  test("a responder switched off during the GETs stops the write", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
    const client = await stub.makeClient();
    // Switched off while the ATTACHMENT read is in flight: past every earlier check, and before the
    // toggle.
    (client as { inboxAgentBotId: unknown }).inboxAgentBotId = async () => {
      await suDb.agent.update({
        where: { id: responderId },
        data: { enabled: false },
      });
      return 501;
    };
    let caught: unknown = null;
    try {
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: async () => client },
        appDb,
      );
    } catch (e) {
      caught = e;
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { enabled: true },
      });
    }
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnAgentOff",
    );
    expect(stub.calls.toggleStatus).toEqual([]);
    expect(stub.calls.unassignConversation).toBe(0);
  });

  // ...and a rebind landing during the holder read the write is decided on, past every other check,
  // still stops the write: the bot it would name is the former responder's.
  test("a responder swapped during the last holder read stops the write", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const spare = await suDb.agent.create({
      data: {
        tenantId: tenant,
        name: "Spare",
        systemPrompt: "x",
        modelConfig: {
          provider: "openai-compatible",
          model: "local",
          baseURL: "https://llm.example.invalid/v1",
        },
      },
    });
    const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
    const client = await stub.makeClient();
    const real = client.getConversation.bind(client);
    let n = 0;
    (client as { getConversation: unknown }).getConversation = async (
      cid: number,
    ) => {
      n += 1;
      if (n === 3) {
        await suDb.inbox.update({
          where: { id: inboxId },
          data: { agentId: spare.id },
        });
      }
      return real(cid);
    };
    let caught: unknown = null;
    try {
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        { makeClient: async () => client },
        appDb,
      );
    } catch (e) {
      caught = e;
    } finally {
      await suDb.inbox.update({
        where: { id: inboxId },
        data: { agentId: responderId },
      });
      await suDb.agent.delete({ where: { id: spare.id } });
    }
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnResponderChanged",
    );
    expect(stub.calls.assignAgentBot).toEqual([]);
    expect(stub.calls.toggleStatus).toEqual([]);
    expect(stub.calls.unassignConversation).toBe(0);
  });

  // NOTE: A TEST AGENT NOBODY ACTIVATED HERE ANSWERS NOTHING. The receiver's gate keeps `test` silent
  // on every conversation whose `testActivatedAt` is null, and the runnable probe knows nothing about
  // activation, so without this rule the hand-back parks the conversation with nobody there.
  test("a test agent not activated on this conversation refuses", async () => {
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responderId },
      select: { mode: true },
    });
    try {
      await suDb.agent.update({
        where: { id: responderId },
        data: { mode: "test" },
      });
      await suDb.conversation.update({
        where: { id: convId },
        data: {
          status: "open",
          assigneeType: "User",
          assigneeId: 7,
          testActivatedAt: null,
        },
      });
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnAgentTestSilent",
      );
      expect(stub.calls.toggleStatus).toEqual([]);

      // ...and the SAME agent, on a conversation `/teste` has activated, is handed it back: the rule
      // is about this conversation, not about the mode.
      await suDb.conversation.update({
        where: { id: convId },
        data: { testActivatedAt: new Date() },
      });
      const live = makeStub({ assigneeType: "User", assigneeId: 7 });
      expect(
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: live.makeClient },
          appDb,
        ),
      ).toBe("returned");
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { mode: before.mode },
      });
      await suDb.conversation.update({
        where: { id: convId },
        data: { testActivatedAt: null },
      });
    }
  });

  // NOTE: A LOCAL BOT ROW THAT VANISHED IS DEFINITE. `deleteAgent` leaves the remote bot attached on
  // purpose, so Chatwoot keeps reporting an id for a persona whose route token is gone here. This
  // locks the OUTCOME (a row that vanished mid-request never reaches the write); it does not isolate
  // the attachment guard, since the last local reading catches the same deletion.
  test("a bot row deleted mid-hand-back refuses", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const row = await suDb.chatwootAgentBot.findFirstOrThrow({
      where: { tenantId: tenant, agentId: responderId },
    });
    const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
    // Deleted after the first responder check has passed, while the client is being built.
    const inner = stub.makeClient;
    let caught: unknown = null;
    try {
      await returnConversationToAgent(
        ctx(tenant),
        convId,
        {
          makeClient: async () => {
            await suDb.chatwootAgentBot.delete({ where: { id: row.id } });
            return inner();
          },
        },
        appDb,
      );
    } catch (e) {
      caught = e;
    }
    await suDb.chatwootAgentBot.create({
      data: {
        tenantId: row.tenantId,
        chatwootInstanceId: row.chatwootInstanceId,
        agentId: row.agentId,
        chatwootAgentBotId: row.chatwootAgentBotId,
        accessToken: row.accessToken,
        webhookSecret: row.webhookSecret,
        webhookRouteTokenHash: row.webhookRouteTokenHash,
        name: row.name,
      },
    });
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnAgentNoBot",
    );
    expect(stub.calls.toggleStatus).toEqual([]);
  });

  // NOTE: PREVIEW AND APPLY GIVE THE SAME REASON, not merely the same verdict. A responder switched
  // off AND with its bot detached is refused by both halves; asking their checks in different orders
  // would answer `returnAgentOff` and `returnAgentNotAttached` for one state, handing the operator a
  // different remediation from the one they approved.
  test("the dry-run and the apply refuse with the same key", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const keyOf = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return null;
      } catch (e) {
        return e instanceof ConflictError ? e.translationKey : "other";
      }
    };
    try {
      await suDb.agent.update({
        where: { id: responderId },
        data: { enabled: false },
      });
      // Both broken at once: off locally, and detached in Chatwoot.
      const preview = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        attachedBotId: null,
      });
      const apply = makeStub({
        assigneeType: "User",
        assigneeId: 7,
        attachedBotId: null,
      });
      const a = await keyOf(() =>
        assertConversationReturnable(
          ctx(tenant),
          convId,
          { makeClient: preview.makeClient },
          appDb,
        ),
      );
      const b = await keyOf(() =>
        returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: apply.makeClient },
          appDb,
        ),
      );
      expect(a).not.toBeNull();
      expect(a).toBe(b as string);
      expect(apply.calls.toggleStatus).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { enabled: true },
      });
    }
  });

  // NOTE: THE REASON IS DECIDED AFTER THE LAST READING, NOT BY THE LOADER: `loadAgentConfig` answers
  // `null` for a switched-off or monitoring agent as for an unresolvable credential, so a flip
  // between this function's two reads must not be answered "check its model credential". The
  // extension fires on the read at the top, commits the flip from another connection, and the
  // loader's read is the first to see it (a flip before the call is the first check's case).
  test("a responder switched off between the two reads is named off, not unrunnable", async () => {
    let reads = 0;
    const racing = appDb.$extends({
      query: {
        agent: {
          async findUnique({ args, query }) {
            const row = await query(args);
            if (++reads === 1) {
              await suDb.agent.update({
                where: { id: responderId },
                data: { enabled: false },
              });
            }
            return row;
          },
        },
      },
    }) as unknown as PrismaClient;
    let caught: unknown = null;
    try {
      await requireAnsweringResponder(
        ctx(tenant),
        { agentId: responderId },
        instanceId,
        racing,
        {
          conversationId: 500,
          threadId: `${tenant}:${instanceId}:500`,
          testActivatedAt: null,
          contactId: null,
          chatwootInboxId: 9,
        },
      );
    } catch (e) {
      caught = e;
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { enabled: true },
      });
    }
    expect(reads).toBeGreaterThan(1);
    expect(caught).toBeInstanceOf(ConflictError);
    expect((caught as ConflictError).translationKey).toBe(
      "errors.returnAgentOff",
    );
  });

  // NOTE: A CONSTRUCTOR THROW REFUSES, WHATEVER IT THREW. `createChatModel` reads no database and
  // calls nobody, so its throw is deterministic, and the vendors' SDKs throw a plain `Error` (e.g.
  // `ChatAnthropic` with no key anywhere); read as a blip, it would unassign a human for a responder
  // that cannot start.
  test("a plain constructor failure refuses the hand-back", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responderId },
      select: { modelConfig: true },
    });
    try {
      await suDb.agent.update({
        where: { id: responderId },
        // Anthropic with no credential: the SDK refuses to construct, with a bare Error.
        data: {
          modelConfig: { provider: "anthropic", model: "claude-opus-5" },
        },
      });
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnAgentNotRunnable",
      );
      expect(stub.calls.toggleStatus).toEqual([]);
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { modelConfig: before.modelConfig ?? {} },
      });
    }
  });

  // NOTE: ...and a credential that cannot be DECRYPTED is preserved, not folded into "unreadable". A
  // corrupt blob, or `ENCRYPTION_KEY` rotated, throws the same plain crypto or JSON error on every
  // turn; CLAUDE.md says to throw rather than fall back on that, and swallowing it would hand the
  // conversation over having unassigned somebody.
  test("a credential that cannot be decrypted is not read as a blip", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const before = await suDb.agent.findUniqueOrThrow({
      where: { id: responderId },
      select: { modelConfig: true },
    });
    const entry = await suDb.vaultEntry.create({
      data: {
        tenantId: tenant,
        name: `tier3-rotten-${process.pid}`,
        kind: "api_key",
        // What a blob encrypted under another key looks like from here: base64 that decrypts to
        // nothing.
        secret: Buffer.from("not-a-blob-at-all").toString("base64"),
      },
    });
    try {
      await suDb.agent.update({
        where: { id: responderId },
        data: {
          modelConfig: {
            provider: "openai",
            model: "gpt-5.4-mini",
            credentialRef: `vault:${entry.id}`,
          },
        },
      });
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          { makeClient: stub.makeClient },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      // Preserved rather than converted: the operator gets the real cause, and the hand-back is
      // not performed either way.
      expect(caught).not.toBeNull();
      expect(stub.calls.toggleStatus).toEqual([]);
      expect(stub.calls.unassignConversation).toBe(0);
    } finally {
      await suDb.agent.update({
        where: { id: responderId },
        data: { modelConfig: before.modelConfig ?? {} },
      });
      await suDb.vaultEntry.delete({ where: { id: entry.id } });
    }
  });

  // ...but an UNREADABLE answer is not "no bot": a blip on that GET must not refuse a hand-back the
  // operator asked for.
  test("an unreadable attachment read does not refuse the hand-back", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
    const client = await stub.makeClient();
    (client as { inboxAgentBotId: unknown }).inboxAgentBotId = async () => {
      throw new Error("chatwoot 502");
    };
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: async () => client },
      appDb,
    );
    expect(outcome).toBe("returned");
    // Handed back through the bot assignment, which sets `pending` in the same write.
    expect(stub.calls.assignAgentBot).toHaveLength(1);
  });

  // NOTE: ...AND THE SAME REFUSAL ON THE FAR SIDE OF THE NETWORK. The first check runs before the
  // client is built and the baseline is read, both of which await; an unbind committing inside that
  // window would reach the status write on a stale snapshot and strand the conversation.
  test("a responder unbound mid-hand-back stops the write", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    try {
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      // The unbind lands while the baseline read is in flight — after the first check passed.
      const inner = stub.makeClient;
      let caught: unknown = null;
      try {
        await returnConversationToAgent(
          ctx(tenant),
          convId,
          {
            makeClient: async (...a: Parameters<typeof inner>) => {
              await suDb.inbox.update({
                where: { id: inboxId },
                data: { agentId: null },
              });
              return inner(...a);
            },
          },
          appDb,
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConflictError);
      expect((caught as ConflictError).translationKey).toBe(
        "errors.returnNoResponder",
      );
      // Nothing written: the status call is on the far side of the second check.
      expect(stub.calls.toggleStatus).toEqual([]);
      expect(stub.calls.unassignConversation).toBe(0);
      const row = await suDb.conversation.findUnique({
        where: { id: convId },
        select: { status: true, assigneeType: true },
      });
      expect(row?.status).toBe("open");
      expect(row?.assigneeType).toBe("User");
    } finally {
      await suDb.inbox.update({
        where: { id: inboxId },
        data: { agentId: responderId },
      });
    }
  });

  // Chatwoot names no inbox and the mirror lost its own mid-way: the answer is the one it started with.
  test("a mirror that loses its inbox mid-hand-back keeps the responder it was read with", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { status: "open", assigneeType: "User", assigneeId: 7 },
    });
    try {
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      const inner = stub.makeClient;
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        convId,
        {
          makeClient: async (...a: Parameters<typeof inner>) => {
            await suDb.conversation.update({
              where: { id: convId },
              data: { inboxId: null },
            });
            return inner(...a);
          },
        },
        appDb,
      );
      expect(outcome).toBe("returned");
      expect(stub.calls.assignAgentBot).toEqual([501]);
    } finally {
      await suDb.conversation.update({
        where: { id: convId },
        data: { inboxId },
      });
    }
  });

  // Putting the status call first opened a window the other order did not have: a human claiming the
  // conversation while the hand-back runs would be removed by an unassign aimed at somebody else.
  // The live read closes it, and it fails toward LEAVING the human in place — a takeover always wins.
  test("a human who claimed it mid-hand-back is not unassigned", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { assigneeType: "User", assigneeId: 7 },
    });
    // Nobody is holding it when the request starts, and Chatwoot says somebody arrived by the read
    // after the status call — which is the window this compare exists for.
    const stub = makeStub({}, { assigneeType: "User", assigneeId: 42 });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    // Said out loud, because nothing throws here: the status was set and the mirror corrected, so a
    // caller that only watched for an exception would report the agent as having it back.
    expect(outcome).toBe("taken-over");
    expect(stub.calls.toggleStatus).toEqual(["pending"]);
    expect(stub.calls.unassignConversation).toBe(0);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect(row?.assigneeType).toBe("User");
    expect(row?.assigneeId).toBe(42);
  });

  // And the window one step further in: the unassign was correctly aimed — the person it names was
  // still there when it was decided — it lands, and a DIFFERENT human arrives before the mirror write
  // reads the conversation back. That read is what the row and the console event are built from, so
  // an outcome derived from the FIRST read reports the agent as having it back while everything else
  // this call produced names a person.
  test("a takeover found by the mirror read is reported, not the earlier snapshot", async () => {
    const stub = makeStub(
      { assigneeType: "User", assigneeId: 7 },
      {
        assigneeType: "User",
        assigneeId: 4321,
        updatedAt: Math.floor(Date.now() / 1000) + 60,
        fromRead: 4,
      },
    );
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    // It DID hand back to the bot: at the moment that was decided, the holder it was aimed at was still there.
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(outcome).toBe("taken-over");
    // And the row the same call wrote agrees, which is the disagreement being closed.
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["User", 4321]);
  });

  // The same column, the other direction, and the one the primitive answers on its own: a hand-back
  // that SUCCEEDS empties the holder, and a name left behind reads as the person still having the
  // conversation on the very screen that just said it went back to the agent.
  test("a successful hand-back names the bot in place of the person", async () => {
    const namedConv = (
      await suDb.conversation.create({
        data: {
          // NOTE: on the fixture's inbox, the one a responder answers.
          inboxId,
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 564,
          status: "pending",
          threadId: `${tenant}:${instanceId}:564`,
          assigneeType: "User",
          assigneeId: 7,
          assigneeName: "Ana",
        },
      })
    ).id;
    try {
      // No `lateLive`, so the read after the write reports the inbox's bot — the shape a hand-back
      // that worked leaves behind, with the bot's name in place of the person's.
      const stub = makeStub({ assigneeType: "User", assigneeId: 7 });
      expect(
        await returnConversationToAgent(
          ctx(tenant),
          namedConv,
          { makeClient: stub.makeClient },
          appDb,
        ),
      ).toBe("returned");
      const row = await suDb.conversation.findUnique({
        where: { id: namedConv },
        select: { assigneeType: true, assigneeName: true },
      });
      expect([row?.assigneeType, row?.assigneeName]).toEqual([
        "AgentBot",
        "Bot",
      ]);
    } finally {
      await suDb.conversation.delete({ where: { id: namedConv } });
    }
  });

  // The NAME is a column of its own, and the takeover write above moves the id without it. The
  // console renders the two together, so a row carrying the new holder's id under the previous
  // holder's name tells an operator, on the screen they use to decide who is handling a
  // conversation, that the wrong person has it — and it stays that way until some later webhook
  // happens to repair the row.
  test("the takeover's name lands with the takeover, not the name it replaced", async () => {
    const namedConv = (
      await suDb.conversation.create({
        data: {
          // NOTE: on the fixture's inbox, the one a responder answers.
          inboxId,
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 563,
          status: "pending",
          threadId: `${tenant}:${instanceId}:563`,
          assigneeType: "User",
          assigneeId: 7,
          assigneeName: "Ana",
        },
      })
    ).id;
    try {
      // Versionless on purpose: that is the path that writes the fallback by hand instead of letting
      // the reconcile carry the whole live snapshot, and it is the one that moved the id alone.
      const stub = makeStub(
        { assigneeType: "User", assigneeId: 7 },
        { assigneeType: "User", assigneeId: 4321, fromRead: 4 },
      );
      expect(
        await returnConversationToAgent(
          ctx(tenant),
          namedConv,
          { makeClient: stub.makeClient },
          appDb,
        ),
      ).toBe("taken-over");
      const row = await suDb.conversation.findUnique({
        where: { id: namedConv },
        select: { assigneeId: true, assigneeName: true },
      });
      // Bea is who the stub's late read names. Ana is who the row said before, and reading Ana next
      // to 4321 is the defect.
      expect([row?.assigneeId, row?.assigneeName]).toEqual([4321, "Bea"]);
    } finally {
      await suDb.conversation.delete({ where: { id: namedConv } });
    }
  });

  // NOTE: the window the compare above cannot see: when the read after the status call finds nobody,
  // an unassign aimed at NOBODY would remove a human who claims it in the round trip, and every later
  // read would agree it is free. Chatwoot has no conditional assignment (assignments#create writes
  // what it is handed), so the write is not spent when there is nothing to remove. Its own double:
  // the shared one models arrival by READ NUMBER, and this is arrival between a read and a write.
  test("a human who arrives while the unassign is in flight is not swept away", async () => {
    // Its OWN row: the reads below carry a future `updated_at`, and leaving that version on the
    // shared conversation makes the next test's older read lose and fail for an unrelated reason.
    const raceConv = (
      await suDb.conversation.create({
        data: {
          // NOTE: on the fixture's inbox, the one a responder answers.
          inboxId,
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 562,
          status: "pending",
          threadId: `${tenant}:${instanceId}:562`,
        },
      })
    ).id;
    let holder: number | null = null;
    let reads = 0;
    const calls = { unassign: 0 };
    const client = {
      getConversation: async (cid: number) => {
        reads += 1;
        const seen = holder;
        // Claimed the instant the guard read answered: the decision is already made, and the
        // unassign, if one is sent, is on the wire while this person arrives.
        if (reads === 2) holder = 88;
        return {
          id: cid,
          status: "pending",
          updated_at: Math.floor(Date.now() / 1000) + 60,
          meta: {
            assignee_type: seen === null ? null : "User",
            assignee: seen === null ? null : { id: seen, name: "Bea" },
          },
        };
      },
      unassignConversation: async () => {
        calls.unassign += 1;
        holder = null;
        return {};
      },
      toggleStatus: async () => ({}),
      // NOTE: attached, which is this test's premise: the race is a human arriving, not a bot going
      // missing.
      inboxAgentBotId: async () => 501,
    };
    try {
      const outcome = await returnConversationToAgent(
        ctx(tenant),
        raceConv,
        { makeClient: async () => client as unknown as ChatwootClient },
        appDb,
      );
      // The person is still there, and the caller is told so.
      expect(outcome).toBe("taken-over");
      const row = await suDb.conversation.findUnique({
        where: { id: raceConv },
        select: { assigneeType: true, assigneeId: true },
      });
      expect([row?.assigneeType, row?.assigneeId]).toEqual(["User", 88]);
      // And the reason it survived: no request was spent on a conversation that had nobody to remove.
      expect(calls.unassign).toBe(0);
    } finally {
      await suDb.conversation.delete({ where: { id: raceConv } });
    }
  });

  // The same takeover, seen through a Chatwoot that sends no `updated_at` (anything older than
  // 4.0.2). The mirror write cannot version that read, so it writes the unversioned fallback and has
  // no stored row to hand back — and the holder read BEFORE the unassign names the person it was
  // aimed at, who is gone. Falling straight to it treats "I could not decide" as "nobody is there"
  // and answers "returned" while a person holds the conversation, which is the one answer every
  // caller acts on. The observation survives the failure to version it.
  test("a takeover seen on a versionless read is still reported", async () => {
    const stub = makeStub(
      { assigneeType: "User", assigneeId: 7 },
      { assigneeType: "User", assigneeId: 4321, fromRead: 4 },
    );
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(0);
    expect(outcome).toBe("taken-over");
    // And the ROW, which no return value reaches. The unversioned write already stored what this call
    // ASKED for — pending, unassigned — so correcting only the answer leaves the durable copy saying
    // the conversation is the bot's. That is the copy `shouldBotHandle` reads, so the agent would
    // answer over the human until an assignment webhook happened to arrive.
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect([row?.assigneeType, row?.assigneeId]).toEqual(["User", 4321]);
  });

  // The baseline is the LIVE holder, not the mirrored row. An assignment webhook that was late or
  // lost leaves the mirror naming somebody else, and against that a human who was already there
  // before the request reads as a takeover — the hand-back refuses and the caller is told the
  // conversation stayed with a person who never arrived. /reset reconciles from live first; the
  // console and MCP callers do not.
  test("a stale mirror does not turn the sitting holder into a takeover", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      // What the mirror believes, and it is wrong: nobody told us about this assignment.
      data: { assigneeType: "User", assigneeId: 31 },
    });
    // What Chatwoot says, before and after the status call alike.
    const stub = makeStub({ assigneeType: "User", assigneeId: 99 });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(outcome).toBe("returned");
    expect(stub.calls.assignAgentBot).toEqual([501]);
    expect(stub.calls.unassignConversation).toBe(0);
  });

  // A payload that names a person and does not identify them. `parseLiveConversation` accepts that
  // shape for "User" on purpose, so the compare has to read the TYPE: against a null id it answered
  // "nobody moved" and unassigned the human who had just arrived.
  test("a human whose live id never arrived is still left holding it", async () => {
    const stub = makeStub({}, { assigneeType: "User", assigneeId: null });
    const outcome = await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.unassignConversation).toBe(0);
    // And reported as such: "returned" would be the same disagreement one step later.
    expect(outcome).toBe("taken-over");
  });

  // "User" and "AgentBot" are separate id namespaces in Chatwoot, so the comparison is the whole
  // identity and not the number. Against the number alone, a human claiming a conversation a BOT of
  // the same id was holding reads as nobody having moved — and the hand-back removes them.
  test("a human with the same id as the bot that held it is not unassigned", async () => {
    await suDb.conversation.update({
      where: { id: convId },
      data: { assigneeType: "AgentBot", assigneeId: 7 },
    });
    const stub = makeStub(
      { assigneeType: "AgentBot", assigneeId: 7 },
      { assigneeType: "User", assigneeId: 7 },
    );
    await returnConversationToAgent(
      ctx(tenant),
      convId,
      { makeClient: stub.makeClient },
      appDb,
    );
    expect(stub.calls.unassignConversation).toBe(0);
    const row = await suDb.conversation.findUnique({
      where: { id: convId },
      select: { assigneeType: true, assigneeId: true },
    });
    expect(row?.assigneeType).toBe("User");
    expect(row?.assigneeId).toBe(7);
  });
});

describe.skipIf(!dbUp)(
  "tier-3 analytics KPIs/timeseries + documents + audit",
  () => {
    let tenant = 0n;
    let instanceId = 0n;

    beforeAll(async () => {
      tenant = (
        await suDb.tenant.create({
          data: { name: "T3M", slug: `t3m-${process.pid}` },
        })
      ).id;
      instanceId = (
        await seedChatwootInstance(suDb, {
          tenantId: tenant,
          baseUrl: "https://203.0.113.10",
          accountId: 77,
          adminToken: encryptJson("x"),
        })
      ).id;
      // one bot-resolved conversation + its usage row → involved=1, resolvedByBot=1
      const conv = await suDb.conversation.create({
        data: {
          tenantId: tenant,
          chatwootInstanceId: instanceId,
          chatwootConversationId: 1,
          status: "resolved",
          assigneeType: "AgentBot",
          // NOTE: "the bot handled it and closed it" is RECORDED, not inferred from status + assignee,
          // which also matches a follow-up closing out a silent lead and Chatwoot resolving on
          // inactivity.
          resolvedBy: "agent",
          threadId: `${tenant}:${instanceId}:1`,
        },
      });
      await suDb.llmUsage.create({
        data: {
          tenantId: tenant,
          conversationId: conv.id,
          model: "gpt-4o-mini",
          promptTokens: 10,
          completionTokens: 5,
        },
      });
      await suDb.issuedDocument.create({
        data: {
          tenantId: tenant,
          title: "Orçamento",
          number: 1,
          idempotencyKey: "k1",
          status: "READY",
          snapshot: {},
        },
      });
    });

    afterAll(async () => {
      if (!tenant) return;
      for (const tbl of [
        "llm_usage",
        "conversations",
        "chatwoot_instances",
        "issued_documents",
        "document_templates",
        "audit_logs",
      ]) {
        await suDb.$executeRawUnsafe(
          `DELETE FROM ${tbl} WHERE tenant_id = ${tenant}`,
        );
      }
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenant}`);
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    test("KPIs: involvement/resolution/automation from local data", async () => {
      const kpis = await getKpis(ctx(tenant), {}, appDb);
      expect(kpis.totalConversations).toBe(1);
      expect(kpis.involved).toBe(1);
      expect(kpis.resolvedByBot).toBe(1);
      expect(kpis.resolvedBeforeTracking).toBe(0);
      expect(kpis.involvementRate).toBe(1);
      expect(kpis.resolutionRate).toBe(1);
      expect(kpis.automationRate).toBe(1);
    });

    test("timeseries returns a daily cost bucket", async () => {
      const { points } = await getTimeseries(ctx(tenant), {}, appDb);
      expect(points.length).toBeGreaterThanOrEqual(1);
      const total = points.reduce((a, p) => a + p.calls, 0);
      expect(total).toBeGreaterThanOrEqual(1);
      // The single usage row is tied to one conversation → distinct-conversation count is 1.
      const convs = points.reduce((a, p) => a + p.conversations, 0);
      expect(convs).toBe(1);
    });

    test("issued documents list + revoke", async () => {
      const list = await listIssuedDocuments(ctx(tenant), {}, appDb);
      expect(list).toHaveLength(1);
      expect(list[0]?.title).toBe("Orçamento");
      // No template row behind it, so the prefix is absent and the number pads on its own.
      expect(list[0]?.number).toBe("0001");
      await revokeIssuedDocument(
        ctx(tenant),
        BigInt(list[0]?.id as string),
        appDb,
      );
      const after = await listIssuedDocuments(ctx(tenant), {}, appDb);
      expect(after[0]?.revoked).toBe(true);
    });

    test("audit: record then list (RLS-scoped)", async () => {
      await runScopedOn(appDb, ctx(tenant), (db: ScopedDb) =>
        recordAudit(db, tenant, {
          action: syntheticAction("test.action"),
          target: "thing",
        }),
      );
      const page = await listAudit(ctx(tenant), {}, appDb);
      expect(page.entries.some((e) => e.action === "test.action")).toBe(true);
    });
  },
);

describe("normalizeTimeZone", () => {
  test("keeps a valid IANA zone; ABSENT means UTC", () => {
    expect(normalizeTimeZone("America/Sao_Paulo")).toBe("America/Sao_Paulo");
    expect(normalizeTimeZone(undefined)).toBe("UTC");
  });

  test("a zone the caller SENT and this cannot read is refused, not replaced", () => {
    // NOTE: refused, not read as "UTC": one typo (`America/Sao_Paolo`) would bucket the dashboard a
    // day off with no way for the caller to tell.
    for (const bad of ["", "Not/AZone", "America/Sao_Paolo", "UTC+3"]) {
      let err: unknown = null;
      try {
        normalizeTimeZone(bad);
      } catch (e) {
        err = e;
      }
      expect(`${bad}: ${err === null ? "accepted" : "refused"}`).toBe(
        `${bad}: refused`,
      );
      expect((err as AppError).statusCode).toBe(400);
      expect((err as AppError).field).toBe("tz");
    }
  });
});

// The recurring "21h BRT shows usage on tomorrow (00h UTC)" bug: a turn at 23h local (02h UTC the
// next day) must bucket on the LOCAL day, not the UTC day. Proven by querying the same row in two
// zones and asserting the day key shifts.
describe.skipIf(!dbUp)("timeseries day bucketing respects timezone", () => {
  let tenant = 0n;

  beforeAll(async () => {
    tenant = (
      await suDb.tenant.create({
        data: { name: "TZ", slug: `tz-${process.pid}` },
      })
    ).id;
    // 2026-06-19T02:00:00Z === 2026-06-18 23:00 in America/Sao_Paulo (UTC-3, no DST).
    await suDb.llmUsage.create({
      data: {
        tenantId: tenant,
        model: "gpt-4o-mini",
        promptTokens: 1,
        createdAt: new Date("2026-06-19T02:00:00.000Z"),
      },
    });
  });

  afterAll(async () => {
    if (!tenant) return;
    await suDb.$executeRawUnsafe(
      `DELETE FROM llm_usage WHERE tenant_id = ${tenant}`,
    );
    await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenant}`);
  });

  test("UTC buckets on 06-19; America/Sao_Paulo buckets on 06-18", async () => {
    // A month around the row: a window that long is read by day.
    const june = {
      since: new Date("2026-06-01T00:00:00Z"),
      until: new Date("2026-07-01T00:00:00Z"),
    };
    const { points: utc } = await getTimeseries(
      ctx(tenant),
      { ...june, tz: "UTC" },
      appDb,
    );
    expect(utc).toHaveLength(1);
    expect(utc[0]?.bucket).toBe("2026-06-19");

    const { points: brt } = await getTimeseries(
      ctx(tenant),
      { ...june, tz: "America/Sao_Paulo" },
      appDb,
    );
    expect(brt).toHaveLength(1);
    expect(brt[0]?.bucket).toBe("2026-06-18");
  });
});
