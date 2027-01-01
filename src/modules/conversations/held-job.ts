import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import type { RuntimeDeps } from "@/graph/runtime";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { threadsOwedByOthers } from "@/modules/availability/resume";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import { BINDING_CLOCK_SKEW_MS } from "@/modules/chatwoot/responder-coverage";
import {
  newestOwed,
  OWES_AFTER_HANDOVER,
  stillOwes,
} from "@/modules/debounce/owed";
import { armDebounceOn, owedArmConfig } from "@/modules/debounce/service";
import { emitDeadLetter } from "@/modules/flowlog/dead-letter";
import { JOB_DEATH_LEVEL } from "@/modules/scheduler/lanes";
import type { ClaimedJob } from "@/modules/scheduler/service";
import {
  type JobResult,
  jobLossLine,
  registerJobHandler,
} from "@/modules/scheduler/worker";
import {
  ANSWER_LOOKBACK_MS,
  heldMoves,
  type InboxResponder,
  inboxResponder,
  ourBotIds,
  type PassPayload,
  unansweredSince,
} from "./held";
import { customerWaitingOn, isSigned, settledByHoursOf } from "./held-evidence";
import {
  agentCannotAnswer,
  forgetIfGone,
  releaseHeldConversation,
} from "./held-release";
import {
  type ReengageResult,
  reengageConversation,
  turnRunning,
} from "./reengage";
import { HANDED_OVER, loadedResponder, responderSelect } from "./responder";
import { answersNothingNow } from "./runnable";

// The background pass over ONE inbox after its agent was switched on or off, replaced, removed or deleted
// (./held.ts has the rule), in pages, each run saving where it stopped. RELEASE sends every conversation a
// bot of ours still holds where the inbox says now. LOOK asks Chatwoot (./held-evidence.ts) about the ones
// that stay with the inbox's agent and had a customer's message around the change: one still waiting is
// answered by it, or opened for the team. The round repeats while it leaves something, and always once
// more ten minutes after the last change: that last look is the guarantee, since it depends on no path
// having said it let a message go (docs/chatwoot.md).

const PAGE = 20;
// What one run spends before it saves its place and lets other jobs in. Well under the job's deadline.
const RUN_BUDGET_MS = 60_000;
const ROUND_RETRY_MS = 60_000;
const MAX_ROUND_RETRY_MS = 5 * 60_000;
// How long the flushes already armed get to answer on their own.
const ANSWER_DELAY_MS = 30_000;
// How much longer than its ten minutes a message waits for a turn that is running.
const TURN_GRACE_MS = 10 * 60_000;
// How long Chatwoot fails before the operator is told, once.
const ALERT_AFTER_MS = 10 * 60_000;

// `actorType`: the audit rows these moves write are the system's, not an unnamed person's.
function sysCtx(tenantId: bigint): TenantContext {
  return {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
    actorType: "system",
  };
}

function readPayload(raw: Record<string, unknown>): PassPayload | null {
  if (typeof raw.inboxId !== "string") return null;
  return raw as unknown as PassPayload;
}

interface Pass {
  p: PassPayload;
  tenantId: bigint;
  inboxId: bigint;
  jobId: bigint;
  // The inbox's agent, which says which conversations the pass looks at.
  responder: InboxResponder | null;
  // Who answers one of them, by agent, so an agent is read once.
  answering: Map<bigint, InboxResponder | null>;
  base: PrismaClient;
  deps: RuntimeDeps;
  now: () => Date;
  signal?: AbortSignal;
}

