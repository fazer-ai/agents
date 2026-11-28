// Media quarantine (docs/media-quarantine.md): the contacts whose files no longer go to any vision
// provider after a read raised a child-safety signal. One core for the vision path, the cross-inbox
// carry, the console, REST and MCP.
//
// A quarantine holds the CONTACT (the mirrored `contacts` row), in every conversation of the instance;
// when the conversation had no mirrored contact yet, it holds that conversation. Released only by an
// administrator, on the audit trail. No content is ever stored: no description, no provider text, no
// URL, no bytes.

import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { withEntityLock } from "@/lib/locks";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import type { ChildSafetySignal } from "./signal";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function requireTenantId(ctx: TenantContext): bigint {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  return ctx.tenantId;
}

// Where a vision read stands: the conversation it belongs to, in the instance's ids.
export interface MediaScope {
  tenantId: bigint;
  instanceId: bigint;
  chatwootConversationId: number;
}

interface ConversationRef {
  id: bigint;
  contactId: bigint | null;
  chatwootContactId: number | null;
  chatwootInboxId: number | null;
}

async function conversationRef(
  db: ScopedDb,
  scope: MediaScope,
): Promise<ConversationRef | null> {
  const conv = await db.conversation.findUnique({
    where: {
      tenantId_chatwootInstanceId_chatwootConversationId: {
        tenantId: scope.tenantId,
        chatwootInstanceId: scope.instanceId,
        chatwootConversationId: scope.chatwootConversationId,
      },
    },
    select: {
      id: true,
      contactId: true,
      contact: { select: { chatwootContactId: true } },
      inbox: { select: { chatwootInboxId: true } },
    },
  });
  if (!conv) return null;
  return {
    id: conv.id,
    contactId: conv.contactId,
    chatwootContactId: conv.contact?.chatwootContactId ?? null,
    chatwootInboxId: conv.inbox?.chatwootInboxId ?? null,
  };
}

// The quarantine in force over this conversation's media, if any: its contact's, or the
// conversation's own when it was opened before a contact was mirrored.
function activeWhere(
  scope: MediaScope,
  ref: ConversationRef | null,
): Prisma.MediaQuarantineWhereInput {
  const holders: Prisma.MediaQuarantineWhereInput[] = [
    {
      chatwootInstanceId: scope.instanceId,
      chatwootConversationId: scope.chatwootConversationId,
      contactId: null,
    },
  ];
  if (ref?.contactId != null) holders.push({ contactId: ref.contactId });
  return { tenantId: scope.tenantId, releasedAt: null, OR: holders };
}

// Whether this conversation's media is held. Asked before every vision read, before the download.
// A read error answers TRUE: a check that cannot run does not let the file through.
export async function isMediaQuarantined(
  scope: MediaScope,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  try {
    return await runScopedOn(base, sysCtx(scope.tenantId), async (db) => {
      const ref = await conversationRef(db, scope);
      const row = await db.mediaQuarantine.findFirst({
        where: activeWhere(scope, ref),
        select: { id: true },
      });
      return row !== null;
    });
  } catch {
    return true;
  }
}

// The same question, for a caller that holds the mirrored contact (the cross-inbox carry).
export async function isContactMediaQuarantined(
  tenantId: bigint,
  contactId: bigint,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  try {
    return await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const row = await db.mediaQuarantine.findFirst({
        where: { tenantId, contactId, releasedAt: null },
        select: { id: true },
      });
      return row !== null;
    });
  } catch {
    return true;
  }
}

export interface QuarantineSource extends MediaScope {
  messageId: number;
  attachmentId: number | null;
  signal: ChildSafetySignal;
  provider: string;
}

export interface QuarantineOutcome {
  id: bigint;
  // False when a quarantine was already in force: the signal joins it, and nothing new is raised.
  created: boolean;
  contactId: bigint | null;
  chatwootContactId: number | null;
  chatwootInboxId: number | null;
  conversationId: bigint | null;
}

// Puts the conversation's contact in quarantine. Idempotent: a second signal while one is in force
// returns that one (`created: false`), so a burst of files is one row and one alert.
export async function quarantineMedia(
  source: QuarantineSource,
  base: PrismaClient = basePrisma,
): Promise<QuarantineOutcome> {
  return runScopedOn(base, sysCtx(source.tenantId), async (db) => {
    const ref = await conversationRef(db, source);
    const outcome = (id: bigint, created: boolean): QuarantineOutcome => ({
      id,
      created,
      contactId: ref?.contactId ?? null,
      chatwootContactId: ref?.chatwootContactId ?? null,
      chatwootInboxId: ref?.chatwootInboxId ?? null,
      conversationId: ref?.id ?? null,
    });
    // SERIALIZED per holder, so two files of the same burst flagged at once open one quarantine: the
    // second waits here and finds the first one's row. The partial unique index is the backstop.
    const holder =
      ref?.contactId != null
        ? `contact:${ref.contactId}`
        : `conversation:${source.instanceId}:${source.chatwootConversationId}`;
    return withEntityLock(
      db,
      `media-quarantine:${source.tenantId}:${holder}`,
      async () => {
        const existing = await db.mediaQuarantine.findFirst({
          where: activeWhere(source, ref),
          select: { id: true },
        });
        if (existing) return outcome(existing.id, false);
        const row = await db.mediaQuarantine.create({
          data: {
            tenantId: source.tenantId,
            chatwootInstanceId: source.instanceId,
            contactId: ref?.contactId ?? null,
            chatwootContactId: ref?.chatwootContactId ?? null,
            conversationId: ref?.id ?? null,
            chatwootConversationId: source.chatwootConversationId,
            chatwootInboxId: ref?.chatwootInboxId ?? null,
            messageId: source.messageId,
            attachmentId: source.attachmentId,
            signal: source.signal,
            provider: source.provider,
          },
          select: { id: true },
        });
        return outcome(row.id, true);
      },
    );
  });
}

