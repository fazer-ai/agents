import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import { loadAgentConfig } from "@/graph/prepare";
import { AppError, ConflictError } from "@/lib/errors";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { threadsOwedByOthers } from "@/modules/availability/resume";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import { ChatwootStatusConflictError } from "@/modules/chatwoot/client";
import { conversationIsGone } from "@/modules/chatwoot/conversation-gone";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import { reconcileMirrorFromLive } from "@/modules/chatwoot/reconcile";
import {
  loadedResponder,
  responderSelect,
} from "@/modules/conversations/responder";
import {
  OwedReplyInDoubt,
  owedClaims,
  settleDeadClaims,
  stillOwes,
} from "@/modules/debounce/owed";
import { emitFlowEvent } from "@/modules/flowlog/service";
import { claimFailureNotice, noteText } from "./failure-note";
import {
  CUT_TURN_NOTE,
  type HeldDestination,
  heldDestination,
  type InboxResponder,
  inboxResponder,
  OVERDUE_NOTE,
  ourBotIds,
  owesOpening,
  unansweredSince,
} from "./held";
import { customerWaitingOn, settleAnsweredByOthers } from "./held-evidence";
import { turnRunning } from "./reengage";
import { answersNothingNow } from "./runnable";
import {
  handoffConversation,
  requireAnsweringResponder,
  returnConversationToAgent,
} from "./service";

// Moves ONE conversation a bot of ours is holding for an agent that will not answer it (the rule is in
// ./held.ts). A person who takes it meanwhile keeps it: Chatwoot is read right before each write, the
// opening is conditional on `pending`, and a state that moved is read back and decided again.

// `actorType`: the audit rows these moves write are the system's, not an unnamed person's.
function sysCtx(tenantId: bigint): TenantContext {
  return {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
    actorType: "system",
  };
}

export type HeldOutcome =
  // Nothing to move: a person or another vendor has it, it is not `pending`, or its agent answers it.
  | "stays"
  // The inbox's agent holds it now.
  | "agent"
  // `open`, with nobody of ours on it.
  | "team";

// The hand-back's refusals that say the inbox's agent cannot answer THIS conversation, which is what
// sends it to the team. The others (the binding or the conversation moved) are about a moment, and a
// retry decides again.
const CANNOT_ANSWER = new Set<string>([
  "errors.returnNoResponder",
  "errors.returnAgentOff",
  "errors.returnAgentObserves",
  "errors.returnAgentNoBot",
  "errors.returnAgentNotRunnable",
  "errors.returnAgentTestSilent",
  "errors.returnAgentNotAttached",
]);

interface Held {
  id: bigint;
  chatwootInstanceId: bigint;
  chatwootConversationId: number;
  inboxDbId: bigint;
  threadId: string;
  holder: { assigneeType: string | null; assigneeId: number | null };
  responder: InboxResponder | null;
  inboxAgentId: bigint | null;
  destination: HeldDestination;
  // Its message waited too long for the inbox's agent to answer it now.
  waited: boolean;
  // A turn the change stopped had already written outside, so the team gets it, with a note.
  acted: boolean;
  lastInboundMessageId: number | null;
}

