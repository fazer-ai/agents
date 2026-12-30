import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  ChatwootApiError,
  type ChatwootClient,
  type ChatwootConversationRef,
} from "@/modules/chatwoot/client";
import {
  type LoadChatwootClientDeps,
  loadChatwootClient,
} from "@/modules/chatwoot/instance";
import { withConversationLabels } from "@/modules/chatwoot/labels";
import { literalForChatwoot } from "@/modules/chatwoot/liquid";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";
import type { NormalizedChatwootMessage } from "@/modules/chatwoot/types";
import { findLandedMessage } from "@/modules/split/service";
import {
  inboxSupportsTemplates,
  inboxTextReach,
  type LocatedConversation,
  type ProactiveChannel,
  type ProactiveConversationActions,
  type ProactiveInbox,
  type ProactiveTapSignal,
  SendNotStartedError,
  type TextReach,
} from "./channel";
import { type CustomerHolds, customerHolds } from "./customer-hold";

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

// The spellings the same person's number may have on the contact, the one asked for first: a Brazilian
// mobile with and without its 9, an Argentine one likewise, a Mexican one with and without the 1. A
// Brazilian number that is a landline without the 9 is another line, so it is not one of them.
export function phoneSpellings(phone: string): string[] {
  const pairs: Array<[RegExp, (...m: string[]) => string]> = [
    [/^\+(55\d{2})9([6-9]\d{7})$/, (_m, a, b) => `+${a}${b}`],
    [/^\+(55\d{2})([6-9]\d{7})$/, (_m, a, b) => `+${a}9${b}`],
    [/^\+549(\d{10})$/, (_m, a) => `+54${a}`],
    [/^\+54([1-8]\d{9})$/, (_m, a) => `+549${a}`],
    [/^\+521(\d{10})$/, (_m, a) => `+52${a}`],
    [/^\+52([2-9]\d{9})$/, (_m, a) => `+521${a}`],
  ];
  const other = pairs.find(([re]) => re.test(phone));
  return other ? [phone, phone.replace(other[0], other[1])] : [phone];
}

// Whether a source id on this channel is the customer's address. On any other it is the channel's own
// id of the person or a random one, and digits in it are no phone. A session WhatsApp writes to the
// contact's phone and keys the pairing by WhatsApp's LID, which is digits too.
function addressedByPhone(inbox: ProactiveInbox): boolean {
  return (
    inboxSupportsTemplates(inbox) ||
    inbox.channelType === "Channel::Sms" ||
    inbox.channelType === "Channel::TwilioSms"
  );
}

// Whether a conversation is proven to be of another number than `phone`: a contact that two were merged
// into, or whose number was changed, keeps the conversations of the other one. A source id that is no
// number proves nothing.
export function ofAnotherNumber(
  sourceId: string | null | undefined,
  phone: string,
): boolean {
  const key = numberKeyOf(sourceId);
  return key !== null && key !== numberKey(phone.slice(1));
}

const openedFor = (attributes: Record<string, unknown> | null | undefined) => {
  const to = attributes?.[PROACTIVE_TO_ATTRIBUTE];
  return typeof to === "string" ? to : null;
};

// The number a source id is, or null when it is none.
function numberKeyOf(sourceId: string | null | undefined): string | null {
  const digits = /^(?:whatsapp:)?\+?(\d{8,15})$/.exec(sourceId ?? "")?.[1];
  return digits === undefined ? null : numberKey(digits);
}

// The contact's conversations on an inbox, and those of them a message to `phone` may go to. A conversation
// that names no number (one with no message, or of a WhatsApp user id) may be of any identity the contact
// has there, so it is used only when the contact has no other: a merge can bring another person's.
async function conversationsForNumber(
  client: ChatwootClient,
  contactId: number,
  inbox: ProactiveInbox,
  phone: string,
): Promise<{
  inInbox: ChatwootConversationRef[];
  ofNumber: ChatwootConversationRef[];
}> {
  const { chatwootInboxId } = inbox;
  const inInbox = (await client.listContactConversations(contactId)).filter(
    (c) => c.inboxId === chatwootInboxId,
  );
  // The message goes to the contact there, whose number is the one looked up.
  if (!addressedByPhone(inbox)) return { inInbox, ofNumber: inInbox };
  const possible = inInbox.filter((c) => !ofAnotherNumber(c.sourceId, phone));
  const proven = possible.filter((c) => numberKeyOf(c.sourceId) !== null);
  if (proven.length === possible.length) return { inInbox, ofNumber: proven };
  const ids = await client.listContactSourceIds(contactId, chatwootInboxId);
  const single =
    !ids.some((id) => ofAnotherNumber(id, phone)) &&
    (ids.length <= 1 || ids.every((id) => numberKeyOf(id) !== null));
  if (single) return { inInbox, ofNumber: possible };
  // What a dispatch opened for this number and has not sent in yet, while the pairing is still there.
  const key = numberKey(phone.slice(1));
  const paired = ids.some((id) => numberKeyOf(id) === key);
  return {
    inInbox,
    ofNumber: possible.filter(
      (c) =>
        proven.includes(c) ||
        (paired &&
          !c.sourceId &&
          numberKeyOf(openedFor(c.customAttributes)) === key),
    ),
  };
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
  pairingWaitMs?: number;
  holds?: CustomerHolds;
}

