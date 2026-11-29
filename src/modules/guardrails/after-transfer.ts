// The after-transfer notice (docs/guardrails-after-transfer.md): the operator's fixed text for a message
// the input checks trip on once the conversation is with the team. Nothing is generated or reassigned.
import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { chatwootThreadId } from "@/graph/checkpointer";
import type { createChatModel } from "@/graph/models";
import { resolveLangfuseConfig } from "@/graph/observability";
import type { UsagePersist } from "@/graph/usage";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { literalForChatwoot } from "@/modules/chatwoot/liquid";
import {
  type ChatwootMessageRow,
  chatwootMessageListLength,
  parseChatwootMessages,
} from "@/modules/chatwoot/messages";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import { readDebounceConfig } from "@/modules/debounce/settings";
import { readDebugModes } from "@/modules/flowlog/debug-mode";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { type ClaimedJob, enqueueJob } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import { tryResolveApiKeyEntry } from "@/modules/vault/service";
import { buildGuardrailGate, type GuardrailReport, scoresLine } from "./gate";
import {
  afterTransferNoticeActive,
  type GuardrailsConfig,
  guardrailCredentialRef,
  readGuardrailsConfig,
} from "./settings";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export function afterTransferDedupeKey(
  instanceId: bigint,
  conversationId: number,
): string {
  return `after-transfer:${instanceId}:${conversationId}`;
}

// The conversation is with the team: open, and no bot holds it. `pending` under another bot, a
// resolved and a snoozed conversation are somebody else's silence, not a transfer.
export function withTheTeam(c: {
  status: string | null;
  assigneeType: string | null;
}): boolean {
  return c.status === "open" && c.assigneeType !== "AgentBot";
}

// How many of the customer's unanswered messages one screening reads, newest last.
export const AFTER_TRANSFER_BURST_MAX = 10;

// The customer's messages nobody answered yet, as one text: the run at the end of the conversation,
// back to the last message somebody SENT them. Notes and activity lines answer nothing and do not
// end the run. A voice note is read by its transcription when Chatwoot carries one.
export function unansweredBurst(rows: readonly ChatwootMessageRow[]): string {
  const texts: string[] = [];
  for (const m of rows.toReversed()) {
    if (m.private || m.messageType === "activity" || m.imported) continue;
    if (m.messageType !== "incoming") break;
    if (m.isReaction) continue;
    const text = (m.content || m.transcribedText || "").trim();
    if (text !== "") texts.unshift(text);
    if (texts.length === AFTER_TRANSFER_BURST_MAX) break;
  }
  return texts.join("\n");
}

// Arms one screening for a customer message that met a closed ownership gate. Called by the webhook
// gate and by the debounce flush's gate exit, which are the two places such a message ends in
// silence. One row per conversation, pushed forward by every new message, so a burst is judged once.
// Returns whether a job was armed. Never throws: the gates that call it have their own work to finish.
export async function armAfterTransferScreen(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentId: bigint | null;
  status: string | null;
  assigneeType: string | null;
  // The agent row when the caller already holds it; read here otherwise.
  agent?: { enabled: boolean; mode: string; settings: unknown } | null;
  base?: PrismaClient;
  now?: () => Date;
}): Promise<boolean> {
  if (p.agentId === null || !withTheTeam(p)) return false;
  const base = p.base ?? basePrisma;
  try {
    const agentId = p.agentId;
    const agent =
      p.agent ??
      (await runScopedOn(base, sysCtx(p.tenantId), (db) =>
        db.agent.findUnique({
          where: { id: agentId },
          select: { enabled: true, mode: true, settings: true },
        }),
      ));
    if (!agent?.enabled || isMonitoring(agent.mode)) return false;
    if (!afterTransferNoticeActive(readGuardrailsConfig(agent.settings)))
      return false;
    const debounce = readDebounceConfig(agent.settings);
    const waitMs = debounce.enabled ? debounce.windowSeconds * 1000 : 0;
    await enqueueJob({
      tenantId: p.tenantId,
      kind: "AFTER_TRANSFER_SCREEN",
      dedupeKey: afterTransferDedupeKey(p.instanceId, p.conversationId),
      runAt: new Date((p.now?.() ?? new Date()).getTime() + waitMs),
      payload: {
        instanceId: String(p.instanceId),
        conversationId: p.conversationId,
      },
      rearm: "new-work",
      base,
    });
    return true;
  } catch (e) {
    logger.error(
      { err: e },
      "after-transfer notice: could not arm the screening (conv=%s), the message is not screened",
      String(p.conversationId),
    );
    return false;
  }
}