async function readHeld(
  tenantId: bigint,
  conversationDbId: bigint,
  base: PrismaClient,
  p: { answersFrom?: Date },
): Promise<Held | null> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: { id: conversationDbId },
      select: {
        id: true,
        chatwootInstanceId: true,
        chatwootConversationId: true,
        threadId: true,
        status: true,
        assigneeType: true,
        assigneeId: true,
        lastInboundMessageId: true,
        openedForTeamMessageId: true,
        cutAfterAction: true,
        ...responderSelect({ id: true }),
      },
    });
    if (!conv?.inbox || conv.status !== "pending") return null;
    if (conv.assigneeType !== null && conv.assigneeType !== "AgentBot")
      return null;
    const holderBotId =
      conv.assigneeType === "AgentBot" ? conv.assigneeId : null;
    if (
      holderBotId !== null &&
      !(await ourBotIds(db, conv.chatwootInstanceId)).has(holderBotId)
    )
      return null;
    const { agentId, inboxAgentId, handover } = loadedResponder(conv);
    const responder = await inboxResponder(db, {
      agentId,
      chatwootInstanceId: conv.chatwootInstanceId,
    });
    // Handed over, it is that agent's under whichever bot of ours Chatwoot shows.
    const destination = heldDestination(
      handover?.open ? null : holderBotId,
      responder,
    );
    const acted = conv.cutAfterAction;
    const waited =
      !acted &&
      p.answersFrom !== undefined &&
      // Given back by the team since, it is the agent's.
      conv.openedForTeamMessageId !== conv.lastInboundMessageId &&
      ((destination === "agent" &&
        (await db.conversation.count({
          where: { id: conv.id, ...unansweredSince(db, p.answersFrom) },
        })) > 0) ||
        (destination !== "team" &&
          responder !== null &&
          (await threadsOwedByOthers(db, responder.agentId)).includes(
            conv.threadId,
          )));
    return {
      id: conv.id,
      chatwootInstanceId: conv.chatwootInstanceId,
      chatwootConversationId: conv.chatwootConversationId,
      inboxDbId: conv.inbox.id,
      threadId: conv.threadId,
      holder: { assigneeType: conv.assigneeType, assigneeId: conv.assigneeId },
      responder,
      inboxAgentId,
      destination: acted || waited ? "team" : destination,
      waited,
      acted,
      lastInboundMessageId: conv.lastInboundMessageId,
    };
  });
}

// The token of one of our bots on this account, or null when its row is gone.
async function botToken(
  tenantId: bigint,
  instanceId: bigint,
  botId: number,
  base: PrismaClient,
): Promise<string | null> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootAgentBot.findFirst({
      where: { chatwootInstanceId: instanceId, chatwootAgentBotId: botId },
      select: { accessToken: true },
    }),
  );
  return row ? decryptJson<string>(row.accessToken) : null;
}

async function readBack(
  tenantId: bigint,
  held: Held,
  deps: LoadChatwootClientDeps,
  base: PrismaClient,
): Promise<void> {
  const client = await loadChatwootClient(tenantId, held.chatwootInstanceId, {
    ...deps,
    base,
  });
  const live = parseLiveConversation(
    await client.getConversation(held.chatwootConversationId),
  );
  if (live)
    await reconcileMirrorFromLive({
      tenantId,
      instanceId: held.chatwootInstanceId,
      conversationId: held.chatwootConversationId,
      live,
      base,
    });
}

// Best-effort: the conversation is already the team's, and running this again would find it open. Signed
// by the inbox's bot, or by the one that had the conversation. A deleted agent left no token of its
// own, so the note goes out as the account's admin: without it the team could do again what the turn did.
async function leaveNote(
  tenantId: bigint,
  held: Held,
  note: string,
  deps: LoadChatwootClientDeps,
  base: PrismaClient,
): Promise<void> {
  try {
    let token: string | null = null;
    for (const botId of [held.responder?.botId, held.holder.assigneeId])
      if (token === null && botId != null)
        token = await botToken(tenantId, held.chatwootInstanceId, botId, base);
    const client = await loadChatwootClient(tenantId, held.chatwootInstanceId, {
      ...deps,
      ...(token === null ? {} : { botToken: token }),
      base,
    });
    const id = held.chatwootConversationId;
    if (token === null)
      await client.sendMessageAsAdmin(id, note, { private: true });
    else await client.sendPrivateNote(id, note);
  } catch (err) {
    logger.warn(
      "conversations: could not leave the note of a conversation opened for the team (conv=%s): %s",
      String(held.chatwootConversationId),
      err instanceof Error ? err.message : String(err),
    );
  }
}

