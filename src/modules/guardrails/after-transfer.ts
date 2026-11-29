// The after-transfer notice (docs/guardrails-after-transfer.md): the operator's fixed text for a message
// the input checks trip on once the conversation is with the team. Nothing is generated or reassigned.
import { createHash } from "node:crypto";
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
import { readProtectedLabels } from "@/modules/agents/tool-guidance";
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
import {
  type ClaimedJob,
  jobRetiredStrict,
  retireJobsByDedupeKeyOn,
  upsertJobRow,
} from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  proactiveSendMode,
  readServiceWindowConfig,
} from "@/modules/service-window/service";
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

// The customer's messages nobody answered yet: the run at the end of the conversation, back to the
// last message somebody SENT them, oldest first. Notes and activity lines answer nothing and do not
// end the run, and neither does a reaction, whoever sent it: an operator's emoji on the report is
// not a reply. A voice note is read by its transcription when Chatwoot carries one, and an email by
// its subject too, which is where a short one says everything.
export function unansweredMessages(
  rows: readonly ChatwootMessageRow[],
): Array<{ id: number; text: string }> {
  const run: Array<{ id: number; text: string }> = [];
  for (const m of rows.toReversed()) {
    if (m.private || m.messageType === "activity" || m.imported) continue;
    if (m.isReaction) continue;
    if (m.messageType !== "incoming") break;
    // Every part that says something, once: a voice note sent with a caption is read by both.
    const parts: string[] = [];
    for (const part of [m.emailSubject, m.content, m.transcribedText]) {
      const said = (part ?? "").trim();
      if (said !== "" && !parts.includes(said)) parts.push(said);
    }
    const text = parts.join("\n");
    if (text !== "") run.unshift({ id: m.id, text });
    if (run.length === AFTER_TRANSFER_BURST_MAX) break;
  }
  return run;
}

