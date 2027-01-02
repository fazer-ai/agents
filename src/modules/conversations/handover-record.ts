import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { reviewerNames } from "@/modules/documents/approval";
import { writeFlowEvent } from "@/modules/flowlog/service";
import { recordConversationAction } from "./audit";
import type { AskedByPerson, EndedRequest } from "./handover";

// THE RECORD OF A HANDOVER A PERSON ASKED FOR: one `handover` line in the logs, which the conversation's
// timeline draws, and an audit row for one that was made. Written once it is known how it ended, by whoever
// ended it: the request that asked, or its job.

export const HANDOVER_RESULTS = [
  "handed_over",
  // A person, or something else, took the conversation before the agent had it.
  "taken_over",
  // The agent stopped being able to answer meanwhile, and the team has the conversation again.
  "agent_unable",
  // Chatwoot refused to bring it back, or said nothing for as long as the request stood.
  "not_made",
  // Something kept failing for hours, and nobody knows whether the customer was answered.
  "given_up",
] as const;
export type HandoverResult = (typeof HANDOVER_RESULTS)[number];

export interface HandoverEnded {
  result: HandoverResult;
  // Null when the team had it.
  fromAgentId: bigint | null;
  // No id when the agent was deleted since it was chosen.
  to: bigint | { id: null; name: string };
  askedBy: AskedByPerson;
  // Whether the customer had a message waiting for the agent.
  answersNow: boolean;
  // Of a conversation the team had, which whoever asked and the job can both end.
  requestId?: bigint;
}

interface Named {
  // Null for an agent deleted before the handover was over.
  id: string | null;
  name: string;
}

// What a `handover` line says to whoever draws it.
export interface HandoverRecord {
  result: HandoverResult;
  from: Named | null;
  to: Named;
  // The person's name, or null when the account is gone, or an API key asked.
  requestedBy: string | null;
  requestedByApiKey: boolean;
  answersNow: boolean;
}

const byApiKey = (via: unknown): boolean =>
  via === "api_key" || via === "mcp_api_key";

export async function recordHandover(
  tenantId: bigint,
  base: PrismaClient,
  conversationDbId: bigint,
  ended: HandoverEnded,
): Promise<void> {
  const { result, fromAgentId, to, askedBy, answersNow } = ended;
  // Whoever asked did it, also when the job is the one that saw it end.
  const ctx: TenantContext = {
    tenantId,
    userId: askedBy.userId,
    role: "TENANT_ADMIN",
    actorType: askedBy.via === "mcp_api_key" ? "mcp" : askedBy.via,
  };
  const toAgentId = typeof to === "bigint" ? to : to.id;
  const read = await runScopedOn(base, ctx, async (db) => ({
    conv: await db.conversation.findUnique({
      where: { id: conversationDbId },
      select: { inboxId: true, threadId: true },
    }),
    agents: await db.agent.findMany({
      where: {
        id: {
          in: [fromAgentId, toAgentId].filter(
            (id): id is bigint => id !== null,
          ),
        },
      },
      select: { id: true, name: true },
    }),
  })).catch((err: unknown) => {
    logger.error(
      { err },
      "conversations: a handover was made and could not be recorded (conversation %s)",
      String(conversationDbId),
    );
    return null;
  });
  if (!read?.conv) return;
  const named = (id: bigint): Named => ({
    id: String(id),
    name: read.agents.find((a) => a.id === id)?.name ?? String(id),
  });
  const detail = {
    origin: "person",
    result,
    from: fromAgentId === null ? null : named(fromAgentId),
    to: typeof to === "bigint" ? named(to) : to,
    requestedByUserId: askedBy.userId === null ? null : String(askedBy.userId),
    requestedVia: askedBy.via,
    answersNow,
    ...(ended.requestId === undefined
      ? {}
      : { requestId: String(ended.requestId) }),
  };
  await writeFlowEvent(
    {
      tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: conversationDbId,
      agentId: toAgentId,
      inboxId: read.conv.inboxId,
      threadId: read.conv.threadId,
      base,
    },
    {
      stage: "handover",
      // Of the others, somebody has the conversation and whoever asked was told.
      level: result === "given_up" ? "error" : "info",
      status:
        result === "handed_over"
          ? "ok"
          : result === "taken_over"
            ? "skipped"
            : "error",
      detail,
    },
  );
  if (result === "handed_over")
    await recordConversationAction(ctx, base, conversationDbId, {
      action: "conversation.handover",
      before: { agent: detail.from },
      after: {
        agent: detail.to,
        requestedByUserId: detail.requestedByUserId,
        requestedVia: detail.requestedVia,
        answersNow,
      },
    });
}

// The line of a request that somebody's newer decision ended.
export async function recordEndedRequest(
  tenantId: bigint,
  base: PrismaClient,
  conversationDbId: bigint,
  ended: EndedRequest | null,
): Promise<void> {
  if (ended === null) return;
  await recordHandover(tenantId, base, conversationDbId, {
    result: ended.result,
    fromAgentId: null,
    to: ended.toAgentId ?? { id: null, name: ended.toAgentName },
    askedBy: ended.askedBy,
    answersNow: false,
    requestId: ended.id,
  });
}

