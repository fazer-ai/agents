import type { PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { parseChatwootMessages } from "@/modules/chatwoot/messages";
import { commandIn } from "@/modules/chatwoot/normalize";
import { owedClaims, owedIds } from "@/modules/debounce/owed";
import { closedAmong } from "./handover";
import { unansweredIn } from "./held-evidence";
import { turnRunning } from "./reengage";

export interface Unanswered {
  // The customer's messages with no reply after them, or that an agent still owes one.
  messageIds: number[];
  // Of those, the ones a turn claimed for a reply that never went out: Chatwoot shows none, and no turn is
  // running to send it.
  lost: number[];
  // Of those, the ones whoever takes the conversation now will answer. The rest have a reply on the way.
  owes: number[];
}

// What a customer waits for in a conversation about to go to another agent, asked of Chatwoot. Throws when
// it cannot be asked.
export async function readUnanswered(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  client: Pick<ChatwootClient, "getMessages">;
  base: PrismaClient;
}): Promise<Unanswered> {
  const { tenantId, conversationDbId, client, base } = p;
  const ctx: TenantContext = { tenantId, userId: null, role: "TENANT_ADMIN" };
  const scoped = <T>(fn: (db: ScopedDb) => Promise<T>) =>
    runScopedOn(base, ctx, fn);
  const conv = await scoped((db) =>
    db.conversation.findUniqueOrThrow({
      where: { id: conversationDbId },
      select: {
        chatwootConversationId: true,
        settledMessageId: true,
        resetAtMessageId: true,
        inbox: { select: { provider: true } },
      },
    }),
  );
  const onPage = async () => {
    const page = parseChatwootMessages(
      await client.getMessages(conv.chatwootConversationId),
    );
    // `/teste` and the like are for us, and nobody waits for an answer to them.
    const commands = new Set(
      page.filter((m) => commandIn(m.content) !== null).map((m) => m.id),
    );
    return unansweredIn(
      page,
      conv.inbox?.provider ?? null,
      // Its agent chose not to answer up to the first, and the second cleared what came before.
      Math.max(conv.settledMessageId ?? 0, conv.resetAtMessageId ?? 0),
    ).filter((id) => !commands.has(id));
  };
  const waiting = await onPage();
  const { owed, closed, sending } = await scoped(async (db) => ({
    owed: await owedIds(db, conversationDbId),
    closed: await closedAmong(db, conversationDbId, waiting, "silence"),
    sending: (await owedClaims(db, conversationDbId))
      .filter((c) => !c.sendOver)
      .map((c) => c.id),
  }));
  // In this order: claimed, then nobody at it, then still no reply there.
  let lost: number[] = [];
  if (closed.size > 0 && !(await turnRunning(tenantId, conversationDbId, base)))
    lost = (await onPage()).filter(
      (id) => closed.has(id) && !sending.includes(id),
    );
  const answering = Math.max(
    0,
    ...[...closed].filter((id) => !lost.includes(id)),
  );
  return {
    messageIds: [...new Set([...waiting, ...owed])].sort((a, b) => a - b),
    lost,
    // A reply on its way to a message answers the ones before it too.
    owes: [
      ...new Set([...waiting.filter((id) => id > answering), ...owed]),
    ].sort((a, b) => a - b),
  };
}
