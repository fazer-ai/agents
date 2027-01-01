import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import {
  type NudgeHeldBack,
  parseThreadId,
  runAgentNudge,
} from "@/graph/nudge";
import {
  isRepairableNudgeRefusal,
  nextNudgeRetry,
  nudgeReachedConversation,
} from "@/graph/nudge-retry";
import { loadAgentConfig } from "@/graph/prepare";
import { resetLandedAfter } from "@/graph/reset-episode";
import type { RuntimeDeps } from "@/graph/runtime";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import { sanitizeErrorMessage } from "@/lib/redact";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { agentStillSpeaks } from "@/modules/agents/speaks";
import { isTestSilenced } from "@/modules/agents/test-mode";
import {
  HOW_TO_GIVE_BACK,
  outOfHoursNote,
  readAvailabilityConfig,
} from "@/modules/availability/away";
import {
  isOpenAt,
  parseSchedule,
  type Schedule,
} from "@/modules/business-hours/hours";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import { replacedMessageId } from "@/modules/chatwoot/channel-failure";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { replyKeyOf } from "@/modules/chatwoot/constants";
import { conversationIsGone } from "@/modules/chatwoot/conversation-gone";
import { openForHumanQueue } from "@/modules/chatwoot/human-takeover";
import {
  type LoadChatwootClientDeps,
  loadAgentBot,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import {
  type ChatwootMessageRow,
  outboundAuthor,
  pendingIncoming,
} from "@/modules/chatwoot/messages";
import {
  parseLiveConversation,
  shouldBotHandle,
} from "@/modules/chatwoot/normalize";
import type { OurBots } from "@/modules/chatwoot/our-bots";
import { reconcileMirrorFromLive } from "@/modules/chatwoot/reconcile";
import { STATUS_CLAIM_TTL_MS } from "@/modules/chatwoot/status-claim";
import { readContactAuthConfig } from "@/modules/contact-auth/settings";
import { recordConversationError } from "@/modules/conversations/error";
import {
  announceFailedTurn,
  claimFailureNotice,
  noteText,
  turnRunning,
} from "@/modules/conversations/failure-note";
import { heldConversationsKey, ourBotIds } from "@/modules/conversations/held";
import { settleHolder } from "@/modules/conversations/held-release";
import {
  answerAtOpening,
  type ReengageOutcome,
} from "@/modules/conversations/reengage";
import {
  loadedResponder,
  responderSelect,
} from "@/modules/conversations/responder";
import { readBurstPage } from "@/modules/debounce/handler";
import { replyingAs } from "@/modules/debounce/owed";
import { debounceDedupeKey } from "@/modules/debounce/service";
import {
  foreignReplyBoundary,
  readSelectionState,
} from "@/modules/debounce/watermark";
import { emitDeadLetter } from "@/modules/flowlog/dead-letter";
import { replaces, resendDueAt } from "@/modules/followups/undelivered";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import { readHandoffConfig } from "@/modules/handoff/settings";
import {
  PROACTIVE_SEND_ID_PREFIX,
  PROACTIVE_TAP_SEND_ID_PREFIX,
} from "@/modules/proactive-messages/definition";
import { fixedActionTaps } from "@/modules/proactive-messages/tap";
import { JOB_DEATH_LEVEL } from "@/modules/scheduler/lanes";
import {
  type ClaimedJob,
  jobRetired,
  jobRetiredStrict,
  jobRetriesAfterFailure,
} from "@/modules/scheduler/service";
import {
  announceJobDeath,
  type JobContext,
  type JobResult,
  jobLossLine,
  registerDeadLetterHandler,
  registerJobHandler,
} from "@/modules/scheduler/worker";
import {
  proactiveSendMode,
  readServiceWindowConfig,
} from "@/modules/service-window/service";
import { announceSpendCeilingOnConversation } from "@/modules/spend-ceiling/notice";
import {
  type SpendCeilingResult,
  spendCeilingVerdict,
} from "@/modules/spend-ceiling/service";
import { postOutOfHoursNotice } from "./notice";
import {
  lostTurnDedupeKey,
  type OwedToTeam,
  readResumePayload,
  resumeRunAt,
} from "./resume";
import { servesContact } from "./serves";

// The RESUME_AT_OPENING run: the schedule opened over a conversation it had silenced, and the customer
// is answered if nobody did it first. Everything decided at the arm is asked again here, hours later,
// and Chatwoot is read live, because a person may have worked the conversation in the meantime. The
// turn is the re-engage's (`answerAtOpening`); past WhatsApp's 24h window it is a proactive send,
// which falls to the template or to the explained note.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// How long to stand back when another turn holds the conversation, and how many times before the run
// counts as a failure (twenty minutes, past any turn).
const BUSY_BACKOFF_MS = 30_000;
const BUSY_LIMIT = 40;

const NOT_ANSWERED = "🌙 **O horário abriu, mas o agente não respondeu.**";
const TEAM_SENDS_TEMPLATE =
  "O cliente continua sem resposta: alguém da equipe precisa retomar com um template.";

export const RESUME_WINDOW_SILENT_NOTE = `${NOT_ANSWERED} A janela de 24 horas do WhatsApp já fechou.\n\n${TEAM_SENDS_TEMPLATE}`;
export const RESUME_NOT_AUTHORIZED_NOTE = `${NOT_ANSWERED} Este contato não está autorizado a ser atendido por ele.\n\nA mensagem recebida fora do horário continua sem resposta.`;
export const RESUME_PROACTIVE_LIMIT_NOTE = `${NOT_ANSWERED} A janela de 24 horas do WhatsApp já fechou, e o limite de mensagens proativas foi atingido.\n\n${TEAM_SENDS_TEMPLATE}`;
export const RESUME_WINDOW_OPENED_NOTE = `${NOT_ANSWERED} A janela de 24 horas do WhatsApp já fechou e não há template configurado, então a conversa foi aberta para a equipe.\n\n**Responder ao cliente:** envie um template aprovado.\n\n${HOW_TO_GIVE_BACK}\n\n**Para o agente retomar sozinho:** configure um template em "Janela de 24h do WhatsApp", nas configurações do agente.`;

// How long a claimed message may go without a visible reply before it counts as one that was never
// sent: past the slowest delivery of a reply in balloons.
const CLAIM_SETTLE_MS = 5 * 60_000;

// How long a reply in doubt may still take to show up once Chatwoot answers again, counted from the first
// read that did not find it.
const REPLY_SETTLE_MS = 60_000;

const DONE: JobResult = { outcome: "done" };

// A row out of tries keeps trying to hand the conversation to the team: a quarter of the time already
// waited apart, so a short outage ends within minutes and a long one costs a read every so often. The
// shortest wait outlasts the mirror's status claim that an earlier try may have left (STATUS_CLAIM_TTL_MS).
const HAND_OVER_MIN_MS = 60_000;
// With the second read of a missing reply (REPLY_SETTLE_MS) and the scheduler's ticks, the team has the
// conversation within 15 minutes of Chatwoot's return.
const HAND_OVER_MAX_MS = 13 * 60_000;
// Friday evening to Monday morning.
export const HAND_OVER_LIMIT_MS = 72 * 3_600_000;

export function nextHandOverAt(since: Date, now: Date): Date | null {
  const waited = now.getTime() - since.getTime();
  if (waited >= HAND_OVER_LIMIT_MS) return null;
  return new Date(
    now.getTime() +
      Math.min(HAND_OVER_MAX_MS, Math.max(HAND_OVER_MIN_MS, waited / 4)),
  );
}

// The turn did not run, or ran and was withdrawn, for something that passes: whoever holds the
// conversation finishes, and the next run finds either an answer or the same tail.
const COME_BACK: ReadonlySet<ReengageOutcome> = new Set<ReengageOutcome>([
  "busy",
  "thread-busy",
  "superseded",
  "agent-unavailable",
]);

function loadState(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
  // The agent whose row owes the team the conversation: with none on the inbox, it is owed all the same.
  owedBy: bigint | null,
) {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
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
        status: true,
        openedForTeamMessageId: true,
        contactId: true,
        testActivatedAt: true,
        lastInboundAt: true,
        lastError: true,
        lastErrorAt: true,
        statusClaimUntil: true,
        ...responderSelect({
          id: true,
          chatwootInboxId: true,
          channelType: true,
          provider: true,
        }),
      },
    });
    if (!conv?.inbox) return null;
    const { agentId } = loadedResponder(conv);
    const changing =
      (await db.schedulerJob.count({
        where: {
          kind: "HELD_CONVERSATIONS",
          dedupeKey: heldConversationsKey(conv.inbox.id),
          status: { in: ["PENDING", "CLAIMED"] },
        },
      })) > 0;
    // Without an agent the pass opens it, unless the same agent is back first.
    if (agentId === null && changing && conv.status === "pending")
      return "no-agent-yet";
    const bound = agentId
      ? await db.agent.findUnique({
          where: { id: agentId },
          select: {
            id: true,
            enabled: true,
            mode: true,
            settings: true,
            businessHoursId: true,
          },
        })
      : null;
    const agent =
      bound ??
      (owedBy === null
        ? null
        : {
            id: owedBy,
            enabled: false,
            mode: "production",
            settings: {},
            businessHoursId: null,
          });
    if (!agent) return null;
    const bh =
      agent.businessHoursId === null
        ? null
        : await db.businessHours.findUnique({
            where: { id: agent.businessHoursId },
            select: { windows: true, exceptions: true, timezone: true },
          });
    const testActivatedAt = await episodeTestActivatedAt({
      tenantId,
      instanceId,
      cfg: readChannelRedirectConfig(agent.settings),
      agentMode: agent.mode,
      conv: {
        testActivatedAt: conv.testActivatedAt,
        contactId: conv.contactId,
        chatwootInboxId: conv.inbox.chatwootInboxId,
      },
      base,
      scoped: db,
    });
    return {
      conv,
      changing,
      bots: await ourBotIds(db, instanceId),
      handedOver: conv.handover !== null,
      inbox: conv.inbox,
      agent,
      hours: bh ? parseSchedule(bh) : null,
      testActivatedAt,
    };
  });
}

