import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type {
  ChatwootClient,
  ChatwootConversationRef,
} from "@/modules/chatwoot/client";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import type { NormalizedChatwootMessage } from "@/modules/chatwoot/types";
import { findLandedMessage } from "@/modules/split/service";
import {
  inboxSupportsTemplates,
  type LocatedConversation,
  type ProactiveChannel,
  type ProactiveConversationActions,
  type ProactiveInbox,
  type ProactiveTapSignal,
  SendNotStartedError,
} from "./channel";

// The Chatwoot side of a proactive message: the contact by phone, the conversation Chatwoot would put
// the customer's next message in, the inbox's templates, and the send as the agent's own bot.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// One WhatsApp number in one spelling: WhatsApp writes some Brazilian and Argentine mobiles without the
// 9 that others write, and some Mexican ones with a 1 after the country code.
function numberKey(digits: string): string {
  return digits
    .replace(/^(55\d{2})9(\d{8})$/, "$1$2")
    .replace(/^549(\d{10})$/, "54$1")
    .replace(/^521(\d{10})$/, "52$1");
}

// Whether a conversation is proven to be of another number than `phone`: a contact that two were merged
// into, or whose number was changed, keeps the conversations of the other one. A source id that is no
// number proves nothing.
export function ofAnotherNumber(
  sourceId: string | null | undefined,
  phone: string,
): boolean {
  const digits = /^(?:whatsapp:)?\+?(\d{8,15})$/.exec(sourceId ?? "")?.[1];
  return (
    digits !== undefined && numberKey(digits) !== numberKey(phone.slice(1))
  );
}

// The rule the fork applies to an incoming message on the inbox (`conversation_by_inbox_config` in
// `incoming_message_base_service.rb`): the contact's last conversation when the inbox locks to a single
// one, whatever its status, otherwise the last one that is not resolved. Null means a new one.
// "Last" is the highest id, the order the fork's `.last` reads.
export function chooseConversation(
  conversations: readonly Pick<ChatwootConversationRef, "id" | "status">[],
  lockToSingle: boolean,
): number | null {
  const candidates = lockToSingle
    ? conversations
    : conversations.filter((c) => c.status !== "resolved");
  let best: number | null = null;
  for (const c of candidates) if (best === null || c.id > best) best = c.id;
  return best;
}

// A tap on a button, as the fork records it on the incoming message (`content_attributes.button_reply`
// beside `in_reply_to`), or null for a typed message, a quote with no tap, or a message that names no
// quoted one.
export function chatwootTapOf(
  message: Pick<
    NormalizedChatwootMessage,
    "id" | "messageType" | "private" | "inReplyTo" | "buttonReply"
  > | null,
): ProactiveTapSignal | null {
  if (message?.messageType !== "incoming" || message.private) return null;
  const button = message.buttonReply;
  if (!button || message.id === null || message.inReplyTo == null) return null;
  return {
    messageId: message.id,
    inReplyTo: message.inReplyTo,
    buttonId: button.id,
    title: button.title,
  };
}

export interface ChatwootChannelDeps extends LoadChatwootClientDeps {
  base?: PrismaClient;
}