// The conversation attribute a dispatch writes, with the instant, to have Chatwoot report the
// conversation (`learnPairing`).
export const PROACTIVE_AT_ATTRIBUTE = "fazer_ai_proactive_at";
// The number a dispatch opened the conversation for: until it has a message, Chatwoot does not say it.
export const PROACTIVE_TO_ATTRIBUTE = "fazer_ai_proactive_to";
// How long that report is waited for. It takes under a second on an idle Chatwoot, and waits behind
// its other jobs on a busy one.
const PAIRING_WAIT_MS = 20_000;
const PAIRING_POLL_MS = 200;
// Each look waits twice as long as the one before, up to this, so many dispatches waiting at once do
// not keep the database busy.
const PAIRING_POLL_MAX_MS = 2_000;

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

  // What the mirror holds of a conversation, and the pairing it learned for it.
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
            contactInboxId: null,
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

  // The pairing of a conversation the mirror holds without one. Chatwoot names its id only in what it
  // reports to the bot, never in an answer, and reports nothing on a conversation opened pending until
  // something on it changes. An attribute is the change nobody sees. Null when no report came in time.
  const learnPairing = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    displayId: number,
  ): Promise<number | null> => {
    await client.setConversationCustomAttributes(
      displayId,
      { [PROACTIVE_AT_ATTRIBUTE]: new Date().toISOString() },
      { asAdmin: true },
    );
    const deadline = Date.now() + (p.deps?.pairingWaitMs ?? PAIRING_WAIT_MS);
    for (let pause = PAIRING_POLL_MS; ; pause *= 2) {
      const known = (await mirrorOf(inbox, displayId))?.contactInboxId ?? null;
      if (known !== null || Date.now() >= deadline) return known;
      const wait = Math.min(pause, PAIRING_POLL_MAX_MS, deadline - Date.now());
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  };

  const located = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    at: {
      displayId: number;
      status: string;
      canReply: boolean | null;
      opened: boolean;
    },
  ): Promise<LocatedConversation> => {
    const mirror =
      (await mirrorOf(inbox, at.displayId)) ??
      (await ensureMirror(inbox, at.displayId, at.status));
    return {
      chatwootInstanceId: inbox.chatwootInstanceId,
      chatwootConversationId: at.displayId,
      conversationDbId: mirror?.id ?? null,
      contactInboxId:
        mirror?.contactInboxId ??
        (await learnPairing(client, inbox, at.displayId)),
      testActivatedAt: mirror?.testActivatedAt ?? null,
      opened: at.opened,
      canReply: at.canReply,
    };
  };

  // The spellings a phone is looked for by. A session WhatsApp, the bridge behind an API inbox and a
  // Twilio WhatsApp save the number as WhatsApp writes it. A Twilio inbox that opens conversations is an
  // SMS one, where the other spelling is another address.
  const spellingsOn = (
    inbox: ProactiveInbox,
    phone: string,
    reach: TextReach,
  ): string[] => {
    const asWhatsAppWrites =
      inbox.channelType === "Channel::Api" ||
      (inbox.channelType === "Channel::TwilioSms" &&
        reach === "existing_conversation") ||
      (inbox.channelType === "Channel::Whatsapp" &&
        !inboxSupportsTemplates(inbox));
    return asWhatsAppWrites ? phoneSpellings(phone) : [phone];
  };

  // The contacts of a phone in those spellings, the one asked for first. One person may be two of them:
  // one a system imported and one the WhatsApp side saved.
  const findContacts = async (
    client: ChatwootClient,
    spellings: readonly string[],
  ): Promise<number[]> => {
    const ids = new Set<number>();
    for (const spelling of spellings) {
      const id = await client.findContactIdByPhone(spelling);
      if (id !== null) ids.add(id);
    }
    return [...ids];
  };

  // The contacts of a phone, one created in the inbox when there is none. Chatwoot refuses the create with
  // 422 when the phone was taken since the look (the customer's own first message, another inbox's
  // dispatch, a person), and the contact that took it is the one to use. The new one is named with its
  // phone, `+` included, the placeholder Chatwoot replaces with the WhatsApp profile name on the first
  // reply: a contact with no name stays without one.
  const contactsOf = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    phone: string,
    spellings: readonly string[],
  ): Promise<[number, ...number[]]> => {
    const [known, ...others] = await findContacts(client, spellings);
    if (known !== undefined) return [known, ...others];
    try {
      return [
        await client.createContactInInbox({
          inboxId: inbox.chatwootInboxId,
          phone,
          name: phone,
        }),
      ];
    } catch (err) {
      if (!(err instanceof ChatwootApiError) || err.status !== 422) throw err;
      const [taken, ...rest] = await findContacts(client, spellings);
      if (taken === undefined) throw err;
      return [taken, ...rest];
    }
  };

  // The conversation of the inbox a message to `phone` goes to, looked for in every contact of the
  // person, or null for a new one, with the contact a new one is opened for and all it has there: the
  // one of the newest conversation in the inbox, else the first.
  const conversationOf = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    contactIds: readonly [number, ...number[]],
    phone: string,
    reach: TextReach,
  ): Promise<{
    contactId: number;
    inInbox: ChatwootConversationRef[];
    at: { displayId: number; status: string; canReply: boolean | null } | null;
  }> => {
    const all: Array<{
      contactId: number;
      inInbox: ChatwootConversationRef[];
      ofNumber: ChatwootConversationRef[];
    }> = [];
    for (const contactId of contactIds)
      all.push({
        contactId,
        ...(await conversationsForNumber(client, contactId, inbox, phone)),
      });
    const lock = await client.inboxLocksToSingleConversation(
      inbox.chatwootInboxId,
    );
    const ofNumber = all.flatMap((c) => c.ofNumber);
    // Where nothing can be opened, one that takes the text now is used over a newer or an open one that
    // does not, and a resolved one is reached too.
    const answerable = ofNumber.filter((c) => c.canReply === true);
    const pick =
      reach === "existing_conversation"
        ? (chooseConversation(answerable, lock) ??
          chooseConversation(answerable, true) ??
          chooseConversation(ofNumber, lock) ??
          chooseConversation(ofNumber, true))
        : chooseConversation(ofNumber, lock);
    const picked = ofNumber.find((c) => c.id === pick);
    const newest = Math.max(...all.flatMap((c) => c.inInbox.map((v) => v.id)));
    const { contactId, inInbox } = all.find((c) =>
      c.inInbox.some((v) => v.id === newest),
    ) ?? {
      contactId: contactIds[0],
      inInbox: [],
    };
    return {
      contactId,
      inInbox,
      at: picked
        ? {
            displayId: picked.id,
            status: picked.status ?? "open",
            canReply: picked.canReply ?? null,
          }
        : null,
    };
  };

  // The pairing a new conversation of a contact keeps where the source id is a random one: without it
  // Chatwoot draws another, and the agent's thread, which is the pairing's, starts over. The newest
  // conversation's, else any the contact has on the inbox.
  const pairingToKeep = async (
    client: ChatwootClient,
    inbox: ProactiveInbox,
    contactId: number,
    inInbox: ChatwootConversationRef[],
  ): Promise<string | null> => {
    const newest = inInbox
      .filter((c) => c.sourceId)
      .sort((a, b) => b.id - a.id)[0]?.sourceId;
    if (newest) return newest;
    const ids = await client.listContactSourceIds(
      contactId,
      inbox.chatwootInboxId,
    );
    return ids.at(-1) ?? null;
  };

  // Posts as the agent's own bot, answering the id Chatwoot gave the message.
  const sendAsBot = async (
    conversation: LocatedConversation,
    post: (client: ChatwootClient) => Promise<unknown>,
  ): Promise<{ messageId: number | null }> => {
    const client = await botClient(
      base,
      p.tenantId,
      p.agentId,
      conversation.chatwootInstanceId,
      clientDeps,
    ).catch((err: unknown) => {
      throw new SendNotStartedError(err);
    });
    const res = await post(client);
    const id = Number((res as { id?: unknown } | null)?.id);
    return { messageId: Number.isInteger(id) && id > 0 ? id : null };
  };

  return {
    supportsTemplates: inboxSupportsTemplates,

    // An API inbox may set a reply window, and a Twilio one has WhatsApp's when it carries WhatsApp.
    async textReach(inbox) {
      const reach = inboxTextReach(inbox);
      if (
        inbox.channelType !== "Channel::Api" &&
        inbox.channelType !== "Channel::TwilioSms"
      )
        return reach;
      const client = await admin(inbox.chatwootInstanceId);
      const live = (await client.getInbox(inbox.chatwootInboxId)) as {
        medium?: unknown;
        additional_attributes?: { agent_reply_time_window?: unknown } | null;
      } | null;
      const window = live?.additional_attributes?.agent_reply_time_window;
      const windowed =
        inbox.channelType === "Channel::Api"
          ? window != null && String(window).trim() !== ""
          : live?.medium === "whatsapp";
      return windowed ? "existing_conversation" : reach;
    },

    async locateConversation({ inbox, phone, open, reach, forSend }) {
      const client = await admin(inbox.chatwootInstanceId);
      const spellings = spellingsOn(inbox, phone, reach);
      const [known, ...others] = await findContacts(client, spellings);
      const found =
        known === undefined
          ? null
          : (
              await conversationOf(
                client,
                inbox,
                [known, ...others],
                phone,
                reach,
              )
            ).at;
      if (!open) {
        const at = found;
        if (at === null) return null;
        if (forSend) return located(client, inbox, { ...at, opened: false });
        // Opens nothing. The pairing is asked for only where the test was switched on, the one place a
        // send can follow.
        const mirror = await mirrorOf(inbox, at.displayId);
        const contactInboxId =
          mirror?.contactInboxId ??
          (mirror?.testActivatedAt
            ? await learnPairing(client, inbox, at.displayId)
            : null);
        return {
          chatwootInstanceId: inbox.chatwootInstanceId,
          chatwootConversationId: at.displayId,
          conversationDbId: mirror?.id ?? null,
          contactInboxId,
          testActivatedAt: mirror?.testActivatedAt ?? null,
          opened: false,
          canReply: at.canReply,
        };
      }
      if (found) return located(client, inbox, { ...found, opened: false });
      // Something is missing: one dispatch at a time per customer, from a new look to the write, so the
      // next one finds what this one opened. The wait for the pairing is outside, since by then there is
      // nothing left to open. Every spelling of a number is the same customer.
      const customer = [...spellings].sort()[0];
      const at = await (p.deps?.holds ?? customerHolds).run(
        `${inbox.chatwootInstanceId}:${inbox.chatwootInboxId}:${customer}`,
        async () => {
          const contacts = await contactsOf(client, inbox, phone, spellings);
          const {
            contactId,
            inInbox,
            at: existing,
          } = await conversationOf(client, inbox, contacts, phone, reach);
          if (existing) return { ...existing, opened: false };
          const sourceId = addressedByPhone(inbox)
            ? null
            : await pairingToKeep(client, inbox, contactId, inInbox);
          const created = await client.createConversation({
            inboxId: inbox.chatwootInboxId,
            contactId,
            ...(sourceId === null ? {} : { sourceId }),
            status: "pending",
            customAttributes: { [PROACTIVE_TO_ATTRIBUTE]: phone },
          });
          // An inbox that locks to a single conversation answers the contact's latest one instead, which
          // is one left out above.
          if (
            (addressedByPhone(inbox) &&
              ofAnotherNumber(created.sourceId, phone)) ||
            inInbox.some((c) => c.id === created.id)
          )
            return null;
          return {
            displayId: created.id,
            status: created.status ?? "pending",
            canReply: created.canReply,
            opened: true,
          };
        },
      );
      return at && located(client, inbox, at);
    },

    async templates(inbox) {
      const client = await admin(inbox.chatwootInstanceId);
      return client.listTemplateDefinitions(inbox.chatwootInboxId);
    },

    sendTemplate: (conversation, payload, sendId) =>
      sendAsBot(conversation, (client) =>
        client.sendTemplate(conversation.chatwootConversationId, {
          ...payload,
          sendId,
        }),
      ),

    sendText: (conversation, text, sendId) =>
      sendAsBot(conversation, (client) =>
        client.sendMessage(
          conversation.chatwootConversationId,
          literalForChatwoot(text),
          { sendId },
        ),
      ),

    async canReply(conversation) {
      const client = await admin(conversation.chatwootInstanceId);
      const live = (await client.getConversation(
        conversation.chatwootConversationId,
      )) as { can_reply?: unknown } | null;
      return typeof live?.can_reply === "boolean" ? live.can_reply : null;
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
    // biome-ignore lint/plugin/one-conversation-responder: the definition's agent sends as itself, and may open the conversation.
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
    async findReply(conversation, sendId, afterMessageId) {
      const c = await client(conversation.chatwootInstanceId);
      const found = await findLandedMessage(
        c,
        conversation.chatwootConversationId,
        sendId,
        afterMessageId,
      );
      return found.known ? found.id !== null : null;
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