// A row that owes the team the conversation reschedules itself instead of failing, so its tries are
// bounded by time and one outage is one alert, the one its death wrote.
export async function resumeAtOpeningHandler(
  job: ClaimedJob,
  base: PrismaClient = basePrisma,
  deps: RuntimeDeps = {},
  run?: JobContext,
): Promise<JobResult> {
  const owed = readResumePayload(job.payload)?.owed ?? null;
  const learned: Record<string, unknown> = {};
  try {
    return await runResume(job, base, deps, run, learned);
  } catch (err) {
    if (owed === null) throw err;
    const now = deps.now?.() ?? new Date();
    const runAt = nextHandOverAt(owed.since, now);
    logger.warn(
      { err, jobId: String(job.id), runAt },
      "resume: the conversation did not reach the team",
    );
    if (runAt !== null)
      return { outcome: "reschedule", runAt, payloadPatch: learned };
    if (!(await jobRetired(job, base))) announceNeverHandedOver(job, err, base);
    return DONE;
  }
}

function announceNeverHandedOver(
  job: ClaimedJob,
  err: unknown,
  base: PrismaClient,
): void {
  const cause = err instanceof Error ? err.message : String(err);
  emitDeadLetter({
    tenantId: job.tenantId,
    unit: "job",
    level: JOB_DEATH_LEVEL.RESUME_AT_OPENING,
    error: jobLossLine(
      "RESUME_AT_OPENING",
      "died",
      `gave up handing the conversation to the team after ${HAND_OVER_LIMIT_MS / 3_600_000} hours: ${cause}`,
    ),
    detail: {
      kind: "RESUME_AT_OPENING",
      jobId: String(job.id),
      ...(job.dedupeKey ? { dedupeKey: job.dedupeKey } : {}),
    },
    base,
  });
}