// The same judge as the input direction, with what a trip DOES replaced: the fixed text, whatever
// the input action says, and no hold on failure, since the conversation is already with the team.
export function noticeScreeningConfig(g: GuardrailsConfig): GuardrailsConfig {
  return {
    ...g,
    onFailure: "pass",
    input: {
      ...g.input,
      action: "template",
      templateMessage: g.input.afterTransfer.message,
    },
  };
}

// What the team reads beside the notice. Model text is escaped by the caller.
export function noticeNote(r: GuardrailReport | null): string {
  const categories = r?.categories?.join(", ") || "política";
  const why = r?.scores?.length
    ? scoresLine(r.scores)
    : (r?.rationale ?? "").trim();
  return [
    `Aviso após transferência: a mensagem do cliente disparou o guardrail de entrada (${categories}).${why ? ` ${why}` : ""}`,
    "O cliente recebeu o texto fixo configurado. A conversa continua com a equipe.",
  ].join("\n\n");
}

export interface AfterTransferDeps {
  makeClient?: LoadChatwootClientDeps["makeClient"];
  makeModel?: typeof createChatModel;
  persistUsage?: UsagePersist;
  decisionFetch?: typeof fetch;
  now?: () => Date;
}

export async function afterTransferScreenHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: AfterTransferDeps = {},
): Promise<JobResult> {
  const p = job.payload as Record<string, unknown>;
  const instanceId =
    typeof p.instanceId === "string" ? parseDbId(p.instanceId) : null;
  const conversationId =
    typeof p.conversationId === "number" ? p.conversationId : null;
  if (instanceId === null || conversationId === null)
    return { outcome: "done" };
  const tenantId = job.tenantId;
  const now = deps.now ?? (() => new Date());
  const loaded = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: {
        id: true,
        inboxId: true,
        status: true,
        assigneeType: true,
        testActivatedAt: true,
        afterTransferNoticeAt: true,
      },
    });
    if (!conv?.inboxId) return null;
    const inbox = await db.inbox.findUnique({
      where: { id: conv.inboxId },
      select: { agentId: true },
    });
    if (!inbox?.agentId) return null;
    const agent = await db.agent.findUnique({
      where: { id: inbox.agentId },
      select: { id: true, enabled: true, mode: true, settings: true },
    });
    if (!agent) return null;
    const bot = await db.chatwootAgentBot.findUnique({
      where: {
        tenantId_chatwootInstanceId_agentId: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId: agent.id,
        },
      },
      select: {
        accessToken: true,
        instance: { select: { disconnectedAt: true } },
      },
    });
    const cfg = readGuardrailsConfig(agent.settings);
    // The key is read only for a screening that will run: every earlier exit decrypts nothing.
    const ref = guardrailCredentialRef(cfg);
    const key =
      ref && afterTransferNoticeActive(cfg)
        ? await tryResolveApiKeyEntry(db, ref)
        : null;
    return {
      conv,
      agent,
      bot,
      cfg,
      apiKey: key?.state === "ok" ? key.secret : "",
      credentialBaseUrl: key?.state === "ok" ? key.baseUrl : null,
      langfuseCfg: await resolveLangfuseConfig(db, tenantId),
    };
  });
  if (!loaded) return { outcome: "done" };
  const { conv, agent, bot, cfg } = loaded;
  // Everything the arming asked, asked again: the job waited out a window, and the operator may have
  // switched the notice or the agent off, or the conversation may have come back to the bot.
  if (!agent.enabled || isMonitoring(agent.mode)) return { outcome: "done" };
  if (isTestSilenced(agent.mode, conv.testActivatedAt))
    return { outcome: "done" };
  if (!afterTransferNoticeActive(cfg)) return { outcome: "done" };
  if (!withTheTeam(conv)) return { outcome: "done" };
  const notice = cfg.input.afterTransfer;
  const intervalMs = notice.intervalMinutes * 60_000;
  const since = conv.afterTransferNoticeAt;
  // Inside the interval nothing is screened either: that is the bound on what the notice costs.
  if (since !== null && now().getTime() - since.getTime() < intervalMs)
    return { outcome: "done" };
  if (!bot || bot.instance.disconnectedAt !== null) return { outcome: "done" };
  const client: ChatwootClient = await loadChatwootClient(
    tenantId,
    instanceId,
    {
      base,
      botToken: decryptJson<string>(bot.accessToken),
      ...(deps.makeClient ? { makeClient: deps.makeClient } : {}),
    },
  );
  // Who holds it NOW, read live: the mirror can be a webhook behind. Unreadable throws, so the job
  // retries instead of guessing.
  const live = parseLiveConversation(
    await client.getConversation(conversationId),
  );
  if (!live)
    throw new Error("after-transfer notice: the conversation did not read");
  if (!withTheTeam(live)) return { outcome: "done" };
  const raw = await client.getMessages(conversationId);
  const rows = parseChatwootMessages(raw);
  if (chatwootMessageListLength(raw) !== rows.length)
    throw new Error(
      "after-transfer notice: the conversation's messages did not read",
    );
  const text = unansweredBurst(rows);
  if (text === "") return { outcome: "done" };

  // The tenant's half of the debug modes is about what leaves for Langfuse, which this line never does.
  const debug = readDebugModes(agent.settings, null, now());
  const flow: FlowContext = {
    tenantId,
    turnId: crypto.randomUUID(),
    source: "inbox",
    conversationId: conv.id,
    agentId: agent.id,
    inboxId: conv.inboxId,
    threadId: chatwootThreadId(tenantId, instanceId, conversationId),
    base,
    fullDetail: debug.fullDetail,
  };
  let report: GuardrailReport | null = null;
  const decision = await buildGuardrailGate({
    cfg: noticeScreeningConfig(cfg),
    apiKey: loaded.apiKey,
    credentialBaseUrl: loaded.credentialBaseUrl,
    announce: (r) => {
      report = r;
    },
    flow,
    logValues: debug.logToolValues,
    makeModel: deps.makeModel,
    persistUsage: deps.persistUsage,
    decisionFetch: deps.decisionFetch,
    langfuseCfg: loaded.langfuseCfg,
  })("input", text);
  // A judge that ran and could not answer is worth another try, the scheduler's own, with its backoff
  // and its budget. One that never left this process (no key, a model that will not build) would only
  // fail the same way. The gate already wrote the line an operator reads.
  if (decision.kind === "unavailable" && decision.modelRan)
    throw new Error("after-transfer notice: the screening could not judge");
  if (decision.kind !== "replaced") return { outcome: "done" };

  // The claim on this interval, before the send: two runs of the same conversation (a message that
  // arrived while the first one screened re-arms the row) both reach here, and one notice goes out.
  const at = now();
  const claimed = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.updateMany({
      where: {
        id: conv.id,
        OR: [
          { afterTransferNoticeAt: null },
          {
            afterTransferNoticeAt: {
              lte: new Date(at.getTime() - intervalMs),
            },
          },
        ],
      },
      data: { afterTransferNoticeAt: at },
    }),
  );
  if (claimed.count === 0) return { outcome: "done" };
  try {
    // The operator's own text, sent as written (it keeps Chatwoot's Liquid, like the template).
    await client.sendMessage(conversationId, notice.message);
  } catch (e) {
    // Given back, so the retry is not refused by the interval of a notice nobody received.
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.updateMany({
        where: { id: conv.id, afterTransferNoticeAt: at },
        data: { afterTransferNoticeAt: since },
      }),
    );
    throw e;
  }
  // From here the customer has the notice: a note or a label that fails is logged and does not fail
  // the job, whose retry would be refused by the interval anyway.
  let noted = true;
  try {
    await client.sendPrivateNote(
      conversationId,
      literalForChatwoot(noticeNote(report)),
    );
  } catch (e) {
    noted = false;
    logger.warn(
      { err: e },
      "after-transfer notice: the private note was not posted (conv=%s)",
      String(conversationId),
    );
  }
  let labeled: boolean | null = null;
  if (notice.label !== null) {
    try {
      const current = await client.getConversationLabels(conversationId);
      if (!current.includes(notice.label))
        await client.setConversationLabels(conversationId, [
          ...current,
          notice.label,
        ]);
      labeled = true;
    } catch (e) {
      labeled = false;
      logger.warn(
        { err: e },
        "after-transfer notice: the label was not applied (conv=%s)",
        String(conversationId),
      );
    }
  }
  emitFlowEvent(flow, {
    stage: "guardrail",
    status: "ok",
    detail: {
      direction: "input",
      afterTransfer: true,
      outcome: "notice_sent",
      noted,
      ...(labeled === null ? {} : { labeled }),
    },
  });
  return { outcome: "done" };
}

let registered = false;
export function registerAfterTransferScreenJob(): void {
  if (registered) return;
  registered = true;
  // NOTE: wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("AFTER_TRANSFER_SCREEN", (job, base) =>
    afterTransferScreenHandler(job, base),
  );
}

registerAfterTransferScreenJob();
