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
import { withEntityLock } from "@/lib/locks";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import {
  ChatwootApiError,
  type ChatwootClient,
  ChatwootMissingTokenError,
} from "@/modules/chatwoot/client";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { literalForChatwoot } from "@/modules/chatwoot/liquid";
import {
  type ChatwootMessageRow,
  chatwootMessageListLength,
  parseChatwootMessages,
} from "@/modules/chatwoot/messages";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import {
  authorizeContact,
  contactAuthFlowEvent,
} from "@/modules/contact-auth/service";
import { readContactAuthConfig } from "@/modules/contact-auth/settings";
import { readDebounceConfig } from "@/modules/debounce/settings";
import { readDebugModes } from "@/modules/flowlog/debug-mode";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { type ClaimedJob, upsertJobRow } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  announceSpendCeiling,
  SPEND_CEILING_BURST_WINDOW_MS,
  spendCeilingVerdict,
} from "@/modules/spend-ceiling/service";
import { tryResolveApiKeyEntry } from "@/modules/vault/service";
import {
  buildGuardrailGate,
  type GuardrailReport,
  inputScreeningCallsProvider,
  scoresLine,
} from "./gate";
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
// end the run. A voice note is read by its transcription when Chatwoot carries one, and an email by
// its subject too, which is where a short one says everything.
export function unansweredBurst(rows: readonly ChatwootMessageRow[]): string {
  const texts: string[] = [];
  for (const m of rows.toReversed()) {
    if (m.private || m.messageType === "activity" || m.imported) continue;
    // A reaction answers nothing, whoever sent it: an operator's emoji on the report is not a reply.
    if (m.isReaction) continue;
    if (m.messageType !== "incoming") break;
    const text = [m.emailSubject ?? "", m.content || m.transcribedText || ""]
      .map((t) => t.trim())
      .filter((t) => t !== "")
      .join("\n");
    if (text !== "") texts.unshift(text);
    if (texts.length === AFTER_TRANSFER_BURST_MAX) break;
  }
  return texts.join("\n");
}

// Arms one screening for a customer message that met a closed ownership gate. Called by the webhook
// gate and by the debounce flush's gate exit, which are the two places such a message ends in
// silence. One row per conversation, pushed forward by every new message, so a burst is judged once,
// and never past the debounce's own ceiling counted from the burst's first message: a customer who
// keeps typing does not keep the screening from running. Returns whether a job was armed. Never
// throws: the gates that call it have their own work to finish.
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
    const nowMs = (p.now?.() ?? new Date()).getTime();
    const dedupeKey = afterTransferDedupeKey(p.instanceId, p.conversationId);
    await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      withEntityLock(db, `after-transfer-arm:${dedupeKey}`, async () => {
        const existing = await db.schedulerJob.findFirst({
          where: { kind: "AFTER_TRANSFER_SCREEN", dedupeKey },
          select: { status: true, payload: true },
        });
        // A waiting row is the burst this message joins. Anything else is finished business, or a
        // run already reading, and this message opens a new burst.
        const joined =
          existing?.status === "PENDING"
            ? (existing.payload as Record<string, unknown> | null)
                ?.burstStartedAt
            : null;
        const burstStartedAt = typeof joined === "number" ? joined : nowMs;
        const runAtMs = debounce.enabled
          ? Math.max(
              nowMs,
              Math.min(
                nowMs + debounce.windowSeconds * 1000,
                burstStartedAt + debounce.maxWindowSeconds * 1000,
              ),
            )
          : nowMs;
        await upsertJobRow(db, {
          tenantId: p.tenantId,
          kind: "AFTER_TRANSFER_SCREEN",
          dedupeKey,
          runAt: new Date(runAtMs),
          // The agent that armed it travels with the row: an inbox bound to another agent meanwhile
          // is not screened under the new one's configuration.
          payload: {
            instanceId: String(p.instanceId),
            conversationId: p.conversationId,
            agentId: String(agentId),
            burstStartedAt,
          },
          rearm: "new-work",
        });
      }),
    );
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
  contactAuthFetch?: typeof fetch;
  spendCeiling?: typeof spendCeilingVerdict;
  now?: () => Date;
}

// How long a reservation is left alone before another run asks Chatwoot what became of it: longer
// than a send takes, so a run in the middle of its own send is never read as one that died.
export const AFTER_TRANSFER_SEND_GRACE_MS = 60_000;

// The name a notice travels under, echoed back by Chatwoot: what tells a reservation whose send
// landed from one whose run died before sending.
export function afterTransferSendId(
  conversationDbId: bigint,
  at: Date,
): string {
  return `after-transfer:${conversationDbId}:${at.getTime()}`;
}