async function runResume(
  job: ClaimedJob,
  base: PrismaClient,
  deps: RuntimeDeps,
  run: JobContext | undefined,
  // What a try that throws leaves on the row for the next one.
  learned: Record<string, unknown>,
): Promise<JobResult> {
  const payload = readResumePayload(job.payload);
  const parsed = payload ? parseThreadId(payload.threadId) : null;
  if (!payload || !parsed || parsed.tenantId !== job.tenantId) {
    logger.warn(
      { jobId: String(job.id) },
      "resume: the job names no conversation of this account; dropping it",
    );
    return DONE;
  }
  const {
    threadId,
    sinceMessageId,
    lastSilencedId,
    notOwed,
    openForTeam,
    owed,
  } = payload;
  const { tenantId, instanceId, conversationId } = parsed;
  const lost = job.dedupeKey === lostTurnDedupeKey(threadId);
  const standDown = (why: string): JobResult => {
    logger.info(
      "resume: nothing sent at the opening (conv=%s): %s",
      String(conversationId),
      why,
    );
    return DONE;
  };

  const stillWanted = async ({ strict }: { strict: boolean }) =>
    !(await (strict ? jobRetiredStrict(job, base) : jobRetired(job, base)));
  // Stands back while somebody else holds the conversation, a bounded number of times.
  const comeBack = (
    why: string,
    patch: Record<string, unknown> = {},
  ): JobResult => {
    // A row that owes the team waits by its own pace, and a busy conversation is not a failure of it.
    const later =
      owed && nextHandOverAt(owed.since, deps.now?.() ?? new Date());
    if (later)
      return { outcome: "reschedule", runAt: later, payloadPatch: patch };
    const waits =
      typeof job.payload.waits === "number" ? job.payload.waits + 1 : 1;
    if (waits > BUSY_LIMIT)
      throw new Error(`the conversation stayed unavailable (${why})`);
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + BUSY_BACKOFF_MS),
      payloadPatch: { ...patch, waits },
    };
  };

  if (owed !== null) learned.absentSince = null;
  const state = await loadState(
    base,
    tenantId,
    instanceId,
    conversationId,
    owed === null ? null : payload.agentId,
  );
  if (!state) return standDown("no agent answers this conversation any more");
  const waitForPass = (): JobResult => ({
    outcome: "reschedule",
    runAt: new Date(Date.now() + BUSY_BACKOFF_MS),
  });
  if (state === "no-agent-yet") return waitForPass();
  const { conv, inbox, agent, hours } = state;
  const changed = changedSince(state, payload.agentId, openForTeam, owed);
  const agentLeft = agent.id !== payload.agentId || !agent.enabled;
  const leftOwed = agentLeft && owed !== null;
  // The pass over the change reads this row to know the team is owed the conversation, so the row waits
  // for it to end. It looks only at what the mirror calls `pending`: a hand-over that failed left this
  // one `open` there, and then nobody but a row that owes the team is looking at it.
  const passHasIt =
    state.changing && (conv.status === "pending" || owed === null);
  // Switched on again before Chatwoot is back, the agent has the conversation still, and the pass leaves
  // it: a row that owes the team waits by its own pace, bounded like any late try.
  if (passHasIt && owed !== null && !openForTeam && !agent.enabled)
    throw new Error("the pass over the switched-off agent has not ended");
  if (
    passHasIt &&
    (agent.id !== payload.agentId ||
      // Until it opened this one: switched on again before Chatwoot is back, the pass leaves it here.
      (!agent.enabled && conv.status === "pending"))
  )
    return waitForPass();
  // Past it, only a row that owes the team has anything left to do for an agent that left.
  if (changed !== null && !openForTeam && agentLeft && !leftOwed)
    return standDown(changed);

  const now = deps.now?.() ?? new Date();
  // The team can take a conversation whatever the hour.
  if (
    !openForTeam &&
    owed === null &&
    hours &&
    hours.windows.length > 0 &&
    !isOpenAt(hours, now)
  ) {
    const runAt = resumeRunAt(hours, now, threadId);
    // With no opening to wait for, the tries run out and the team gets the conversation.
    if (runAt) return { outcome: "reschedule", runAt };
    if (changed === null) throw new Error("the schedule does not open again");
  }

  // A try of this run that acted and failed around a change of the inbox's agent is the team's now: it
  // is opened here, and the check below stands down, instead of the action running again.
  await settleHolder({
    tenantId,
    instanceId,
    conversationId,
    base,
    makeClient: deps.makeClient,
  });
  const bot =
    (await loadAgentBot(tenantId, instanceId, agent.id, base)) ??
    (leftOwed
      ? await loadAgentBot(tenantId, instanceId, payload.agentId, base)
      : null);
  const client = await loadChatwootClient(tenantId, instanceId, {
    base,
    makeClient: deps.makeClient,
    botToken: bot?.accessToken,
  });
  // A Chatwoot that does not answer throws, and the job's own retries wait for it: answering on the
  // mirror's word could talk over the person who took the conversation during the night.
  const ourAgentBotId: OurBots = state.handedOver
    ? [...state.bots]
    : (bot?.chatwootAgentBotId ?? null);
  // Left by its agent, the conversation may still be on the bot that agent had.
  const ourBots = leftOwed ? state.bots : null;
  const seenLive = await readLiveOwnership({
    client,
    tenantId,
    instanceId,
    conversationId,
    ourAgentBotId,
    ourBots,
    waitForClaim: owed !== null,
    base,
  });
  if (seenLive === "gone") return standDown("the conversation was deleted");
  const ownedLive = seenLive.ours;
  // The pass over a switched-off agent opened it for this message or a newer one, and the team gave it back.
  if (
    (leftOwed || (openForTeam && ownedLive)) &&
    conv.openedForTeamMessageId !== null &&
    conv.openedForTeamMessageId >= sinceMessageId
  )
    return standDown("the team already had it");
  // Only now that Chatwoot answers: a change undone during an outage leaves the answer owed.
  if (changed !== null && !openForTeam && owed === null)
    return standDown(changed);
  // A deleted agent left no bot to sign as.
  const postNote = (text: string) =>
    bot === null
      ? client.sendMessageAsAdmin(conversationId, text, { private: true })
      : client.sendPrivateNote(conversationId, text);
  const noteOnOpened = async (text: string): Promise<boolean> => {
    try {
      await postNote(text);
      return true;
    } catch (err) {
      logger.error(
        { err, conversationId: String(conversationId) },
        "resume: the conversation was opened for the team without the note that says why",
      );
      return false;
    }
  };
  // The operator's note about the opening this retry owed, once per closed period. With the
  // conversation open the team has it, so a refused note is only logged; still pending, nothing else
  // tells them, so the run comes back to say it.
  const noteForTeam = async (
    fate: "opened-for-team" | "not-opened",
  ): Promise<void> => {
    const text = outOfHoursNote(fate);
    if (fate === "not-opened" && !(await stillWanted({ strict: false })))
      return;
    let refused: unknown = null;
    const post = async () => {
      if (fate === "opened-for-team") return noteOnOpened(text);
      try {
        await client.sendPrivateNote(conversationId, text);
        return true;
      } catch (err) {
        refused = err;
        return false;
      }
    };
    if (hours)
      await postOutOfHoursNotice({
        tenantId,
        conversationRowId: conv.id,
        hours,
        now,
        fate,
        post,
        base,
      });
    else await post();
    if (refused !== null) throw refused;
  };
  // Open with no person on it, as an opening of ours leaves it. Chatwoot's own word: the mirror still says
  // `open` for a hand-over that failed, whoever has the conversation by now.
  const openWithNobody =
    !ownedLive && seenLive.status === "open" && !seenLive.byPerson;
  // A late try whose opening landed with its answer lost, or whose note was refused after it.
  const openedBefore = openWithNobody && owed?.opening === true && !openForTeam;
  if (!ownedLive && !openedBefore) {
    // An attempt whose answer was lost may have opened it all the same, and the note is still owed.
    if (openForTeam && openWithNobody) await noteForTeam("opened-for-team");
    return standDown("a person has it, or it was closed");
  }
  const serves = () =>
    servesContact({
      tenantId,
      agentId: agent.id,
      settings: agent.settings,
      contactDbId: conv.contactId,
      conversationDbId: conv.id,
      conversationId,
      inboxId: inbox.chatwootInboxId,
      channelType: inbox.channelType,
      messageText: null,
      requestKey: `job:${job.id}`,
      base,
      fetchImpl: deps.contactAuthFetch,
    });

  const selectTail = async (page: ChatwootMessageRow[]) =>
    (await splitTail(page)).owed;
  // What the customer wrote since the silence began, and which of it nobody answered.
  const splitTail = async (page: ChatwootMessageRow[]) => {
    const written = pendingIncoming(page, sinceMessageId - 1).filter(
      (m) => !m.imported && !notOwed.includes(m.id),
    );
    // The agent that left signs as another bot, and neither the part of its reply that landed nor a slow
    // tool's word is somebody else's answer.
    const answeredThrough = foreignReplyBoundary(
      leftOwed
        ? page.filter(
            (m) => !ofTheReply(m) && answersCustomer(m, inbox.provider),
          )
        : page,
      {
        managedBotId: ourAgentBotId,
        whatsappProvider: inbox.provider,
      },
    );
    // A tap a fixed action took ran no turn: it neither answers the night nor waits for an answer.
    const taps = await fixedActionTaps({
      tenantId,
      conversation: {
        chatwootInstanceId: instanceId,
        chatwootConversationId: conversationId,
      },
      page: written,
      seen: page,
      initiatedBy: "opening",
      base,
    });
    const byNobodyElse = written.filter(
      (m) => m.id > answeredThrough && !taps.has(m.id),
    );
    const marks = await readSelectionState({
      tenantId,
      conversationDbId: conv.id,
      messageIds: byNobodyElse.map((m) => m.id),
      as: replyingAs(loadedResponder(conv)),
      base,
    });
    // A turn that took a later message read the earlier ones in the conversation's memory, so its
    // claim answers for everything below it, and so does the silence a live turn chose.
    const repliedThrough = Math.max(
      0,
      ...marks.claimed,
      ...(await settledSinceOpening({
        tenantId,
        conversationDbId: conv.id,
        messageIds: byNobodyElse
          .filter((m) => lastSilencedId !== null && m.id > lastSilencedId)
          .filter((m) => !m.isReaction)
          .map((m) => m.id),
        hours,
        claimUntil: conv.statusClaimUntil,
        base,
      })),
    );
    return {
      byNobodyElse,
      // Somebody spoke after the message, or a turn took it or a later one.
      settled: Math.max(answeredThrough, repliedThrough) >= sinceMessageId,
      owed: byNobodyElse.filter(
        (m) => m.id > repliedThrough && !resetLandedAfter(m.id, marks.resetAt),
      ),
    };
  };
  const readTail = () =>
    readBurstPage(client, conversationId, {
      armedLast: null,
      after: sinceMessageId - 1,
      reactionArmed: true,
    });
  // A message the channel refused reached nobody, unless its resend did. Only what a row owes the team is
  // judged so: any other refusal is the channel's own path (../chatwoot/channel-failure.ts).
  const refused = (m: ChatwootMessageRow) =>
    m.messageType === "outgoing" && (m.failed === true || !!m.externalError);
  const lostToChannel = (rows: ChatwootMessageRow[]) =>
    rows.filter(
      (m) => refused(m) && !rows.some((r) => !refused(r) && replaces(r, m.id)),
    );
  const arrived = (rows: ChatwootMessageRow[]) => {
    const lost = owed === null ? [] : lostToChannel(rows);
    return lost.length === 0 ? rows : rows.filter((m) => !lost.includes(m));
  };
  // The reply whose send was in doubt, whole.
  const reply = owed?.reply ?? null;
  const landed = (rows: ChatwootMessageRow[]) =>
    reply?.parts.some((ids) =>
      ids.every((id) => rows.some((m) => m.sendId === id)),
    ) === true;
  // A reply of one message can be a row with no name, on a Chatwoot that stores none. Of several, such a
  // row says that a reply is there, not that every part of it is.
  const nameless = (rows: ChatwootMessageRow[]) =>
    reply === null ||
    (!reply.partial &&
      !rows.some(ofTheReply) &&
      reply.parts.some((ids) => ids.length === 1));
  const ofTheReply = (m: ChatwootMessageRow) =>
    reply?.keys.includes(replyKeyOf(m.sendId) ?? "") === true;
  const read = await readTail();
  const page = arrived(read);
  if (landed(page)) return standDown("the reply in doubt had landed");
  const refusedReply = lostToChannel(read).filter(
    (m) =>
      m.id > sinceMessageId &&
      (reply === null
        ? outboundAuthor(m, inbox.provider) === "agent_bot"
        : ofTheReply(m) || (m.sendId === null && nameless(read))),
  );
  const incomplete = reply !== null && (reply.partial || page.some(ofTheReply));
  const tail = await splitTail(page);
  // The late tries reach past the opening, so the customer may have written to an agent that is answering:
  // that turn comes first, since opening the conversation would drop its reply.
  const answers = (rows: ChatwootMessageRow[]) =>
    rows.filter(
      (m) => m.id > sinceMessageId && answersCustomer(m, inbox.provider),
    ).length;
  const turnAhead = async (): Promise<boolean> => {
    const waiting = (t: typeof tail) =>
      t.byNobodyElse.map((m) => m.id).join(",");
    const again = arrived(await readTail());
    return (
      answers(again) !== answers(page) ||
      waiting(await splitTail(again)) !== waiting(tail) ||
      (await turnQueued(base, tenantId, threadId)) ||
      (await turnRunning({ tenantId, instanceId, conversationId, base }))
    );
  };
  // Opens the conversation for the team, on Chatwoot's word that it is still the bot's. A refusal means
  // somebody has it already. A failure fails the run: its retries open it, and past them the hand-over
  // of any failed turn tells the team.
  const openForTheTeam = async (
    note: () => Promise<unknown>,
  ): Promise<JobResult> => {
    const live = () =>
      readLiveOwnership({
        client,
        tenantId,
        instanceId,
        conversationId,
        ourAgentBotId,
        ourBots,
        waitForClaim: false,
        base,
      });
    let ahead = false;
    const outcome = await openForHumanQueue({
      gate: "out-of-hours",
      conversationId,
      stillOurs: async () => {
        const now = await live();
        if (now === "gone" || !now.ours) return false;
        ahead = owed !== null && (await turnAhead());
        // Last, since those reads take their time: a newer message may have opened it meanwhile.
        const go = !ahead && (await stillWanted({ strict: true }));
        // Asked from here on, whatever Chatwoot answers.
        if (go) learned.teamOpening = true;
        return go;
      },
      client: async () => client,
      asAdmin: leftOwed && bot === null,
    });
    if (outcome === "failed")
      throw new Error("the conversation could not be opened for the team");
    if (ahead) return comeBack("a newer message is being answered");
    if (outcome === "refused") return standDown("somebody has it already");
    run?.commit();
    // The mirror learns it now rather than from Chatwoot's event, so a message on its way does not
    // find the conversation still the bot's. The conversation is open either way.
    await live().catch((err: unknown) => {
      logger.warn(
        { err, conversationId: String(conversationId) },
        "resume: the mirror was not refreshed after opening the conversation for the team",
      );
    });
    await note();
    return DONE;
  };
  // The failure note of a row out of tries. Whether the team has it: the row trusts only its own memory,
  // since the notice's 30 minutes are also spent by a note that Chatwoot refused.
  const tellOfFailure = async (
    due: OwedToTeam,
    opened: boolean,
  ): Promise<boolean> => {
    if (due.told || !(await stillWanted({ strict: true }))) return true;
    const claimed = await claimFailureNotice({
      tenantId,
      instanceId,
      chatwootConversationId: conversationId,
      cooldownMs: 0,
      base,
    });
    if (!claimed) return false;
    try {
      const refusal = refusedReply.map((m) => m.externalError).find((e) => !!e);
      const why = refusal
        ? sanitizeErrorMessage(refusal)
        : incomplete
          ? "o Chatwoot saiu do ar durante o envio, e parte da resposta não está na conversa"
          : (due.error ?? "the conversation could not be opened for the team");
      const text = incomplete
        ? noteText(why, opened, "A resposta do agente chegou incompleta.")
        : noteText(why, opened);
      await postNote(text);
      learned.teamTold = true;
      return true;
    } catch (err) {
      logger.warn(
        { err, conversationId: String(conversationId) },
        "resume: the note about an unanswered conversation was refused",
      );
      return false;
    }
  };
  // Chatwoot can answer and refuse only the opening: the note tells the team, and the late tries go on,
  // since a pending conversation is in nobody's queue.
  const openOwed = async (note: () => Promise<unknown>): Promise<JobResult> => {
    try {
      return await openForTheTeam(note);
    } catch (err) {
      if (owed !== null) await tellOfFailure(owed, false);
      throw err;
    }
  };
  // Any message opens the conversation, one with nothing in it for a model to answer included.
  if (openForTeam) {
    if (tail.settled) return standDown("somebody already answered");
    // Set to do something else since the message arrived: nothing is opened, and nothing else owes the
    // message an answer or a word.
    if (changed !== null && !leftOwed) {
      await noteForTeam("not-opened");
      return standDown(changed);
    }
    // The contact gate was asked when the message arrived, with its text, which this run does not have.
    return openOwed(() => noteForTeam("opened-for-team"));
  }
  const newest = Math.max(
    sinceMessageId,
    ...tail.byNobodyElse.map((m) => m.id),
  );
  // The one thing that tells the team the promised answer did not go out, so a note Chatwoot refuses
  // fails the run: its retries post it, and past them the conversation is handed to the team.
  const tell = async (text: string): Promise<void> => {
    if (!(await stillWanted({ strict: false }))) return;
    await client.sendPrivateNote(conversationId, text);
  };

  // What a row out of tries still owes: the conversation in the team's queue, with the note any failed turn
  // leaves. The mirror is not claimed first, as `announceFailedTurn` does: a status refused at every try
  // would announce a change each time that Chatwoot never made.
  const handOverOwed = async (due: OwedToTeam): Promise<JobResult> => {
    const untold = "the team was not told of the unanswered conversation";
    // An agent that only watches, or in test mode, opens nothing, and nothing else tells the team.
    if (changed !== null && !leftOwed) {
      if (!(await tellOfFailure(due, openedBefore))) throw new Error(untold);
      return standDown(changed);
    }
    if (!openedBefore) {
      // An endpoint that does not answer keeps nobody out: what follows is a person, not the agent. Not
      // asked over a lost turn, whose hand-over asks no gate with Chatwoot up either.
      if (
        !lost &&
        !leftOwed &&
        !readContactAuthConfig(agent.settings).handoffEnabled &&
        (await serves()) === "refused"
      ) {
        await tell(RESUME_NOT_AUTHORIZED_NOTE);
        return DONE;
      }
      let opened = false;
      const result = await openOwed(async () => {
        opened = true;
      });
      if (!opened) return result;
    }
    // Before the assignment: with a person on it, the next try would leave the conversation alone.
    if (!(await tellOfFailure(due, true))) throw new Error(untold);
    // The target is the choice of an agent that no longer answers here.
    if (leftOwed) return DONE;
    await assignPinnedTarget({
      client,
      conversationId,
      instanceId,
      handoff: readHandoffConfig(agent.settings),
      // Chatwoot's word, since the mirror may not have learned of the opening yet. Unreadable does not
      // block: the opening just landed.
      stillWanted: async () => {
        const holder = parseLiveConversation(
          await client.getConversation(conversationId).catch(() => null),
        );
        return (
          holder === null ||
          (holder.status === "open" && holder.assigneeType !== "User")
        );
      },
      logLabel: "late hand-over",
    });
    return DONE;
  };
  // The tail leaves out a blank message, whose burst had a question before it, and a tap a fixed action
  // took, whose run may have died. The row says the turn was lost, so only an answer since ends it, as the
  // hand-over with Chatwoot up asks nothing of the message.
  const leftOut =
    lost &&
    !tail.settled &&
    tail.byNobodyElse.length === 0 &&
    !page.some(
      (m) =>
        m.id > sinceMessageId &&
        answersCustomer(m, inbox.provider) &&
        !ofTheReply(m) &&
        // A file beside a reply in doubt can be that reply's own.
        (m.sendId === null
          ? nameless(read)
          : reply === null || replyKeyOf(m.sendId) !== null),
    );
  // Not there yet is not lost: a write Chatwoot took can show up seconds after it answers again, and a
  // refused message can still have its resend on the way.
  const notYet = async (): Promise<JobResult | null> => {
    if (owed === null) return null;
    const clock = deps.now?.() ?? new Date();
    const resendAt = await resendDueAt({
      tenantId,
      instanceId,
      refused: refusedReply,
      now: clock,
      base,
    });
    if (resendAt !== null)
      return {
        outcome: "reschedule",
        runAt: new Date(
          Math.max(resendAt.getTime(), clock.getTime() + REPLY_SETTLE_MS),
        ),
      };
    const since = owed.absentSince ?? clock;
    learned.absentSince = since.toISOString();
    return clock.getTime() - since.getTime() < REPLY_SETTLE_MS
      ? {
          outcome: "reschedule",
          runAt: new Date(clock.getTime() + REPLY_SETTLE_MS),
          payloadPatch: learned,
        }
      : null;
  };
  if (tail.owed.length === 0 && !leftOut) {
    // A run that claimed the messages and did not send, by a refused send or a process that died,
    // leaves a claim nobody gives back: no later turn may answer them, so the conversation goes to the
    // team. Only an error newer than the claim, or a reply missing from the thread, tells it from an
    // answer.
    const retried =
      job.attempts > 0 || job.payload.unsent === true || owed !== null;
    const unsent =
      !retried || tail.byNobodyElse.length === 0
        ? "no"
        : await claimWithoutReply({
            tenantId,
            conversationDbId: conv.id,
            messageIds: tail.byNobodyElse.map((m) => m.id),
            errorAt: conv.lastErrorAt,
            doubt: reply ? (owed?.since ?? null) : null,
            nameless: nameless(read),
            page,
            whatsappProvider: inbox.provider,
            now,
            base,
          });
    if (unsent === "too-early")
      return {
        outcome: "reschedule",
        runAt: new Date(now.getTime() + CLAIM_SETTLE_MS),
        payloadPatch: { unsent: true },
      };
    if (unsent === "yes") {
      if (owed !== null) return (await notYet()) ?? handOverOwed(owed);
      const handedOver = await announceFailedTurn({
        retriesItself: true,
        tenantId,
        instanceId,
        chatwootConversationId: conversationId,
        assess: async () => ({
          path: "direct",
          fence: (await jobRetired(job, base)) ? "superseded" : "clear",
        }),
        aboutMessageId: newest,
        replyLost: true,
        error: conv.lastError ?? "the reply was interrupted before it was sent",
        base,
        deps: { makeClient: deps.makeClient },
      });
      if (handedOver === "failed")
        throw new Error("the unanswered conversation could not be handed over");
      // Posted says the note left, and coalesced that an earlier one covers it, neither that the
      // conversation left the bot: when it is still the bot's the hand-over did not happen, and only
      // another attempt gives it to the team.
      // Chatwoot's own word, since the mirror says open for as long as the refused hand-over's claim.
      if (
        (handedOver === "posted" || handedOver === "coalesced") &&
        (await stillWanted({ strict: true })) &&
        (await chatwootSaysOurs(client, conversationId, ourAgentBotId))
      )
        throw new Error("the unanswered conversation is still the bot's");
      // Another turn holds the contact's thread: whether this conversation is still owed is asked again
      // once it ends.
      if (handedOver === "not-lost" && (await stillWanted({ strict: false })))
        return comeBack("the hand-over found a turn running", {
          unsent: true,
        });
      return DONE;
    }
    return standDown("somebody already answered");
  }
  if (owed !== null)
    return (
      (reply !== null || refusedReply.length > 0 ? await notYet() : null) ??
      handOverOwed(owed)
    );

  const mode = proactiveSendMode(
    readServiceWindowConfig(agent.settings),
    conv.lastInboundAt,
    now,
    { channelType: inbox.channelType, provider: inbox.provider },
  );
  const announceCeiling = (
    verdict: SpendCeilingResult,
    speaker: { agentId: bigint; agentBotId: number | null },
  ) =>
    announceOverCeiling({
      tenantId,
      instanceId,
      conversationId,
      conversationRowId: conv.id,
      ourAgentBotId,
      lastMessageId: newest,
      verdict,
      speaker,
      customerReachable: mode === "freeform",
      client,
      stillWanted: () => stillWanted({ strict: false }),
      tell,
      base,
    });
  // Nothing the agent may send reaches the customer any more, so the team gets the conversation, unless
  // the agent does not serve the contact and the hand-off of refused contacts is off. An agent in test mode opens nothing: its draft stays
  // as a note, below.
  if (mode === "note" && agent.mode !== "test") {
    if (!readContactAuthConfig(agent.settings).handoffEnabled) {
      const verdict = await serves();
      if (verdict === "unknown")
        throw new Error("the contact authorization check did not answer");
      if (verdict === "refused") {
        await tell(RESUME_NOT_AUTHORIZED_NOTE);
        return DONE;
      }
    }
    return openForTheTeam(() => noteOnOpened(RESUME_WINDOW_OPENED_NOTE));
  }
  if (mode !== "freeform") {
    const held: { why: NudgeHeldBack | null } = { why: null };
    const outcome = await runAgentNudge({
      onHeldBack: (why) => {
        held.why = why;
      },
      signal: run?.signal,
      runKey: `job:${job.id}`,
      expectAgentId: agent.id,
      tenantId,
      threadId,
      nudge: {
        source: "availability",
        kind: "schedule_opened",
        summary:
          "The customer wrote while the business hours were closed and was not answered. They are open now.",
        conversation: tail.owed
          .map((m) => m.content.trim())
          .filter(Boolean)
          .join("\n"),
        instructions:
          "Answer what the customer asked while you were closed. This is the reply they are waiting for, so do not stay silent.",
        occasionId: `opening:${sinceMessageId}`,
      },
      ifNotOurs: "stop",
      stillWanted,
      base,
      deps,
    });
    if (outcome === "over-ceiling") {
      const verdict = await spendCeilingVerdict({
        tenantId,
        source: "inbox",
        base,
      });
      if (verdict.state === "over") {
        await announceCeiling(verdict, {
          agentId: agent.id,
          agentBotId: bot?.chatwootAgentBotId ?? null,
        });
        return DONE;
      }
    }
    if (
      outcome === "agent-unavailable" &&
      (await runScopedOn(base, sysCtx(tenantId), (db) =>
        loadAgentConfig(
          db,
          {
            tenantId,
            instanceId,
            conversationId,
            agentId: agent.id,
            threadId,
          },
          { skipExperiment: true, reportsMissingCredential: true },
        ),
      ).then((cfg) => cfg?.modelCredentialUnavailable))
    )
      throw new ModelCredentialUnavailableError();
    if (isRepairableNudgeRefusal(outcome)) {
      const retry = nextNudgeRetry(job.payload, now);
      if (retry.retry)
        return {
          outcome: "reschedule",
          runAt: retry.runAt,
          payloadPatch: { nudgeRetries: retry.attempt },
        };
      // NOTE: the job's own retries, then the note and the handoff any turn that failed leaves.
      throw new Error(`the agent stayed unable to answer (${outcome})`);
    }
    if (held.why === "authorization-unavailable")
      throw new Error("the contact authorization check did not answer");
    if (held.why === "not-authorized") await tell(RESUME_NOT_AUTHORIZED_NOTE);
    else if (held.why === "proactive-limit")
      await tell(RESUME_PROACTIVE_LIMIT_NOTE);
    else if (nudgeReachedConversation(outcome)) run?.commit();
    else if (outcome === "silent") await tell(RESUME_WINDOW_SILENT_NOTE);
    return DONE;
  }

  try {
    const { outcome } = await answerAtOpening(
      tenantId,
      conv.id,
      {
        selectTail,
        sinceMessageId,
        signal: run?.signal,
        afterThrow: jobRetriesAfterFailure(job) ? "retry" : "dead_letter",
        stillWanted,
        onOverCeiling: announceCeiling,
      },
      deps,
      base,
    );
    if (COME_BACK.has(outcome)) return comeBack(outcome);
    if (outcome === "not-authorized") await tell(RESUME_NOT_AUTHORIZED_NOTE);
    logger.info(
      "resume: the opening ran its turn (conv=%s outcome=%s)",
      String(conversationId),
      outcome,
    );
    return DONE;
  } catch (err) {
    if (await stillWanted({ strict: false })) {
      await recordConversationError({
        tenantId,
        instanceId,
        chatwootConversationId: conversationId,
        error: err,
        base,
      });
    }
    throw err;
  }
}