export async function heldConversationsHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: RuntimeDeps = {},
  now: () => Date = () => new Date(),
  // Aborts at the run's deadline: it starts nothing more, and the turn it is in ends as any reply's does.
  signal?: AbortSignal,
): Promise<JobResult> {
  const p = readPayload(job.payload);
  const inboxId = p ? parseDbId(p.inboxId) : null;
  if (p === null || inboxId === null) return { outcome: "done" };
  const tenantId = job.tenantId;
  const state = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    // biome-ignore lint/plugin/one-conversation-responder: which conversations of the inbox its agent leaves behind; each one is asked who answers it before anything is done to it.
    const inbox = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        agentId: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        instance: { select: { disconnectedAt: true, retiredBotIds: true } },
      },
    });
    if (!inbox || inbox.instance.disconnectedAt !== null) return null;
    const responder = await inboxResponder(db, inbox);
    return {
      inbox,
      responder,
      owed: responder ? await threadsOwedByOthers(db, responder.agentId) : [],
      bots: await ourBotIds(db, inbox.chatwootInstanceId),
    };
  });
  // Removed, or its account disconnected: there is nothing of ours to write there any more, and it is
  // where a pass that Chatwoot never lets finish ends.
  if (state === null) return { outcome: "done" };
  const { inbox, responder } = state;
  const pass = {
    p,
    tenantId,
    inboxId,
    jobId: job.id,
    responder,
    answering: new Map(responder ? [[responder.agentId, responder]] : []),
    base,
    deps,
    now,
    signal,
  };
  if (p.phase === "look") {
    const seen = await look(pass);
    const failed = (p.failed ?? 0) + seen.failed;
    const waiting = (p.waiting ?? 0) + seen.waiting;
    const nextLook = Math.min(p.nextLook ?? Infinity, seen.nextLook);
    return seen.ended
      ? endOfRound(pass, failed, waiting, nextLook)
      : again(now(), {
          ...fresh(p),
          phase: "look",
          cursor: seen.cursor,
          rounds: p.rounds,
          failed,
          waiting,
          nextLook: Number.isFinite(nextLook) ? nextLook : undefined,
        });
  }

  let failed = p.failed ?? 0;
  if (p.cursor === undefined) {
    if (inbox.instance.retiredBotIds.length > 0)
      try {
        await settleInboxBot(tenantId, inbox, state.bots, base, deps);
      } catch (err) {
        // The conversations do not wait for it. An inbox Chatwoot no longer has has no bot to settle.
        if (!(err instanceof ChatwootApiError && err.status === 404))
          failed += 1;
        logger.warn(
          "held conversations: could not settle the bot of the inbox (inbox=%s): %s",
          String(inboxId),
          errMsg(err),
        );
      }
    failed += await openCutTurns(pass);
  }

  const answersFrom = new Date(spanOf(p).since.getTime() - ANSWER_LOOKBACK_MS);
  const where = heldMoves(inboxId, state.bots, responder, state.owed);
  const deadline = now().getTime() + RUN_BUDGET_MS;
  let cursor = p.cursor;
  let ended = false;
  while (!ended && !signal?.aborted && now().getTime() < deadline) {
    const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.findMany({
        // Opened above, whatever the inbox says.
        where: { ...where, cutAfterAction: false, ...after(cursor) },
        select: { id: true, chatwootConversationId: true },
        orderBy: { id: "asc" },
        take: PAGE,
      }),
    );
    ended = page.length < PAGE;
    for (const conv of page) {
      if (signal?.aborted || now().getTime() >= deadline) {
        ended = false;
        break;
      }
      try {
        await releaseHeldConversation({
          tenantId,
          conversationDbId: conv.id,
          base,
          makeClient: deps.makeClient,
          answersFrom,
        });
      } catch (err) {
        failed += 1;
        logger.warn(
          "held conversations: could not move one (conv=%s inbox=%s): %s",
          String(conv.chatwootConversationId),
          String(inboxId),
          errMsg(err),
        );
      }
      cursor = String(conv.id);
    }
  }
  const round = { ...fresh(p), rounds: p.rounds, failed };
  if (!ended) return again(now(), { ...round, cursor });
  return again(
    new Date(
      Math.max(now().getTime(), spanOf(p).until.getTime() + ANSWER_DELAY_MS),
    ),
    { ...round, phase: "look" },
  );
}

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

function after(cursor: string | undefined): { id?: { gt: bigint } } {
  const id = cursor === undefined ? null : parseDbId(cursor);
  return id === null ? {} : { id: { gt: id } };
}

// The payload is stored as JSON, which keeps no `undefined`.
function again(runAt: Date, payload: PassPayload): JobResult {
  return {
    outcome: "reschedule",
    runAt,
    payload: JSON.parse(JSON.stringify(payload)),
  };
}

// What every payload of this inbox carries, whatever the pass is doing.
function fresh(p: PassPayload): PassPayload {
  const { inboxId, answerSince, answerUntil, recentOnly } = p;
  const { failingSince, alerted } = p;
  return {
    inboxId,
    answerSince,
    answerUntil,
    recentOnly,
    failingSince,
    alerted,
  };
}

