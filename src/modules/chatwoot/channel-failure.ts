import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import { loadAgentConfig } from "@/graph/prepare";
import { resetLandedAfter } from "@/graph/reset-episode";
import { parseDbId } from "@/lib/db-id";
import {
  runScoped,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import type { OurBots } from "@/modules/chatwoot/our-bots";
import { botsOn } from "@/modules/conversations/held";
import {
  HANDOVER_SELECT,
  responderOf,
} from "@/modules/conversations/responder";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { PROACTIVE_SEND_ID_PREFIX } from "@/modules/proactive-messages/definition";
import {
  type ClaimedJob,
  dedupeKeyStartsWith,
  enqueueJob,
} from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import { proactiveSendMode } from "@/modules/service-window/service";
import { attachSignature, signatureFor } from "@/modules/signature/service";
import { mediaAnnotationFor } from "./annotations";
import { replyKeyOf } from "./constants";
import { channelErrorCode } from "./error-code";
import { type LoadChatwootClientDeps, loadChatwootClient } from "./instance";
import { literalForChatwoot } from "./liquid";
import {
  chatwootMessageListLength,
  outboundAuthor,
  parseChatwootMessages,
} from "./messages";
import { parseLiveConversation, shouldBotHandle } from "./normalize";
import { reconcileMirrorFromLive } from "./reconcile";
import type { NormalizedChatwootEvent } from "./types";

// A reply the channel refused after Chatwoot accepted it: the failure arrives minutes later as a
// `message_updated` carrying `external_error`, and what is done depends on the code's class. `media`
// resends the same reply as text, once (the voice note carries its words, so no model runs).
// `delivery` (the recipient cannot be reached) and `account` (the sender is restricted) are the codes
// the channel documents as permanent: a resend hits the same wall, so nothing is sent.

// EVERY OTHER code, `unknown` included, resends the same reply once after a short delay, `rate_limit`
// after a longer one: a missing guess costs the customer's answer, a wrong one a refused call. A
// failure on a message that was itself a resend is not resent again. Only the route's own bot's
// messages are acted on: a human's or another bot's failure is theirs to resend. docs/tts.md, "When
// the channel refuses the voice note after Chatwoot accepted it".

const MEDIA_ERROR_CODES = new Set(["131052", "131053"]);

// WhatsApp Cloud's codes for a message the recipient cannot be sent at all, whatever is retried
// (developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes: "fix first" or "do not
// retry"). Named so the log can tell "a known wall" from "a code nobody has classified yet".
const DELIVERY_ERROR_CODES = new Set([
  "100", // a parameter the request should not carry
  "130403", // the user blocked the business
  "131008", // a required parameter is missing
  "131009", // a parameter value is invalid
  "131021", // sender and recipient are the same number
  "131026", // not a WhatsApp number, terms not accepted, or an old client
  "131047", // more than 24h since the customer last wrote
  "131049", // held back for engagement: no resend before 24h
  "131050", // the user opted out
  "131051", // an unsupported message type
]);

// The same, for the SENDER: the account, its token or its number is what the channel refuses, and
// no message goes out until a person fixes it (the cause alert of docs/logs.md is what reaches them).
const ACCOUNT_ERROR_CODES = new Set([
  "0", // the app user could not be authenticated
  "3", // a capability or permission is missing
  "10", // permission not granted or removed
  "190", // the access token expired
  "200", // no access token
  "368", // restricted for a policy violation
  "130497", // restricted from messaging this country
  "131005", // permission not granted or removed
  "131031", // the account is restricted or locked
  "131042", // a payment method error
  "131045", // the number is not registered
  "131048", // sending restricted for spam
  "133010", // the number is not registered
]);

// Throughput ceilings: the reply is resent too, after a wait long enough for the window to move.
const RATE_LIMIT_ERROR_CODES = new Set(["4", "80007", "130429", "131056"]);

export type ChannelFailureClass =
  "media" | "delivery" | "account" | "rate_limit" | "unknown";

// The delay before a resend: short for a generic refusal, which Meta answers with "try again", and
// longer for a throughput ceiling, which needs time to pass before the same send can land.
export const RESEND_DELAY_MS = 30_000;
export const RATE_LIMITED_RESEND_DELAY_MS = 180_000;

// The prefixes of the send ids a resend of ours carries, so the failure of one is known to be the
// second refusal of the same reply and is not resent a third time.
const MEDIA_FALLBACK_SEND_ID = "media-fallback:";
const RESEND_SEND_ID = "channel-resend:";

// A replacement keeps the reply key of the message it replaces, so it is still the same reply to the
// jobs of that reply's other refused messages: a resend landing first must not cancel its siblings.
function replacementSendId(
  prefix: string,
  messageId: number,
  replyKey: string | null,
): string {
  return replyKey === null
    ? `${prefix}${messageId}`
    : `reply:${replyKey}:${prefix}${messageId}`;
}

function isReplacement(sendId: string): boolean {
  return [MEDIA_FALLBACK_SEND_ID, RESEND_SEND_ID].some(
    (prefix) =>
      sendId.startsWith(prefix) ||
      (replyKeyOf(sendId) !== null && sendId.includes(`:${prefix}`)),
  );
}

const REPLACED_MESSAGE_ID = new RegExp(
  `(?:^|:)(?:${MEDIA_FALLBACK_SEND_ID}|${RESEND_SEND_ID})(\\d+)$`,
);

// The refused message a resend of ours replaces, read off the send id `replacementSendId` gave it.
// Null for every other send, so the console can link a resend to the reply it stands in for.
export function replacedMessageId(sendId: string | null): number | null {
  if (!sendId) return null;
  const id = Number(REPLACED_MESSAGE_ID.exec(sendId)?.[1]);
  return Number.isSafeInteger(id) ? id : null;
}

// What `handleChannelFailure` did about a refusal, as its `channel_error` line records it.
export type ChannelFailureAction =
  "text_fallback" | "resend" | "not_resent" | "no_text" | "none";

export interface ChannelFailure {
  messageId: number;
  conversationId: number;
  // The number of `external_error`, read from both forms WhatsApp Cloud sends: a leading number
  // ("131053: Media upload error" → "131053") or one in parentheses after a hash, the form 131000
  // ("Something went wrong") takes. Null when there is none to read.
  code: string | null;
  kind: ChannelFailureClass;
  // The reply as text, when the message carries it: the voice note's words, or a text message's own
  // content. Null for a message with a file other than a voice note, whose text alone is not the reply.
  text: string | null;
  // The text is the operator's, which keeps Chatwoot's Liquid; a model's is escaped.
  byOperator: boolean;
  // The text is the message's own content as Chatwoot rendered it, signature included, rather than
  // the words a voice note was spoken from: it goes out escaped and is not signed a second time.
  rendered: boolean;
  // The failed message was itself a resend of ours, so it is not resent again.
  wasResend: boolean;
  // A proactive message's template, which is never sent again as text, whether or not its dispatch
  // could be read.
  template: boolean;
  // The key the failed message's reply shares with its other messages, when it carries one: those are
  // the rest of the same reply, not a newer one.
  replyKey: string | null;
}

function classify(code: string | null): ChannelFailureClass {
  if (code === null) return "unknown";
  if (MEDIA_ERROR_CODES.has(code)) return "media";
  if (DELIVERY_ERROR_CODES.has(code)) return "delivery";
  if (ACCOUNT_ERROR_CODES.has(code)) return "account";
  if (RATE_LIMIT_ERROR_CODES.has(code)) return "rate_limit";
  return "unknown";
}

// Whether a refusal on this message gets a resend armed for it, once its webhook arrives: the same
// decision `handleChannelFailure` takes, for a reader that sees the refusal before the webhook does.
// `hasText` is whether the failure will carry text to resend: a voice note's (its reply, kept with it)
// or a text message's own; a file is resent as nothing (`no_text`).
export function resendExpected(
  externalError: string,
  sendId: string | null,
  hasText: boolean,
): boolean {
  const kind = classify(channelErrorCode(externalError));
  return (
    hasText &&
    kind !== "delivery" &&
    kind !== "account" &&
    !isReplacement(sendId ?? "") &&
    !sendId?.startsWith(PROACTIVE_SEND_ID_PREFIX)
  );
}

// Whether this event is a channel failure on a message THIS route's bot sent, and what it is. Null for
// everything else, which is every event but a rare few.
export function channelFailureOf(
  n: NormalizedChatwootEvent,
  routeAgentBotId: number | null,
): ChannelFailure | null {
  const m = n.message;
  if (n.event !== "message_updated" || !m) return null;
  if (m.messageType !== "outgoing" || m.private) return null;
  if (!m.externalError) return null;
  if (routeAgentBotId === null) return null;
  if (m.sender?.type !== "agent_bot" || m.sender.id !== routeAgentBotId)
    return null;
  if (m.id === null || n.conversationId === null) return null;
  const code = channelErrorCode(m.externalError);
  // The whole reply when the voice note carries it, which is when its speech had a URL or an
  // address taken out and the transcription reads with holes. The items then reach the customer
  // twice, which costs less than a sentence that stops mid-way.
  const spoken =
    m.replyText?.trim() ||
    (m.attachments
      ?.map((a) => a.transcribedText?.trim() ?? "")
      .find((t) => t.length > 0) ??
      null);
  // A text message is its own content, as Chatwoot rendered it. A message with any file is not: an
  // image or a document resent as its caption alone is a different reply.
  const content =
    !m.attachments?.length && m.content?.trim() ? m.content : null;
  const text = spoken ?? content;
  const sendId = m.sendId ?? "";
  return {
    messageId: m.id,
    conversationId: n.conversationId,
    code,
    kind: classify(code),
    text,
    byOperator: m.replyByOperator === true,
    rendered: spoken === null && content !== null,
    wasResend: isReplacement(sendId),
    template: sendId.startsWith(PROACTIVE_SEND_ID_PREFIX),
    replyKey: replyKeyOf(m.sendId),
  };
}

// Whose refused message this route acts on: its own bot's. Also that of an agent the conversation was once
// handed to, whose events come to the inbox's route, and to its own only while Chatwoot has that bot holding
// the conversation. Best-effort, like what it is asked for.
export async function failedBotOf(
  n: NormalizedChatwootEvent,
  p: {
    tenantId: bigint;
    agentBotId: number | null;
    conversationRowId: bigint | null;
    base: PrismaClient;
  },
): Promise<number | null> {
  const sender = n.message?.sender;
  const from = sender?.type === "agent_bot" ? sender.id : null;
  if (
    from == null ||
    from === p.agentBotId ||
    p.agentBotId === null ||
    p.conversationRowId === null ||
    channelFailureOf(n, from) === null ||
    (n.assigneeType === "AgentBot" && n.assigneeId === from)
  )
    return p.agentBotId;
  const { agentBotId, conversationRowId } = p;
  try {
    const [its] = await runScopedOn(
      p.base,
      sysCtx(p.tenantId),
      // biome-ignore lint/plugin: which bot the inbox itself routes to, whoever answers the conversation.
      (db) => db.$queryRaw<Array<{ id: bigint }>>`
        SELECT c.id
          FROM conversations c
          JOIN inboxes i ON i.id = c.inbox_id
          JOIN chatwoot_agent_bots route
            ON route.agent_id = i.agent_id
           AND route.chatwoot_instance_id = c.chatwoot_instance_id
           AND route.chatwoot_agent_bot_id = ${agentBotId}
          JOIN chatwoot_agent_bots sender
            ON sender.chatwoot_instance_id = c.chatwoot_instance_id
           AND sender.chatwoot_agent_bot_id = ${from}
         WHERE c.id = ${conversationRowId} AND c.handover_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM conversation_handovers h
                        WHERE h.conversation_id = c.id AND h.to_agent_id = sender.agent_id)`,
    );
    return its === undefined ? agentBotId : from;
  } catch (e) {
    logger.warn(
      "chatwoot: could not tell whose refused message this is (conv=%s): %s",
      String(conversationRowId),
      e instanceof Error ? e.message : String(e),
    );
    return agentBotId;
  }
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

async function agentBehindBot(
  tenantId: bigint,
  instanceId: bigint,
  chatwootAgentBotId: number,
  base?: PrismaClient,
): Promise<bigint | null> {
  const find = (db: ScopedDb) =>
    db.chatwootAgentBot.findFirst({
      where: { chatwootInstanceId: instanceId, chatwootAgentBotId },
      select: { agentId: true },
    });
  const bot = base
    ? await runScopedOn(base, sysCtx(tenantId), find)
    : await runScoped(sysCtx(tenantId), find);
  return bot?.agentId ?? null;
}

// How far back a rerun looks for its own earlier send. A page is ~20 messages, so this is a
// conversation that moved on by about a hundred messages since the voice note failed.
const FALLBACK_READBACK_MAX_PAGES = 5;

// WhatsApp's own ceiling on a text message. A reply longer than this is refused by the channel AFTER
// Chatwoot accepted the post, the same late failure this module handles, so it is not sent at all.
const CHANNEL_TEXT_MAX = 4_096;

// Per Chatwoot INSTANCE as well as per message: message ids are the server's own, and a tenant that
// replaces its Chatwoot deployment keeps its scheduler rows, so a new server reusing an old id would
// land on the old row and `once` would keep it.
export function mediaFallbackDedupeKey(
  instanceId: bigint,
  messageId: number,
): string {
  return `${mediaFallbackKeyPrefix(instanceId)}${messageId}`;
}

function mediaFallbackKeyPrefix(instanceId: bigint): string {
  return `msg:${instanceId}:`;
}

// Acts on a failure: arms the text for a media failure that has one, and writes the line in every
// case. The line never carries the channel's sentence nor the reply: the code, the class and what was
// done are the diagnosis, and the sentence can quote the customer's own number.
export async function handleChannelFailure(params: {
  failure: ChannelFailure;
  tenantId: bigint;
  instanceId: bigint;
  agentBotId: number;
  flow: FlowContext;
  base?: PrismaClient;
}): Promise<void> {
  // The reply the voice note was rendered from. The fork keeps it on the attachment; an upstream
  // Chatwoot drops that metadata, and then the text this process stashed when it sent the audio is
  // the one place it still is.
  const f: ChannelFailure =
    params.failure.text === null
      ? {
          ...params.failure,
          text:
            mediaAnnotationFor(
              params.tenantId,
              params.instanceId,
              params.failure.messageId,
            )?.transcribedText?.trim() || null,
        }
      : params.failure;
  // The line belongs to the AGENT behind the bot that sent the message, so the Logs page filtered by
  // agent shows it: the flow log stores the agent it is handed and infers nothing.
  const flow: FlowContext =
    params.flow.agentId != null
      ? params.flow
      : {
          ...params.flow,
          agentId: await agentBehindBot(
            params.tenantId,
            params.instanceId,
            params.agentBotId,
            params.base,
          ),
        };
  // What the class asks for: the media text now, a resend after its delay, or nothing for a wall or a
  // template.
  const wants: { mode: "media" | "resend"; delayMs: number } | null =
    f.kind === "media" && !f.template
      ? { mode: "media", delayMs: 0 }
      : f.kind === "delivery" || f.kind === "account" || f.template
        ? null
        : {
            mode: "resend",
            delayMs:
              f.kind === "rate_limit"
                ? RATE_LIMITED_RESEND_DELAY_MS
                : RESEND_DELAY_MS,
          };
  let action: ChannelFailureAction = "none";
  if (wants !== null) {
    if (f.wasResend) {
      // NOTE: the second refusal of the same reply: the channel has had two chances at it, and a
      // third would only add a refusal to the conversation.
      action = "not_resent";
    } else if (f.text === null) {
      action = "no_text";
    } else {
      action = wants.mode === "media" ? "text_fallback" : "resend";
      await enqueueJob({
        tenantId: params.tenantId,
        kind: "MEDIA_TEXT_FALLBACK",
        // NOTE: the key names the FAILED MESSAGE, and the arm is `once`: a redelivered webhook, a second
        // bot route and a failure reported twice all land on this row and leave it as it is, so the
        // text goes out one time whatever the channel repeats.
        dedupeKey: mediaFallbackDedupeKey(params.instanceId, f.messageId),
        rearm: "once",
        runAt: new Date(Date.now() + wants.delayMs),
        // NOTE: the reply in its own column, never in the Json payload: it is text the customer will read,
        // and it can carry their data.
        payloadSecret: encryptJson(f.text),
        payload: {
          instanceId: String(params.instanceId),
          conversationId: f.conversationId,
          messageId: f.messageId,
          agentBotId: params.agentBotId,
          byOperator: f.byOperator,
          ...(wants.mode === "resend" ? { resend: true } : {}),
          ...(f.rendered ? { rendered: true } : {}),
          ...(f.replyKey ? { replyKey: f.replyKey } : {}),
        },
        ...(params.base ? { base: params.base } : {}),
      });
    }
  }
  emitFlowEvent(flow, {
    stage: "channel_error",
    level: "warn",
    status: "error",
    detail: {
      messageId: f.messageId,
      code: f.code,
      codeRead: f.code !== null,
      class: f.kind,
      action,
    },
  });
}

// Why a resend would arrive after the conversation moved on, or null when nothing came after the
// failed reply. Private notes and activity lines are not something the customer received, a reaction
// answers nothing, and an imported row is old history the importer wrote with today's ids.
export function newerThanFailure(
  rows: ReturnType<typeof parseChatwootMessages>,
  messageId: number,
  // The failed message's reply key: the other messages of the same reply (the balloon after it, the
  // text that follows a voice note) are not newer than it.
  replyKey: string | null = null,
): string | null {
  const after = rows.filter(
    (m) =>
      m.id > messageId &&
      !m.private &&
      !m.isReaction &&
      !m.imported &&
      (replyKey === null || replyKeyOf(m.sendId) !== replyKey),
  );
  if (after.some((m) => m.messageType === "incoming"))
    return "the customer wrote after the failed reply";
  // A message under the platform's mark answers nothing, so the refused reply is still owed.
  const authors = after
    .map((m) => outboundAuthor(m, null))
    .filter((by) => by !== null && by !== "platform");
  if (authors.includes("agent_bot"))
    return "the bot already sent something newer";
  if (authors.length > 0) return "a person already sent something newer";
  return null;
}

export async function mediaFallbackHandler(
  job: ClaimedJob,
  base: PrismaClient,
  // Test seam, as the ingestion job takes one; optional, so this stays assignable to `JobHandler`.
  makeClient?: LoadChatwootClientDeps["makeClient"],
): Promise<JobResult> {
  const p = job.payload as Record<string, unknown>;
  const instanceId =
    typeof p.instanceId === "string" ? parseDbId(p.instanceId) : null;
  const conversationId =
    typeof p.conversationId === "number" ? p.conversationId : null;
  const agentBotId = typeof p.agentBotId === "number" ? p.agentBotId : null;
  const messageId = typeof p.messageId === "number" ? p.messageId : null;
  if (
    instanceId === null ||
    conversationId === null ||
    agentBotId === null ||
    messageId === null
  )
    return { outcome: "done" };
  // NOTE: an UNREADABLE body throws (decrypt below), like the ingestion job: a real failure retries
  // and then dead-letters visibly. No body is a `/reset` having forgotten it (a DONE row is never
  // claimed again), so there is nothing to send and nothing to retry.
  if (job.payloadSecret == null) {
    logger.info(
      "media fallback: job %s carries no text (forgotten by a reset), nothing is sent",
      String(job.id),
    );
    return { outcome: "done" };
  }
  const text = decryptJson<string>(job.payloadSecret);
  const resend = p.resend === true;
  const replyKey = typeof p.replyKey === "string" ? p.replyKey : null;
  // A text reply's own content, as Chatwoot rendered it with the signature already on it: escaped,
  // so a second render prints it back as it was, and not signed again.
  const rendered = p.rendered === true;
  const literal = p.byOperator === true ? (t: string) => t : literalForChatwoot;
  // STILL ALLOWED TO SPEAK HERE, asked again at send time: the job can sit queued while the operator
  // switches the agent off, flips it to monitoring, disconnects the account or `/reset`s the
  // conversation, and the bot's stored token outlives all four. The bot is found by the id the
  // conversation knows it by, so the text goes out under the same identity the audio did.
  const bot = await runScopedOn(base, sysCtx(job.tenantId), (db) =>
    db.chatwootAgentBot.findFirst({
      where: {
        chatwootInstanceId: instanceId,
        chatwootAgentBotId: agentBotId,
      },
      select: {
        accessToken: true,
        agentId: true,
        instance: { select: { disconnectedAt: true } },
      },
    }),
  );
  const stop = (why: string): JobResult => {
    logger.warn(
      "%s: %s (conv=%s msg=%s), the text is not sent",
      resend ? "channel resend" : "media fallback",
      why,
      String(conversationId),
      String(messageId),
    );
    return { outcome: "done" };
  };
  if (!bot || bot.instance.disconnectedAt !== null)
    return stop("the bot is gone or the account is disconnected");
  const client = await loadChatwootClient(job.tenantId, instanceId, {
    base,
    botToken: decryptJson<string>(bot.accessToken),
    ...(makeClient ? { makeClient } : {}),
  });
  // FIRST, because it is the slow part: every gate below runs AFTER these reads, so a takeover
  // or a `/reset` landing meanwhile still stops the send. The send carries a name a rerun looks for:
  // a POST whose response was lost, or a crash before `completeJob`, runs the handler again after the
  // stale-claim interval, so the read pages back to the FAILED message. A failed read THROWS; a
  // conversation too busy to reach that boundary within the page ceiling sends nothing, because a
  // text that late is worth less than a duplicate costs.
  const sendId = replacementSendId(
    resend ? RESEND_SEND_ID : MEDIA_FALLBACK_SEND_ID,
    messageId,
    replyKey,
  );
  let before: number | undefined;
  // What the conversation received after the failed reply, read on the same pages. A resend is
  // skipped when anything did: the customer's newer message is answered by the next turn with fresh
  // context, and a newer reply (a person's or the bot's) already moved the conversation past it.
  let newer: string | null = null;
  for (let page = 0; ; page++) {
    if (page === FALLBACK_READBACK_MAX_PAGES) {
      logger.warn(
        "media fallback: could not reach message %s in conversation %s, the text is not sent",
        String(messageId),
        String(conversationId),
      );
      return { outcome: "done" };
    }
    const raw = await client.getMessages(
      conversationId,
      before === undefined ? undefined : { before },
    );
    const rows = parseChatwootMessages(raw);
    // NOTE: A page read INCOMPLETELY (not a list, or rows that did not parse) cannot say the send is not
    // there, only that it could not tell: THROW and retry, never resend on it.
    if (chatwootMessageListLength(raw) !== rows.length)
      throw new Error(
        "media fallback: a page of the conversation did not read",
      );
    // NOTE: The conversation holds at least the failed voice note, so a FIRST page with nothing on it is
    // a read that did not see the conversation, not an empty one.
    if (page === 0 && rows.length === 0)
      throw new Error("media fallback: the conversation read back empty");
    if (rows.some((m) => m.sendId === sendId)) return { outcome: "done" };
    if (resend && newer === null)
      newer = newerThanFailure(rows, messageId, replyKey);
    const oldest = rows[0]?.id;
    if (oldest === undefined || oldest <= messageId) break;
    before = oldest;
  }
  if (newer !== null) return stop(newer);
  // WHO OWNS IT NOW, read live. The audio went out under the bot, but minutes can pass between that
  // send and this one, and a person may have taken the conversation in between: posting as the bot
  // over them is the one thing no send path here does. An unreadable conversation THROWS, so the job
  // retries instead of guessing either way.
  const live = parseLiveConversation(
    await client.getConversation(conversationId),
  );
  if (!live)
    throw new Error("media fallback: the conversation could not be read");
  // AND THE LATEST PAGE AGAIN, after the live read: a customer message or a newer reply that landed
  // while it ran is not on the pages read above. Read through the same rule, so a reaction or imported
  // history does not count here either; a page that did not read THROWS. BEFORE the reconcile, which
  // is local: a takeover landing during this read is still in the mirror it reads.
  if (resend) {
    const raw = await client.getMessages(conversationId);
    const rows = parseChatwootMessages(raw);
    if (chatwootMessageListLength(raw) !== rows.length)
      throw new Error("channel resend: the latest page did not read");
    const moved = newerThanFailure(rows, messageId, replyKey);
    if (moved !== null) return stop(moved);
  }
  // AND THE MIRROR, read through the reconcile: a local status claim (a colleague's reply claimed
  // `open` before Chatwoot's toggle landed) and a takeover webhook committed after this snapshot are
  // both newer than the live read, and the reconcile returns the row as its own ordering left it. A
  // text that nobody is waiting on costs less than one over a person, so BOTH readings have to say
  // the bot owns it. A reconcile that fails THROWS: the claim is what the snapshot cannot show.
  const reconciled = await reconcileMirrorFromLive({
    tenantId: job.tenantId,
    instanceId,
    conversationId,
    live,
    base,
  });
  let ourBots: OurBots = agentBotId;
  const ours = (c: {
    status: string | null;
    assigneeType: string | null;
    assigneeId: number | null;
  }) => shouldBotHandle(c, { ourAgentBotId: ourBots });
  const notOurs = () =>
    !ours(live) || (reconciled.state !== null && !ours(reconciled.state));
  // NOTE: With THIS bot's id: a conversation another bot has is not ours either. One handed over between our
  // agents may still name the previous one's.
  if (notOurs())
    ourBots = await runScopedOn(base, sysCtx(job.tenantId), async (db) => {
      const conv = await db.conversation.findFirst({
        where: {
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
        select: { handover: HANDOVER_SELECT },
      });
      return botsOn(db, instanceId, {
        botId: agentBotId,
        handover: conv?.handover ?? null,
      });
    });
  if (notOurs()) {
    return stop("the conversation was handed off and is no longer the bot's");
  }
  // LAST, and after every network read: the database answers for a `/reset` or a rebinding that
  // landed while Chatwoot was being asked, and nothing but the send follows it.
  //
  // The same reads a follow-up makes before it speaks (../../graph/nudge.ts), in the same order: the
  // conversation, the agent its inbox is bound to NOW, the test-mode activation, and the config.
  const gate = await runScopedOn(base, sysCtx(job.tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId: job.tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: {
        inboxId: true,
        threadId: true,
        lastInboundAt: true,
        resetAtMessageId: true,
        testActivatedAt: true,
        contactId: true,
      },
    });
    if (!conv?.inboxId) return "the conversation is not mirrored here";
    // NOTE: The reply belongs to the episode a `/reset` closed.
    if (resetLandedAfter(messageId, conv.resetAtMessageId))
      return "the conversation was reset after the failed reply";
    const { agentId, inbox } = await responderOf(
      db,
      {
        conversation: { tenantId: job.tenantId, instanceId, conversationId },
        stored: conv.inboxId,
      },
      { inbox: { chatwootInboxId: true, channelType: true, provider: true } },
    );
    // NOTE: The inbox may have been unbound or handed to another agent while the job waited: the persona
    // that sent the audio no longer answers here.
    if (agentId === null || agentId !== bot.agentId)
      return "the inbox is no longer bound to this agent";
    const agent = await db.agent.findUnique({
      where: { id: bot.agentId },
      select: { mode: true, settings: true },
    });
    if (
      agent &&
      isTestSilenced(
        agent.mode,
        await episodeTestActivatedAt({
          tenantId: job.tenantId,
          instanceId,
          cfg: readChannelRedirectConfig(agent.settings),
          agentMode: agent.mode,
          conv: {
            testActivatedAt: conv.testActivatedAt,
            contactId: conv.contactId,
            chatwootInboxId: inbox.chatwootInboxId,
          },
          base,
          scoped: db,
        }),
      )
    )
      return "the agent is in test mode and this conversation was not activated";
    // The seam every sender loads first: it refuses a switched-off agent and a monitoring one, and
    // it carries the signature, which the voice note's transcription never has. The reply is written and
    // no model runs here, so an agent whose model credential is gone still sends it.
    const cfg = await loadAgentConfig(
      db,
      {
        tenantId: job.tenantId,
        instanceId,
        conversationId,
        agentId: bot.agentId,
        threadId: conv.threadId,
        lastIncomingAt: conv.lastInboundAt,
      },
      { skipExperiment: true, reportsMissingCredential: true },
    );
    if (!cfg) return "the agent is off, monitoring or unloadable";
    // NOTE: THE 24H WINDOW, the proactive paths' rule: a job that waited out an outage past it would post
    // a free-form message the channel rejects, and finish DONE with nothing delivered. A template is
    // not the reply either, so outside the window the text simply does not go.
    if (
      proactiveSendMode(
        cfg.serviceWindowConfig,
        conv.lastInboundAt,
        new Date(),
        {
          channelType: inbox.channelType,
          provider: inbox.provider,
        },
      ) !== "freeform"
    )
      return "the channel's 24h service window has closed";
    return { cfg, chatwootInboxId: inbox.chatwootInboxId };
  });
  if (typeof gate === "string") return stop(gate);
  const { cfg } = gate;
  // NOTE: The inbox the binding above was read for is the MIRROR's, and a transfer to another inbox can
  // reach Chatwoot before its webhook reaches the mirror. The live read is the newer word: an inbox
  // that differs is a binding nobody here has read, so nothing goes out under the old persona.
  if (live.inboxId !== null && live.inboxId !== gate.chatwootInboxId)
    return stop("the conversation moved to another inbox");

  // SIGNED, as the text path signs a reply: the audio is exempt from the signature, its text
  // replacement is not (docs/signature.md).
  const sig = rendered
    ? null
    : signatureFor(cfg.signatureConfig, cfg.promptVars, cfg.promptOpts);
  const [signed = text] = sig
    ? attachSignature([text], sig, cfg.signatureConfig)
    : [text];
  // NOTE: ONE message, like every single-message send here (the follow-up, the handoff's farewell): the
  // signature rule is applied to it as to any of those. A reply over the channel's ceiling is not
  // sent: the channel would refuse it after Chatwoot took it, and a voice note that long (minutes of
  // audio) is not a shape this path is for. Counted on what the channel receives, before the escape
  // below, which Chatwoot renders away.
  if (Array.from(signed).length > CHANNEL_TEXT_MAX)
    return stop("the reply is longer than the channel takes in one message");
  // The model's text is escaped for Chatwoot's Liquid and the signature is not.
  const [wire = literal(text)] = sig
    ? attachSignature([text], sig, cfg.signatureConfig, undefined, literal)
    : [literal(text)];
  await client.sendMessage(conversationId, wire, { sendId });
  return { outcome: "done" };
}

// Retires this conversation's pending fallbacks, or clears the body of every one. The key names the
// message and not the conversation, so the rows are the instance's by key prefix, which reaches an index
// under the tenant policy (`dedupeKeyStartsWith`), and the conversation is matched on those alone.
export function forgetMediaFallbacksSql(
  step: "retire" | "clear",
  instanceId: bigint,
  conversationId: number,
): Prisma.Sql {
  return Prisma.sql`
    UPDATE scheduler_jobs
       SET ${step === "retire" ? Prisma.sql`status = 'DONE'` : Prisma.sql`payload_secret = NULL`},
           updated_at = now()
     WHERE ${dedupeKeyStartsWith(mediaFallbackKeyPrefix(instanceId))}
       AND kind = 'MEDIA_TEXT_FALLBACK'
       ${step === "retire" ? Prisma.sql`AND status = 'PENDING'` : Prisma.empty}
       AND payload->'conversationId' = to_jsonb(${conversationId}::int)`;
}

// WHAT A `/reset` DOES TO THIS CONVERSATION'S FALLBACKS. A pending one is retired (its reply
// belongs to the episode the command closed, and the job's own reset fence would stop it anyway), and
// every one of them, DEAD included, loses the body while keeping its row: the key is the dedupe a
// redelivered failure lands on, the body is a customer's words that the reset promised to forget.
// A CLAIMED one loses its body too: its handler already holds the text and reads the reset before it
// sends, and a claim that later dies must not keep the words the reset promised to forget. A run that
// comes back to a row with no body finds nothing to send and finishes.
export async function forgetMediaFallbacks(params: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base?: PrismaClient;
}): Promise<void> {
  const { instanceId, conversationId } = params;
  const both = async (db: ScopedDb) => {
    await db.$executeRaw(
      forgetMediaFallbacksSql("retire", instanceId, conversationId),
    );
    await db.$executeRaw(
      forgetMediaFallbacksSql("clear", instanceId, conversationId),
    );
  };
  if (params.base)
    await runScopedOn(params.base, sysCtx(params.tenantId), both);
  else await runScoped(sysCtx(params.tenantId), both);
}

let registered = false;
export function registerMediaFallbackJob(): void {
  if (registered) return;
  registered = true;
  // NOTE: wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("MEDIA_TEXT_FALLBACK", (job, base) =>
    mediaFallbackHandler(job, base),
  );
}

registerMediaFallbackJob();
