import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { type AgentConfig, buildToolset } from "@/graph/prepare";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { CONTACT_AUTH_DEFAULTS } from "@/modules/contact-auth/settings";
import { CROSS_INBOX_CASE_DEFAULTS } from "@/modules/cross-inbox-case/settings";
import { HANDOFF_DEFAULTS } from "@/modules/handoff/settings";
import { __resetHandoffTargetsCache } from "@/modules/handoff/targets";
import { SEND_IMAGE_DEFAULTS } from "@/modules/images/settings";
import { KANBAN_DEFAULTS } from "@/modules/kanban/settings";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// Under "Let the AI choose", the list the turn hands the handoff tool is the conversation's inbox
// members (and the account's teams), the only list a pick resolves against. Asked of `buildToolset` with the native builder injected, so what
// is checked is the object the runtime passes on.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let app: PrismaClient | undefined;
let su: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}

const OWNER = { id: 1, name: "Dono do token" };
const MARIA = { id: 9, name: "Maria" };
const BRUNO = { id: 10, name: "Bruno" };
const MEMBERS: Record<number, Array<{ id: number; name: string }>> = {
  4: [MARIA],
  5: [BRUNO],
};
// Chatwoot knows conversation 76 is in inbox 4 and 77 in inbox 5. Conversation 78 cannot be read.
const LIVE_INBOX: Record<number, number> = { 76: 4, 77: 5 };
const client = {
  listAgents: async () => [OWNER, MARIA, BRUNO],
  getConversation: async (id: number) => {
    const inbox = LIVE_INBOX[id];
    if (inbox === undefined) throw new Error("chatwoot down");
    return { id, status: "open", inbox_id: inbox };
  },
  listInboxMembers: async (inboxId: number) => MEMBERS[inboxId] ?? [],
  listTeams: async () => [{ id: 3, name: "Suporte" }],
} as unknown as ChatwootClient;

function config(chatwootInboxId: number | null): AgentConfig {
  return {
    agentId: 1n,
    contactDbId: null,
    conversationDbId: null,
    chatwootInboxId,
    contactVoiceReply: null,
    documentSelections: [],
    handoffConfig: { ...HANDOFF_DEFAULTS, mode: "agent_choice" },
    kanbanConfig: KANBAN_DEFAULTS,
    contactAuth: CONTACT_AUTH_DEFAULTS,
    sendImageConfig: SEND_IMAGE_DEFAULTS,
    crossInboxCaseConfig: CROSS_INBOX_CASE_DEFAULTS,
    chatwootContactId: null,
    httpToolContext: {},
    codeToolDefs: [],
    httpToolDefs: [],
    integrationSelections: [],
    mcpSelections: [],
    nativeToolsAllow: undefined,
    ragConfig: undefined,
    timezone: "America/Sao_Paulo",
    toolGuidance: {},
    toolPreconditions: {},
    transferWithSummary: true,
  } as unknown as AgentConfig;
}

describe.skipIf(!dbUp)(
  "the AI's handoff list is the conversation's inbox",
  () => {
    let tenantId = 0n;
    let instanceId = 0n;
    beforeAll(async () => {
      const suDb = su as PrismaClient;
      tenantId = (
        await suDb.tenant.create({
          data: {
            name: "Membros da caixa",
            slug: `inbox-members-1941-${process.pid}`,
          },
        })
      ).id;
      instanceId = (
        await seedChatwootInstance(suDb, {
          tenantId,
          baseUrl: "https://203.0.113.42",
          accountId: 1941,
        })
      ).id;
    });
    afterAll(async () => {
      await su?.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenantId}`);
      await su?.$disconnect();
      await app?.$disconnect();
    });
    beforeEach(() => __resetHandoffTargetsCache());

    async function turnSees(
      chatwootInboxId: number | null,
      conversationId = 77,
    ): Promise<Record<string, unknown> | undefined> {
      let seen: Record<string, unknown> | undefined;
      await buildToolset(
        config(chatwootInboxId),
        {
          tenantId,
          instanceId,
          base: app as PrismaClient,
          client,
          conversationId,
          threadId: `t-1941-${chatwootInboxId}-${conversationId}-${process.pid}`,
        },
        {
          buildNativeTools: (native) => {
            seen = native as unknown as Record<string, unknown>;
            return [];
          },
        },
      );
      return seen;
    }

    test("each conversation is offered its own inbox's members", async () => {
      const inA = await turnSees(4, 76);
      expect(inA?.handoffTargets).toEqual({
        agents: [MARIA],
        teams: [{ id: 3, name: "Suporte" }],
      });
      const inB = await turnSees(5, 77);
      expect(inB?.handoffTargets).toEqual({
        agents: [BRUNO],
        teams: [{ id: 3, name: "Suporte" }],
      });
    });

    // A move between inboxes reaches the mirror only by webhook, which can be late or lost: the
    // mirror says inbox 4, Chatwoot says the conversation is in 5 now, and the list is inbox 5's.
    test("the inbox Chatwoot names now wins over a stale mirror", async () => {
      const seen = await turnSees(4, 77);
      expect(seen?.handoffTargets).toEqual({
        agents: [BRUNO],
        teams: [{ id: 3, name: "Suporte" }],
      });
    });

    // The mirror row may not know its inbox yet: the inbox read from Chatwoot gives the model its
    // members instead of nobody.
    test("a conversation whose inbox the mirror does not know is offered the members of the inbox Chatwoot names", async () => {
      const seen = await turnSees(null, 77);
      expect(seen?.handoffTargets).toEqual({
        agents: [BRUNO],
        teams: [{ id: 3, name: "Suporte" }],
      });
    });

    // Chatwoot cannot say where the conversation is: the mirror's inbox is the best word left, and
    // with no mirror inbox either, no agent is offered.
    test("when Chatwoot cannot be read, the mirror's inbox is used, and with none no agent is offered", async () => {
      const mirrored = await turnSees(4, 78);
      expect(mirrored?.handoffTargets).toEqual({
        agents: [MARIA],
        teams: [{ id: 3, name: "Suporte" }],
      });
      const unknown = await turnSees(null, 78);
      expect(unknown?.handoffTargets).toEqual({
        agents: [],
        teams: [{ id: 3, name: "Suporte" }],
      });
    });
  },
);