// The same run as the one text a screening reads.
export function unansweredBurst(rows: readonly ChatwootMessageRow[]): string {
  return unansweredMessages(rows)
    .map((m) => m.text)
    .join("\n");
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
  // Who holds the conversation, as the caller read it. Left out by a caller that only knows the
  // gate closed (the flush after its authorization call): the mirror is read here then.
  status?: string | null;
  assigneeType?: string | null;
  // The agent row when the caller already holds it; read here otherwise.
  agent?: { enabled: boolean; mode: string; settings: unknown } | null;
  // The customer message that met the closed gate. The screening reads nothing older than the
  // first of them in a burst: a transfer can leave no public reply behind (a handoff with no
  // message), and without this bound a harmless message after it would drag the earlier ones, which
  // a turn already handled, back in front of the judge.
  messageId?: number | null;
  // The burst already waited out a debounce window where it was coalesced (the flush's gate exits):
  // the screening runs now.
  coalesced?: boolean;
  // The last message of a burst that names more than one (the flush). `messageId` otherwise.
  lastMessageId?: number | null;
  // Armed for a message whose text arrived late (a voice note's transcription), named so the
  // updates Chatwoot repeats for one message arm one screening.
  lateMessageId?: number;
  base?: PrismaClient;
  now?: () => Date;
}): Promise<boolean> {
  if (p.agentId === null) return false;
  if (
    p.status !== undefined &&
    !withTheTeam({ status: p.status, assigneeType: p.assigneeType ?? null })
  )
    return false;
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
    return await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      withEntityLock(db, `after-transfer-arm:${dedupeKey}`, async () => {
        const from = p.messageId ?? null;
        const conv = await db.conversation.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootConversationId: {
              tenantId: p.tenantId,
              chatwootInstanceId: p.instanceId,
              chatwootConversationId: p.conversationId,
            },
          },
          select: {
            status: true,
            assigneeType: true,
            resetAtMessageId: true,
            inbox: { select: { agentId: true } },
          },
        });
        if (p.status === undefined && !(conv && withTheTeam(conv)))
          return false;
        // The row is one per conversation, whoever armed it: a caller that resolved its agent
        // before the inbox was rebound must not replace the job the new agent armed since.
        if (conv?.inbox && conv.inbox.agentId !== agentId) return false;
        // The /reset fence: a message at or below the command's id belongs to the episode it closed,
        // and arms nothing however late it shows up (a delayed flush, a transcription).
        const fence = conv?.resetAtMessageId ?? null;
        const upTo = p.lastMessageId ?? from;
        for (const id of [upTo, p.lateMessageId])
          if (fence !== null && id != null && id <= fence) return false;
        const existing = await db.schedulerJob.findFirst({
          where: { kind: "AFTER_TRANSFER_SCREEN", dedupeKey },
          select: { status: true, payload: true },
        });
        const was = (existing?.payload ?? null) as Record<
          string,
          unknown
        > | null;
        // The row is kept when done, and every arm carries this list forward, so a transcription
        // it was armed for stays known whatever was armed in between.
        const heard = Array.isArray(was?.lateMessageIds)
          ? was.lateMessageIds.filter(
              (id): id is number => typeof id === "number",
            )
          : [];
        if (p.lateMessageId !== undefined && heard.includes(p.lateMessageId))
          return false;
        // A transcription says who holds the conversation NOW, not who held it when its message
        // arrived. It arms only for a message this row was already armed for, by its creation or
        // by the flush that carried it: one the bot answered, or handed off over, was never the
        // notice's to screen, and its late words do not make it so. What the row was armed for is
        // kept as spans of message ids, apart from the bound the next run reads from, so a burst
        // that finished and the next one that started do not forget a voice note still to be
        // transcribed. Another agent's spans, and those behind the fence, are nobody's.
        const sameAgent = was?.agentId === String(agentId);
        const known = (
          sameAgent && Array.isArray(was?.armed) ? (was.armed as unknown[]) : []
        ).filter(
          (span): span is [number, number] =>
            Array.isArray(span) &&
            typeof span[0] === "number" &&
            typeof span[1] === "number" &&
            (fence === null || span[1] > fence),
        );
        const late = p.lateMessageId;
        if (
          late !== undefined &&
          !known.some(([a, b]) => a <= late && late <= b)
        )
          return false;
        // A waiting row is the burst this message joins. Anything else is finished business, or a
        // run already reading, and this message opens a new burst for the timing.
        const joining = existing?.status === "PENDING" ? was : null;
        const burstStartedAt =
          typeof joining?.burstStartedAt === "number"
            ? joining.burstStartedAt
            : nowMs;
        // The BOUND outlives a claim: a run that is reading drops its verdict when a newer message
        // lands (the unanswered run changed), and the screening this arm sets up has to read the
        // earlier messages too, or neither run answers for them. A public reply still ends the run.
        // Only for the same agent: an inbox rebound meanwhile starts at its own message, so the old
        // agent's burst is not handed to the new one's judge.
        const unresolved =
          (existing?.status === "PENDING" || existing?.status === "CLAIMED") &&
          sameAgent
            ? was
            : null;
        const joinedFrom =
          typeof unresolved?.fromMessageId === "number"
            ? unresolved.fromMessageId
            : null;
        const bound =
          from === null
            ? joinedFrom
            : joinedFrom === null
              ? from
              : Math.min(from, joinedFrom);
        const fromMessageId =
          bound !== null && fence !== null ? Math.max(bound, fence + 1) : bound;
        const armed =
          late === undefined &&
          from !== null &&
          upTo !== null &&
          !known.some(([a, b]) => a <= from && upTo <= b)
            ? [...known, [Math.min(from, upTo), upTo]]
            : known;
        while (armed.length > ARMED_SPANS_KEPT) armed.shift();
        const runAtMs =
          debounce.enabled && p.coalesced !== true
            ? Math.max(
                nowMs,
                Math.min(
                  nowMs + debounce.windowSeconds * 1000,
                  burstStartedAt + debounce.maxWindowSeconds * 1000,
                ),
              )
            : nowMs;
        // A run armed by nothing but transcriptions answers for those messages only: the others
        // above its bound were screened by their own runs, or were never the notice's to screen.
        // An ordinary arm makes it an ordinary run again.
        const lateOnly = Array.isArray(unresolved?.onlyFor)
          ? unresolved.onlyFor.filter(
              (id): id is number => typeof id === "number",
            )
          : null;
        const onlyFor =
          late === undefined
            ? null
            : unresolved === null
              ? [late]
              : lateOnly === null
                ? null
                : [...lateOnly, late];
        const remembered =
          p.lateMessageId === undefined ? heard : [...heard, p.lateMessageId];
        while (remembered.length > LATE_IDS_KEPT) remembered.shift();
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
            ...(fromMessageId === null ? {} : { fromMessageId }),
            armed,
            lateMessageIds: remembered,
            ...(onlyFor === null ? {} : { onlyFor }),
          },
          rearm: "new-work",
        });
        return true;
      }),
    );
  } catch (e) {
    // Not the same answer as "nothing to arm": the callers arm before they mark the message
    // handled, so the throw leaves the delivery, or the flush, to its own retry, and the message is
    // armed when the database answers again.
    logger.error(
      { err: e },
      "after-transfer notice: could not arm the screening (conv=%s), the caller retries",
      String(p.conversationId),
    );
    throw e;
  }
}

