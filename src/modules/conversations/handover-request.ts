import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { parseDbId } from "@/lib/db-id";
import {
  AppError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  ChatwootApiError,
  type ChatwootClient,
  ChatwootStatusConflictError,
} from "@/modules/chatwoot/client";
import { conversationIsGone } from "@/modules/chatwoot/conversation-gone";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import {
  type LiveConversationState,
  parseLiveConversation,
} from "@/modules/chatwoot/normalize";
import { reconcileMirrorFromLive } from "@/modules/chatwoot/reconcile";
import { debounceDedupeKey } from "@/modules/debounce/service";
import { type ClaimedJob, upsertJobRow } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  type AskedByPerson,
  askedByOf,
  askedByOfRequest,
  type EndedRequest,
  endOverdueRequest,
  handOverConversation,
  leaveOwed,
  lockToHandOver,
  startHandover,
} from "./handover";
import type { SeenHolder } from "./handover-options";
import {
  type HandoverEnded,
  handoverEnding,
  recordEndedRequest,
  recordHandover,
} from "./handover-record";
import { type PersonRefusal, refusalError } from "./handover-refusal";
import { whyCannotTake } from "./handover-taker";
import { customerWaitingOn, settledByHoursOf } from "./held-evidence";
import { releaseHeldConversation } from "./held-release";
import { turnRunning } from "./reengage";
import { loadedResponder, responderSelect } from "./responder";
import { handoffConversation, returnConversationToAgent } from "./service";
import { readUnanswered } from "./unanswered";

// A PERSON HANDS A CONVERSATION TO AN AGENT (docs/chatwoot.md, "A handover a person asks for"). One an
// agent of ours has changes hands in one transaction. One the team has goes back to `pending` in Chatwoot
// first, which no transaction of ours covers: who it is for is written before (`handover_requests`), a
// trigger makes that agent the one that answers in the very write that brings it back, and what the customer
// waits for is left to it right after. A job finishes what a process that died left halfway.

// How long the request stands. Every call to Chatwoot has given up well before.
const REQUEST_MS = 3 * 60_000;
// The job looks once the process that asked had the time to finish.
const LOOKS_AFTER_MS = 60_000;
const LOOKS_AGAIN_MS = 15_000;
// How long past its time a request is still tried while something fails, Chatwoot out most of all. The same
// as a delivery that was lost: after that, a person is told to look.
const GIVES_UP_AFTER_MS = 6 * 60 * 60_000;

export interface PersonHandover {
  outcome:
    | "handed-over"
    // Chatwoot has not said whether the conversation came back: the job finds out.
    | "in-progress"
    // A person, or something else, took it meanwhile, and keeps it.
    | "taken-over";
  // Whether the agent has a message to answer now. If not, it waits for the next one.
  answersNow: boolean;
}

interface At {
  tenantId: bigint;
  conversationDbId: bigint;
  instanceId: bigint;
  conversationId: number;
  client: ChatwootClient;
  deps: LoadChatwootClientDeps;
  base: PrismaClient;
}

function sysCtx(tenantId: bigint): TenantContext {
  return {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
    actorType: "system",
  };
}