const REASON_READS = 3;
const REASON_READ_WAIT_MS = 250;

// The note of a customer's message given to the team because one of these agents, which should answer it,
// has no model credential to run with. Null when that is not the reason, or when a note of a failed turn is
// recent enough to stand for this one. The conversation is open by now, so nothing here fails it and no
// retry of the caller's comes back to it: a read that fails is tried again here.
async function credentialNote(
  tenantId: bigint,
  held: Held,
  agentIds: Array<bigint | null | undefined>,
  base: PrismaClient,
): Promise<string | null> {
  const at = {
    tenantId,
    instanceId: held.chatwootInstanceId,
    conversationId: held.chatwootConversationId,
    threadId: held.threadId,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      for (const agentId of agentIds)
        if (
          agentId != null &&
          (await onlyItsCredential(held, agentId, at, base))
        )
          return (await claimFailureNotice({
            ...at,
            chatwootConversationId: at.conversationId,
            base,
          }))
            ? noteText(new ModelCredentialUnavailableError().message, true)
            : null;
      return null;
    } catch (err) {
      logger.warn(
        "conversations: could not read why an agent did not answer (conv=%s, attempt %d of %d): %s",
        String(held.chatwootConversationId),
        attempt,
        REASON_READS,
        err instanceof Error ? err.message : String(err),
      );
      if (attempt === REASON_READS) return null;
      await Bun.sleep(REASON_READ_WAIT_MS * attempt);
    }
  }
}

// Whether the agent would answer here but for its model credential.
async function onlyItsCredential(
  held: Held,
  agentId: bigint,
  at: {
    tenantId: bigint;
    instanceId: bigint;
    conversationId: number;
    threadId: string;
  },
  base: PrismaClient,
): Promise<boolean> {
  return runScopedOn(base, sysCtx(at.tenantId), async (db) => {
    const cfg = await loadAgentConfig(
      db,
      { ...at, agentId },
      { skipExperiment: true, reportsMissingCredential: true },
    ).catch((err) => {
      if (err instanceof AppError && err.statusCode < 500) return null;
      throw err;
    });
    if (!cfg?.modelCredentialUnavailable) return false;
    if (await answersNothingNow(db, agentId, held.inboxDbId, new Date()))
      return false;
    const agent = await db.agent.findUniqueOrThrow({
      where: { id: agentId },
      select: { mode: true, settings: true },
    });
    const conv = await db.conversation.findUniqueOrThrow({
      where: { id: held.id },
      select: {
        testActivatedAt: true,
        contactId: true,
        inbox: { select: { chatwootInboxId: true } },
      },
    });
    return !isTestSilenced(
      agent.mode,
      await episodeTestActivatedAt({
        tenantId: at.tenantId,
        instanceId: at.instanceId,
        cfg: readChannelRedirectConfig(agent.settings),
        agentMode: agent.mode,
        conv: {
          testActivatedAt: conv.testActivatedAt,
          contactId: conv.contactId,
          chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
        },
        base,
        scoped: db,
      }),
    );
  });
}

