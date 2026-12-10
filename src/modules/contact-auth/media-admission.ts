import type { PrismaClient } from "@/../generated/prisma/client";
import { chatwootThreadId } from "@/graph/checkpointer";
import { lateNoteFact } from "@/modules/chatwoot/late-note-fact";
import {
  mediaRefusedThrough,
  recordedMediaRefusedThrough,
  recordMediaRefusal,
  refusedCovers,
} from "@/modules/contact-auth/media-refusal";
import { emitFlowEvent } from "@/modules/flowlog/service";
import { authorizeContact, contactAuthFlowEvent } from "./service";
import type { ContactAuthConfig } from "./settings";
import {
  mediaAdmissionKey,
  mediaAlreadyAdmitted,
  rememberMediaAdmission,
} from "./state";

// THE ONE ADMISSION OF A CUSTOMER'S MEDIA (docs/contact-auth.md, "Media waits for the gate"). Every
// reader that sends a customer's voice note, image or document to a provider asks it first, for that
// message and that agent: the live and recovered pass of a delivery, the debounce flush's fills and
// the operator's re-engage. A yes is this agent's cached yes for the message or the gate's allow, and
// the mark is read again after the allow. An explicit no raises the conversation's refusal mark. An
// endpoint that failed to answer writes nothing and reads nothing, unless the caller has no later
// attempt (`errorRefuses`).

export interface CustomerMediaAsk {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
  conversationDbId: bigint | null;
  contactDbId: bigint | null;
  messageId: number | null | undefined;
  messageText: string | null;
  // The agent whose gate decides: the inbox's responder.
  agentId: bigint;
  inboxDbId: bigint | null;
  chatwootInboxId: number | null;
  channelType: string | null;
  cfg: ContactAuthConfig;
  base: PrismaClient;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  // The conversation's mark as the caller already read it, to spare a read.
  storedMark?: bigint | null;
  // A message's creation is a new question, and the cached yes does not answer it.
  newQuestion?: boolean;
  // A late voice note's refusal decides only once written (`lateNoteFact`).
  lateNote?: boolean;
  // A live delivery has nothing after it: an endpoint that failed to answer refuses there.
  errorRefuses?: boolean;
  // Replaces the gate's own question: a watcher asks its whole permit, which leaves its own line.
  permit?: () => Promise<boolean>;
}

// A turn's gate that refused a whole burst or tail raises the mark through its newest message, as
// a live delivery's refusal does for its own: an explicit no (any outcome but an allow or an
// endpoint that did not answer), and only where this agent reads the conversation's media. Not the
// endpoint's denial when it is sent each message's text: the turn's ask carries none, so that
// denial may be about the missing text, and each message's own admission asks with its text. A
// contact with no identity to ask about is refused before any text is read, and the agent's rule
// reads no text, so both are about the contact.
export async function recordGateRefusal(p: {
  tenantId: bigint;
  conversationDbId: bigint | null;
  throughMessageId: number | null;
  outcome: string;
  // Which stage refused: an unknown one counts as the endpoint.
  stage: "rule" | "endpoint" | undefined;
  includeMessageText: boolean;
  readsMedia: () => Promise<boolean>;
  base: PrismaClient;
}): Promise<void> {
  if (p.outcome === "allowed" || p.outcome === "error") return;
  if (p.includeMessageText && p.stage !== "rule" && p.outcome === "denied")
    return;
  if (p.conversationDbId === null || p.throughMessageId === null) return;
  if (!(await p.readsMedia())) return;
  await recordMediaRefusal(
    p.tenantId,
    p.conversationDbId,
    p.throughMessageId,
    p.base,
  );
}

// Whether the conversation's refusal mark lets this message through: true, false when it covers it,
// and null for a late note covered only by a refusal this process could not write.
export async function customerMediaMarkLets(
  ask: Pick<
    CustomerMediaAsk,
    "tenantId" | "conversationDbId" | "messageId" | "base" | "lateNote"
  >,
  stored?: bigint | null,
): Promise<boolean | null> {
  if (ask.conversationDbId === null) return true;
  const mark = await mediaRefusedThrough(
    ask.tenantId,
    ask.conversationDbId,
    ask.base,
    stored,
  );
  if (!refusedCovers(mark, ask.messageId)) return true;
  if (!ask.lateNote) return false;
  const recorded = await recordedMediaRefusedThrough(
    ask.tenantId,
    ask.conversationDbId,
    ask.base,
    stored,
  );
  return lateNoteFact.refusal(ask.messageId, recorded) === "refused"
    ? false
    : null;
}

// True reads the message's media, false keeps it unread for good, null leaves it undecided with
// nothing written. Throws only what the mark's read throws: the caller's catch keeps the media unread.
export async function admitCustomerMedia(
  ask: CustomerMediaAsk,
): Promise<boolean | null> {
  const before = await customerMediaMarkLets(ask, ask.storedMark);
  if (before !== true) return before;
  if (!ask.cfg.enabled) return true;
  const key =
    ask.messageId != null
      ? mediaAdmissionKey(
          ask.tenantId,
          ask.instanceId,
          ask.messageId,
          ask.agentId,
        )
      : null;
  if (!ask.newQuestion && key !== null && mediaAlreadyAdmitted(key))
    return true;
  const refuse = async (): Promise<false | null> =>
    (await recordMediaRefusal(
      ask.tenantId,
      ask.conversationDbId,
      ask.messageId,
      ask.base,
      ask.sleep,
    )) || !ask.lateNote
      ? false
      : null;
  if (ask.permit) {
    if (!(await ask.permit())) return refuse();
  } else {
    const verdict = await authorizeContact({
      tenantId: ask.tenantId,
      agentId: ask.agentId,
      contactDbId: ask.contactDbId,
      conversationDbId: ask.conversationDbId,
      conversationId: ask.chatwootConversationId,
      inboxId: ask.chatwootInboxId,
      channelType: ask.channelType,
      messageText: ask.messageText,
      requestKey: ask.cfg.includeMessageText
        ? `msg:${ask.messageId ?? "none"}`
        : "inbox",
      // A reader asks at one place, so it asks the whole gate.
      stage: "both",
      cfg: ask.cfg,
      base: ask.base,
      fetchImpl: ask.fetchImpl,
    }).catch(() => null);
    if (verdict === null) return null;
    emitFlowEvent(
      {
        tenantId: ask.tenantId,
        turnId: crypto.randomUUID(),
        source: "inbox",
        conversationId: ask.conversationDbId,
        agentId: ask.agentId,
        inboxId: ask.inboxDbId,
        threadId: chatwootThreadId(
          ask.tenantId,
          ask.instanceId,
          ask.chatwootConversationId,
        ),
        base: ask.base,
      },
      contactAuthFlowEvent(verdict),
    );
    if (verdict.outcome === "error" && !ask.errorRefuses) return null;
    if (verdict.outcome !== "allowed") return refuse();
  }
  // Read again after the round trip: a newer message may have been refused meanwhile.
  const after = await customerMediaMarkLets(ask);
  if (after !== true) return after;
  if (key !== null) rememberMediaAdmission(key);
  return true;
}