const scoped = <T>(at: At, fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
  runScopedOn(at.base, sysCtx(at.tenantId), fn);

async function locate(
  ctx: TenantContext,
  conversationDbId: bigint,
  deps: LoadChatwootClientDeps,
  base: PrismaClient,
): Promise<At> {
  const { tenantId } = ctx;
  if (tenantId === null) throw new TenantTargetRequiredError();
  const conv = await runScopedOn(base, ctx, (db) =>
    db.conversation.findUnique({
      where: { id: conversationDbId },
      select: { chatwootInstanceId: true, chatwootConversationId: true },
    }),
  );
  if (!conv)
    throw new NotFoundError(
      "conversation not found",
      "errors.conversationNotFound",
    );
  return {
    tenantId,
    conversationDbId,
    instanceId: conv.chatwootInstanceId,
    conversationId: conv.chatwootConversationId,
    client: await loadChatwootClient(tenantId, conv.chatwootInstanceId, {
      ...deps,
      base,
    }),
    deps,
    base,
  };
}

// The conversation as Chatwoot has it, which the mirror takes. A handover asked for starts in that write.
async function readLive(at: At): Promise<LiveConversationState> {
  const live = parseLiveConversation(
    await at.client.getConversation(at.conversationId),
  );
  if (live === null)
    throw new Error("the conversation could not be read from Chatwoot");
  await reconcileMirrorFromLive({
    tenantId: at.tenantId,
    instanceId: at.instanceId,
    conversationId: at.conversationId,
    live,
    base: at.base,
  });
  return live;
}

const withNobodyElse = (live: LiveConversationState): boolean =>
  live.status === "pending" &&
  (live.assigneeType === null || live.assigneeType === "AgentBot");

export async function handOverByPerson(
  ctx: TenantContext,
  conversationDbId: bigint,
  toAgentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
  // Who the person saw with it when choosing (`HandoverOptions.holder`).
  seen?: SeenHolder,
): Promise<PersonHandover> {
  const at = await locate(ctx, conversationDbId, deps, base);
  const askedBy = askedByOf(ctx);
  // How it was as it was asked. Anybody else found with it since took it meanwhile, and keeps it.
  let had: Held | null = null;
  const taken = async (fromAgentId: bigint | null): Promise<PersonHandover> => {
    await recordHandover(at.tenantId, base, conversationDbId, {
      result: "taken_over",
      fromAgentId,
      to: toAgentId,
      askedBy,
      answersNow: false,
    });
    return { outcome: "taken-over", answersNow: false };
  };
  let fromAgentId: bigint | null = null;
  // Again when the conversation changed hands between being read and being written.
  for (let attempt = 0; attempt < 3; attempt++) {
    const live = await readLive(at);
    const since = changedSince(had ?? asSeen(seen), live);
    if (since === "closed") throw refusalError("closed");
    if (since === "taken-over") return taken(fromAgentId);
    had ??= live;
    const now = await scoped(at, async (db) => {
      const conv = await lockToHandOver(db, conversationDbId, toAgentId);
      return conv && { ...conv, asked: await standing(db, conversationDbId) };
    });
    if (now === null) throw refusalError("no-inbox-agent");
    if (
      live.inboxId !== null &&
      live.inboxId !== now.responder.inbox.chatwootInboxId
    )
      throw refusalError("not-held-by-us");
    if (now.asked) throw refusalError("in-progress");
    if (now.ours && now.responder.agentId !== null) {
      fromAgentId = now.responder.agentId;
      const { messageIds, lost } = await readUnanswered(at);
      const done = await handOverConversation({
        tenantId: at.tenantId,
        conversationDbId,
        fromAgentId,
        toAgentId,
        messageIds,
        lost,
        askedBy,
        base,
      });
      if (done.ok) {
        const answersNow = done.owed.length > 0;
        await recordEndedRequest(
          at.tenantId,
          base,
          conversationDbId,
          done.ended,
        );
        await recordHandover(at.tenantId, base, conversationDbId, {
          result: "handed_over",
          fromAgentId,
          to: toAgentId,
          askedBy,
          answersNow,
        });
        return { outcome: "handed-over", answersNow };
      }
      if (
        done.reason === "not-the-responder" ||
        done.reason === "not-held-by-us"
      )
        continue;
      throw refusalError(done.reason);
    }
    if (now.status === "pending" && now.assigneeType === "AgentBot")
      throw refusalError("another-bot");
    const requestId = await ask(at, toAgentId, askedBy);
    if (requestId !== null)
      return bringBack(ctx, at, {
        requestId,
        toAgentId,
        askedBy,
        had,
        taken: () => taken(fromAgentId),
      });
  }
  throw refusalError("not-held-by-us");
}

type Held = Pick<
  LiveConversationState,
  "status" | "assigneeType" | "assigneeId"
>;

// Null when the caller did not say.
function asSeen(seen: SeenHolder | undefined): Held | null {
  if (seen === undefined) return null;
  if (seen === "agent")
    return { status: "pending", assigneeType: null, assigneeId: null };
  const [who, id = ""] = seen.split(":");
  return {
    status: who === "closed" ? "resolved" : "open",
    assigneeType: id === "" ? null : "User",
    assigneeId: id === "" ? null : Number(id),
  };
}

// What the conversation became since it was as `had`, that stops the handover: the preview and the handover
// answer by this. One that is closed is handed over only by who saw it closed. With nobody saying how it was,
// it is as it is found.
function changedSince(
  had: Held | null,
  live: Held,
): "closed" | "taken-over" | null {
  if (closed(had, live)) return "closed";
  return left(had ?? live, live) ? "taken-over" : null;
}

// The same, of who has it by the options just read.
export const changedSinceSeen = (
  seen: SeenHolder | undefined,
  holder: SeenHolder,
): "closed" | "taken-over" | null =>
  changedSince(asSeen(seen), asSeen(holder) as Held);

// Whether a person other than who had the conversation has it.
const tookIt = (had: Held, live: Held): boolean =>
  live.assigneeType === "User" &&
  (had.assigneeType !== "User" || had.assigneeId !== live.assigneeId);

// Closed since, by whoever it was. To hand it over would open it again with nobody having asked for that.
const closed = (had: Held | null, live: Held): boolean =>
  live.status === "resolved" && had?.status !== "resolved";

// The same, or whoever it was with the agents for is gone from them: a person can open a conversation
// without being assigned to it.
const left = (had: Held, live: Held): boolean =>
  tookIt(had, live) || (had.status === "pending" && live.status !== "pending");

// One that is not over yet.
async function standing(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<boolean> {
  const n = await db.handoverRequest.count({
    where: { conversationId: conversationDbId, expiresAt: { gt: new Date() } },
  });
  return n > 0;
}

// Writes the request and the job that looks after it. Null when the conversation is an agent's by now.
async function ask(
  at: At,
  toAgentId: bigint,
  askedBy: AskedByPerson,
): Promise<bigint | null> {
  const { tenantId, conversationDbId } = at;
  let ended: EndedRequest | null = null;
  const requestId = await scoped(at, async (db) => {
    const conv = await lockToHandOver(db, conversationDbId, toAgentId);
    if (conv === null) throw refusalError("no-inbox-agent");
    if (conv.ours) return null;
    const reason = await whyCannotTake(db, {
      tenantId,
      conversation: { ...conv, inbox: conv.responder.inbox },
      agentId: toAgentId,
      answersNow: true,
      base: at.base,
    });
    if (reason !== null) throw refusalError(reason);
    const before = await endOverdueRequest(db, conv);
    if (before === "in-progress") throw refusalError(before);
    ended = before;
    const agent = await db.agent.findUniqueOrThrow({
      where: { id: toAgentId },
      select: { name: true },
    });
    const { id } = await db.handoverRequest.create({
      data: {
        tenantId,
        conversationId: conversationDbId,
        toAgentId,
        toAgentName: agent.name,
        requestedByUserId: askedBy.userId,
        requestedVia: askedBy.via,
        lastHandoverId: conv.responder.handover?.id ?? null,
        expiresAt: new Date(Date.now() + REQUEST_MS),
      },
      select: { id: true },
    });
    await upsertJobRow(db, {
      tenantId,
      kind: "HANDOVER_REQUEST",
      dedupeKey: `handover-request:${conversationDbId}`,
      runAt: new Date(Date.now() + LOOKS_AFTER_MS),
      payload: {
        requestId: String(id),
        conversationDbId: String(conversationDbId),
      },
      rearm: "new-work",
    });
    return id;
  });
  await recordEndedRequest(tenantId, at.base, conversationDbId, ended);
  return requestId;
}

// Chatwoot refused, or something of ours did before the write. Anything else may still land.
function nothingWritten(err: unknown): boolean {
  return (
    (err instanceof AppError && err.statusCode < 500) ||
    err instanceof ChatwootStatusConflictError ||
    (err instanceof ChatwootApiError && err.status >= 400 && err.status < 500)
  );
}

async function bringBack(
  ctx: TenantContext,
  at: At,
  p: {
    requestId: bigint;
    toAgentId: bigint;
    askedBy: AskedByPerson;
    had: Held;
    taken: () => Promise<PersonHandover>;
  },
): Promise<PersonHandover> {
  const { conversationDbId } = at;
  const inProgress = (err: unknown): PersonHandover => {
    logger.warn(
      { err },
      "conversations: a handover was left for its job to finish (conversation %s)",
      String(conversationDbId),
    );
    return { outcome: "in-progress", answersNow: false };
  };
  try {
    await returnConversationToAgent(
      ctx,
      conversationDbId,
      at.deps,
      at.base,
      p.had,
      undefined,
      {
        closed: p.had.status === "resolved",
        canTake: () =>
          scoped(at, async (db) => {
            const conv = await lockToHandOver(
              db,
              conversationDbId,
              p.toAgentId,
            );
            if (conv === null) throw refusalError("no-inbox-agent");
            const reason = await whyCannotTake(db, {
              tenantId: at.tenantId,
              conversation: { ...conv, inbox: conv.responder.inbox },
              agentId: p.toAgentId,
              answersNow: true,
              base: at.base,
            });
            if (reason !== null) throw refusalError(reason);
          }),
        stillAsked: () =>
          scoped(
            at,
            async (db) =>
              (await db.handoverRequest.count({
                where: { id: p.requestId, expiresAt: { gt: new Date() } },
              })) > 0,
          ),
      },
    );
  } catch (err) {
    if (!nothingWritten(err)) return inProgress(err);
    // Not given up when the agent has it already: what is left is done below.
    if (await withdraw(at, p.requestId)) {
      const conflict = err instanceof ChatwootStatusConflictError;
      if (conflict) {
        const live = await readLive(at).catch(() => null);
        if (live && closed(p.had, live)) throw refusalError("closed");
        if (live && tookIt(p.had, live)) return p.taken();
      }
      // A refusal of ours is said to whoever asked, as any other.
      if (!(err instanceof AppError))
        await recordHandover(at.tenantId, at.base, conversationDbId, {
          result: "not_made",
          fromAgentId: null,
          to: p.toAgentId,
          askedBy: p.askedBy,
          answersNow: false,
          requestId: p.requestId,
        });
      throw conflict ? refusalError("not-held-by-us") : err;
    }
  }
  for (let attempt = 1; ; attempt++) {
    let done: Finished;
    try {
      done = await finish(at, p.requestId, {
        returned: true,
        toAgentId: p.toAgentId,
      });
    } catch (err) {
      if (err instanceof NotBackYet && attempt < 3) continue;
      return inProgress(err);
    }
    if ("refused" in done) throw refusalError(done.refused);
    return done;
  }
}

// Gives the request up, unless the agent has the conversation already.
async function withdraw(at: At, requestId: bigint): Promise<boolean> {
  return scoped(at, async (db) => {
    await db.$queryRaw`SELECT id FROM conversations WHERE id = ${at.conversationDbId} FOR UPDATE`;
    const { count } = await db.handoverRequest.deleteMany({
      where: { id: requestId, handoverId: null },
    });
    return count > 0;
  });
}

// Chatwoot still shows the conversation with the team, and the write that brings it back may be on its way.
class NotBackYet extends Error {}

// `refused`: the agent could not have it after all, and somebody else has it by now. Anything thrown is not
// over, whatever it is: the job tries it again.
type Finished = PersonHandover | { refused: PersonRefusal };

// How a request somebody else ended, ended. They write it right after the request is gone, so it is waited
// for. Without it, whoever asked is told who has the conversation now.
async function endedElsewhere(
  at: At,
  requestId: bigint,
  toAgentId: bigint,
): Promise<Finished> {
  for (let i = 0; i < 10; i++) {
    const how = await scoped(at, (db) =>
      handoverEnding(db, at.conversationDbId, requestId),
    );
    if (how?.result === "handed_over")
      return { outcome: "handed-over", answersNow: how.answersNow };
    if (how?.result === "taken_over")
      return { outcome: "taken-over", answersNow: false };
    if (how) return { refused: "not-held-by-us" };
    await Bun.sleep(100);
  }
  const conv = await scoped(at, (db) =>
    lockToHandOver(db, at.conversationDbId, toAgentId),
  );
  return {
    outcome:
      conv?.ours && conv.responder.agentId === toAgentId
        ? "handed-over"
        : "taken-over",
    answersNow: false,
  };
}

// What is left once the conversation is back: the agent owes what the customer waits for, and the request is
// over. Run by whoever asked, and again by the job when that process died: the request's own row, deleted in
// the same transaction, is what says it is still to do.
async function finish(
  at: At,
  requestId: bigint,
  // Chatwoot answered that the conversation is back, so one it shows elsewhere was taken since.
  o: { returned: boolean; toAgentId?: bigint; now?: () => Date },
): Promise<Finished> {
  const { tenantId, conversationDbId } = at;
  const live = await readLive(at);
  const request = await scoped(at, (db) =>
    db.handoverRequest.findUnique({ where: { id: requestId } }),
  );
  if (request === null) return endedElsewhere(at, requestId, o.toAgentId ?? 0n);
  const { toAgentId: chosenId } = request;
  const askedBy = askedByOfRequest(request);
  const ended = async (
    result: HandoverEnded["result"],
    answersNow = false,
  ): Promise<void> =>
    recordHandover(tenantId, at.base, conversationDbId, {
      result,
      fromAgentId: null,
      to: chosenId ?? { id: null, name: request.toAgentName },
      askedBy,
      answersNow,
      requestId,
    });
  // Whoever deletes the row is the one that says how it ended.
  const end = async (result: HandoverEnded["result"]): Promise<void> => {
    const { count } = await scoped(at, (db) =>
      db.handoverRequest.deleteMany({ where: { id: requestId } }),
    );
    if (count > 0) await ended(result);
  };
  const over = request.expiresAt <= (o.now?.() ?? new Date());
  if (!withNobodyElse(live)) {
    if (!o.returned && !over) throw new NotBackYet();
    // One that never came back was not taken from anybody.
    await end(
      o.returned || request.handoverId !== null ? "taken_over" : "not_made",
    );
    return { outcome: "taken-over", answersNow: false };
  }
  if (over && request.handoverId === null) {
    await giveToTeamIfWaiting(at, request);
    await end("not_made");
    return { outcome: "taken-over", answersNow: false };
  }
  const { messageIds, lost } = await readUnanswered(at);
  const done = await scoped(
    at,
    async (
      db,
    ): Promise<
      | { owed: number[]; instead: PersonRefusal | "another" | null }
      | { elsewhere: true }
      | { refused: PersonRefusal }
      | { left: "taken_over" | "agent_unable" }
    > => {
      const conv = await lockToHandOver(db, conversationDbId, chosenId ?? 0n);
      const [row] = await db.$queryRaw<Array<{ handover_id: bigint | null }>>`
      SELECT handover_id FROM handover_requests WHERE id = ${requestId} FOR UPDATE`;
      if (row === undefined) return { elsewhere: true };
      // Past its time, one that is with another vendor's bot, or in an inbox nobody answers, is over.
      if (over && (conv === null || conv.responder.agentId === null))
        return { left: "agent_unable" };
      if (
        over &&
        conv?.ours === false &&
        conv.status === "pending" &&
        conv.assigneeType === "AgentBot"
      )
        return { left: "taken_over" };
      // The mirror has something newer than what was just read: read again.
      if (conv === null || !conv.ours || conv.responder.agentId === null)
        throw new NotBackYet();
      let handoverId = conv.responder.handover?.id ?? null;
      let toAgentId = conv.responder.agentId;
      const unable = async (): Promise<PersonRefusal | null> =>
        chosenId === null
          ? "no-such-agent"
          : whyCannotTake(db, {
              tenantId,
              conversation: { ...conv, inbox: conv.responder.inbox },
              agentId: chosenId,
              answersNow: true,
              base: at.base,
            });
      let instead: PersonRefusal | "another" | null = null;
      if (row.handover_id === null) {
        if (handedSince(request, conv.responder.handover))
          return { left: "taken_over" };
        const reason = await unable();
        if (chosenId === null || reason !== null)
          return { refused: reason ?? "no-such-agent" };
        toAgentId = chosenId;
        handoverId = await startHandover(db, conv, {
          tenantId,
          fromAgentId: null,
          toAgentId,
          askedBy,
        });
      }
      // Handed on since, or the agent was switched off: whoever answers now owes it.
      else if (toAgentId !== chosenId) instead = (await unable()) ?? "another";
      const owed =
        handoverId === null
          ? []
          : await leaveOwed(db, conv, {
              tenantId,
              toAgentId,
              handoverId,
              messageIds,
              lost,
              askedBy,
            });
      await db.handoverRequest.delete({ where: { id: requestId } });
      return { owed, instead };
    },
  );
  if ("elsewhere" in done) return endedElsewhere(at, requestId, chosenId ?? 0n);
  if ("owed" in done) {
    if (done.instead === "another") {
      await ended("taken_over");
      return { outcome: "taken-over", answersNow: false };
    }
    if (done.instead !== null) {
      await ended("agent_unable");
      return { refused: done.instead };
    }
    const answersNow = done.owed.length > 0;
    await ended("handed_over", answersNow);
    return { outcome: "handed-over", answersNow };
  }
  if ("left" in done) {
    if (done.left === "agent_unable") await giveToTeamIfWaiting(at, request);
    await end(done.left);
    return { outcome: "taken-over", answersNow: false };
  }
  // The agent stopped being able to since it was asked, so the team has the conversation again.
  await handoffConversation(
    sysCtx(tenantId),
    conversationDbId,
    null,
    at.deps,
    at.base,
    {
      holderBotId: live.assigneeId,
      asBot: false,
      stillValid: () =>
        scoped(at, async (db) => {
          const conv = await db.conversation.findUnique({
            where: { id: conversationDbId },
            select: { handoverId: true },
          });
          return !handedSince(
            request,
            conv?.handoverId ? { id: conv.handoverId } : null,
          );
        }),
    },
  );
  await end("agent_unable");
  return { refused: done.refused };
}

// Whether the conversation was handed over again since the request, by somebody else.
const handedSince = (
  request: { handoverId: bigint | null; lastHandoverId: bigint | null },
  last: { id: bigint } | null,
): boolean =>
  last !== null &&
  last.id > (request.handoverId ?? 0n) &&
  last.id > (request.lastHandoverId ?? 0n);

// The request ran out before the conversation came back, and it is the inbox's agent's now: a message from
// before that reached nobody, so the team gets it. Not when it was handed over again since, nor when its agent
// left the message for its opening. With an answer of its agent coming, the job looks again after it.
async function giveToTeamIfWaiting(
  at: At,
  request: { handoverId: bigint | null; lastHandoverId: bigint | null },
): Promise<void> {
  const agents = async () => {
    const now = await scoped(at, async (db) => {
      const conv = await db.conversation.findUnique({
        where: { id: at.conversationDbId },
        select: { threadId: true, ...responderSelect({ id: true }) },
      });
      const { agentId, handover } = loadedResponder(conv);
      return {
        agentId,
        since: handedSince(request, handover),
        armed:
          conv !== null &&
          (await db.schedulerJob.count({
            where: {
              kind: "DEBOUNCE",
              dedupeKey: debounceDedupeKey(conv.threadId),
              status: { in: ["PENDING", "CLAIMED"] },
            },
          })) > 0,
      };
    });
    return {
      ...now,
      answering:
        now.armed ||
        (await turnRunning(at.tenantId, at.conversationDbId, at.base)),
    };
  };
  const where = {
    tenantId: at.tenantId,
    conversationDbId: at.conversationDbId,
    base: at.base,
    ...(at.deps.makeClient ? { makeClient: at.deps.makeClient } : {}),
  };
  const before = await agents();
  if (before.since) return;
  if (before.answering) throw new NotBackYet();
  const messageId = await customerWaitingOn(where);
  if (
    messageId === null ||
    (before.agentId !== null &&
      (await settledByHoursOf(where, messageId, before.agentId)))
  )
    return;
  await releaseHeldConversation({
    ...where,
    unanswered: {
      messageId,
      late: false,
      still: async () => {
        const now = await agents();
        return !now.since && !now.answering;
      },
    },
  });
}

export async function handoverRequestHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: LoadChatwootClientDeps = {},
  now: () => Date = () => new Date(),
): Promise<JobResult> {
  const requestId = parseDbId(String(job.payload.requestId));
  const conversationDbId = parseDbId(String(job.payload.conversationDbId));
  if (requestId === null || conversationDbId === null)
    throw new Error("a handover request's job names no request");
  const ctx = sysCtx(job.tenantId);
  const request = await runScopedOn(base, ctx, (db) =>
    db.handoverRequest.findUnique({
      where: { id: requestId },
    }),
  );
  if (request === null) return { outcome: "done" };
  // Ended without what it was to do.
  const without = async (
    result: "not_made" | "given_up",
  ): Promise<JobResult> => {
    const { count } = await runScopedOn(base, ctx, (db) =>
      db.handoverRequest.deleteMany({ where: { id: requestId } }),
    );
    if (count > 0)
      await recordHandover(job.tenantId, base, conversationDbId, {
        result,
        fromAgentId: null,
        to: request.toAgentId ?? { id: null, name: request.toAgentName },
        askedBy: askedByOfRequest(request),
        answersNow: false,
        requestId,
      });
    return { outcome: "done" };
  };
  let at: At | null = null;
  try {
    at = await locate(ctx, conversationDbId, deps, base);
    await finish(at, requestId, { returned: false, now });
  } catch (err) {
    if (
      at !== null &&
      (await conversationIsGone(at.client, at.conversationId, err))
    )
      return without("not_made");
    if (now().getTime() > request.expiresAt.getTime() + GIVES_UP_AFTER_MS) {
      logger.error(
        { err },
        "conversations: a handover was given up (conversation %s)",
        String(conversationDbId),
      );
      return without("given_up");
    }
    if (err instanceof NotBackYet)
      return {
        outcome: "reschedule",
        runAt: new Date(now().getTime() + LOOKS_AGAIN_MS),
      };
    throw err;
  }
  return { outcome: "done" };
}

export function registerHandoverRequestHandler(): void {
  // Wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("HANDOVER_REQUEST", (job, base) =>
    handoverRequestHandler(job, base),
  );
}