function spanOf(p: PassPayload): { since: Date; until: Date } {
  const since = new Date(p.answerSince ?? 0);
  return { since, until: p.answerUntil ? new Date(p.answerUntil) : since };
}

// Another round from the start while something is left: what was moved is no longer a candidate. It never
// gives up, because nothing else opens these conversations, and it ends with the account or the inbox
// (`state === null`) or with nobody left waiting. One alert per outage, however often the pass is armed
// again meanwhile.
async function endOfRound(
  pass: Pass,
  failed: number,
  waiting: number,
  nextLook: number,
): Promise<JobResult> {
  const { p, now } = pass;
  const at = now().getTime();
  const { failingSince, alerted, ...rest } = fresh(p);
  const outage =
    failed > 0
      ? { failingSince: failingSince ?? new Date(at).toISOString(), alerted }
      : {};
  if (
    outage.failingSince &&
    at - Date.parse(outage.failingSince) >= ALERT_AFTER_MS
  ) {
    outage.alerted = true;
    await alertOutage(pass, failed);
  }
  const last = spanOf(p).until.getTime() + ANSWER_LOOKBACK_MS;
  if (failed + waiting > 0) {
    const rounds = (p.rounds ?? 0) + 1;
    const slower = at + Math.min(ROUND_RETRY_MS * rounds, MAX_ROUND_RETRY_MS);
    const next = Math.min(slower, nextLook);
    return again(new Date(at < last ? Math.min(next, last) : next), {
      ...rest,
      ...outage,
      rounds,
    });
  }
  return at < last
    ? again(new Date(last), { ...rest, settled: true })
    : { outcome: "done" };
}

// Marked on the row first, and only told by whoever marked it: a change that arms the pass during this
// run copies the row, and discards what this run returns.
async function alertOutage(pass: Pass, failed: number): Promise<void> {
  const { tenantId, jobId, base } = pass;
  const marked = await runScopedOn(
    base,
    sysCtx(tenantId),
    (db) => db.$executeRaw`
      UPDATE scheduler_jobs
         SET payload = payload || '{"alerted": true}'::jsonb
       WHERE id = ${jobId} AND NOT payload ? 'alerted'`,
  );
  if (marked === 0) return;
  emitDeadLetter({
    tenantId,
    unit: "job",
    level: JOB_DEATH_LEVEL.HELD_CONVERSATIONS,
    error: jobLossLine(
      "HELD_CONVERSATIONS",
      "keeps failing",
      `Chatwoot did not let ${failed} step(s) through for ten minutes`,
    ),
    detail: {
      kind: "HELD_CONVERSATIONS",
      jobId: String(jobId),
      inboxId: String(pass.inboxId),
      retrying: true,
    },
    base,
  });
}

// What `answeringOf` needs of a conversation, spread into its `select`.
const ANSWERING = responderSelect({ chatwootInstanceId: true });

async function answeringOf(
  { tenantId, base, answering }: Pass,
  conv: Prisma.ConversationGetPayload<{ select: typeof ANSWERING }>,
): Promise<InboxResponder | null> {
  const { agentId, inbox } = loadedResponder(conv);
  if (agentId === null) return null;
  const known = answering.get(agentId);
  if (known !== undefined) return known;
  const read = await runScopedOn(base, sysCtx(tenantId), (db) =>
    inboxResponder(db, {
      agentId,
      chatwootInstanceId: inbox.chatwootInstanceId,
    }),
  );
  answering.set(agentId, read);
  return read;
}

