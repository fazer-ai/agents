import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import {
  type ChatwootMessageRow,
  outboundAuthor,
  parseChatwootMessages,
} from "@/modules/chatwoot/messages";
import {
  type MessageAuthor,
  messageAuthor,
  parseLiveConversation,
} from "@/modules/chatwoot/normalize";
import { dispenseAnsweredUpTo } from "@/modules/debounce/owed";
import { foreignReplyBoundary } from "@/modules/debounce/watermark";
import { ourBotIds } from "./held";

// Whether a customer is still waiting, asked of Chatwoot. No mark of ours says so: `lastHandledMessageId`
// also moves when a turn gave up, and a claimed reply may never have gone out. Only what is positive
// settles it: a public reply that was delivered, a person or another vendor's bot on the conversation, a
// conversation out of `pending`, or the agent's own `skip_reply` to this very message.

// A customer's message: not a note, not an emoji on an older one.
const fromCustomer = (m: ChatwootMessageRow): boolean =>
  m.messageType === "incoming" && !m.private && !m.isReaction && !m.imported;

const signs = (by: MessageAuthor | null): boolean =>
  by !== null && by !== "platform" && by !== "unsigned";

// A message nobody signed is Chatwoot's own (a greeting, an automation, a survey), unless it came from
// the phone paired to the number. Nor did anybody sign one a system posted on its own with a person's
// token, which says so (`platformSent`).
export const isSigned = (
  m: ChatwootMessageRow,
  provider: string | null,
): boolean => signs(messageAuthor(m, provider));

// Somebody's reply, a bot's or a person's.
export const isReply = (
  m: ChatwootMessageRow,
  provider: string | null,
): boolean =>
  !m.isReaction &&
  !m.imported &&
  !m.failed &&
  !m.externalError &&
  signs(outboundAuthor(m, provider));

// The customer's messages above `after` with no reply after them, off the page that was read.
export function unansweredIn(
  page: readonly ChatwootMessageRow[],
  provider: string | null,
  after: number,
): number[] {
  const from = Math.max(
    after,
    page.findLast((m) => isReply(m, provider))?.id ?? 0,
  );
  return page.filter((m) => m.id > from && fromCustomer(m)).map((m) => m.id);
}

// The id of the message the customer waits on, or null. Throws when Chatwoot cannot be asked.
export async function customerWaitingOn(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  base: PrismaClient;
  makeClient?: LoadChatwootClientDeps["makeClient"];
}): Promise<number | null> {
  const ctx: TenantContext = {
    tenantId: p.tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  };
  const conv = await runScopedOn(p.base, ctx, (db) =>
    db.conversation.findUnique({
      where: { id: p.conversationDbId },
      select: {
        chatwootInstanceId: true,
        chatwootConversationId: true,
        lastInboundMessageId: true,
        settledMessageId: true,
        inbox: { select: { provider: true } },
      },
    }),
  );
  if (!conv) return null;
  const client = await loadChatwootClient(p.tenantId, conv.chatwootInstanceId, {
    base: p.base,
    ...(p.makeClient ? { makeClient: p.makeClient } : {}),
  });
  const live = parseLiveConversation(
    await client.getConversation(conv.chatwootConversationId),
  );
  if (live) {
    if (live.status !== "pending") return null;
    if (live.assigneeType !== null && live.assigneeType !== "AgentBot")
      return null;
    if (live.assigneeId !== null) {
      const ours = await runScopedOn(p.base, ctx, (db) =>
        ourBotIds(db, conv.chatwootInstanceId),
      );
      if (!ours.has(live.assigneeId)) return null;
    }
  }
  const page = parseChatwootMessages(
    await client.getMessages(conv.chatwootConversationId),
  );
  // Off the page, it is the one the mirror has.
  const last = page.findLast(fromCustomer)?.id ?? conv.lastInboundMessageId;
  if (last === null || last === conv.settledMessageId) return null;
  const provider = conv.inbox?.provider ?? null;
  return page.some((m) => m.id > last && isReply(m, provider)) ? null : last;
}

// A person's public reply with the conversation still ours is written nowhere, so what a handover left owed
// below it is closed here, off the page, before anybody is called over it. Best-effort: a page that cannot
// be read leaves it owed.
export async function settleAnsweredByOthers(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  base: PrismaClient;
  makeClient?: LoadChatwootClientDeps["makeClient"];
}): Promise<void> {
  const ctx: TenantContext = {
    tenantId: p.tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  };
  try {
    const conv = await runScopedOn(p.base, ctx, async (db) => {
      const row = await db.conversation.findUnique({
        where: { id: p.conversationDbId },
        select: {
          chatwootInstanceId: true,
          chatwootConversationId: true,
          inbox: { select: { provider: true } },
        },
      });
      return (
        row && { ...row, bots: await ourBotIds(db, row.chatwootInstanceId) }
      );
    });
    if (!conv) return;
    const client = await loadChatwootClient(
      p.tenantId,
      conv.chatwootInstanceId,
      { base: p.base, ...(p.makeClient ? { makeClient: p.makeClient } : {}) },
    );
    const answered = foreignReplyBoundary(
      parseChatwootMessages(
        await client.getMessages(conv.chatwootConversationId),
      ),
      {
        managedBotId: [...conv.bots],
        whatsappProvider: conv.inbox?.provider ?? null,
      },
    );
    if (answered > 0)
      await runScopedOn(p.base, ctx, (db) =>
        dispenseAnsweredUpTo(db, p.conversationDbId, answered),
      );
  } catch (err) {
    logger.warn(
      "conversations: could not tell whether a person answered what a handover left (conversation %s): %s",
      String(p.conversationDbId),
      err instanceof Error ? err.message : String(err),
    );
  }
}

// Whether the closed schedule of this agent already settled that message: it is answered at the opening,
// or the operator chose that nobody is called. Another agent's word on it binds nobody.
export async function settledByHoursOf(
  p: { tenantId: bigint; conversationDbId: bigint; base: PrismaClient },
  messageId: number,
  agentId: bigint,
): Promise<boolean> {
  const count = await runScopedOn(
    p.base,
    { tenantId: p.tenantId, userId: null, role: "TENANT_ADMIN" },
    (db) =>
      db.conversation.count({
        where: {
          id: p.conversationDbId,
          outOfHoursMessageId: messageId,
          outOfHoursAgentId: agentId,
        },
      }),
  );
  return count > 0;
}