// What a /reset does to the screening row: the claim in flight and the waiting run are retired, and
// what a message NEWER than the command armed is armed again, from the command on. A command whose
// delivery was late, or a customer who wrote during its cleanup, already has a message of the new
// episode on the row, and nothing else would arm it again. Under the arm's own lock.
export async function retireAfterTransferScreenAtReset(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  commandMessageId: number | null;
  base?: PrismaClient;
  now?: () => Date;
}): Promise<void> {
  const dedupeKey = afterTransferDedupeKey(p.instanceId, p.conversationId);
  const command = p.commandMessageId;
  await runScopedOn(p.base ?? basePrisma, sysCtx(p.tenantId), (db) =>
    withEntityLock(db, `after-transfer-arm:${dedupeKey}`, async () => {
      const row = await db.schedulerJob.findFirst({
        where: { kind: "AFTER_TRANSFER_SCREEN", dedupeKey },
        select: { status: true, payload: true, runAt: true },
      });
      await retireJobsByDedupeKeyOn(
        db,
        p.tenantId,
        "AFTER_TRANSFER_SCREEN",
        dedupeKey,
      );
      if (command === null) return;
      if (row?.status !== "PENDING" && row?.status !== "CLAIMED") return;
      const was = row.payload as Record<string, unknown>;
      const newer = (Array.isArray(was.armed) ? (was.armed as unknown[]) : [])
        .filter(
          (span): span is [number, number] =>
            Array.isArray(span) &&
            typeof span[0] === "number" &&
            typeof span[1] === "number",
        )
        .filter(([, to]) => to > command);
      if (newer.length === 0) return;
      const nowMs = (p.now?.() ?? new Date()).getTime();
      await upsertJobRow(db, {
        tenantId: p.tenantId,
        kind: "AFTER_TRANSFER_SCREEN",
        dedupeKey,
        runAt: new Date(Math.max(row.runAt.getTime(), nowMs)),
        payload: {
          instanceId: was.instanceId,
          conversationId: was.conversationId,
          agentId: was.agentId,
          burstStartedAt: was.burstStartedAt,
          fromMessageId: command + 1,
          armed: newer,
          lateMessageIds: was.lateMessageIds,
        } as Record<string, unknown>,
        rearm: "new-work",
      });
    }),
  );
}

// How many transcribed messages a row remembers having been armed for.
const LATE_IDS_KEPT = 20;
// And how many spans of messages it remembers being armed with, newest kept.
const ARMED_SPANS_KEPT = 20;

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
  // The run's deadline and the worker's shutdown (`JobContext.signal`): past it the scheduler has
  // already failed this run, and nothing more is billed or written.
  signal?: AbortSignal;
  now?: () => Date;
}

// How long a reservation is left alone before another run asks Chatwoot what became of it: longer
// than a send takes, so a run in the middle of its own send is never read as one that died.
export const AFTER_TRANSFER_SEND_GRACE_MS = 60_000;

// The name a notice travels under, echoed back by Chatwoot: what tells a reservation whose send
// landed from one whose run died before sending. Derived from the reservation, so the next run can
// ask for it, and opaque: the widget shows a message's attributes to the contact, and this one says
// neither which row the conversation is nor what kind of message it was.
export function afterTransferSendId(
  conversationDbId: bigint,
  at: Date,
  part: "notice" | "note" = "notice",
): string {
  const digest = createHash("sha256")
    .update(`after-transfer:${conversationDbId}:${at.getTime()}:${part}`)
    .digest();
  return `engine:${digest.subarray(0, 16).toString("hex")}`;
}

// What one asking of the contact gate IS, for its single flight: one message of one conversation.
// Two conversations of a contact, and two messages of a conversation, are different questions, and
// a shared flight would hand one's verdict to the other.
export function afterTransferAuthKey(
  instanceId: bigint,
  conversationId: number,
  messageId: number,
  // What the message says as it is asked about: a voice note is one message whose text grows when
  // its transcription lands, and an allow given for the caption is not one for the words.
  text: string,
): string {
  const said = createHash("sha256").update(text).digest();
  return `after-transfer:${instanceId}:${conversationId}:${messageId}:${said.subarray(0, 16).toString("hex")}`;
}

