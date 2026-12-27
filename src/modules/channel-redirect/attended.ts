import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runScopedOn } from "@/lib/tenancy";
import type { loadChatwootClient } from "@/modules/chatwoot/instance";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import {
  reconcileMirrorFromLive,
  rowOverLive,
} from "@/modules/chatwoot/reconcile";

type Client = Awaited<ReturnType<typeof loadChatwootClient>>;

export interface Holder {
  status: string | null;
  assigneeType: string | null;
}

// `open` is the team's queue whoever it is assigned to, since the agent's own conversations are
// `pending`. A resolved one is nobody's, though it keeps the assignee of whoever closed it.
export function isAttended(c: Holder): boolean {
  if (c.status === "resolved") return false;
  return c.status === "open" || c.assigneeType === "User";
}

// Who holds the conversation, asked of Chatwoot, since a late webhook leaves the mirror on the agent.
// The mirror answers when Chatwoot does not. Null when neither knows the conversation.
export async function readHolder(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  client: Client;
  base: PrismaClient;
}): Promise<Holder | null> {
  const { tenantId, instanceId, conversationId, base } = p;
  const at = { tenantId, instanceId, conversationId };
  const live = await p.client
    .getConversation(conversationId)
    .then(parseLiveConversation)
    .catch((err: unknown) => {
      logger.warn(
        { err, conversationId: String(conversationId) },
        "channel-redirect: live conversation fetch failed, asking the mirror",
      );
      return null;
    });
  if (live) {
    // What the live read cannot show: a transition written here that Chatwoot has not confirmed yet, or
    // a webhook newer than the read. A mirror that could not be written loses nothing of the answer.
    const row = await reconcileMirrorFromLive({ ...at, live, base }).then(
      (o) => (o.refusedByStatusClaim || o.outrankedByVersion ? o.state : null),
      (err: unknown) => {
        logger.warn(
          { err, conversationId: String(conversationId) },
          "channel-redirect: mirror reconcile failed, deciding on the live read",
        );
        return rowOverLive({ ...at, live, base });
      },
    );
    return row ?? live;
  }
  return runScopedOn(
    base,
    { tenantId, userId: null, role: "TENANT_ADMIN" },
    (db) =>
      db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId,
            chatwootInstanceId: instanceId,
            chatwootConversationId: conversationId,
          },
        },
        select: { status: true, assigneeType: true },
      }),
  );
}
