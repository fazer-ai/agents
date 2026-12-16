import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { NormalizedChatwootEvent } from "@/modules/chatwoot/types";
import { getConversationDetail } from "@/modules/conversations/service";
import {
  followUpHandler,
  registerFollowUpHandlers,
} from "@/modules/followups/handlers";
import {
  personReplyInstant,
  stampSilenceReset,
} from "@/modules/followups/silence-reset";
import { type ClaimedJob, enqueueJob } from "@/modules/scheduler/service";
import { getJobHandler } from "@/modules/scheduler/worker";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";
import { burnSchedulerJobId } from "../utils/scheduler";

// O RELÓGIO DE SILÊNCIO DO FOLLOW-UP RECOMEÇA QUANDO A CONVERSA CHEGA ÀS MÃOS DO BOT. O tempo em que
// uma pessoa segurou a conversa não é silêncio que o bot persiga: contado, ele deixava todos os passos
// vencidos na devolução, e o passo 1 rodava no minuto seguinte. Os três leitores (a varredura, o
// re-check do handler e a estimativa do console) têm que dizer a mesma coisa sobre a mesma linha.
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

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
const STEP_MIN = 30;
const INBOX = 2028;

let tenantId = 0n;
let instanceId = 0n;
let inboxId = 0n;
let sweepJobId = 0n;

function threadOf(convId: number): string {
  return `${tenantId}:${instanceId}:${convId}`;
}

function ctx() {
  return { tenantId, userId: null, role: "TENANT_ADMIN" as const };
}

// A conversa do relato: o cliente falou há dois dias, o bot respondeu, e uma pessoa a segura desde
// então (atribuída a um User, `open`).
async function seedHeldByPerson(convId: number) {
  const spokeAt = new Date(Date.now() - 2 * DAY_MS);
  return suDb.conversation.create({
    data: {
      tenantId,
      chatwootInstanceId: instanceId,
      inboxId,
      chatwootConversationId: convId,
      status: "open",
      assigneeType: "User",
      assigneeId: 9,
      threadId: threadOf(convId),
      lastEventAt: spokeAt,
      lastInboundAt: spokeAt,
      lastRepliedAt: new Date(spokeAt.getTime() + MIN),
      lastRepliedMessageId: 1,
    },
    select: { id: true },
  });
}

// A devolução, como a automação do Chatwoot a faz e o espelho a grava: desatribuída e `pending`.
async function handBack(id: bigint) {
  await suDb.conversation.update({
    where: { id },
    data: { status: "pending", assigneeType: null, assigneeId: null },
  });
}

async function resetOf(id: bigint): Promise<Date | null> {
  const c = await suDb.conversation.findUniqueOrThrow({
    where: { id },
    select: { silenceResetAt: true },
  });
  return c.silenceResetAt;
}

async function runSweep(): Promise<void> {
  const sweep = getJobHandler("FOLLOWUP_SWEEP");
  if (!sweep) throw new Error("unreachable: registerFollowUpHandlers ran");
  await sweep(
    {
      id: sweepJobId,
      tenantId,
      kind: "FOLLOWUP_SWEEP",
      payload: {},
      attempts: 0,
      claimSeq: 0,
    },
    appDb,
  );
}

async function followUpRow(convId: number) {
  return suDb.schedulerJob.findFirst({
    where: {
      tenantId,
      kind: "FOLLOWUP",
      dedupeKey: `followup:${threadOf(convId)}`,
    },
    select: { id: true, status: true, runAt: true, payload: true },
  });
}