// The turns that had acted when the change stopped them, wherever their conversation is now.
async function openCutTurns(pass: Pass): Promise<number> {
  const { tenantId, inboxId, base } = pass;
  const cut = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findMany({
      where: { inboxId, cutAfterAction: true },
      select: { id: true, chatwootConversationId: true, ...ANSWERING },
      orderBy: { id: "asc" },
    }),
  );
  let failed = 0;
  for (const conv of cut) {
    if (pass.signal?.aborted) break;
    try {
      await releaseHeldConversation({
        tenantId,
        conversationDbId: conv.id,
        base,
        makeClient: pass.deps.makeClient,
        announceAs: (await answeringOf(pass, conv))?.botId ?? null,
      });
      // Somebody has it: nothing is owed any more.
      await runScopedOn(base, sysCtx(tenantId), (db) =>
        db.conversation.updateMany({
          where: {
            id: conv.id,
            OR: [{ status: { not: "pending" } }, { assigneeType: "User" }],
          },
          data: { cutAfterAction: false },
        }),
      );
    } catch (err) {
      failed += 1;
      logger.warn(
        "held conversations: could not open one whose turn was cut (conv=%s): %s",
        String(conv.chatwootConversationId),
        errMsg(err),
      );
    }
  }
  return failed;
}

// The bot attached to an inbox of an account that had an agent deleted. Without an agent, a bot of ours
// comes off: a deleted agent's route is gone, so Chatwoot would start every new conversation `pending`
// on it. With one, an inbox left bare gets its bot back. A bind and an unbind write to Chatwoot before
// they commit, so either write here can land on theirs: the binding is read again after each one, and
// the pass they arm as they commit looks once more.
async function settleInboxBot(
  tenantId: bigint,
  inbox: {
    id: bigint;
    agentId: bigint | null;
    chatwootInstanceId: bigint;
    chatwootInboxId: number;
  },
  ours: Set<number>,
  base: PrismaClient,
  deps: RuntimeDeps,
): Promise<void> {
  const client = await loadChatwootClient(tenantId, inbox.chatwootInstanceId, {
    base,
    makeClient: deps.makeClient,
  });
  let attached = await client.inboxAgentBotId(inbox.chatwootInboxId);
  // `undefined` is a Chatwoot that could not say, and another vendor's bot is not ours to touch.
  if (attached === undefined) return;
  if (
    // biome-ignore lint/plugin/one-conversation-responder: which bot Chatwoot should have attached to the inbox.
    inbox.agentId === null
      ? attached === null || !ours.has(attached)
      : attached !== null
  )
    return;
  for (let i = 0; i < 3; i++) {
    const answering = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      // biome-ignore lint/plugin/one-conversation-responder: which bot Chatwoot should have attached to the inbox.
      const row = await db.inbox.findUnique({
        where: { id: inbox.id },
        select: { agentId: true, chatwootInstanceId: true },
      });
      return row ? inboxResponder(db, row) : null;
    });
    const wanted = answering?.botId ?? null;
    if (wanted === attached) return;
    await client.setInboxAgentBot(inbox.chatwootInboxId, wanted);
    attached = wanted;
  }
}