// Whether the newest claim over these messages has no reply of ours in the thread after it. The away
// message and a slow tool's acknowledgement are ours too, but they leave before the claim, seconds
// before in the second case, so there is no margin beyond Chatwoot's whole-second stamps. Clocks
// further apart than a reply takes to leave cost the team a note, never the customer an answer. An
// error recorded after the claim is that send failing; an older one says nothing about it. A proactive
// message, the answer to a tap, a message the platform sent and the resend of a refused one can leave
// after the claim, and reply to nothing the customer wrote.
async function claimWithoutReply(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  messageIds: number[];
  errorAt: Date | null;
  // Since when the row has a send in doubt. The doubt records an error too, which proves nothing, and
  // over that turn's claim a message named after another send is not the reply.
  doubt: Date | null;
  nameless: boolean;
  page: readonly ChatwootMessageRow[];
  whatsappProvider: string | null;
  now: Date;
  base: PrismaClient;
}): Promise<"yes" | "no" | "too-early"> {
  const claim = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.messageReplyClaim.findFirst({
      where: {
        conversationId: p.conversationDbId,
        messageId: { in: p.messageIds },
        reason: "CLAIMED",
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
  );
  if (!claim) return "no";
  const claimedAt = claim.createdAt.getTime();
  const inDoubt = p.doubt !== null && claimedAt <= p.doubt.getTime();
  if (!inDoubt && p.errorAt && p.errorAt.getTime() >= claimedAt) return "yes";
  const claimedSecond = Math.floor(claimedAt / 1000) * 1000;
  const replied = p.page.some(
    (m) =>
      answersCustomer(m, p.whatsappProvider) &&
      !(inDoubt && (m.sendId || !p.nameless)) &&
      (!m.createdAt || m.createdAt.getTime() >= claimedSecond),
  );
  if (replied) return "no";
  return p.now.getTime() - claimedAt < CLAIM_SETTLE_MS ? "too-early" : "yes";
}

// Whether a message answers the customer: the one rule for every row of this file. Chatwoot's own messages
// (a greeting, an automation, a survey) are signed by nobody, while a reply typed on the paired phone
// reads as a person's (`messageAuthor`). A send named as anything but a reply is a slow tool's word, unless
// it carries a file.
function answersCustomer(
  m: ChatwootMessageRow,
  whatsappProvider: string | null,
): boolean {
  const author = outboundAuthor(m, whatsappProvider);
  return (
    author !== null &&
    author !== "platform" &&
    author !== "unsigned" &&
    (!m.sendId ||
      replyKeyOf(m.sendId) !== null ||
      m.attachmentTypes.length > 0) &&
    !m.isReaction &&
    !m.imported &&
    !m.sendId?.startsWith(PROACTIVE_SEND_ID_PREFIX) &&
    !m.sendId?.startsWith(PROACTIVE_TAP_SEND_ID_PREFIX) &&
    replacedMessageId(m.sendId) === null
  );
}

// The messages received after the closed hours that a live turn dispensed without answering. The gate
// dispenses too, so what it recorded does not count while the schedule was closed, nor while the mirror
// held a hand-over of ours (`claimOpenForHumanQueue`): if that one failed, no turn ran for the message.
async function settledSinceOpening(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  messageIds: number[];
  hours: Schedule | null;
  claimUntil: Date | null;
  base: PrismaClient;
}): Promise<number[]> {
  if (p.messageIds.length === 0) return [];
  const claimEnd = p.claimUntil?.getTime() ?? null;
  // The gate writes its record once the message is in memory, after it read the mirror.
  const underOurClaim = (at: number) =>
    claimEnd !== null &&
    at >= claimEnd - STATUS_CLAIM_TTL_MS &&
    at <= claimEnd + REPLY_SETTLE_MS;
  const byATurn = (r: { createdAt: Date }) =>
    !underOurClaim(r.createdAt.getTime()) &&
    (!p.hours ||
      p.hours.windows.length === 0 ||
      isOpenAt(p.hours, r.createdAt));
  return runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
    const rows = await db.messageReplyClaim.findMany({
      where: {
        conversationId: p.conversationDbId,
        messageId: { in: p.messageIds },
        reason: "DISPENSED",
      },
      select: { messageId: true, createdAt: true },
    });
    const ranges = await db.replyDispensal.findMany({
      where: {
        conversationId: p.conversationDbId,
        toMessageId: { gte: Math.min(...p.messageIds) },
      },
      select: { fromMessageId: true, toMessageId: true, createdAt: true },
    });
    const open = ranges.filter(byATurn);
    return [
      ...rows.filter(byATurn).map((r) => r.messageId),
      ...p.messageIds.filter((id) =>
        open.some((r) => id <= r.toMessageId && id > (r.fromMessageId ?? 0)),
      ),
    ];
  });
}

