import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { resetLandedAfter } from "@/graph/reset-episode";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import {
  loadedResponder,
  responderSelect,
} from "@/modules/conversations/responder";
import { type ActionRun, type ActionToolRunner, runActionTool } from "./action";
import type { ProactiveConversationActions, TapConversation } from "./channel";
import { chatwootConversationActions } from "./chatwoot-channel";
import { optionKey } from "./definition";

// The one way out of a tap (docs/proactive-messages.md, "A tap withdrawn while its action runs"): the
// tool's call, the text and the steps leave through `tapExit`, which reads right before each one whether
// it is still wanted. `tap.ts` holds neither the tool's runner nor the channel's actions, so a new path
// there cannot act without asking (biome-plugins/tap-acts-through-exit.grit).

export function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Why something did not leave. `withdrawn`: a `/reset`, or the agent stopped answering. `replaced`: the
// customer chose another option of the same message.
export type Refusal = "withdrawn" | "replaced";

// What asks to leave. Only what follows a call that worked goes on over another choice, since the
// business system did it. A `repeat` is a text already given once.
export type Leaving = "call" | "success" | "failure" | "repeat";

export type ReplyFate = "sent" | "failed" | Refusal;

export type TapStep =
  | { kind: "labels"; labels: string[] }
  | { kind: "handOff"; teamId: number }
  | { kind: "resolve" };

export interface TapExit {
  // The tool's call. `unread`: the customer's last choice could not be read, and the call is not worth
  // the risk. Throws what the runner throws.
  call(
    args: Parameters<ActionToolRunner>[0],
  ): Promise<ActionRun | Refusal | "unread">;
  send(of: Leaving, text: string, sendId: string): Promise<ReplyFate>;
  step(of: Leaving, step: TapStep): Promise<"done" | "failed" | Refusal>;
  // The same question inside a transaction, for an end decided with the tap's row locked. Throws when
  // it cannot be read.
  refusal(db: ScopedDb, of: Leaving): Promise<Refusal | null>;
  // The customer's message the run answers, as last read. Null when it answers none.
  answers(): number | null;
  // Reads of the conversation, which change nothing on it.
  findReply(sendId: string, afterMessageId: number): Promise<boolean | null>;
  heldByPerson(): Promise<boolean>;
}

interface TapStanding {
  tenantId: bigint;
  agentId: bigint;
  conversation: TapConversation;
  messageId: number;
  dispatchId: bigint;
  optionText: string;
}

// The newest tap on the same button made after a message, which found the first one's action still
// running and sent nothing: whoever ends that run answers it.
export async function tapWaiting(
  db: ScopedDb,
  p: { dispatchId: bigint; optionText: string; afterMessageId: number },
): Promise<number | null> {
  const later = await db.proactiveTap.findMany({
    where: {
      dispatchId: p.dispatchId,
      behavior: "action",
      runKey: null,
      chatwootMessageId: { gt: p.afterMessageId },
    },
    orderBy: { chatwootMessageId: "desc" },
    select: { chatwootMessageId: true, optionText: true },
  });
  const key = optionKey(p.optionText);
  return (
    later.find((t) => optionKey(t.optionText) === key)?.chatwootMessageId ??
    null
  );
}

// Whether the agent still answers this tap: not once a `/reset` closed the episode it belongs to (unless
// the customer tapped the same button again after it), or the agent was switched off, moved to
// monitoring or taken off the inbox. Answers the message the run answers now: the tap itself or, after a
// `/reset`, the later tap on the same button that waits for this run.
async function readStanding(
  db: ScopedDb,
  p: TapStanding,
): Promise<number | null> {
  const agent = await db.agent.findUnique({
    where: { id: p.agentId },
    select: { enabled: true, mode: true },
  });
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: p.tenantId,
        ...p.conversation,
      },
    },
    select: {
      resetAtMessageId: true,
      testActivatedAt: true,
      ...responderSelect({}),
    },
  });
  if (
    agent?.enabled !== true ||
    isMonitoring(agent.mode) ||
    conv === null ||
    loadedResponder(conv).agentId !== p.agentId ||
    isTestSilenced(agent.mode, conv.testActivatedAt)
  )
    return null;
  if (!resetLandedAfter(p.messageId, conv.resetAtMessageId)) return p.messageId;
  return tapWaiting(db, {
    dispatchId: p.dispatchId,
    optionText: p.optionText,
    afterMessageId: conv.resetAtMessageId as number,
  });
}