async function look(pass: Pass): Promise<{
  ended: boolean;
  cursor: string | undefined;
  failed: number;
  waiting: number;
  // When the first of them is due, or Infinity.
  nextLook: number;
}> {
  const { p, tenantId, inboxId, responder, base, deps, now, signal } = pass;
  // Without an agent that answers, the release opened everything.
  if (!responder?.enabled)
    return {
      ended: true,
      cursor: undefined,
      failed: 0,
      waiting: 0,
      nextLook: Infinity,
    };
  // Watching, outside its hours, or only sending customers to the web chat: nothing would come back for a message already here. One that comes
  // after the change is as any other of that inbox.
  const silences = new Map<bigint, boolean>();
  const isSilent = async (agent: InboxResponder): Promise<boolean> => {
    const known = silences.get(agent.agentId);
    if (known !== undefined) return known;
    const silent =
      isMonitoring(agent.mode) ||
      (await runScopedOn(base, sysCtx(tenantId), (db) =>
        answersNothingNow(db, agent.agentId, inboxId, now()),
      ));
    silences.set(agent.agentId, silent);
    return silent;
  };
  // Of the agents this inbox's conversations were handed to.
  const unable = new Map<bigint, boolean>();
  const cannotRun = async (
    agentId: bigint,
    conversationDbId: bigint,
  ): Promise<boolean> => {
    const known = unable.get(agentId);
    if (known !== undefined) return known;
    const answer = await agentCannotAnswer(tenantId, conversationDbId, base, {
      runs: true,
    });
    unable.set(agentId, answer);
    return answer;
  };
  const { since, until } = spanOf(p);
  const from = new Date(since.getTime() - ANSWER_LOOKBACK_MS);
  const to = new Date(
    until.getTime() + ((await isSilent(responder)) ? 0 : BINDING_CLOCK_SKEW_MS),
  );
  const startedAt = now().getTime();
  const page = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findMany({
      where: {
        inboxId,
        status: "pending",
        cutAfterAction: false,
        AND: [
          // What `heldDestination` says stays with this agent: its own, and the ones nobody holds. Handed
          // to another agent, it is that one's to answer, and its job's, while that one can.
          {
            OR: [
              { assigneeType: null },
              { assigneeType: "AgentBot", assigneeId: null },
              { assigneeType: "AgentBot", assigneeId: responder.botId },
              { assigneeType: "AgentBot", ...HANDED_OVER },
            ],
          },
          {
            OR: [
              { lastInboundAt: { gte: from, lte: to } },
              ...(p.recentOnly ? [] : [unansweredSince(db, from)]),
              OWES_AFTER_HANDOVER,
            ],
          },
        ],
        ...after(p.cursor),
      },
      select: {
        id: true,
        chatwootConversationId: true,
        lastInboundAt: true,
        openedForTeamMessageId: true,
        threadId: true,
        handoverId: true,
        ...ANSWERING,
      },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
  );
  let failed = 0;
  let waiting = 0;
  let nextLook = Infinity;
  let cursor = p.cursor;
  let handled = 0;
  for (const conv of page) {
    if (signal?.aborted || now().getTime() - startedAt > RUN_BUDGET_MS) break;
    cursor = String(conv.id);
    handled += 1;
    const at = {
      tenantId,
      conversationDbId: conv.id,
      base,
      makeClient: deps.makeClient,
    };
    let answers: InboxResponder | null = null;
    // Whether the team has the conversation now, or somebody else settled it.
    const open = async (
      messageId: number,
      late: boolean,
      owed?: true,
    ): Promise<boolean> =>
      (await releaseHeldConversation({
        ...at,
        // As the bot: a customer wrote and got no answer, so the team is told. Of one from long before
        // the change, quietly, as the release does.
        announceAs:
          (conv.lastInboundAt ?? since) < from
            ? null
            : (answers?.botId ?? null),
        unanswered: { messageId, late, owed },
      })) === "team" ||
      (owed
        ? !(await runScopedOn(base, sysCtx(tenantId), (db) =>
            stillOwes(db, conv.id),
          ))
        : (await customerWaitingOn(at)) === null);
    const due = answerDeadline(conv.lastInboundAt, since);
    try {
      const { handover, agentId: handedToId } = loadedResponder(conv);
      if (handover?.open && handedToId !== null) {
        if (!(await cannotRun(handedToId, conv.id))) continue;
        // Its flush gives the conversation to who answers, or to the team.
        const left =
          (await runScopedOn(base, sysCtx(tenantId), (db) =>
            newestOwed(db, conv.id),
          )) ?? (await customerWaitingOn(at));
        const to = await answeringOf(pass, conv);
        if (left !== null && to !== null)
          await armOwed(pass, conv.threadId, to, left);
        continue;
      }
      // One a handover left to whoever answers now reads as answered everywhere else.
      const owes =
        conv.handoverId === null
          ? null
          : await runScopedOn(base, sysCtx(tenantId), (db) =>
              newestOwed(db, conv.id),
            );
      if (owes !== null) {
        answers = await answeringOf(pass, conv);
        const late = now().getTime() >= due;
        let settled = false;
        if (
          answers === null ||
          (await isSilent(answers)) ||
          (await agentCannotAnswer(tenantId, conv.id, base))
        )
          settled = await open(owes, false, true);
        else if (late) {
          const wait =
            now().getTime() < due + TURN_GRACE_MS &&
            (await turnRunning(tenantId, conv.id, base));
          settled = !wait && (await open(owes, true, true));
        } else await armOwed(pass, conv.threadId, answers, owes);
        if (!settled) {
          waiting += 1;
          nextLook = Math.min(
            nextLook,
            Math.max(due, now().getTime() + ROUND_RETRY_MS * Number(late)),
          );
        }
        continue;
      }
      const messageId = await customerWaitingOn(at);
      // Given back by the team, it is theirs to follow.
      if (messageId === null || messageId === conv.openedForTeamMessageId)
        continue;
      // Read after Chatwoot, so a message silenced while it was being asked counts. An agent that only
      // watches now keeps nothing its schedule promised.
      answers = await answeringOf(pass, conv);
      if (
        answers !== null &&
        !isMonitoring(answers.mode) &&
        (await settledByHoursOf(at, messageId, answers.agentId))
      )
        continue;
      const late = now().getTime() >= due;
      let settled = false;
      if (
        (answers !== null && (await isSilent(answers))) ||
        (await agentCannotAnswer(tenantId, conv.id, base))
      )
        settled = await open(messageId, false);
      else if (late) {
        const wait =
          now().getTime() < due + TURN_GRACE_MS &&
          (await turnRunning(tenantId, conv.id, base));
        settled = !wait && (await open(messageId, true));
      } else {
        const { outcome, refusal, ran } = await askAgent(pass, conv);
        settled =
          outcome === "posted" ||
          outcome === "posted-partial" ||
          // It will not answer, or ended with nothing said: unless it chose to, the team gets it.
          ((refusal === "team" || refusal === "stays" || ran === true) &&
            ((await customerWaitingOn(at)) === null ||
              (await open(messageId, false))));
      }
      if (!settled) {
        waiting += 1;
        // The wait between rounds stretches neither its ten minutes nor what follows them.
        nextLook = Math.min(
          nextLook,
          Math.max(due, now().getTime() + ROUND_RETRY_MS * Number(late)),
        );
      }
    } catch (err) {
      if (await forgetIfGone({ ...at, err })) continue;
      failed += 1;
      // Past them it is Chatwoot that is waited for, and it is asked less and less often.
      if (now().getTime() < due) nextLook = Math.min(nextLook, due);
      logger.warn(
        "held conversations: could not settle one whose customer waits (conv=%s): %s",
        String(conv.chatwootConversationId),
        errMsg(err),
      );
    }
  }
  return {
    ended: handled === page.length && page.length < PAGE,
    cursor,
    failed,
    waiting,
    nextLook,
  };
}

// The job that answers what is owed, for the agent that answers now. One already armed is only brought
// forward.
async function armOwed(
  { tenantId, base }: Pass,
  threadId: string,
  answers: InboxResponder,
  lastMessageId: number,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const agent = await db.agent.findUnique({
      where: { id: answers.agentId },
      select: { settings: true },
    });
    await armDebounceOn(db, {
      tenantId,
      threadId,
      agentBotId: answers.botId,
      cfg: owedArmConfig(agent?.settings),
      lastMessageId,
    });
  });
}