// Deleted in Chatwoot: there is no conversation to move, now or on a retry, and no event will ever move the
// mirror either, so it stops saying somebody waits there. False when Chatwoot could not be asked, so the
// caller's own error is the one that is reported.
export async function forgetIfGone(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  base: PrismaClient;
  err: unknown;
  makeClient?: LoadChatwootClientDeps["makeClient"];
}): Promise<boolean> {
  const { tenantId, base } = p;
  try {
    const conv = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.findUnique({
        where: { id: p.conversationDbId },
        select: { chatwootInstanceId: true, chatwootConversationId: true },
      }),
    );
    if (!conv) return true;
    const client = await loadChatwootClient(tenantId, conv.chatwootInstanceId, {
      ...(p.makeClient ? { makeClient: p.makeClient } : {}),
      base,
    });
    if (!(await conversationIsGone(client, conv.chatwootConversationId, p.err)))
      return false;
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.updateMany({
        where: { id: p.conversationDbId, status: "pending" },
        data: { status: "resolved" },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

// The replies to an owed message that a process died sending, decided before the message is looked at: with
// nobody to answer, no turn comes to do it. `in-doubt` when Chatwoot cannot tell whether one was sent, and
// `sending` when one may still be going out.
export async function settleDeadReplies(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  base: PrismaClient;
  makeClient?: LoadChatwootClientDeps["makeClient"];
}): Promise<"in-doubt" | "sending" | null> {
  const { tenantId, conversationDbId, base } = p;
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, sysCtx(tenantId), fn);
  // Read before the thread is, as the flush does.
  const claims = await scoped((db) => owedClaims(db, conversationDbId));
  if (claims.length === 0) return null;
  const running = await turnRunning(tenantId, conversationDbId, base);
  const dead = claims.filter(
    (c) => c.sendOver && (c.processDead === true || !running),
  );
  if (dead.length > 0) {
    const conv = await scoped((db) =>
      db.conversation.findUnique({
        where: { id: conversationDbId },
        select: { chatwootInstanceId: true, chatwootConversationId: true },
      }),
    );
    if (conv === null) return null;
    try {
      await settleDeadClaims({
        client: await loadChatwootClient(tenantId, conv.chatwootInstanceId, {
          base,
          ...(p.makeClient ? { makeClient: p.makeClient } : {}),
        }),
        conversationId: conv.chatwootConversationId,
        conversationDbId,
        dead,
        write: scoped,
      });
    } catch (err) {
      if (err instanceof OwedReplyInDoubt) return "in-doubt";
      throw err;
    }
  }
  return dead.length < claims.length ? "sending" : null;
}

export async function releaseHeldConversation(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  base: PrismaClient;
  makeClient?: LoadChatwootClientDeps["makeClient"];
  // The bot whose own token opens the conversation, when a customer has just written in it: Chatwoot
  // then tells every member of the inbox. Absent for the background pass, which opens many at once and
  // must not send one notification per conversation to each of them.
  announceAs?: number | null;
  // Going to the inbox's agent, a message from before this that nobody answered goes to the team instead.
  answersFrom?: Date;
  // The inbox's own agent holds it, or nobody does, and this message of the customer's will get no answer
  // from it: it goes to the team all the same, unless Chatwoot shows it settled by the time of the write.
  // `late`, because nobody answered in time, with a note saying so. `owed`: it is one a handover left to
  // whoever answers now, which Chatwoot may show answered by the last words of the agent that handed it.
  unanswered?: {
    messageId: number;
    late: boolean;
    owed?: true;
    note?: string;
    // Asked again right before the write: the caller's own reason for nobody of ours answering it.
    still?: () => Promise<boolean>;
    // Handed to another agent, and the inbox's was asked to answer in its place and cannot.
    inboxAgentTried?: boolean;
  };
}): Promise<HeldOutcome> {
  const { tenantId, base } = p;
  const ctx = sysCtx(tenantId);
  const deps: LoadChatwootClientDeps = p.makeClient
    ? { makeClient: p.makeClient }
    : {};
  const read = async (): Promise<Held | null> => {
    const held = await readHeld(tenantId, p.conversationDbId, base, p);
    if (held === null || !p.unanswered || held.destination !== "stays")
      return held;
    const { messageId, late, owed, still } = p.unanswered;
    if (still && !(await still())) return held;
    const waits = owed
      ? await runScopedOn(base, ctx, (db) =>
          stillOwes(db, held.id, late || inDoubt),
        )
      : (await customerWaitingOn({
          tenantId,
          conversationDbId: held.id,
          base,
          ...deps,
        })) === messageId;
    return waits ? { ...held, destination: "team" } : held;
  };
  let inDoubt = false;
  if (p.unanswered?.owed) {
    const at = {
      tenantId,
      conversationDbId: p.conversationDbId,
      base,
      ...deps,
    };
    inDoubt = (await settleDeadReplies(at)) === "in-doubt";
    await settleAnsweredByOthers(at);
  }
  // Twice: a conflict means the state read was not the current one, so it is read back from Chatwoot and
  // decided again. A second conflict in a row is somebody working on it.
  for (let attempt = 0; attempt < 2; attempt++) {
    const held = await read();
    if (held === null || held.destination === "stays") return "stays";
    let refusedWaiting = false;
    let reason = held.acted
      ? "turn_cut_after_action"
      : held.waited || p.unanswered?.late
        ? "unanswered_too_long"
        : held.responder === null
          ? "no_agent"
          : held.responder.enabled
            ? "agent_cannot_answer"
            : "agent_off";
    try {
      if (held.destination === "agent") {
        try {
          const outcome = await returnConversationToAgent(
            ctx,
            held.id,
            deps,
            base,
            held.holder,
            { status: "pending" },
          );
          if (outcome === "taken-over") return "stays";
          record(tenantId, held, base, { outcome: "passed_to_agent" });
          return "agent";
        } catch (err) {
          if (
            !(err instanceof ConflictError) ||
            !CANNOT_ANSWER.has(err.translationKey ?? "")
          )
            throw err;
          reason = "agent_cannot_answer";
          // Asked before it opens, which ends the wait.
          refusedWaiting =
            err.translationKey === "errors.returnAgentNotRunnable" &&
            (await customerWaitingOn({
              tenantId,
              conversationDbId: held.id,
              base,
              ...deps,
            }).catch(() => null)) !== null;
        }
      }
      const token =
        p.announceAs != null
          ? await botToken(
              tenantId,
              held.chatwootInstanceId,
              p.announceAs,
              base,
            )
          : null;
      await handoffConversation(
        ctx,
        held.id,
        null,
        token === null ? deps : { ...deps, botToken: token },
        base,
        {
          holderBotId: held.holder.assigneeId,
          asBot: token !== null,
          // The switch and the binding again, next to the write: an agent switched back on, or
          // another one bound, while Chatwoot was being asked.
          stillValid: async () => {
            const now = await read();
            return (
              now !== null &&
              now.destination === held.destination &&
              now.responder?.agentId === held.responder?.agentId
            );
          },
        },
      );
      record(tenantId, held, base, { outcome: "opened_for_team", reason });
      await runScopedOn(base, ctx, (db) =>
        db.conversation.update({
          where: { id: held.id },
          data: {
            openedForTeamMessageId:
              p.unanswered?.messageId ?? held.lastInboundMessageId,
            // Whoever got here first: given back by the team, it is the agent's to answer.
            cutAfterAction: false,
          },
        }),
      );
      const note = held.acted
        ? CUT_TURN_NOTE
        : p.unanswered?.late
          ? OVERDUE_NOTE
          : (p.unanswered?.note ??
            (p.unanswered || refusedWaiting
              ? await credentialNote(
                  tenantId,
                  held,
                  [
                    held.responder?.agentId,
                    p.unanswered?.inboxAgentTried ? held.inboxAgentId : null,
                  ],
                  base,
                )
              : null));
      if (note !== null) await leaveNote(tenantId, held, note, deps, base);
      return "team";
    } catch (err) {
      // A conflict is also what a move answers when the conversation it reads is not there.
      let failure = err;
      if (err instanceof ChatwootStatusConflictError)
        try {
          await readBack(tenantId, held, deps, base);
          continue;
        } catch (unread) {
          failure = unread;
        }
      if (
        await forgetIfGone({
          tenantId,
          conversationDbId: held.id,
          base,
          err: failure,
          ...deps,
        })
      )
        return "stays";
      throw failure;
    }
  }
  // Whoever is working on it has it, unless it is still ours to move: then the caller tries again.
  const left = await read();
  if (left !== null && left.destination !== "stays")
    throw new Error("the conversation kept changing while it was being moved");
  return "stays";
}