// What of the configuration decides the VERDICT, as one comparable value: everything the judge is
// given, and nothing of what a trip sends. An edit to the notice's own text, label or interval
// leaves it equal; a check switched off or a policy rewritten does not.
export function screeningPolicyKey(g: GuardrailsConfig): string {
  const {
    afterTransfer: _notice,
    templateMessage: _text,
    ...input
  } = noticeScreeningConfig(g).input;
  return JSON.stringify({ ...noticeScreeningConfig(g), input });
}

// The database's half of the judgement, asked before the screening and again after it: the job
// waited out a window and the judge took its time, and meanwhile the operator may have switched the
// notice or the agent off, rebound the inbox, or the conversation may have come back to the bot.
// Null when the conversation is not this agent's to reach at all. `eligible` is everything else,
// kept apart because a reservation left by a dead run is settled whatever it says.
async function loadScreening(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  agentId: bigint;
  // Whether the judge's key is read too: only the first asking needs it, and no exit decrypts one.
  withKey: boolean;
  base: PrismaClient;
  now: Date;
}) {
  const { tenantId, instanceId } = p;
  return runScopedOn(p.base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: p.conversationId,
        },
      },
      select: {
        id: true,
        inboxId: true,
        contactId: true,
        status: true,
        assigneeType: true,
        testActivatedAt: true,
        afterTransferNoticeAt: true,
        afterTransferNoticePendingAt: true,
      },
    });
    if (!conv?.inboxId) return null;
    const inbox = await db.inbox.findUnique({
      where: { id: conv.inboxId },
      select: { agentId: true, chatwootInboxId: true, channelType: true },
    });
    // Bound to the agent that armed the job, or it is somebody else's conversation now.
    if (inbox?.agentId !== p.agentId) return null;
    const agent = await db.agent.findUnique({
      where: { id: p.agentId },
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
    if (!bot || bot.instance.disconnectedAt !== null) return null;
    const cfg = readGuardrailsConfig(agent.settings);
    const notice = cfg.input.afterTransfer;
    const intervalMs = notice.intervalMinutes * 60_000;
    const since = conv.afterTransferNoticeAt;
    const eligible =
      agent.enabled &&
      !isMonitoring(agent.mode) &&
      afterTransferNoticeActive(cfg) &&
      withTheTeam(conv) &&
      // Inside the interval nothing is screened either: that is the bound on what the notice costs.
      !(since !== null && p.now.getTime() - since.getTime() < intervalMs) &&
      // Either half of a linked pair activates the test, so the episode is asked, as every other
      // path that may speak asks it.
      !isTestSilenced(
        agent.mode,
        await episodeTestActivatedAt({
          tenantId,
          instanceId,
          cfg: readChannelRedirectConfig(agent.settings),
          agentMode: agent.mode,
          conv: {
            testActivatedAt: conv.testActivatedAt,
            contactId: conv.contactId,
            chatwootInboxId: inbox.chatwootInboxId,
          },
          base: p.base,
          scoped: db,
        }),
      );
    const ref = p.withKey && eligible ? guardrailCredentialRef(cfg) : null;
    const key = ref ? await tryResolveApiKeyEntry(db, ref) : null;
    return {
      conv,
      inboxId: conv.inboxId,
      inbox,
      agent,
      bot,
      cfg,
      notice,
      intervalMs,
      eligible,
      apiKey: key?.state === "ok" ? key.secret : "",
      credentialBaseUrl: key?.state === "ok" ? key.baseUrl : null,
      langfuseCfg: p.withKey ? await resolveLangfuseConfig(db, tenantId) : null,
    };
  });
}

// Every row of a read, or a throw: a list the parser dropped rows from could not tell what the
// customer said, and "could not tell" retries.
async function readMessages(
  client: ChatwootClient,
  conversationId: number,
  before?: number,
): Promise<ChatwootMessageRow[]> {
  const raw = await client.getMessages(
    conversationId,
    before === undefined ? undefined : { before },
  );
  const rows = parseChatwootMessages(raw);
  if (chatwootMessageListLength(raw) !== rows.length)
    throw new Error(
      "after-transfer notice: the conversation's messages did not read",
    );
  return rows;
}

// Chatwoot's page of messages, and how far back a reservation is looked for before giving up.
const MESSAGES_PAGE = 20;
const RECONCILE_MAX_PAGES = 10;
// How much older than the reservation a message must be to prove the walk went past it: the two
// clocks are different machines'.
const RECONCILE_CLOCK_SLACK_MS = 5 * 60_000;