// Whether the customer's last tap on this dispatch is on another option. This one noted itself when it
// arrived, so the last is this tap or a newer one. A repeat of the same button, or a return to it, leaves
// this choice standing. Throws when it cannot be read.
async function choseAnother(
  db: ScopedDb,
  p: { dispatchId: bigint; optionText: string },
): Promise<boolean> {
  const noted = await db.proactiveDispatch.findUnique({
    where: { id: p.dispatchId },
    select: { lastTapMessageId: true, lastTapOption: true },
  });
  // A process of an earlier release writes the tap's row alone.
  const row = await db.proactiveTap.findFirst({
    where: { dispatchId: p.dispatchId },
    orderBy: { chatwootMessageId: "desc" },
    select: { chatwootMessageId: true, optionText: true },
  });
  const last =
    row && row.chatwootMessageId > (noted?.lastTapMessageId ?? 0)
      ? row.optionText
      : noted?.lastTapOption;
  return last != null && optionKey(last) !== optionKey(p.optionText);
}

export function tapExit(
  p: TapStanding & {
    base: PrismaClient;
    actions?: (p: {
      tenantId: bigint;
      agentId: bigint;
    }) => ProactiveConversationActions;
    runTool?: ActionToolRunner;
  },
): TapExit {
  const actions = (
    p.actions ??
    ((a) => chatwootConversationActions({ ...a, deps: { base: p.base } }))
  )({ tenantId: p.tenantId, agentId: p.agentId });
  const conversation = p.conversation.chatwootConversationId;
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>): Promise<T> =>
    runScopedOn(p.base, sysCtx(p.tenantId), fn);
  let answers: number | null = p.messageId;

  // A read that fails lets everything but a call go: the customer is waiting for an answer nothing else
  // will give.
  const asked = async (of: Leaving): Promise<Refusal | "unread" | null> => {
    try {
      answers = await scoped((db) => readStanding(db, p));
      if (answers === null) return "withdrawn";
    } catch (err) {
      logger.warn(
        { err, conversation },
        "proactive message: could not read whether the agent still answers a tap; going on",
      );
    }
    if (of === "success") return null;
    try {
      return (await scoped((db) => choseAnother(db, p))) ? "replaced" : null;
    } catch (err) {
      logger.warn(
        { err, conversation },
        "proactive message: could not read whether the customer chose another option since a tap",
      );
      return of === "call" ? "unread" : null;
    }
  };
  const leave = async (
    of: Leaving,
    act: () => Promise<unknown>,
    failure: string,
  ): Promise<"done" | "failed" | Refusal> => {
    const refused = await asked(of);
    if (refused !== null && refused !== "unread") return refused;
    try {
      await act();
      return "done";
    } catch (err) {
      logger.warn({ err, conversation }, `proactive message: ${failure}`);
      return "failed";
    }
  };

  return {
    call: async (args) =>
      (await asked("call")) ?? (p.runTool ?? runActionTool)(args),
    send: async (of, text, sendId) => {
      const fate = await leave(
        of,
        () => actions.reply(p.conversation, text, sendId),
        "the answer to a tap could not be sent",
      );
      return fate === "done" ? "sent" : fate;
    },
    step: (of, step) =>
      leave(
        of,
        () => {
          if (step.kind === "labels")
            return actions.addLabels(p.conversation, step.labels);
          if (step.kind === "handOff")
            return actions.handOff(p.conversation, step.teamId);
          return actions.resolve(p.conversation);
        },
        "a step after a tap's action failed",
      ),
    refusal: async (db, of) => {
      answers = await readStanding(db, p);
      if (answers === null) return "withdrawn";
      return of !== "success" && (await choseAnother(db, p))
        ? "replaced"
        : null;
    },
    answers: () => answers,
    findReply: (sendId, afterMessageId) =>
      actions.findReply(p.conversation, sendId, afterMessageId),
    heldByPerson: () => actions.heldByPerson(p.conversation),
  };
}