export function chatwootProactiveChannel(p: {
  tenantId: bigint;
  agentId: bigint;
  deps?: ChatwootChannelDeps;
}): ProactiveChannel {
  const base = p.deps?.base ?? basePrisma;
  const clientDeps: LoadChatwootClientDeps = {
    base,
    ...(p.deps?.makeClient ? { makeClient: p.deps.makeClient } : {}),
  };
  const admin = (instanceId: bigint) =>
    loadChatwootClient(p.tenantId, instanceId, clientDeps);

  // What the mirror holds of a conversation, and the pairing it learned for this contact on the inbox.
  const mirrorOf = async (inbox: ProactiveInbox, displayId: number) =>
    runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.conversation.findUnique({
        where: {
          tenantId_chatwootInstanceId_chatwootConversationId: {
            tenantId: p.tenantId,
            chatwootInstanceId: inbox.chatwootInstanceId,
            chatwootConversationId: displayId,
          },
        },
        select: { id: true, contactInboxId: true, testActivatedAt: true },
      }),
    );

  // A bare row for a conversation the mirror has not seen yet, so the limit counts the send on it and
  // the webhook that follows fills it in (the swept-row path of ../chatwoot/mirror.ts).
  const ensureMirror = async (
    inbox: ProactiveInbox,
    displayId: number,
    contactInboxId: number | null,
    status: string,
  ) => {
    await runScopedOn(base, sysCtx(p.tenantId), (db) =>
      db.conversation.createMany({
        data: [
          {
            tenantId: p.tenantId,
            chatwootInstanceId: inbox.chatwootInstanceId,
            chatwootConversationId: displayId,
            inboxId: inbox.id,
            contactInboxId,
            status,
            threadId: `${p.tenantId}:${inbox.chatwootInstanceId}:${displayId}`,
            sweepOnly: true,
          },
        ],
        skipDuplicates: true,
      }),
    );
    return mirrorOf(inbox, displayId);
  };

  const located = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    p2: {
      contactId: number;
      phone: string;
      displayId: number;
      contactInboxId: number | null;
      status: string;
      opened: boolean;
    },
  ): Promise<LocatedConversation> => {
    let mirror = await mirrorOf(inbox, p2.displayId);
    let contactInboxId = mirror?.contactInboxId ?? p2.contactInboxId;
    if (contactInboxId === null) {
      contactInboxId = await client.ensureContactInbox({
        contactId: p2.contactId,
        inboxId: inbox.chatwootInboxId,
        sourceId: p2.phone.replace(/^\+/, ""),
      });
    }
    if (!mirror)
      mirror = await ensureMirror(
        inbox,
        p2.displayId,
        contactInboxId,
        p2.status,
      );
    return {
      chatwootInstanceId: inbox.chatwootInstanceId,
      chatwootConversationId: p2.displayId,
      conversationDbId: mirror?.id ?? null,
      contactInboxId: mirror?.contactInboxId ?? contactInboxId,
      testActivatedAt: mirror?.testActivatedAt ?? null,
      opened: p2.opened,
    };
  };

  return {
    supportsTemplates: inboxSupportsTemplates,

    async locateConversation({ inbox, phone, open }) {
      const client = await admin(inbox.chatwootInstanceId);
      let contactId = await client.findContactIdByPhone(phone);
      let createdPairing: number | null = null;
      if (contactId === null) {
        if (!open) return null;
        const created = await client.createContactInInbox({
          inboxId: inbox.chatwootInboxId,
          phone,
        });
        contactId = created.contactId;
        createdPairing = created.contactInboxId;
      }
      const ofInbox = (await client.listContactConversations(contactId)).filter(
        (c) =>
          c.inboxId === inbox.chatwootInboxId &&
          !ofAnotherNumber(c.sourceId, phone),
      );
      const lock = await client.inboxLocksToSingleConversation(
        inbox.chatwootInboxId,
      );
      const pick = chooseConversation(ofInbox, lock);
      if (pick !== null) {
        if (!open) {
          // Opens nothing. A conversation the mirror knows is usable as found, its pairing
          // asked of Chatwoot when the mirror has none (the contact and the conversation exist).
          const mirror = await mirrorOf(inbox, pick);
          const contactInboxId =
            mirror === null
              ? null
              : (mirror.contactInboxId ??
                (await client.ensureContactInbox({
                  contactId,
                  inboxId: inbox.chatwootInboxId,
                  sourceId: phone.replace(/^\+/, ""),
                })));
          return {
            chatwootInstanceId: inbox.chatwootInstanceId,
            chatwootConversationId: pick,
            conversationDbId: mirror?.id ?? null,
            contactInboxId,
            testActivatedAt: mirror?.testActivatedAt ?? null,
            opened: false,
          };
        }
        return located(client, inbox, {
          contactId,
          phone,
          displayId: pick,
          contactInboxId: createdPairing,
          status: ofInbox.find((c) => c.id === pick)?.status ?? "open",
          opened: false,
        });
      }
      if (!open) return null;
      const created = await client.createConversation({
        inboxId: inbox.chatwootInboxId,
        contactId,
        status: "pending",
        customAttributes: {},
      });
      // An inbox that locks to a single conversation answers the contact's latest one instead.
      if (ofAnotherNumber(created.sourceId, phone)) return null;
      return located(client, inbox, {
        contactId,
        phone,
        displayId: created.id,
        contactInboxId: createdPairing,
        status: created.status ?? "pending",
        opened: true,
      });
    },

    async templates(inbox) {
      const client = await admin(inbox.chatwootInstanceId);
      return client.listTemplateDefinitions(inbox.chatwootInboxId);
    },

    async sendTemplate(conversation, payload, sendId) {
      const client = await botClient(
        base,
        p.tenantId,
        p.agentId,
        conversation.chatwootInstanceId,
        clientDeps,
      ).catch((err: unknown) => {
        throw new SendNotStartedError(err);
      });
      const res = await client.sendTemplate(
        conversation.chatwootConversationId,
        { ...payload, sendId },
      );
      const id = Number((res as { id?: unknown } | null)?.id);
      return { messageId: Number.isInteger(id) && id > 0 ? id : null };
    },

    async findSent(conversation, sendId) {
      const client = await admin(conversation.chatwootInstanceId);
      const v = await findLandedMessage(
        client,
        conversation.chatwootConversationId,
        sendId,
        null,
      );
      return v.known ? { known: true, id: v.id } : { known: false };
    },
  };
}