// The turn of the inbox's agent. One that throws (the provider down, a revoked key) leaves its customer
// waiting, and is not an outage of Chatwoot: that one shows as Chatwoot is asked, before each turn.
async function askAgent(
  { tenantId, base, deps, signal }: Pass,
  conv: { id: bigint; chatwootConversationId: number },
): Promise<
  Omit<ReengageResult, "outcome"> & {
    outcome: ReengageResult["outcome"] | "failed";
  }
> {
  try {
    return await reengageConversation(
      sysCtx(tenantId),
      conv.id,
      deps,
      base,
      isSigned,
      signal,
    );
  } catch (err) {
    logger.warn(
      "held conversations: the agent's turn failed (conv=%s): %s",
      String(conv.chatwootConversationId),
      errMsg(err),
    );
    return { outcome: "failed" };
  }
}

// Until when the inbox's agent may still answer a message: ten minutes from the change, or from the
// message when it came after. By the clock and not by the tries, so a slow queue does not stretch it, and
// from the first change, so neither does another one. One from long before it is out of time already.
function answerDeadline(lastInboundAt: Date | null, since: Date): number {
  const wrote = lastInboundAt?.getTime() ?? 0;
  if (wrote < since.getTime() - ANSWER_LOOKBACK_MS) return since.getTime();
  return Math.max(wrote, since.getTime()) + ANSWER_LOOKBACK_MS;
}

let registered = false;
export function registerHeldConversationsHandler(): void {
  if (registered) return;
  registered = true;
  // Wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("HELD_CONVERSATIONS", (job, base, ctx) =>
    heldConversationsHandler(job, base, undefined, undefined, ctx?.signal),
  );
}
