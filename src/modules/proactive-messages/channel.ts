import {
  channelHasServiceWindow,
  type TemplateDefinition,
  type TemplatePayload,
} from "@/modules/service-window/service";

// The three things a proactive message needs from the channel it goes out on, so the core (the
// definitions, the dispatch row, the gates, the send record) never names Chatwoot. The Chatwoot
// adapter is ./chatwoot-channel.ts.

// The inbox as our mirror knows it.
export interface ProactiveInbox {
  id: bigint;
  chatwootInstanceId: bigint;
  chatwootInboxId: number;
  channelType: string | null;
  provider: string | null;
}

// Where a dispatch lands: the conversation the customer's reply will reach, and the identities the
// agent's memory and the limit count are keyed by. `contactInboxId` is null when the channel did not
// say which pairing the conversation belongs to; the send record then waits for the mirror to learn it.
export interface LocatedConversation {
  chatwootInstanceId: bigint;
  chatwootConversationId: number;
  conversationDbId: bigint | null;
  contactInboxId: number | null;
  // Activation of a test agent in this conversation (/teste), as the mirror holds it.
  testActivatedAt: Date | null;
  opened: boolean;
  // Whether the channel takes a text here now, as it answered on the look: false with its reply window
  // closed, null when it did not say.
  canReply: boolean | null;
}

// A send that failed before any request went out: nothing can reach the customer from it.
export class SendNotStartedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SendNotStartedError";
  }
}

export interface ProactiveChannel {
  // Whether this inbox can send an approved template. Asked with no network.
  supportsTemplates(inbox: ProactiveInbox): boolean;
  // Who a text on this inbox reaches (`inboxTextReach`), with the reply window an inbox may have set on
  // it read from the channel. Throws when that cannot be read.
  textReach(inbox: ProactiveInbox): Promise<TextReach | null>;
  // The conversation a message to `phone` on this inbox goes to, by the rule the channel applies to
  // the customer's next incoming message there, so a reply lands in it. With `open: false` nothing
  // is created and null means there is no such conversation (or no such contact) yet. Otherwise null
  // means the channel would put the message in a conversation of another number. `reach` is who the message
  // reaches: where only an existing conversation is reached, a resolved one is used when there is no other.
  // `forSend`, with `open: false`, asks of the conversation found everything a send needs, its pairing
  // included.
  locateConversation(p: {
    inbox: ProactiveInbox;
    phone: string;
    open: boolean;
    reach: TextReach;
    forSend?: boolean;
  }): Promise<LocatedConversation | null>;
  // The inbox's approved templates. Throws when the channel cannot be read.
  templates(inbox: ProactiveInbox): Promise<TemplateDefinition[]>;
  // Sends the template under the dispatch's send id, which the channel keeps on the message and
  // returns with every report about it, and answers the id the channel gave the message (null when it
  // named none). Throws `SendNotStartedError` when it could not even make the request.
  sendTemplate(
    conversation: LocatedConversation,
    payload: TemplatePayload,
    sendId: string,
  ): Promise<{ messageId: number | null }>;
  // Sends the text as written, under the same rules as `sendTemplate`.
  sendText(
    conversation: LocatedConversation,
    text: string,
    sendId: string,
  ): Promise<{ messageId: number | null }>;
  // Whether the conversation takes a text right now, null when the channel does not say. Throws when it
  // cannot be read.
  canReply(conversation: LocatedConversation): Promise<boolean | null>;
  // Whether a send whose answer was lost landed: read back by its send id. `known: false` when the
  // conversation could not be read far enough to tell.
  findSent(
    conversation: Pick<
      LocatedConversation,
      "chatwootInstanceId" | "chatwootConversationId"
    >,
    sendId: string,
  ): Promise<{ known: true; id: number | null } | { known: false }>;
}