// A client acting as the agent's own bot on the account, so what it writes is the agent's and never
// read as a person taking the conversation.
async function botClient(
  base: PrismaClient,
  tenantId: bigint,
  agentId: bigint,
  instanceId: bigint,
  clientDeps: LoadChatwootClientDeps,
): Promise<ChatwootClient> {
  const bot = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootAgentBot.findFirst({
      where: { chatwootInstanceId: instanceId, agentId },
      select: { accessToken: true },
    }),
  );
  if (!bot)
    throw new Error("the agent has no bot on this Chatwoot account to send as");
  return loadChatwootClient(tenantId, instanceId, {
    ...clientDeps,
    botToken: decryptJson<string>(bot.accessToken),
  });
}

// A fixed action's writes in the conversation, as the agent's bot.
export function chatwootConversationActions(p: {
  tenantId: bigint;
  agentId: bigint;
  deps?: ChatwootChannelDeps;
}): ProactiveConversationActions {
  const base = p.deps?.base ?? basePrisma;
  const clientDeps: LoadChatwootClientDeps = {
    base,
    ...(p.deps?.makeClient ? { makeClient: p.deps.makeClient } : {}),
  };
  const client = (instanceId: bigint) =>
    botClient(base, p.tenantId, p.agentId, instanceId, clientDeps);
  return {
    async reply(conversation, text, sendId) {
      const c = await client(conversation.chatwootInstanceId);
      const res = await c.sendMessage(
        conversation.chatwootConversationId,
        text,
        { sendId },
      );
      const id = Number((res as { id?: unknown } | null)?.id);
      return { messageId: Number.isInteger(id) && id > 0 ? id : null };
    },
    async handOff(conversation, teamId) {
      const c = await client(conversation.chatwootInstanceId);
      await c.assignTeam(conversation.chatwootConversationId, teamId);
      // NOTE: open is what stops the bot (the attribution gate), as on every hand-over of ours.
      await c.toggleStatus(conversation.chatwootConversationId, "open");
    },
    async addLabels(conversation, labels) {
      const c = await client(conversation.chatwootInstanceId);
      // The whole read, merge and write in the conversation's label queue: Chatwoot replaces the set
      // on every write, so a writer outside it erases what another one added meanwhile.
      await withConversationLabels(
        p.tenantId,
        conversation.chatwootConversationId,
        async () => {
          const current = await c.getConversationLabels(
            conversation.chatwootConversationId,
          );
          const next = [...new Set([...current, ...labels])];
          if (next.length === current.length) return;
          await c.setConversationLabels(
            conversation.chatwootConversationId,
            next,
          );
        },
      );
    },
    async heldByPerson(conversation) {
      const c = await client(conversation.chatwootInstanceId);
      const live = parseLiveConversation(
        await c.getConversation(conversation.chatwootConversationId),
      );
      // An answer without `meta` says nothing of who holds it, which is no read at all.
      if (live === null || !live.assigneeStated)
        throw new Error("the conversation could not be read from Chatwoot");
      return live.assigneeType === "User";
    },
    async resolve(conversation) {
      const c = await client(conversation.chatwootInstanceId);
      await c.toggleStatus(conversation.chatwootConversationId, "resolved");
    },
  };
}