// How the request ended, or null when that is not written.
export async function handoverEnding(
  db: ScopedDb,
  conversationDbId: bigint,
  requestId: bigint,
): Promise<{ result: HandoverResult; answersNow: boolean } | null> {
  const line = await db.executionLog.findFirst({
    where: {
      conversationId: conversationDbId,
      stage: "handover",
      detail: { path: ["requestId"], equals: String(requestId) },
    },
    orderBy: { id: "desc" },
    select: { detail: true },
  });
  const d = (line?.detail ?? {}) as Record<string, unknown>;
  const result = HANDOVER_RESULTS.find((r) => r === d.result);
  return result === undefined
    ? null
    : { result, answersNow: d.answersNow === true };
}

function namedOf(value: unknown): Named | null {
  const v = value as Partial<Named> | null | undefined;
  return (typeof v?.id === "string" || v?.id === null) &&
    typeof v.name === "string"
    ? { id: v.id, name: v.name }
    : null;
}

// The lines read back, with the people's names as they are now. A line that does not say what one says is
// left out.
export async function readHandoverRecords<Row extends { detail: unknown }>(
  db: ScopedDb,
  rows: readonly Row[],
): Promise<Array<[Row, HandoverRecord]>> {
  const read = rows.flatMap((row) => {
    const d = (row.detail ?? {}) as Record<string, unknown>;
    const result = HANDOVER_RESULTS.find((r) => r === d.result);
    const to = namedOf(d.to);
    if (result === undefined || to === null) return [];
    const key = byApiKey(d.requestedVia);
    const by =
      !key && typeof d.requestedByUserId === "string"
        ? parseDbId(d.requestedByUserId)
        : null;
    return [
      {
        row,
        result,
        to,
        by,
        key,
        from: namedOf(d.from),
        answersNow: d.answersNow,
      },
    ];
  });
  const names = await reviewerNames(
    db,
    read.map((r) => r.by),
  );
  return read.map(({ row, result, from, to, by, key, answersNow }) => [
    row,
    {
      result,
      from,
      to,
      requestedBy: by === null ? null : (names.get(by) ?? null),
      requestedByApiKey: key,
      answersNow: answersNow === true,
    },
  ]);
}

// What the conversation's page says of who answers it. `handover` is the one in force, and null while the
// request that started it is not over: nothing says it was made before it is.
export interface HandoverOnScreen {
  handover: {
    since: string;
    // Null when a person asked for none of it, the account is gone, or an API key asked.
    requestedBy: string | null;
    requestedByApiKey: boolean;
    // The agent the conversation goes back to.
    inboxAgent: Named | null;
  } | null;
  handoverInProgress: {
    agent: Named;
    requestedBy: string | null;
    requestedByApiKey: boolean;
    since: string;
  } | null;
}

export async function handoverOnScreen(
  db: ScopedDb,
  conversationDbId: bigint,
  now: { openHandoverId: bigint | null; inboxAgentId: bigint | null },
): Promise<HandoverOnScreen> {
  const request = await db.handoverRequest.findUnique({
    where: { conversationId: conversationDbId },
    select: {
      createdAt: true,
      expiresAt: true,
      handoverId: true,
      requestedByUserId: true,
      requestedVia: true,
      toAgentId: true,
      toAgentName: true,
    },
  });
  const standing =
    request !== null &&
    (request.expiresAt > new Date() || request.handoverId !== null);
  const open =
    now.openHandoverId === null || standing
      ? null
      : await db.conversationHandover.findUnique({
          where: { id: now.openHandoverId },
          select: {
            createdAt: true,
            requestedByUserId: true,
            requestedVia: true,
          },
        });
  const inboxAgent =
    open === null || now.inboxAgentId === null
      ? null
      : await db.agent.findUnique({
          where: { id: now.inboxAgentId },
          select: { id: true, name: true },
        });
  const names = await reviewerNames(db, [
    request?.requestedByUserId ?? null,
    open?.requestedByUserId ?? null,
  ]);
  const askedFor = (r: {
    requestedByUserId: bigint | null;
    requestedVia: string | null;
  }) => {
    const key = byApiKey(r.requestedVia);
    return {
      requestedBy:
        key || r.requestedByUserId === null
          ? null
          : (names.get(r.requestedByUserId) ?? null),
      requestedByApiKey: key,
    };
  };
  const named = (a: { id: bigint; name: string }): Named => ({
    id: String(a.id),
    name: a.name,
  });
  return {
    handover: open && {
      since: open.createdAt.toISOString(),
      ...askedFor(open),
      inboxAgent: inboxAgent && named(inboxAgent),
    },
    handoverInProgress: standing
      ? {
          agent: {
            id: request.toAgentId === null ? null : String(request.toAgentId),
            name: request.toAgentName,
          },
          ...askedFor(request),
          since: request.createdAt.toISOString(),
        }
      : null,
  };
}