// For work of an agent that starts away from the pass (a debounce flush, a document's outcome): a
// conversation still held by a bot of ours that no longer answers the inbox is moved first, so the work
// is done as the agent that took over, and one the pass owes to the team is opened first. The bot of the inbox's agent now, or null without one. A failure
// is the caller's to retry.
export async function settleHolder(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
  makeClient?: LoadChatwootClientDeps["makeClient"];
}): Promise<number | null> {
  const at = await runScopedOn(p.base, sysCtx(p.tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: p.tenantId,
          chatwootInstanceId: p.instanceId,
          chatwootConversationId: p.conversationId,
        },
      },
      select: {
        id: true,
        status: true,
        assigneeType: true,
        assigneeId: true,
        ...responderSelect({ id: true }),
      },
    });
    if (!conv?.inbox) return null;
    const { agentId, handover } = loadedResponder(conv);
    return {
      conv,
      handed: handover?.open === true,
      responder: await inboxResponder(db, {
        agentId,
        chatwootInstanceId: p.instanceId,
      }),
      acted: await owesOpening(db, conv.id),
    };
  });
  if (at?.responder == null) return null;
  const { conv, responder, acted, handed } = at;
  if (
    conv.status === "pending" &&
    (acted ||
      (!handed &&
        conv.assigneeType === "AgentBot" &&
        conv.assigneeId !== null &&
        responder.botId !== null &&
        conv.assigneeId !== responder.botId))
  )
    await releaseHeldConversation({
      tenantId: p.tenantId,
      conversationDbId: conv.id,
      base: p.base,
      makeClient: p.makeClient,
      announceAs: responder.botId,
    });
  return responder.botId;
}

