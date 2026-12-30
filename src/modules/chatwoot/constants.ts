// The HTTP header fazer.ai agents uses to authenticate to a Chatwoot instance. Chatwoot documents
// `api_access_token`, but reverse proxies drop request headers whose names contain underscores
// (nginx `underscores_in_headers off`, and the Caddy bundled with Chatwoot), so that spelling 401s
// through a proxied public URL. Rack reads `-` and `_` as the same `HTTP_API_ACCESS_TOKEN`, so the
// hyphen is read identically by Chatwoot and survives every proxy. Every Chatwoot call sends it: the
// client (client.ts) and the `chatwoot_api_token` vault injection (secret-types.ts).
export const CHATWOOT_AUTH_HEADER = "api-access-token";

// The name a send gives itself, so a delivery can be proved without comparing text. A
// `POST /messages` that hits its deadline may or may not have landed. Content is no identity (a
// conversation can hold the same words twice, and a content search needs a boundary read that an
// overloaded Chatwoot drops first), so the read-back asks for this name. The fork persists
// `content_attributes` from the create verbatim (`Messages::MessageBuilder#message_params`) and
// returns it on `GET /conversations/:id/messages`. Namespaced because the bag is shared with
// Chatwoot's own keys (`in_reply_to`, `is_reaction`) and with the operator's own automations.
export const CHATWOOT_SEND_ID_KEY = "fazer_ai_send_id";

// The name a create carries when its caller did not give one. Every message the engine creates on
// the bot token carries SOME name, so a message from the managed bot without one is a message the
// engine did not send (`foreignBotMessageOf`).
export function engineSendId(): string {
  return `engine:${crypto.randomUUID()}`;
}

// The send ids of one reply's messages (its balloons, a voice note and the text that follows it)
// share a key, so a later reader can tell the rest of the same reply from a newer one: a refused
// balloon is not superseded by the balloon sent right after it.
const REPLY_SEND_ID_PREFIX = "reply:";
export function replySendId(replyKey: string): string {
  return `${REPLY_SEND_ID_PREFIX}${replyKey}:${crypto.randomUUID()}`;
}
const REPLY_KEY = /^reply:([^:]+):/;
export function replyKeyOf(sendId: string | null | undefined): string | null {
  return (sendId && REPLY_KEY.exec(sendId)?.[1]) || null;
}

// A new key for a reply. One sent in a conversation that was handed over starts with the claim it was
// taken under, so whoever finds that claim standing can ask the page whether the reply was sent
// (src/modules/debounce/owed.ts).
export function newReplyKey(claim: string | null): string {
  const key = crypto.randomUUID();
  return claim === null ? key : `${claim}.${key}`;
}
export function claimOfReply(sendId: string | null | undefined): string | null {
  const [claim, rest] = (replyKeyOf(sendId) ?? "").split(".");
  return (rest && claim) || null;
}

// Set on everything the platform sends on the ADMIN token (a cross-inbox case opening and its
// notes). Chatwoot files those under the token's owner, a user, so without it the AI agent's own
// words read as a person's to whoever reads the conversation back. The owner typing by hand in
// Chatwoot sends without it, which is why the user id cannot stand in for the mark.
export const CHATWOOT_PLATFORM_SENT_KEY = "fazer_ai_platform_sent";

// The whole reply a voice note was cut from, set when the cut took something out. The attachment's
// `transcribed_text` is the words actually said, so a URL or an address leaves a hole in it; when
// the channel refuses the audio, the text sent in its place is read from here. It comes back on the
// failure webhook because Chatwoot merges `external_error` into this bag. A website inbox showing
// the bag to the contact shows only the reply they were already being sent.
export const CHATWOOT_REPLY_TEXT_KEY = "fazer_ai_reply_text";

// Set on a voice note whose words are the operator's (a guardrail's template or hand-over message),
// so the text sent in its place keeps Chatwoot's Liquid instead of being escaped as a model's.
export const CHATWOOT_REPLY_BY_OPERATOR_KEY = "fazer_ai_reply_by_operator";

// The name `/reset` puts on its own acknowledgement, so a reader can tell where the command's
// cleanup ended: every row the cleanup writes carries an id above `reset_at_message_id`, and the ack
// is posted only after every cleanup step has run, so its id closes that stretch. Carries the
// command's message id so a reader holding one boundary matches that reset's ack and no other. The
// labels the cleanup removed live in `conversations.reset_cleared_labels`, not in this bag: a public
// message's `content_attributes` reaches the contact on a website inbox (the widget's messages
// jbuilder renders it verbatim), and internal label names are not the customer's.
export function resetAckSendId(commandMessageId: number): string {
  return `reset-ack:${commandMessageId}`;
}

// Set on the private notes and activity rows the engine writes to tell the team what a turn did, with
// the kind as its value (`ACTIVITY_NOTE_KINDS`). A note is read back into a model's context by the
// monitoring agent (`notesFromRows`), and these must not be: they describe the agent to the team, not
// the conversation to the agent. A string and nothing else, for the reason `CHATWOOT_SEND_ID_KEY` is.
export const CHATWOOT_ACTIVITY_NOTE_KEY = "fazer_ai_activity";
export const ACTIVITY_NOTE_KINDS = ["tools", "errors"] as const;
// On a turn-errors message, what failed, so the next turn that fails the same way can tell it already
// said so (`src/modules/conversation-notes/turn-errors.ts`). Tool names and our own reason words only.
export const CHATWOOT_ERRORS_KEY_KEY = "fazer_ai_errors_key";
export type ActivityNoteKind = (typeof ACTIVITY_NOTE_KINDS)[number];

// The ceiling for a REPLY on WhatsApp. NINETY MINUTES is policy: a WhatsApp customer writes for an
// answer now, and one that arrives hours later lands after they gave up or a person answered them.
export const WHATSAPP_RECOVERY_AGE_MS = 90 * 60 * 1000;

// The scheduler key of one lost delivery's recovery.
export function deliveryRecoveryDedupeKey(deliveryRowId: bigint): string {
  return `delivery-recovery:${deliveryRowId}`;
}

// The delivery id of a row the check against Chatwoot wrote (./reconcile-sweep.ts) for a message no
// webhook ever brought.
export const RECONCILED_DELIVERY = "reconcile:";
export function isReconciledDelivery(deliveryId: string): boolean {
  return deliveryId.startsWith(RECONCILED_DELIVERY);
}
