import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { PersonaTokenUnreadableError } from "@/graph/prepare";
import { isDatabaseError } from "@/lib/outside-failure";
import type { ScopedDb } from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { isTestSilenced } from "@/modules/agents/test-mode";
import { episodeTestActivatedAt } from "@/modules/channel-redirect/episode";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import { responderBot } from "./responder";
import { onlyRedirects, outOfHours, whyNotRunnable } from "./runnable";

// WHY AN AGENT CANNOT TAKE A CONVERSATION (docs/chatwoot.md, "A conversation handed to another agent"). The
// handover refuses for this reason, and the list a person picks from shows it, so the two cannot disagree.

export const CANNOT_TAKE = [
  // It answers calls, not messages.
  "voice-agent",
  "off",
  "only-watches",
  // No bot of its own on this Chatwoot account, which is what its messages go out as.
  "no-bot",
  // The token of that bot does not open with this server's key.
  "bot-unreadable",
  // Its model cannot be built: the credential was deleted, is not filled in or cannot be read.
  "cannot-run",
  // It only sends the customers of this inbox to the web chat.
  "only-redirects",
  // In test mode, and `/teste` was never sent in this conversation.
  "test-mode",
  "outside-schedule",
  // Something of it is stored in a way that cannot be read, so nobody knows whether it would answer.
  "not-checked",
] as const;
export type CannotTake = (typeof CANNOT_TAKE)[number];

// What about the conversation the answer depends on.
export const TAKEN_SELECT = {
  id: true,
  threadId: true,
  chatwootInstanceId: true,
  chatwootConversationId: true,
  testActivatedAt: true,
  contactId: true,
} as const;

export interface Taken {
  threadId: string;
  chatwootInstanceId: bigint;
  chatwootConversationId: number;
  testActivatedAt: Date | null;
  contactId: bigint | null;
  inbox: { id: bigint; chatwootInboxId: number };
}

// What is stored of the agent and cannot be read is a reason too, and not an error of whoever asks. A query
// that failed is an error: the next one may not.
export async function whyCannotTake(
  db: ScopedDb,
  p: Asked,
): Promise<CannotTake | "no-such-agent" | null> {
  try {
    return await askWhyNot(db, p);
  } catch (err) {
    if (err instanceof PersonaTokenUnreadableError) return "bot-unreadable";
    if (isDatabaseError(err)) throw err;
    return notChecked(p.agentId, err);
  }
}

export function notChecked(agentId: bigint, err: unknown): "not-checked" {
  logger.error(
    { err },
    "conversations: could not tell whether an agent can take a conversation (agent %s)",
    String(agentId),
  );
  return "not-checked";
}

interface Asked {
  tenantId: bigint;
  conversation: Taken;
  agentId: bigint;
  answersNow: boolean;
  base: PrismaClient;
  at?: Date;
}

// `answersNow`: it also has to answer at this moment, which is what a person asks for. An agent that hands
// over leaves a message the other one may answer when it opens. In the order a person can act on.
async function askWhyNot(
  db: ScopedDb,
  p: Asked,
): Promise<CannotTake | "no-such-agent" | null> {
  const { tenantId, conversation: conv, agentId } = p;
  const instanceId = conv.chatwootInstanceId;
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { enabled: true, mode: true, kind: true, settings: true },
  });
  if (!agent) return "no-such-agent";
  if (agent.kind !== "text") return "voice-agent";
  if (!agent.enabled) return "off";
  if (isMonitoring(agent.mode)) return "only-watches";
  if ((await responderBot(db, instanceId, agentId)) === null) return "no-bot";
  const unable = await whyNotRunnable(db, {
    tenantId,
    instanceId,
    conversationId: conv.chatwootConversationId,
    agentId,
    threadId: conv.threadId,
  });
  if (unable !== null) return "cannot-run";
  if (!p.answersNow) return null;
  if (await onlyRedirects(db, agentId, conv.inbox.id)) return "only-redirects";
  const activatedAt = await episodeTestActivatedAt({
    tenantId,
    instanceId,
    cfg: readChannelRedirectConfig(agent.settings),
    agentMode: agent.mode,
    conv: { ...conv, chatwootInboxId: conv.inbox.chatwootInboxId },
    base: p.base,
    scoped: db,
  });
  if (isTestSilenced(agent.mode, activatedAt)) return "test-mode";
  if (await outOfHours(db, agentId, p.at ?? new Date()))
    return "outside-schedule";
  return null;
}