// What became of a reserved send, asked of Chatwoot by the send's own id. `landed` carries whether
// the team's note is there too. Absence is only answered from a walk that reached the top of the
// history or a message from before the reservation: the newest page alone proves nothing once the
// conversation moved on. A walk that ran out of pages could not tell, and throws for a retry.
async function findReservedSend(
  client: ChatwootClient,
  conversationId: number,
  sendId: string,
  reservedAt: Date,
): Promise<{ landed: boolean; noted: boolean }> {
  const floor = reservedAt.getTime() - RECONCILE_CLOCK_SLACK_MS;
  let before: number | undefined;
  let noted = false;
  for (let page = 0; page < RECONCILE_MAX_PAGES; page += 1) {
    const rows = await readMessages(client, conversationId, before);
    noted ||= rows.some((m) => m.sendId === `${sendId}:note`);
    if (rows.some((m) => m.sendId === sendId)) return { landed: true, noted };
    if (rows.length < MESSAGES_PAGE) return { landed: false, noted };
    if (rows.some((m) => m.createdAt && m.createdAt.getTime() < floor))
      return { landed: false, noted };
    before = Math.min(...rows.map((m) => m.id));
  }
  throw new Error(
    "after-transfer notice: could not tell whether a reserved notice was sent",
  );
}

// A rejection that could not have created a message. Anything else (a timeout, a 5xx, a dropped
// connection) may have landed with only the answer lost.
function refusedBeforeCreate(err: unknown): boolean {
  return (
    err instanceof ChatwootMissingTokenError ||
    (err instanceof ChatwootApiError &&
      [400, 401, 403, 404, 405, 422].includes(err.status))
  );
}

// Chatwoot's half, read live: who holds the conversation NOW (the mirror can be a webhook behind)
// and what the customer has unanswered. Null when it is not with the team or nothing is unanswered.
// A read that does not STATE the assignee says nothing about who holds it, and throws like any
// unreadable one, so the job retries instead of guessing.
async function readUnanswered(
  client: ChatwootClient,
  conversationId: number,
): Promise<string | null> {
  const live = parseLiveConversation(
    await client.getConversation(conversationId),
  );
  if (live?.assigneeStated !== true)
    throw new Error("after-transfer notice: the conversation did not read");
  if (!withTheTeam(live)) return null;
  const text = unansweredBurst(await readMessages(client, conversationId));
  return text === "" ? null : text;
}

// How many times one burst may wait out a reservation whose send nobody can account for before the
// job stops trying: each round is another judgement.
const MAX_SEND_WAITS = 3;