describe.skipIf(!dbUp)(
  "follow-up: o silêncio recomeça quando a conversa chega ao bot",
  () => {
    beforeAll(async () => {
      sweepJobId = await burnSchedulerJobId(suDb);
      const t = await suDb.tenant.create({
        data: { name: "FU2028", slug: `fu2028-${process.pid}` },
      });
      tenantId = t.id;
      const inst = await seedChatwootInstance(suDb, {
        tenantId,
        accountId: 5,
        baseUrl: "https://chat.example.com",
        adminToken: encryptJson("ADMIN"),
      });
      instanceId = inst.id;
      const llmKey = await suDb.vaultEntry.create({
        data: { tenantId, name: "llm", secret: encryptJson("sk-test") },
        select: { id: true },
      });
      const agent = await suDb.agent.create({
        data: {
          tenantId,
          name: "fu2028",
          systemPrompt: "Você é prestativa.",
          mode: "production",
          followUpArmedAt: new Date(Date.now() - 30 * DAY_MS),
          modelConfig: {
            provider: "openai",
            model: "gpt-4o-mini",
            credentialRef: `vault:${llmKey.id}`,
          },
          settings: {
            followUp: {
              enabled: true,
              steps: [
                {
                  delayValue: STEP_MIN,
                  delayUnit: "minutes",
                  instructions: "a",
                },
                { delayValue: 2, delayUnit: "hours", instructions: "b" },
              ],
            },
          },
        },
      });
      const inbox = await suDb.inbox.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootInboxId: INBOX,
          name: "fu2028",
          agentId: agent.id,
          channelType: "Channel::Api",
        },
      });
      inboxId = inbox.id;
      registerFollowUpHandlers();
    });

    afterAll(async () => {
      if (tenantId) {
        for (const table of [
          "scheduler_jobs",
          "conversations",
          "inboxes",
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

    test("a devolução carimba o instante e a varredura não arma passo vencido", async () => {
      const c = await seedHeldByPerson(202_801);
      expect(await resetOf(c.id)).toBeNull();
      const before = Date.now();
      await handBack(c.id);
      const at = await resetOf(c.id);
      expect(at).not.toBeNull();
      expect((at as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
      await runSweep();
      expect(await followUpRow(202_801)).toBeNull();
    });

    // O par de controle: a mesma conversa, já do bot sem ter passado por ninguém, É armada. Sem ele, o
    // teste acima passaria também com uma varredura que não arma nada.
    test("a mesma conversa parada, sempre do bot, é armada", async () => {
      const spokeAt = new Date(Date.now() - 2 * DAY_MS);
      await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId,
          chatwootConversationId: 202_802,
          status: "pending",
          threadId: threadOf(202_802),
          lastEventAt: spokeAt,
          lastInboundAt: spokeAt,
          lastRepliedAt: new Date(spokeAt.getTime() + MIN),
          lastRepliedMessageId: 1,
        },
      });
      await runSweep();
      expect((await followUpRow(202_802))?.status).toBe("PENDING");
    });

    test("só a desatribuição, já em pending, também é devolução", async () => {
      const c = await seedHeldByPerson(202_803);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { status: "pending" },
      });
      expect(await resetOf(c.id)).toBeNull();
      await suDb.conversation.update({
        where: { id: c.id },
        data: { assigneeType: null, assigneeId: null },
      });
      expect(await resetOf(c.id)).not.toBeNull();
    });

    test("resolvida e reaberta sem mensagem do cliente carimba; open → pending também", async () => {
      const c = await seedHeldByPerson(202_804);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { status: "resolved", assigneeType: null, assigneeId: null },
      });
      expect(await resetOf(c.id)).toBeNull();
      await suDb.conversation.update({
        where: { id: c.id },
        data: { status: "pending" },
      });
      expect(await resetOf(c.id)).not.toBeNull();
    });

    test("o que não muda o dono não carimba: etiqueta, outra coluna, pending → pending, e a criação", async () => {
      const spokeAt = new Date(Date.now() - DAY_MS);
      const c = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId,
          chatwootConversationId: 202_805,
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: 5,
          threadId: threadOf(202_805),
          lastInboundAt: spokeAt,
        },
        select: { id: true },
      });
      expect(await resetOf(c.id)).toBeNull();
      await suDb.conversation.update({
        where: { id: c.id },
        data: { labels: ["x"], status: "pending", lastEventAt: new Date() },
      });
      // AgentBot → ninguém continua sendo do bot.
      await suDb.conversation.update({
        where: { id: c.id },
        data: { assigneeType: null, assigneeId: null },
      });
      expect(await resetOf(c.id)).toBeNull();
      // Uma pessoa que pega a conversa não é devolução.
      await suDb.conversation.update({
        where: { id: c.id },
        data: { assigneeType: "User", assigneeId: 3 },
      });
      expect(await resetOf(c.id)).toBeNull();
    });

    test("o job armado antes do atendimento não dispara no re-check logo depois da volta", async () => {
      const c = await seedHeldByPerson(202_806);
      // NOTE: O passo 1 já tinha rodado antes do atendimento: pelo relógio antigo o episódio está gasto.
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastFollowUpAt: new Date(Date.now() - DAY_MS) },
      });
      const jobId = await enqueueJob({
        tenantId,
        kind: "FOLLOWUP",
        dedupeKey: `followup:${threadOf(202_806)}`,
        runAt: new Date(),
        payload: { threadId: threadOf(202_806) },
        rearm: "new-work",
        base: suDb,
      });
      await handBack(c.id);
      const reset = (await resetOf(c.id)) as Date;
      const claimed: ClaimedJob = {
        id: jobId,
        tenantId,
        kind: "FOLLOWUP",
        payload: { threadId: threadOf(202_806) },
        attempts: 0,
        claimSeq: 0,
      };
      const out = await followUpHandler(claimed, appDb, {
        makeModel: () => {
          throw new Error("o modelo não pode ser chamado");
        },
      });
      expect(out.outcome).toBe("reschedule");
      const runAt = (out as { runAt: Date }).runAt.getTime();
      expect(runAt).toBe(reset.getTime() + STEP_MIN * MIN);
    });

    // A escada que já tinha rodado antes do atendimento: pelo relógio antigo o episódio está gasto (o
    // último follow-up é mais novo que a última palavra), e a volta abre um novo, do passo 1.
    test("escada gasta antes do atendimento recomeça do passo 1, contado da volta", async () => {
      const c = await seedHeldByPerson(202_810);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { lastFollowUpAt: new Date(Date.now() - DAY_MS) },
      });
      await handBack(c.id);
      const returnedAt = new Date(Date.now() - (STEP_MIN + 1) * MIN);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { silenceResetAt: returnedAt },
      });
      // Um follow-up que morreu no episódio ANTIGO não fecha o novo que a volta abriu.
      const old = await suDb.conversation.findUniqueOrThrow({
        where: { id: c.id },
        select: { lastRepliedAt: true },
      });
      await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "FOLLOWUP",
          dedupeKey: `followup:${threadOf(202_810)}`,
          status: "DEAD",
          runAt: new Date(Date.now() - DAY_MS),
          payload: {
            threadId: threadOf(202_810),
            episode: String((old.lastRepliedAt as Date).getTime()),
          },
        },
      });
      const d = await getConversationDetail(ctx(), c.id, appDb);
      expect(d.followUp?.nextStep).toBe(1);
      expect(d.followUp?.nextRunAt).toBe(
        new Date(returnedAt.getTime() + STEP_MIN * MIN).toISOString(),
      );
      await runSweep();
      const row = await followUpRow(202_810);
      expect(row?.status).toBe("PENDING");
      expect((row?.payload as { episode?: string } | undefined)?.episode).toBe(
        String(returnedAt.getTime()),
      );
    });

    // A cerca de ativação lê a última PALAVRA, não a devolução: uma conversa cuja última palavra é de
    // antes de o follow-up ser ligado continua fora, mesmo devolvida depois.
    test("a cerca de ativação não se move com a devolução", async () => {
      const spokeAt = new Date(Date.now() - 40 * DAY_MS);
      const c = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId,
          chatwootConversationId: 202_811,
          status: "open",
          assigneeType: "User",
          assigneeId: 9,
          threadId: threadOf(202_811),
          lastEventAt: spokeAt,
          lastInboundAt: spokeAt,
          lastRepliedAt: spokeAt,
          lastRepliedMessageId: 1,
        },
        select: { id: true },
      });
      await handBack(c.id);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { silenceResetAt: new Date(Date.now() - DAY_MS) },
      });
      await runSweep();
      expect(await followUpRow(202_811)).toBeNull();
      const d = await getConversationDetail(ctx(), c.id, appDb);
      expect(d.followUp?.nextRunAt ?? null).toBeNull();
      const jobId = await enqueueJob({
        tenantId,
        kind: "FOLLOWUP",
        dedupeKey: `followup:${threadOf(202_811)}`,
        runAt: new Date(),
        payload: { threadId: threadOf(202_811) },
        rearm: "new-work",
        base: suDb,
      });
      const out = await followUpHandler(
        {
          id: jobId,
          tenantId,
          kind: "FOLLOWUP",
          payload: { threadId: threadOf(202_811) },
          attempts: 0,
          claimSeq: 0,
        },
        appDb,
        {
          makeModel: () => {
            throw new Error("o modelo não pode ser chamado");
          },
        },
      );
      expect(out.outcome).toBe("done");
    });

    test("a estimativa do console conta o passo 1 a partir da volta", async () => {
      const c = await seedHeldByPerson(202_807);
      await handBack(c.id);
      const reset = (await resetOf(c.id)) as Date;
      const d = await getConversationDetail(ctx(), c.id, appDb);
      expect(d.followUp?.nextStep).toBe(1);
      expect(d.followUp?.nextRunAt).toBe(
        new Date(reset.getTime() + STEP_MIN * MIN).toISOString(),
      );
    });

    // A devolução move um silêncio que existe, não cria um: uma conversa em que ninguém falou (só um
    // envio proativo nosso) continua fora da escada, como antes.
    test("a devolução de uma conversa sem diálogo não abre silêncio", async () => {
      const c = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId,
          chatwootConversationId: 202_808,
          status: "open",
          assigneeType: "User",
          assigneeId: 9,
          threadId: threadOf(202_808),
          lastEventAt: new Date(Date.now() - 2 * DAY_MS),
          lastProactiveAt: new Date(Date.now() - 2 * DAY_MS),
        },
        select: { id: true },
      });
      await handBack(c.id);
      await suDb.conversation.update({
        where: { id: c.id },
        data: { silenceResetAt: new Date(Date.now() - DAY_MS) },
      });
      await runSweep();
      expect(await followUpRow(202_808)).toBeNull();
      const d = await getConversationDetail(ctx(), c.id, appDb);
      expect(d.followUp?.nextRunAt ?? null).toBeNull();
    });

    test("a resposta de uma pessoa com a conversa ainda do bot zera o relógio, e só para a frente", async () => {
      const spokeAt = new Date(Date.now() - 2 * DAY_MS);
      const c = await suDb.conversation.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          inboxId,
          chatwootConversationId: 202_809,
          status: "pending",
          threadId: threadOf(202_809),
          lastEventAt: spokeAt,
          lastInboundAt: spokeAt,
          lastRepliedAt: new Date(spokeAt.getTime() + MIN),
          lastRepliedMessageId: 1,
        },
        select: { id: true },
      });
      const personAt = new Date(Date.now() - 5 * MIN);
      await stampSilenceReset(appDb, tenantId, c.id, personAt);
      await stampSilenceReset(
        appDb,
        tenantId,
        c.id,
        new Date(personAt.getTime() - DAY_MS),
      );
      expect((await resetOf(c.id))?.getTime()).toBe(personAt.getTime());
      await runSweep();
      expect(await followUpRow(202_809)).toBeNull();
      const d = await getConversationDetail(ctx(), c.id, appDb);
      expect(d.followUp?.nextRunAt).toBe(
        new Date(personAt.getTime() + STEP_MIN * MIN).toISOString(),
      );
    });
  },
);

describe("personReplyInstant: quem conta como pessoa", () => {
  const at = new Date("2026-12-12T12:33:00Z");
  const ev = (message: Record<string, unknown>) =>
    ({
      event: "message_created",
      conversationId: 1,
      lastActivityAt: null,
      message: { createdAt: at, ...message },
    }) as unknown as NormalizedChatwootEvent;

  test("uma pessoa pelo compositor ou pelo celular", () => {
    expect(personReplyInstant(ev({}), "composer")?.getTime()).toBe(
      at.getTime(),
    );
    expect(personReplyInstant(ev({}), "device")?.getTime()).toBe(at.getTime());
  });

  test("o que não é pessoa: sem rota, envio da plataforma, escrita do motor", () => {
    expect(personReplyInstant(ev({}), null)).toBeNull();
    expect(
      personReplyInstant(ev({ platformSent: true }), "composer"),
    ).toBeNull();
    expect(personReplyInstant(ev({ sendId: "abc" }), "composer")).toBeNull();
  });
});