async function turnQueued(
  base: PrismaClient,
  tenantId: bigint,
  threadId: string,
): Promise<boolean> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.schedulerJob.findFirst({
      where: {
        kind: "DEBOUNCE",
        dedupeKey: debounceDedupeKey(threadId),
        status: { in: ["PENDING", "CLAIMED"] },
      },
      select: { id: true },
    }),
  );
  return row !== null;
}

async function chatwootSaysOurs(
  client: ChatwootClient,
  conversationId: number,
  ourAgentBotId: OurBots,
): Promise<boolean> {
  const live = parseLiveConversation(
    await client.getConversation(conversationId),
  );
  if (!live) throw new Error("the live conversation could not be read");
  return shouldBotHandle(live, { ourAgentBotId });
}

// Why this run no longer applies: the agent or its settings changed since the message arrived.
function changedSince(
  state: Exclude<Awaited<ReturnType<typeof loadState>>, null | "no-agent-yet">,
  agentId: bigint,
  openForTeam: boolean,
  owed: OwedToTeam | null,
): string | null {
  const { agent, testActivatedAt } = state;
  if (agent.id !== agentId) return "another agent answers this inbox now";
  if (!agent.enabled || isMonitoring(agent.mode))
    return "the agent is switched off or only watching";
  if (isTestSilenced(agent.mode, testActivatedAt))
    return "the agent is in test mode and not activated here";
  if ((openForTeam || owed !== null) && agent.mode === "test")
    return "an agent in test mode opens nothing";
  // What the option chose for the message no longer matters to an answer that did not come.
  if (owed !== null && !openForTeam) return null;
  return readAvailabilityConfig(agent.settings).outOfHoursAction ===
    (openForTeam ? "open_for_team" : "answer_at_opening")
    ? null
    : "the agent was set to do something else";
}