// A customer's tap on a button of a message the channel delivered, read off the channel's own format
// (`chatwootTapOf`): which incoming message carries it, which message it answers, and the payload the
// button answered with.
export interface ProactiveTapSignal {
  messageId: number;
  inReplyTo: number;
  buttonId: string;
  title: string;
}

// The conversation a tap arrived on, as the channel names it.
export interface TapConversation {
  chatwootInstanceId: bigint;
  chatwootConversationId: number;
}

// What a fixed action does in the conversation after its tool ran, as the agent's own bot, so the
// person who may hold the conversation sees it like any outgoing message.
export interface ProactiveConversationActions {
  // Answers the id the channel gave the message (null when it named none).
  reply(
    conversation: TapConversation,
    text: string,
    sendId: string,
  ): Promise<{ messageId: number | null }>;
  // Whether a text sent under this id is in the conversation, looking no further back than the message
  // it answers. Null when the conversation could not be read.
  findReply(
    conversation: TapConversation,
    sendId: string,
    afterMessageId: number,
  ): Promise<boolean | null>;
  // Hands the conversation to a team of people: the bot stops answering it.
  handOff(conversation: TapConversation, teamId: number): Promise<void>;
  // Adds labels, keeping the ones the conversation has.
  addLabels(conversation: TapConversation, labels: string[]): Promise<void>;
  resolve(conversation: TapConversation): Promise<void>;
  // Whether a person holds the conversation right now, as the channel answers live. Throws when it
  // cannot be read.
  heldByPerson(conversation: TapConversation): Promise<boolean>;
}

type InboxKind = Pick<ProactiveInbox, "channelType" | "provider">;

// What a proactive message carries on an inbox: an approved template where the channel asks for one to
// write first, a text everywhere else.
export type ProactiveContentKind = "template" | "text";

// Who a text reaches. `anyone`: any phone, opening the conversation when there is none.
// `existing_conversation`: only a customer who already has a conversation on the inbox, resolved or not, and where the channel
// has a reply window, only inside it.
export type TextReach = "anyone" | "existing_conversation";

// The only provider with approved templates and buttons today: WhatsApp's official API.
export function inboxSupportsTemplates(inbox: InboxKind): boolean {
  return (
    inbox.channelType === "Channel::Whatsapp" &&
    inbox.provider === "whatsapp_cloud"
  );
}

// WhatsApp through a session (Baileys, Z-API and the like): no template and no reply window. A provider
// the mirror has not learned yet is not taken for one, since it may be the official API.
function isSessionWhatsApp(inbox: InboxKind): boolean {
  return (
    inbox.channelType === "Channel::Whatsapp" &&
    inbox.provider !== null &&
    !channelHasServiceWindow(inbox)
  );
}

// Whether writing first to people who never wrote to the number can get it banned.
export function inboxRisksBan(inbox: InboxKind): boolean {
  return isSessionWhatsApp(inbox);
}

// Who a text on this inbox reaches, by its channel alone, or null for an inbox that sends no text. An API
// inbox and a Twilio one may still have a reply window, which only the channel says (`textReach`).
export function inboxTextReach(inbox: InboxKind): TextReach | null {
  switch (inbox.channelType) {
    case "Channel::Whatsapp":
      return isSessionWhatsApp(inbox) ? "anyone" : null;
    case "Channel::Api":
    case "Channel::Sms":
    case "Channel::TwilioSms":
      return "anyone";
    case "Channel::Email":
    case "Channel::WebWidget":
    case "Channel::FacebookPage":
    case "Channel::Instagram":
    case "Channel::Tiktok":
    case "Channel::Telegram":
    case "Channel::Line":
      return "existing_conversation";
    default:
      return null;
  }
}

// What the inbox sends, or null for one that sends no proactive message.
export function inboxContentKind(
  inbox: InboxKind,
): ProactiveContentKind | null {
  if (inboxSupportsTemplates(inbox)) return "template";
  return inboxTextReach(inbox) === null ? null : "text";
}