// Whether the agent that answers THIS conversation, or `agentId`, would refuse it for a reason that waiting
// does not change: a model that does not build, or test mode never activated here. With `runs`, only what
// is of the agent itself, whatever the conversation: test mode is left out.
export async function agentCannotAnswer(
  tenantId: bigint,
  conversationDbId: bigint,
  base: PrismaClient,
  o: { agentId?: bigint | null; runs?: true } = {},
): Promise<boolean> {
  const ctx = sysCtx(tenantId);
  const conv = await runScopedOn(base, ctx, (db) =>
    db.conversation.findUniqueOrThrow({
      where: { id: conversationDbId },
      select: {
        chatwootInstanceId: true,
        chatwootConversationId: true,
        threadId: true,
        testActivatedAt: true,
        contactId: true,
        ...responderSelect({ chatwootInboxId: true }),
      },
    }),
  );
  try {
    await requireAnsweringResponder(
      ctx,
      o.agentId === undefined ? loadedResponder(conv) : { agentId: o.agentId },
      conv.chatwootInstanceId,
      base,
      {
        conversationId: conv.chatwootConversationId,
        threadId: conv.threadId,
        testActivatedAt: conv.testActivatedAt,
        contactId: conv.contactId,
        chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
      },
    );
    return false;
  } catch (err) {
    if (
      err instanceof ConflictError &&
      CANNOT_ANSWER.has(err.translationKey ?? "")
    )
      return !(o.runs && err.translationKey === "errors.returnAgentTestSilent");
    throw err;
  }
}

function record(
  tenantId: bigint,
  held: Held,
  base: PrismaClient,
  detail: Record<string, string>,
): void {
  logger.info(
    "conversations: %s (conv=%s, reason=%s)",
    detail.outcome,
    String(held.chatwootConversationId),
    detail.reason ?? "agent_changed",
  );
  emitFlowEvent(
    {
      tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: held.id,
      agentId: held.responder?.agentId ?? null,
      inboxId: held.inboxDbId,
      threadId: held.threadId,
      base,
    },
    { stage: "handoff", level: "info", status: "ok", detail },
  );
}