// What Chatwoot said of the conversation, and whether the bot holds it.
type LiveOwnership = {
  ours: boolean;
  status: string | null;
  byPerson: boolean;
};

async function readLiveOwnership(p: {
  client: ChatwootClient;
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  ourAgentBotId: OurBots;
  // Every bot of ours counts, not only the inbox's agent's.
  ourBots: ReadonlySet<number> | null;
  // A status write of ours still settling may be the refused hand-over of the try before this one, so
  // the run comes back once it expired instead of reading it as somebody having the conversation.
  waitForClaim: boolean;
  base: PrismaClient;
}): Promise<LiveOwnership | "gone"> {
  let raw: unknown;
  try {
    raw = await p.client.getConversation(p.conversationId);
  } catch (err) {
    if (await conversationIsGone(p.client, p.conversationId, err))
      return "gone";
    throw err;
  }
  const live = parseLiveConversation(raw);
  if (!live) throw new Error("the live conversation could not be read");
  const done = await reconcileMirrorFromLive({
    tenantId: p.tenantId,
    instanceId: p.instanceId,
    conversationId: p.conversationId,
    live,
    base: p.base,
  });
  const ours = (holder: Parameters<typeof shouldBotHandle>[0]) => {
    const id = holder.assigneeId ?? null;
    // With the owing agent deleted there is no bot id to compare with, and the gate counts any bot as ours.
    if (
      p.ourBots !== null &&
      holder.assigneeType === "AgentBot" &&
      id !== null &&
      !p.ourBots.has(id)
    )
      return false;
    return shouldBotHandle(holder, {
      ourAgentBotId:
        id !== null && p.ourBots?.has(id) === true ? id : p.ourAgentBotId,
    });
  };
  if (p.waitForClaim && done.refusedByStatusClaim && ours(live))
    throw new Error("an earlier hand-over is still settling");
  // The mirror's own word wins only where a status write of ours is still on its way to Chatwoot.
  const holder = done.refusedByStatusClaim && done.state ? done.state : live;
  return {
    ours: ours(holder),
    status: live.status,
    byPerson: live.assigneeType === "User",
  };
}