export async function afterTransferScreenHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: AfterTransferDeps = {},
): Promise<JobResult> {
  const p = job.payload as Record<string, unknown>;
  const instanceId =
    typeof p.instanceId === "string" ? parseDbId(p.instanceId) : null;
  const agentId = typeof p.agentId === "string" ? parseDbId(p.agentId) : null;
  const conversationId =
    typeof p.conversationId === "number" ? p.conversationId : null;
  if (instanceId === null || conversationId === null || agentId === null)
    return { outcome: "done" };
  const sendWaits = typeof p.sendWaits === "number" ? p.sendWaits : 0;
  const tenantId = job.tenantId;
  const now = deps.now ?? (() => new Date());
  const load = (withKey: boolean) =>
    loadScreening({
      tenantId,
      instanceId,
      conversationId,
      agentId,
      withKey,
      base,
      now: now(),
    });
  const loaded = await load(true);
  if (!loaded) return { outcome: "done" };
  const { conv, agent } = loaded;
  const convId = conv.id;
  const scoped = <T>(fn: Parameters<typeof runScopedOn<T>>[2]) =>
    runScopedOn(base, sysCtx(tenantId), fn);
  // The stamp: the reservation becomes the notice's time, and only if it is still this reservation.
  const settle = (reservedAt: Date) =>
    scoped((db) =>
      db.conversation.updateMany({
        where: { id: convId, afterTransferNoticePendingAt: reservedAt },
        data: {
          afterTransferNoticeAt: reservedAt,
          afterTransferNoticePendingAt: null,
        },
      }),
    );
  const release = (reservedAt: Date) =>
    scoped((db) =>
      db.conversation.updateMany({
        where: { id: convId, afterTransferNoticePendingAt: reservedAt },
        data: { afterTransferNoticePendingAt: null },
      }),
    );
  // A reservation another run holds: it may be sending right now, so the job comes back once the
  // send had time to land, and counts the wait.
  const waitOut = (reservedAt: Date): JobResult => ({
    outcome: "reschedule",
    runAt: new Date(
      Math.max(
        reservedAt.getTime() + AFTER_TRANSFER_SEND_GRACE_MS,
        now().getTime(),
      ),
    ),
    payloadPatch: { sendWaits: sendWaits + 1 },
  });

  const reserved = conv.afterTransferNoticePendingAt;
  // Asked before anything else, so waiting costs no judgement.
  if (
    reserved !== null &&
    now().getTime() - reserved.getTime() < AFTER_TRANSFER_SEND_GRACE_MS
  )
    return waitOut(reserved);
  const client: ChatwootClient = await loadChatwootClient(
    tenantId,
    instanceId,
    {
      base,
      botToken: decryptJson<string>(loaded.bot.accessToken),
      ...(deps.makeClient ? { makeClient: deps.makeClient } : {}),
    },
  );
  // The tenant's half of the debug modes is about what leaves for Langfuse, which this line never does.
  const debug = readDebugModes(agent.settings, null, now());
  const flow: FlowContext = {
    tenantId,
    turnId: crypto.randomUUID(),
    source: "inbox",
    conversationId: conv.id,
    agentId: agent.id,
    inboxId: loaded.inboxId,
    threadId: chatwootThreadId(tenantId, instanceId, conversationId),
    base,
    fullDetail: debug.fullDetail,
  };
  // What follows a notice the customer has: the team's note, the label and the line. A note or a
  // label that fails is logged and does not fail the job, whose retry would be refused by the
  // interval anyway.
  const afterNotice = async (a: {
    sendId: string;
    label: string | null;
    report: GuardrailReport | null;
    alreadyNoted: boolean;
    recovered: boolean;
  }) => {
    let noted = true;
    if (!a.alreadyNoted) {
      try {
        await client.sendPrivateNote(
          conversationId,
          literalForChatwoot(noticeNote(a.report)),
          { sendId: `${a.sendId}:note` },
        );
      } catch (e) {
        noted = false;
        logger.warn(
          { err: e },
          "after-transfer notice: the private note was not posted (conv=%s)",
          String(conversationId),
        );
      }
    }
    let labeled: boolean | null = null;
    const label = a.label;
    if (label !== null) {
      try {
        // In the conversation's label queue: the write replaces the whole list, and one that raced
        // a turn's own label write would drop whichever landed first.
        await withConversationLabels(tenantId, conversationId, async () => {
          const current = await client.getConversationLabels(conversationId);
          if (!current.includes(label))
            await client.setConversationLabels(conversationId, [
              ...current,
              label,
            ]);
        });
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
        ...(a.recovered ? { recovered: true } : {}),
      },
    });
  };

  // A reservation nobody settled, reconciled before anything else is asked: when its send landed,
  // the notice itself is the newest reply, nothing is unanswered, and no screening would ever come
  // back to it. Whatever the settings say by now, the customer has that text and the team is told.
  if (reserved !== null) {
    const sendId = afterTransferSendId(convId, reserved);
    const found = await findReservedSend(
      client,
      conversationId,
      sendId,
      reserved,
    );
    if (found.landed) {
      await settle(reserved);
      // The verdict died with the run that sent it, so the note names no category.
      await afterNotice({
        sendId,
        label: loaded.notice.label,
        report: null,
        alreadyNoted: found.noted,
        recovered: true,
      });
      return { outcome: "done" };
    }
    await release(reserved);
    if (sendWaits >= MAX_SEND_WAITS) {
      logger.error(
        "after-transfer notice: sends keep failing with no trace on the conversation (conv=%s), giving up on this burst",
        String(conversationId),
      );
      return { outcome: "done" };
    }
  }
  if (!loaded.eligible) return { outcome: "done" };
  const text = await readUnanswered(client, conversationId);
  if (text === null) return { outcome: "done" };

  // The contact gate, whole and before anything is sent to a provider: the webhook's closed-gate
  // branch never asked it, and a contact the agent refuses is not screened and gets no notice. It
  // carries no message text, like every asking that is not one message, and anything but an allow
  // stops here. The asking is this conversation's own: two conversations of one contact are two
  // questions to an endpoint that is told which conversation it answers for.
  const authCfg = readContactAuthConfig(agent.settings);
  if (authCfg.enabled) {
    const auth = await authorizeContact({
      tenantId,
      agentId: agent.id,
      contactDbId: conv.contactId,
      conversationDbId: conv.id,
      conversationId,
      inboxId: loaded.inbox.chatwootInboxId,
      channelType: loaded.inbox.channelType,
      messageText: null,
      requestKey: `after-transfer:${instanceId}:${conversationId}`,
      stage: "both",
      cfg: authCfg,
      base,
      ...(deps.contactAuthFetch ? { fetchImpl: deps.contactAuthFetch } : {}),
    });
    emitFlowEvent(flow, contactAuthFlowEvent(auth));
    if (auth.outcome !== "allowed") return { outcome: "done" };
  }

  // The spend ceiling, immediately before the billed call: this judge runs outside any turn, so no
  // turn's gate answers for it. Asked only of a screening that would reach a provider, so a
  // configuration with nothing to ask, or with no key, is not reported as a budget refusal. One
  // line per burst, however many times the job retries.
  if (inputScreeningCallsProvider(loaded.cfg, loaded.apiKey)) {
    const ceiling = await (deps.spendCeiling ?? spendCeilingVerdict)({
      tenantId,
      source: "inbox",
      base,
    });
    const burst = typeof p.burstStartedAt === "number" ? p.burstStartedAt : 0;
    announceSpendCeiling(flow, ceiling, "inbox", tenantId, {
      key: `${afterTransferDedupeKey(instanceId, conversationId)}:${burst}`,
      windowMs: SPEND_CEILING_BURST_WINDOW_MS,
    });
    if (ceiling.state === "over") return { outcome: "done" };
  }

  let report: GuardrailReport | null = null;
  const decision = await buildGuardrailGate({
    cfg: noticeScreeningConfig(loaded.cfg),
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
  // A screening that ran and approved is a billed call with nothing else to show for it: the gate
  // writes a line for a trip and for a failure, and this is the one for neither. No text on it.
  if (decision.kind === "clean")
    emitFlowEvent(flow, {
      stage: "guardrail",
      status: "ok",
      detail: { direction: "input", afterTransfer: true, outcome: "clean" },
    });
  if (decision.kind !== "replaced") return { outcome: "done" };

  // Everything asked again, now that the authorization and the judge took their time: the settings
  // as they are saved NOW (the text, the label and the interval sent are these), who holds the
  // conversation, and whether what was screened is still what the customer has unanswered. A person
  // who answered meanwhile leaves nothing to notify, and a newer message armed its own screening.
  const fresh = await load(false);
  if (!fresh?.eligible) return { outcome: "done" };
  // A verdict is the answer to the policy it was asked under. With the checks or the policy edited
  // meanwhile, it answers a question nobody is asking any more, and the burst is screened again.
  if (screeningPolicyKey(fresh.cfg) !== screeningPolicyKey(loaded.cfg))
    return { outcome: "reschedule", runAt: now() };
  if ((await readUnanswered(client, conversationId)) !== text)
    return { outcome: "done" };
  const { notice, intervalMs } = fresh;

  // The reservation, before the send: two runs of the same conversation (a message that arrived
  // while the first one screened re-arms the row) both reach here, and one notice goes out. It is a
  // reservation and not the stamp: `afterTransferNoticeAt` is written only once the send landed, so
  // a run that dies in between leaves something the next one can tell from a delivered notice.
  const at = now();
  const claimed = await scoped((db) =>
    db.conversation.updateMany({
      where: {
        id: convId,
        afterTransferNoticePendingAt: null,
        OR: [
          { afterTransferNoticeAt: null },
          {
            afterTransferNoticeAt: { lte: new Date(at.getTime() - intervalMs) },
          },
        ],
      },
      data: { afterTransferNoticePendingAt: at },
    }),
  );
  if (claimed.count === 0) {
    const standing = (
      await scoped((db) =>
        db.conversation.findUnique({
          where: { id: convId },
          select: { afterTransferNoticePendingAt: true },
        }),
      )
    )?.afterTransferNoticePendingAt;
    // No reservation stands: the interval belongs to a notice that went out meanwhile. One that
    // does is another run's, and the next pass of this job reconciles it first.
    return standing ? waitOut(standing) : { outcome: "done" };
  }
  const sendId = afterTransferSendId(convId, at);
  try {
    // The operator's own text, sent as written (it keeps Chatwoot's Liquid, like the template).
    await client.sendMessage(conversationId, notice.message, { sendId });
  } catch (e) {
    // Given back only when Chatwoot provably created nothing. Any other failure may have landed
    // with the answer lost, and the reservation is the one thing that can tell: it stays, and the
    // retry asks Chatwoot for this send by its id before sending anything.
    if (refusedBeforeCreate(e)) await release(at);
    throw e;
  }
  await settle(at);
  await afterNotice({
    sendId,
    label: notice.label,
    report,
    alreadyNoted: false,
    recovered: false,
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