// What of the configuration decides the VERDICT of an input screening, as one comparable value: the
// classifier, its judge, the checks and the policy. Nothing of what a trip sends (the notice's
// text, label and interval) and nothing of the other reviewers (the output direction, the external
// check, grounding, the turn review): an edit there leaves a verdict in flight as good as it was.
export function screeningPolicyKey(g: GuardrailsConfig): string {
  return JSON.stringify({
    enabled: g.enabled,
    // The judge that answers under each classifier, and nothing of the other's.
    judge:
      g.classifier === "decisions"
        ? { decisions: g.decisions }
        : {
            chat: {
              provider: g.provider,
              model: g.model,
              baseURL: g.baseURL,
              credentialRef: g.credentialRef,
            },
          },
    competitors: g.competitors,
    customPolicy: g.customPolicy,
    input: {
      enabled: g.input.enabled,
      checks: g.input.checks,
      contextMessages: g.input.contextMessages,
    },
  });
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
        lastInboundAt: true,
        resetAtMessageId: true,
        afterTransferNoticeAt: true,
        afterTransferNoticePendingAt: true,
        afterTransferNoticePendingAfter: true,
        afterTransferNoticePendingAgentId: true,
      },
    });
    if (!conv?.inboxId) return null;
    const inbox = await db.inbox.findUnique({
      where: { id: conv.inboxId },
      select: {
        agentId: true,
        chatwootInboxId: true,
        channelType: true,
        provider: true,
      },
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
      // The channel's service window, the proactive paths' rule: a job that waited out an outage past
      // it would post a free-form text the channel refuses, and the team would be told the customer
      // has a notice nobody received. A template is not this notice, so outside it nothing goes.
      proactiveSendMode(
        readServiceWindowConfig(agent.settings),
        conv.lastInboundAt,
        p.now,
        { channelType: inbox.channelType, provider: inbox.provider },
      ) === "freeform" &&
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
  after?: number,
): Promise<ChatwootMessageRow[]> {
  const raw = await client.getMessages(
    conversationId,
    after === undefined ? undefined : { after },
  );
  const rows = parseChatwootMessages(raw);
  if (chatwootMessageListLength(raw) !== rows.length)
    throw new Error(
      "after-transfer notice: the conversation's messages did not read",
    );
  return rows;
}

// The fork's `MessageFinder::CATCH_UP_LIMIT`: a batch this full may have more behind it.
const CATCH_UP_BATCH = 100;
// How many batches one run reads forward from the reservation's boundary.
const RECONCILE_MAX_BATCHES = 5;
// And how many more it reads for the note once the notice was found.
const RECONCILE_NOTE_BATCHES = 50;
// How much later than the reservation a message must be to prove the send is not coming: a send
// takes seconds, and the two clocks are different machines'.
const RECONCILE_CLOCK_SLACK_MS = 15 * 60_000;

// What became of a reserved send, asked of Chatwoot by the send's own id. The walk starts at the
// message the reservation recorded as the newest one then, and goes FORWARD: a send that landed is
// among the first messages after it, however far the conversation moved on since, and a run that
// stops short saves where it got to, so the walk always ends. Absence of the send is answered by
// the end of the history or by a message well past the reservation's time, and absence of the note
// only by the end of the history. `landed` carries whether the team's note is there too.
async function findReservedSend(
  client: ChatwootClient,
  conversationId: number,
  ids: { notice: string; note: string },
  reservedAt: Date,
  boundary: number | null,
  // Called when the run stops short of an answer, with how far it read: the next one starts there.
  saveCursor: (after: number) => Promise<unknown>,
): Promise<{ landed: boolean; noted: boolean }> {
  const ceiling = reservedAt.getTime() + RECONCILE_CLOCK_SLACK_MS;
  let after = boundary ?? 0;
  let landed = false;
  let noted = false;
  // Once the notice is found the walk goes on for its note, with a budget of its own: nothing
  // saved would remember the notice was found, so that search does not stop short and come back.
  let budget = RECONCILE_MAX_BATCHES;
  for (let batch = 0; batch < budget; batch += 1) {
    const rows = await readMessages(client, conversationId, after);
    const foundHere: boolean =
      !landed && rows.some((m) => m.sendId === ids.notice);
    landed ||= foundHere;
    noted ||= rows.some((m) => m.sendId === ids.note);
    // The note follows its notice, so once both are seen, or the history ends, that is the answer.
    if ((landed && noted) || rows.length < CATCH_UP_BATCH)
      return { landed, noted };
    // A message well past the reservation proves the SEND is not coming. It proves nothing about
    // the note, which a recovery may have posted hours later before dying short of the stamp.
    if (
      !landed &&
      rows.some((m) => m.createdAt && m.createdAt.getTime() > ceiling)
    )
      return { landed, noted };
    after = Math.max(...rows.map((m) => m.id));
    if (foundHere) budget = batch + 1 + RECONCILE_NOTE_BATCHES;
  }
  // The note was looked for as far as a run goes. Past that, the team is told again before it is
  // left untold.
  if (landed) return { landed, noted };
  // Out of batches with no answer: it cannot tell yet. What it read is not read again.
  await saveCursor(after);
  throw new Error(
    "after-transfer notice: could not tell yet whether a reserved notice was sent",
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

// Chatwoot's half, read live: who holds the conversation NOW (the mirror can be a webhook behind),
// on which inbox, and what the customer has unanswered. Null when it is not with the team, when it
// moved to an inbox whose binding nobody here read, or when nothing is unanswered. A read that does
// not STATE the assignee says nothing about who holds it, and throws like any unreadable one, so
// the job retries instead of guessing.
async function readUnanswered(
  client: ChatwootClient,
  conversationId: number,
  chatwootInboxId: number,
  // The first message that armed this burst: nothing older is read.
  fromMessageId: number,
): Promise<{
  messages: Array<{ id: number; text: string }>;
  // The run as one comparable value, ids included: the same words from a newer message are a
  // different run, with its own authorization and its own verdict to earn.
  key: string;
  newestId: number;
} | null> {
  const live = parseLiveConversation(
    await client.getConversation(conversationId),
  );
  if (live?.assigneeStated !== true)
    throw new Error("after-transfer notice: the conversation did not read");
  if (!withTheTeam(live)) return null;
  if (live.inboxId !== chatwootInboxId) return null;
  const rows = await readMessages(client, conversationId);
  const messages = unansweredMessages(rows).filter(
    (m) => m.id >= fromMessageId,
  );
  if (messages.length === 0) return null;
  return {
    messages,
    key: JSON.stringify(messages),
    newestId: Math.max(...rows.map((m) => m.id)),
  };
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
  // A row that names no first message cannot say what armed it, and reads nothing.
  const fromMessageId =
    typeof p.fromMessageId === "number" ? p.fromMessageId : null;
  const stopped = () => deps.signal?.aborted === true;
  const tenantId = job.tenantId;
  // Whether the row is still claimed under this run's token: false once a /reset retired it, and
  // once a newer message put it back to waiting, which does not move the token. Asked before every
  // step that costs something a superseded run has no use for.
  const claimIsMine = async (): Promise<boolean> => {
    const rows = await runScopedOn(
      base,
      sysCtx(tenantId),
      (db) => db.$queryRaw<{ ok: number }[]>`
        SELECT 1 AS ok
          FROM scheduler_jobs sj
         WHERE sj.id = ${job.id}
           AND sj.tenant_id = ${tenantId}
           AND sj.status = 'CLAIMED'
           AND sj.claim_seq = ${job.claimSeq}
           AND sj.payload->>'cancelledAt' IS NULL`,
    );
    return rows.length > 0;
  };
  // What a verdict and an authorization were earned under, as one comparable value: the screening
  // policy, the contact gate's own configuration and who the contact is. A change to any of them
  // while the run worked means the run answers a question nobody is asking any more.
  const judgedUnder = (l: {
    cfg: GuardrailsConfig;
    agent: { settings: unknown };
    conv: { contactId: bigint | null };
  }) =>
    JSON.stringify([
      screeningPolicyKey(l.cfg),
      readContactAuthConfig(l.agent.settings),
      l.conv.contactId === null ? null : String(l.conv.contactId),
    ]);
  // The first message a run may read: the bound it was armed with, and never behind a /reset.
  const floorOf = (
    from: number,
    l: { conv: { resetAtMessageId: number | null } },
  ) => Math.max(from, (l.conv.resetAtMessageId ?? 0) + 1);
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
          afterTransferNoticePendingAfter: null,
          afterTransferNoticePendingAgentId: null,
        },
      }),
    );
  const release = (reservedAt: Date) =>
    scoped((db) =>
      db.conversation.updateMany({
        where: { id: convId, afterTransferNoticePendingAt: reservedAt },
        data: {
          afterTransferNoticePendingAt: null,
          afterTransferNoticePendingAfter: null,
          afterTransferNoticePendingAgentId: null,
        },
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
  // With no reservation to reconcile, a job that has nothing to screen ends here, before the bot's
  // token is read and Chatwoot's address resolved: an outage there is not a reason to retry, and
  // dead-letter, a job for a notice switched off or inside its interval.
  if (reserved === null && (!loaded.eligible || fromMessageId === null))
    return { outcome: "done" };
  const client: ChatwootClient = await loadChatwootClient(
    tenantId,
    instanceId,
    {
      base,
      botToken: decryptJson<string>(loaded.bot.accessToken),
      ...(deps.makeClient ? { makeClient: deps.makeClient } : {}),
      ...(deps.signal ? { expiresOn: deps.signal } : {}),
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
  // Whether the reservation is still this run's to act on: the row still holds it, the job was not
  // retired (a /reset clears both) and the run was not called off. Asked before each write that
  // follows the notice, since a network read sits before every one of them.
  const stillHolds = async (reservedAt: Date): Promise<boolean> => {
    if (stopped() || (await jobRetiredStrict(job, base))) return false;
    const row = await scoped((db) =>
      db.conversation.findUnique({
        where: { id: convId },
        select: { afterTransferNoticePendingAt: true },
      }),
    );
    return (
      row?.afterTransferNoticePendingAt?.getTime() === reservedAt.getTime()
    );
  };
  const afterNotice = async (a: {
    reservedAt: Date;
    noteSendId: string;
    // The settings the label was read from: the labels off limits are read from the same ones.
    settings: unknown;
    label: string | null;
    report: GuardrailReport | null;
    alreadyNoted: boolean;
    recovered: boolean;
  }): Promise<boolean> => {
    if (!(await stillHolds(a.reservedAt))) return false;
    let noted = true;
    if (!a.alreadyNoted) {
      try {
        await client.sendPrivateNote(
          conversationId,
          literalForChatwoot(noticeNote(a.report)),
          { sendId: a.noteSendId },
        );
      } catch (e) {
        // Called off mid-request: the client refused it, which says nothing about the note. The
        // reservation stays, and the retry looks the note up by its id before posting it.
        if (stopped()) return false;
        noted = false;
        logger.warn(
          { err: e },
          "after-transfer notice: the private note was not posted (conv=%s)",
          String(conversationId),
        );
      }
    }
    let labeled: boolean | null = null;
    // A label the operator fenced off from the agent is not written, whatever a configuration
    // stored before the write refused the pair says.
    const fenced = readProtectedLabels(a.settings).map((l) => l.toLowerCase());
    const label =
      a.label !== null && fenced.includes(a.label.toLowerCase())
        ? null
        : a.label;
    if (a.label !== null && label === null) labeled = false;
    if (label !== null) {
      try {
        // In the conversation's label queue: the write replaces the whole list, and one that raced
        // a turn's own label write would drop whichever landed first. Asked again inside it, since
        // the queue is a wait like any other.
        const written = await withConversationLabels(
          tenantId,
          conversationId,
          async () => {
            if (!(await stillHolds(a.reservedAt))) return false;
            const current = await client.getConversationLabels(conversationId);
            // And again after the read, next to the write: a /reset that lands during it retires
            // the job, and a label posted then could set off an automation nothing takes back.
            if (!(await stillHolds(a.reservedAt))) return false;
            if (!current.includes(label))
              await client.setConversationLabels(conversationId, [
                ...current,
                label,
              ]);
            return true;
          },
        );
        // Called off while it waited its turn: nothing was written, and saying otherwise would
        // settle a notice whose label the retry could then never put back.
        if (!written) return false;
        labeled = true;
      } catch (e) {
        if (stopped()) return false;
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
    return true;
  };

  // Called off (a /reset closed the episode) or superseded by a newer arm: nothing is written for
  // a run that is no longer the conversation's. Asked strictly, so an unreadable row is a retry.
  if (await jobRetiredStrict(job, base)) return { outcome: "done" };

  // A reservation nobody settled, reconciled before anything else is asked: when its send landed,
  // the notice itself is the newest reply, nothing is unanswered, and no screening would ever come
  // back to it. Whatever the settings say by now, the customer has that text and the team is told.
  let since = conv.afterTransferNoticeAt;
  if (reserved !== null) {
    const ids = {
      notice: afterTransferSendId(convId, reserved),
      note: afterTransferSendId(convId, reserved, "note"),
    };
    const found = await findReservedSend(
      client,
      conversationId,
      ids,
      reserved,
      conv.afterTransferNoticePendingAfter,
      (after) =>
        scoped((db) =>
          db.conversation.updateMany({
            where: { id: convId, afterTransferNoticePendingAt: reserved },
            data: { afterTransferNoticePendingAfter: after },
          }),
        ),
    );
    // Another agent's reservation, left across a rebind: this run neither judged nor sent it. The
    // customer has that notice, so it is stamped and counts for the interval, and nothing of this
    // agent's goes with it: no label of its configuration, no line under its name.
    const foreign =
      conv.afterTransferNoticePendingAgentId !== null &&
      conv.afterTransferNoticePendingAgentId !== agentId;
    if (found.landed && foreign) {
      await settle(reserved);
      since = reserved;
    } else if (found.landed) {
      // The team's half first and the stamp last: a run that dies in between leaves the reservation
      // standing, and the next one finds the note by its own id instead of posting it twice. The
      // verdict died with the run that sent the notice, so a note posted here names no category.
      // A reservation a /reset cleared while Chatwoot was being read is nobody's to finish.
      if (
        !(await afterNotice({
          reservedAt: reserved,
          noteSendId: ids.note,
          settings: agent.settings,
          label: loaded.notice.label,
          report: null,
          alreadyNoted: found.noted,
          recovered: true,
        }))
      )
        return { outcome: "done" };
      await settle(reserved);
      since = reserved;
    } else {
      await release(reserved);
      if (sendWaits >= MAX_SEND_WAITS) {
        logger.error(
          "after-transfer notice: sends keep failing with no trace on the conversation (conv=%s), giving up on this burst",
          String(conversationId),
        );
        return { outcome: "done" };
      }
    }
  }
  // The interval, counted from the notice just recovered when there is one: a row armed by a customer
  // who wrote after it ran out is new work, and goes on to be screened.
  if (
    !loaded.eligible ||
    fromMessageId === null ||
    (since !== null && now().getTime() - since.getTime() < loaded.intervalMs)
  )
    return { outcome: "done" };
  const unanswered = await readUnanswered(
    client,
    conversationId,
    loaded.inbox.chatwootInboxId,
    floorOf(fromMessageId, loaded),
  );
  if (unanswered === null) return { outcome: "done" };
  // Armed by a transcription alone: when its message is no longer unanswered (a person replied to
  // it), what the customer wrote since is another run's, and is not judged again for this one.
  const onlyFor = Array.isArray(p.onlyFor)
    ? p.onlyFor.filter((id): id is number => typeof id === "number")
    : null;
  if (
    onlyFor !== null &&
    !unanswered.messages.some((m) => onlyFor.includes(m.id))
  )
    return { outcome: "done" };

  // The contact gate, whole and before anything is sent to a provider: the webhook's closed-gate
  // branch never asked it. It is asked of each message the judge would read, with the message's own
  // text and under its own id, because a verdict is per message: one the agent refused stays out of
  // the screening even when a later one in the same run is allowed. Anything but an allow leaves
  // the message out, and a run with none left stops here.
  const authCfg = readContactAuthConfig(agent.settings);
  let screened = unanswered.messages;
  if (authCfg.enabled) {
    const allowed: typeof screened = [];
    let refusal: Parameters<typeof contactAuthFlowEvent>[0] | null = null;
    let last: Parameters<typeof contactAuthFlowEvent>[0] | null = null;
    // The scheduler's signal reaches the request in flight, so a shutdown does not wait out the
    // endpoint's own timeout once per message.
    const sig = deps.signal;
    const authFetch: typeof fetch | undefined = sig
      ? (((input, init) =>
          (deps.contactAuthFetch ?? fetch)(input, {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, sig]) : sig,
          })) as typeof fetch)
      : deps.contactAuthFetch;
    for (const message of unanswered.messages) {
      // Before each request: a burst is several of them, and a run called off or superseded during
      // the first has no business forwarding the rest to the operator's endpoint.
      if (stopped())
        return { outcome: "fail", error: "the run was called off" };
      if (!(await claimIsMine())) return { outcome: "done" };
      const auth = await authorizeContact({
        tenantId,
        agentId: agent.id,
        contactDbId: conv.contactId,
        conversationDbId: conv.id,
        conversationId,
        inboxId: loaded.inbox.chatwootInboxId,
        channelType: loaded.inbox.channelType,
        messageText: message.text,
        requestKey: afterTransferAuthKey(
          instanceId,
          conversationId,
          message.id,
          message.text,
        ),
        stage: "both",
        cfg: authCfg,
        base,
        ...(authFetch ? { fetchImpl: authFetch } : {}),
      });
      last = auth;
      if (auth.outcome === "allowed") allowed.push(message);
      else refusal ??= auth;
    }
    // One line for the run: the first refusal when there was one, the allow otherwise.
    const told = refusal ?? last;
    if (told) emitFlowEvent(flow, contactAuthFlowEvent(told));
    if (allowed.length === 0) return { outcome: "done" };
    screened = allowed;
  }
  const text = screened.map((m) => m.text).join("\n");
  // The authorization is a network call a /reset or a newer message can land in, and a run that
  // is no longer the row's neither reports a budget nor bills a judgement.
  if (!(await claimIsMine())) return { outcome: "done" };

  if (stopped()) return { outcome: "fail", error: "the run was called off" };
  // The spend ceiling, immediately before the billed call: this judge runs outside any turn, so no
  // turn's gate answers for it. Asked only of a screening that would reach a provider, so a
  // configuration with nothing to ask, or with no key, is not reported as a budget refusal. One
  // line per burst, however many times the job retries.
  if (
    inputScreeningCallsProvider(
      loaded.cfg,
      loaded.apiKey,
      loaded.credentialBaseUrl,
    )
  ) {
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
  // Again, next to the call: the ceiling's read is a wait the deadline, or a /reset, can fall in.
  if (stopped()) return { outcome: "fail", error: "the run was called off" };
  if (!(await claimIsMine())) return { outcome: "done" };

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
  // conversation and on which inbox, the channel's window, and whether what was read is still what
  // the customer has unanswered. A person who answered meanwhile leaves nothing to notify, and a
  // newer message armed its own screening.
  const fresh = await load(false);
  if (!fresh?.eligible) return { outcome: "done" };
  // A verdict is the answer to the policy it was asked under. With the checks or the policy edited
  // meanwhile, it answers a question nobody is asking any more, and the burst is screened again.
  // The same for the allow: a contact rule edited meanwhile, or a contact merged into another, and
  // the authorization was given under another policy or to another person.
  const judged = judgedUnder(loaded);
  if (judgedUnder(fresh) !== judged)
    return { outcome: "reschedule", runAt: now() };
  const again = await readUnanswered(
    client,
    conversationId,
    fresh.inbox.chatwootInboxId,
    floorOf(fromMessageId, fresh),
  );
  if (again === null) return { outcome: "done" };
  // The run changed and is still unanswered: Chatwoot has a newer message whose webhook may not have
  // been processed yet. Ending here would close the row, and the arm that webhook brings would
  // start at its own message, with nobody left to answer for this one. Screened again instead, from
  // the same bound; a row the webhook already re-armed is left as it armed it.
  if (again.key !== unanswered.key)
    return { outcome: "reschedule", runAt: now() };
  if (stopped()) return { outcome: "fail", error: "the run was called off" };
  const { intervalMs } = fresh;

  // The reservation, before the send: two runs of one conversation both reach here, and one notice
  // goes out. Not the stamp, which is written once the send landed and the team was told, so a run
  // that dies in between leaves something to reconcile. It records the newest message, where the
  // lookup of this send starts. The claim is part of the write: a /reset retires the job and then
  // clears the row, and a newer message re-arms it without moving the claim's token, so the row has
  // to be CLAIMED under this token in the statement that reserves, not in a read before it.
  const at = now();
  const floor = new Date(at.getTime() - intervalMs);
  const claimed = {
    count: await scoped(
      (db) => db.$executeRaw`
        UPDATE conversations
           SET after_transfer_notice_pending_at = ${at},
               after_transfer_notice_pending_after = ${again.newestId},
               after_transfer_notice_pending_agent_id = ${agentId}
         WHERE id = ${convId}
           AND after_transfer_notice_pending_at IS NULL
           AND (after_transfer_notice_at IS NULL
                OR after_transfer_notice_at <= ${floor})
           AND EXISTS (
                 SELECT 1
                   FROM scheduler_jobs sj
                  WHERE sj.id = ${job.id}
                    AND sj.tenant_id = ${tenantId}
                    AND sj.status = 'CLAIMED'
                    AND sj.claim_seq = ${job.claimSeq}
                    AND sj.payload->>'cancelledAt' IS NULL)`,
    ),
  };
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
  // Still this run's, asked next to the send: a reset that landed after the reservation cleared it,
  // and the notice of the episode it closed is not sent into the new one.
  if (!(await stillHolds(at))) return { outcome: "done" };
  // And whether the agent may still speak, asked next to the send too: the last two reads of
  // Chatwoot stood between the settings read above and here, long enough for an operator to switch
  // the agent or the notice off. An unsent reservation is given back.
  // What is sent is what this last read says: the text, the label and the labels off limits. And a
  // verdict or an allow it no longer stands behind is not acted on: the reservation is given back
  // and the burst is screened again under what is saved now.
  const final = await load(false);
  if (!final?.eligible) {
    await release(at);
    return { outcome: "done" };
  }
  if (judgedUnder(final) !== judged) {
    await release(at);
    return { outcome: "reschedule", runAt: now() };
  }
  const notice = final.notice;
  // The last statement before the send: the job is still claimed under this run's token. A /reset
  // retired it, before clearing the reservation, and a newer message put the row back to waiting
  // without moving the token: its own screening answers for the burst now, and a notice sent over
  // it would silence that one for the interval. What stands between this read and the send is the
  // request itself.
  if (stopped()) return { outcome: "fail", error: "the run was called off" };
  if (!(await claimIsMine())) {
    await release(at);
    return { outcome: "done" };
  }
  try {
    // The operator's own text, sent as written (it keeps Chatwoot's Liquid, like the template).
    await client.sendMessage(conversationId, notice.message, {
      sendId: afterTransferSendId(convId, at),
    });
  } catch (e) {
    // Given back only when Chatwoot provably created nothing. Any other failure may have landed
    // with the answer lost, and the reservation is the one thing that can tell: it stays, and the
    // retry asks Chatwoot for this send by its id before sending anything.
    if (refusedBeforeCreate(e)) await release(at);
    throw e;
  }
  if (
    await afterNotice({
      reservedAt: at,
      noteSendId: afterTransferSendId(convId, at, "note"),
      settings: final.agent.settings,
      label: notice.label,
      report,
      alreadyNoted: false,
      recovered: false,
    })
  )
    await settle(at);
  return { outcome: "done" };
}

let registered = false;
export function registerAfterTransferScreenJob(): void {
  if (registered) return;
  registered = true;
  // NOTE: wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("AFTER_TRANSFER_SCREEN", (job, base, ctx) =>
    afterTransferScreenHandler(job, base, { signal: ctx?.signal }),
  );
}

registerAfterTransferScreenJob();