// The refusal a live turn over the ceiling owes, said for this one: the operator's sentence, the
// handoff and the note, each behind the ownership and the switches as they are at that moment.
async function announceOverCeiling(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  conversationRowId: bigint;
  lastMessageId: number;
  verdict: SpendCeilingResult;
  speaker: { agentId: bigint; agentBotId: number | null };
  ourAgentBotId: OurBots;
  // False past WhatsApp's 24 hours, where the operator's sentence would be refused.
  customerReachable: boolean;
  client: ChatwootClient;
  stillWanted: () => Promise<boolean>;
  tell: (text: string) => Promise<void>;
  base: PrismaClient;
}): Promise<void> {
  const mayAct = async (): Promise<boolean> => {
    const held = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
      db.conversation.findUnique({
        where: { id: p.conversationRowId },
        select: { status: true, assigneeType: true, assigneeId: true },
      }),
    );
    return (
      held !== null &&
      shouldBotHandle(held, { ourAgentBotId: p.ourAgentBotId }) &&
      (await agentStillSpeaks(p.tenantId, p.speaker.agentId, p.base)) &&
      (await p.stillWanted())
    );
  };
  const act = async (what: string, fn: () => Promise<unknown>) => {
    try {
      if (!(await mayAct())) return false;
      await fn();
      return true;
    } catch (err) {
      logger.warn(
        { err, conversationId: String(p.conversationId) },
        `resume: the spend-ceiling ${what} did not go out`,
      );
      return false;
    }
  };
  let untold: unknown = null;
  const { handedOff } = await announceSpendCeilingOnConversation({
    tenantId: p.tenantId,
    conversationRowId: p.conversationRowId,
    occasion: `burst:${p.lastMessageId}`,
    cfg: p.verdict.cfg,
    verdict: p.verdict,
    postPublicMessage: async (text) =>
      p.customerReachable &&
      (await act("message", () =>
        p.client.sendMessage(p.conversationId, text),
      )),
    postPrivateNote: async (text) => {
      try {
        await p.tell(text);
        return true;
      } catch (err) {
        untold = err;
        return false;
      }
    },
    handoff: () =>
      act("handoff", () => p.client.toggleStatus(p.conversationId, "open")),
  });
  // NOTE: with the conversation open the team has it; otherwise the run comes back to say it.
  if (untold !== null && !handedOff) throw untold;
}