export interface MediaQuarantineView {
  id: string;
  chatwootInstanceId: string;
  contactId: string | null;
  chatwootContactId: number | null;
  conversationId: string | null;
  chatwootConversationId: number;
  chatwootInboxId: number | null;
  messageId: number;
  attachmentId: number | null;
  signal: string;
  provider: string;
  createdAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  // The contact's display name, for the console list. Null when the contact is gone or unnamed.
  contactName: string | null;
}

const VIEW_SELECT = {
  id: true,
  chatwootInstanceId: true,
  contactId: true,
  chatwootContactId: true,
  conversationId: true,
  chatwootConversationId: true,
  chatwootInboxId: true,
  messageId: true,
  attachmentId: true,
  signal: true,
  provider: true,
  createdAt: true,
  releasedAt: true,
  releasedBy: true,
} as const;

type ViewRow = Prisma.MediaQuarantineGetPayload<{
  select: typeof VIEW_SELECT;
}>;

function viewOf(row: ViewRow, names: Map<bigint, string | null>) {
  return {
    id: String(row.id),
    chatwootInstanceId: String(row.chatwootInstanceId),
    contactId: row.contactId === null ? null : String(row.contactId),
    chatwootContactId: row.chatwootContactId,
    conversationId:
      row.conversationId === null ? null : String(row.conversationId),
    chatwootConversationId: row.chatwootConversationId,
    chatwootInboxId: row.chatwootInboxId,
    messageId: row.messageId,
    attachmentId: row.attachmentId,
    signal: row.signal,
    provider: row.provider,
    createdAt: row.createdAt.toISOString(),
    releasedAt: row.releasedAt?.toISOString() ?? null,
    releasedBy: row.releasedBy,
    contactName:
      row.contactId === null ? null : (names.get(row.contactId) ?? null),
  } satisfies MediaQuarantineView;
}

export const MEDIA_QUARANTINE_LIST_MAX = 200;

// The quarantines of the account, newest first: the ones in force, or every episode with
// `includeReleased`. Readable by every member, like the rest of the account's state.
export async function listMediaQuarantines(
  ctx: TenantContext,
  opts: { includeReleased?: boolean } = {},
  base: PrismaClient = basePrisma,
): Promise<MediaQuarantineView[]> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const rows = await db.mediaQuarantine.findMany({
      where: {
        tenantId,
        ...(opts.includeReleased ? {} : { releasedAt: null }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MEDIA_QUARANTINE_LIST_MAX,
      select: VIEW_SELECT,
    });
    const contactIds = [
      ...new Set(
        rows.flatMap((r) => (r.contactId === null ? [] : [r.contactId])),
      ),
    ];
    const contacts =
      contactIds.length === 0
        ? []
        : await db.contact.findMany({
            where: { id: { in: contactIds } },
            select: { id: true, name: true },
          });
    const names = new Map(contacts.map((c) => [c.id, c.name]));
    return rows.map((r) => viewOf(r, names));
  });
}

function actorLabel(ctx: TenantContext): string | null {
  if (ctx.userId === null) return ctx.actorType ?? null;
  return ctx.actorType && ctx.actorType !== "user"
    ? `${ctx.actorType}:${ctx.userId}`
    : String(ctx.userId);
}

// Whether the release would change anything, for a preview: the row exists and is still in force.
export async function previewMediaQuarantineRelease(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ wouldChange: boolean; quarantine: MediaQuarantineView }> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const row = await db.mediaQuarantine.findFirst({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    if (!row) throw new NotFoundError("media quarantine not found");
    return {
      wouldChange: row.releasedAt === null,
      quarantine: viewOf(row, new Map()),
    };
  });
}

// Lifts a quarantine: the contact's next file is read again. On an episode already released it
// changes nothing and records nothing. Admin-only at every door (the routes enforce the role).
export async function releaseMediaQuarantine(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  at?: Date,
): Promise<MediaQuarantineView> {
  const tenantId = requireTenantId(ctx);
  return runScopedOn(base, ctx, async (db) => {
    const row = await db.mediaQuarantine.findFirst({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    if (!row) throw new NotFoundError("media quarantine not found");
    if (row.releasedAt !== null) return viewOf(row, new Map());
    const now = at ?? new Date();
    const releasedBy = actorLabel(ctx);
    // Conditional on still being in force, so two releases at once record one.
    const { count } = await db.mediaQuarantine.updateMany({
      where: { id, tenantId, releasedAt: null },
      data: { releasedAt: now, releasedBy },
    });
    if (count === 1)
      await auditMutation(db, ctx, {
        action: "media_quarantine.release",
        target: `media_quarantine:${id}`,
        before: {
          releasedAt: null,
          contactId: row.contactId === null ? null : String(row.contactId),
          chatwootConversationId: row.chatwootConversationId,
          signal: row.signal,
        },
        after: { releasedAt: now.toISOString(), releasedBy },
      });
    const fresh = await db.mediaQuarantine.findFirstOrThrow({
      where: { id, tenantId },
      select: VIEW_SELECT,
    });
    return viewOf(fresh, new Map());
  });
}