// The answer is definitively not coming: the generic line, then the conversation goes to the team, as
// any turn the agent could not complete does.
export async function announceDeadResume(
  job: ClaimedJob,
  error: string,
  base: PrismaClient,
  deps?: LoadChatwootClientDeps,
): Promise<void> {
  if (!(await announceJobDeath(job, error, base))) return;
  const payload = readResumePayload(job.payload);
  const parsed = payload ? parseThreadId(payload.threadId) : null;
  if (!payload || !parsed || parsed.tenantId !== job.tenantId) return;
  await announceFailedTurn({
    retriesItself: true,
    tenantId: job.tenantId,
    instanceId: parsed.instanceId,
    chatwootConversationId: parsed.conversationId,
    assess: async () => {
      const row = await runScopedOn(base, sysCtx(job.tenantId), (db) =>
        db.schedulerJob.findUnique({
          where: { id: job.id },
          select: { status: true },
        }),
      );
      return { path: "job", deadLettered: row?.status === "DEAD" };
    },
    error,
    base,
    deps,
  });
}

let registered = false;
export function registerResumeAtOpeningHandler(): void {
  if (registered) return;
  registerJobHandler("RESUME_AT_OPENING", (job, base, run) =>
    resumeAtOpeningHandler(job, base, undefined, run),
  );
  registerDeadLetterHandler("RESUME_AT_OPENING", announceDeadResume);
  registered = true;
}
