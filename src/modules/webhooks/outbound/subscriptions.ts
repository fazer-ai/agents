import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import { HTTP_IDLE_TIMEOUT_S } from "@/api/lib/http-idle";
import basePrisma from "@/api/lib/prisma";
import { CONTENT_RETENTION_DAYS_RANGE } from "@/lib/content-retention";
import { AppError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  markUndisclosed,
  redactEndpoint,
  undisclosedMoved,
} from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import {
  armContentRetention,
  deleteInBatches,
  type SweepOptions,
} from "@/modules/flowlog/retention";
import { deleteExpiredRechecked } from "@/modules/retention/sweep-pass";
import {
  readableVaultRef,
  requireVaultRef,
  requireVaultRefFor,
  type SigningState,
  signingStateFor,
  vaultRefStates,
} from "@/modules/vault/service";
import { isSubscribableEvent } from "./events";
import {
  assertWebhookHeaders,
  type StoredWebhookHeader,
  type WebhookHeaderDto,
  type WebhookHeaderInput,
  webhookHeadersForRead,
  webhookHeadersInput,
} from "./headers";
import { syncTenantHeartbeat } from "./heartbeat";
import {
  WEBHOOK_ATTEMPTS_RANGE,
  WEBHOOK_RETRY_WINDOW_MINUTES_RANGE,
} from "./limits";
import { pausedUntilNow, resumeSubscription } from "./pause";

// CRUD for WebhookSubscription (the OUTBOUND fan-out targets). Transport-agnostic, ctx-based
// (mirrors the vault service): the controller is a thin projection. TENANT_ADMIN-gated at the
// controller. RLS fences every read/write to the active tenant; `secretRef` is a `vault:<id>`
// pointing at a vault entry (never a raw secret in or out). `events` is validated against the closed set.
//
// NOTE: the AppError translationKeys thrown here (errors.unknownWebhookEvent /
// errors.webhookSubscriptionNotFound) are registered for the i18n extractor via translate() magic
// comments in the controller (webhooks.controller.ts), since the API extractor only scans src/api.

export interface WebhookSubscriptionDto {
  id: string;
  url: string;
  secretRef: string | null;
  // Whether a signing secret is CONFIGURED, which `secretRef` alone cannot answer: a legacy value
  // may name no vault entry, and `readableVaultRef` hides it. Without this the console cannot tell
  // "unsigned" from "signed with something I may not show you", and its save would clear the second.
  hasSecret: boolean;
  // Event names and family wildcards (`document.*`), as written.
  events: string[];
  // Extra request headers; a secret one shows its name and vault reference, never a value.
  headers: WebhookHeaderDto[];
  enabled: boolean;
  // A failed delivery is retried until it has had this many attempts or this long since the first one,
  // whichever comes first.
  maxAttempts: number;
  retryWindowMinutes: number;
  // Until when nothing is sent, because the receiver refused the credential several times in a row;
  // null when it is not paused.
  pausedUntil: Date | null;
  // For how many days the payload of a finished delivery is kept; null keeps it as long as the delivery.
  contentRetentionDays: number | null;
  createdAt: Date;
  updatedAt: Date;
}

const SELECT = {
  id: true,
  url: true,
  secretRef: true,
  events: true,
  headers: true,
  enabled: true,
  maxAttempts: true,
  retryWindowMinutes: true,
  pausedUntil: true,
  contentRetentionDays: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDto(row: {
  id: bigint;
  url: string;
  secretRef: string | null;
  events: string[];
  headers: unknown;
  enabled: boolean;
  maxAttempts: number;
  retryWindowMinutes: number;
  pausedUntil: Date | null;
  contentRetentionDays: number | null;
  createdAt: Date;
  updatedAt: Date;
}): WebhookSubscriptionDto {
  return {
    id: row.id.toString(),
    url: row.url,
    // NOTE: Through the vault's own reader, never verbatim: legacy rows can hold arbitrary text. See
    // `readableVaultRef`.
    secretRef: readableVaultRef(row.secretRef),
    hasSecret: row.secretRef !== null,
    events: row.events,
    headers: webhookHeadersForRead(row.headers),
    enabled: row.enabled,
    maxAttempts: row.maxAttempts,
    retryWindowMinutes: row.retryWindowMinutes,
    pausedUntil: pausedUntilNow(row.pausedUntil),
    contentRetentionDays: row.contentRetentionDays,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// What the audit row carries: the subscription as the operator sees it, minus identifiers and
// timestamps. The URL is REDACTED to its origin because the audit row is append-only and webhook
// destinations put the credential in the path (see `redactEndpoint`); `target` still names the row.
// `secretRef` is recorded in the DTO's redacted form, since a signing-secret change is exactly what a
// trail must attribute; `secretRefOpaque` keeps clearing an unshowable ref visible as a change.
// `headers` shows names and vault references only: a literal value is in `UNDISCLOSED`, since an
// operator can type a key into a header not marked secret.
function auditProjection(dto: WebhookSubscriptionDto) {
  return {
    urlMasked: redactEndpoint(dto.url),
    events: dto.events,
    enabled: dto.enabled,
    maxAttempts: dto.maxAttempts,
    retryWindowMinutes: dto.retryWindowMinutes,
    contentRetentionDays: dto.contentRetentionDays,
    secretRef: dto.secretRef,
    secretRefOpaque: dto.hasSecret && dto.secretRef === null,
    headers: dto.headers.map((h) => ({ name: h.name, secretRef: h.secretRef })),
  };
}

// Compared, never carried (`@/modules/audit/projection`).
const UNDISCLOSED = ["headers"] as const;

// The list as stored: each secret canonicalized to `vault:<id>` against this tenant's vault, inside
// the write's transaction, and held to what a header can carry (`injectable`). The refusal names
// the entry's position, which is what a form places it by.
async function storableHeaders(
  db: ScopedDb,
  headers: readonly WebhookHeaderInput[],
): Promise<StoredWebhookHeader[]> {
  const out: StoredWebhookHeader[] = [];
  for (const [i, h] of headers.entries()) {
    if (typeof h.secretRef === "string" && h.secretRef !== "") {
      out.push({
        name: h.name,
        secretRef: await requireVaultRefFor(
          db,
          h.secretRef,
          `headers.${i}.secretRef`,
          "injectable",
        ),
      });
    } else {
      out.push({ name: h.name, value: h.value ?? "" });
    }
  }
  return out;
}

function assertKnownEvents(events: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of events) {
    if (!isSubscribableEvent(e)) {
      throw new AppError(
        `unknown webhook event: ${e}`,
        400,
        "errors.unknownWebhookEvent",
        { event: e },
      );
    }
    if (!seen.has(e)) {
      seen.add(e);
      out.push(e);
    }
  }
  return out;
}

// allowHttp follows the SSRF guard default (https-only). A blocked URL surfaces as a 400 SsrfError.
// Exported because the MCP preview has to reach the same verdict the write does: it answers without
// calling either writer below.
export async function assertUrlSafe(url: string): Promise<void> {
  await assertSafeOutboundUrl(url);
}

// WHY THE LIST HAS ITS OWN TYPE: `signingState` needs the VAULT (a deleted credential must not read
// as signed), and `toDto` also builds `auditProjection` inside the audit transaction, where it must
// stay pure. The list is the one caller that needs the answer, so it pays for the query.
export interface WebhookSubscriptionListItem extends WebhookSubscriptionDto {
  signingState: SigningState;
}

export async function listWebhookSubscriptions(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<WebhookSubscriptionListItem[]> {
  return await runScopedOn(base, ctx, async (db) => {
    const rows = await db.webhookSubscription.findMany({
      select: SELECT,
      orderBy: { id: "asc" },
    });
    // One extra query for the whole page, inside the same scoped transaction as the rows — the vault
    // is tenant-scoped too, so this cannot be hoisted out of the RLS fence.
    const states = await vaultRefStates(
      db,
      rows.map((r) => r.secretRef),
    );
    return rows.map((r) => {
      const dto = toDto(r);
      return {
        ...dto,
        signingState: signingStateFor(r.secretRef, dto.secretRef, states),
      };
    });
  });
}

const deliverySettings = {
  maxAttempts: z
    .number()
    .int()
    .min(WEBHOOK_ATTEMPTS_RANGE.min)
    .max(WEBHOOK_ATTEMPTS_RANGE.max)
    .optional(),
  retryWindowMinutes: z
    .number()
    .int()
    .min(WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.min)
    .max(WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.max)
    .optional(),
  contentRetentionDays: z
    .number()
    .int()
    .min(CONTENT_RETENTION_DAYS_RANGE.min)
    .max(CONTENT_RETENTION_DAYS_RANGE.max)
    .nullish(),
};

export const webhookSubscriptionCreateSchema = z
  .object({
    url: z.string().min(1).max(2048),
    events: z.array(z.string()).min(1),
    secretRef: z.string().min(1).max(128).nullish(),
    headers: webhookHeadersInput.optional(),
    enabled: z.boolean().optional(),
    ...deliverySettings,
  })
  .strict();

export type WebhookSubscriptionCreate = z.infer<
  typeof webhookSubscriptionCreateSchema
>;

// EVERYTHING `createWebhookSubscription` decides about its input: the schema (a url at most 2048
// characters, at least one event), the events against the catalog, and where the url points. Split
// out so the MCP preview asks the whole question the apply asks, not part of it.
export async function assertWebhookSubscriptionCreatable(
  input: WebhookSubscriptionCreate,
): Promise<{ parsed: WebhookSubscriptionCreate; events: string[] }> {
  const parsed = parseInput(webhookSubscriptionCreateSchema, input);
  const events = assertKnownEvents(parsed.events);
  if (parsed.headers) assertWebhookHeaders(parsed.headers);
  await assertUrlSafe(parsed.url);
  return { parsed, events };
}

export async function createWebhookSubscription(
  ctx: TenantContext,
  input: WebhookSubscriptionCreate,
  base: PrismaClient = basePrisma,
): Promise<WebhookSubscriptionDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const { parsed, events } = await assertWebhookSubscriptionCreatable(input);
  const row = await runScopedOn(base, ctx, async (db) => {
    const secretRef = parsed.secretRef
      ? await requireVaultRef(db, parsed.secretRef, "secretRef")
      : null;
    const headers = parsed.headers
      ? await storableHeaders(db, parsed.headers)
      : [];
    const created = await db.webhookSubscription.create({
      data: {
        tenantId,
        url: parsed.url,
        events,
        secretRef,
        headers: headers as unknown as Prisma.InputJsonValue,
        enabled: parsed.enabled ?? true,
        maxAttempts: parsed.maxAttempts,
        retryWindowMinutes: parsed.retryWindowMinutes,
        contentRetentionDays: parsed.contentRetentionDays,
      },
      select: SELECT,
    });
    await auditMutation(db, ctx, {
      action: "webhook.create",
      target: `webhook:${created.id}`,
      after: auditProjection(toDto(created)),
    });
    return created;
  });
  // Reconcile the per-tenant heartbeat emitter against the new subscription state.
  await syncTenantHeartbeat(tenantId, base);
  if (parsed.contentRetentionDays) await armContentRetention(tenantId, base);
  return toDto(row);
}

export const webhookSubscriptionUpdateSchema = z
  .object({
    url: z.string().min(1).max(2048).optional(),
    events: z.array(z.string()).min(1).optional(),
    secretRef: z.string().min(1).max(128).nullish(),
    // The whole list: what is sent replaces what is stored, and [] clears it.
    headers: webhookHeadersInput.optional(),
    enabled: z.boolean().optional(),
    ...deliverySettings,
  })
  .strict();

export type WebhookSubscriptionUpdate = z.infer<
  typeof webhookSubscriptionUpdateSchema
>;

// The update's half of the same split. `events` is optional here but still `.min(1)` when present,
// so an explicit empty array is a refusal the preview owed its caller.
export async function assertWebhookSubscriptionUpdatable(
  patch: WebhookSubscriptionUpdate,
): Promise<{ parsed: WebhookSubscriptionUpdate; events?: string[] }> {
  const parsed = parseInput(webhookSubscriptionUpdateSchema, patch);
  if (parsed.headers !== undefined) assertWebhookHeaders(parsed.headers);
  if (parsed.url !== undefined) await assertUrlSafe(parsed.url);
  return {
    parsed,
    events:
      parsed.events !== undefined
        ? assertKnownEvents(parsed.events)
        : undefined,
  };
}

export async function updateWebhookSubscription(
  ctx: TenantContext,
  id: bigint,
  patch: WebhookSubscriptionUpdate,
  base: PrismaClient = basePrisma,
): Promise<WebhookSubscriptionDto> {
  const { parsed, events } = await assertWebhookSubscriptionUpdatable(patch);
  const data: Record<string, unknown> = {};
  if (parsed.url !== undefined) data.url = parsed.url;
  if (events !== undefined) data.events = events;
  // secretRef: undefined = leave; null = clear; string = set.
  if (parsed.secretRef !== undefined) data.secretRef = parsed.secretRef;
  if (parsed.enabled !== undefined) data.enabled = parsed.enabled;
  if (parsed.maxAttempts !== undefined) data.maxAttempts = parsed.maxAttempts;
  if (parsed.retryWindowMinutes !== undefined)
    data.retryWindowMinutes = parsed.retryWindowMinutes;
  if (parsed.contentRetentionDays !== undefined)
    data.contentRetentionDays = parsed.contentRetentionDays;
  const headersInput = parsed.headers;
  if (headersInput !== undefined) data.headers = headersInput;
  if (Object.keys(data).length === 0) {
    throw new AppError(
      "no updatable fields provided",
      400,
      "errors.noUpdatableFields",
    );
  }
  // updateMany → count 0 for a foreign/missing id under RLS → NotFound (never a cross-tenant write).
  const row = await runScopedOn(base, ctx, async (db) => {
    // Canonicalized inside the tx, so the entry cannot be deleted between the check and the write.
    if (typeof data.secretRef === "string") {
      data.secretRef = await requireVaultRef(db, data.secretRef, "secretRef");
    }
    if (headersInput !== undefined) {
      data.headers = await storableHeaders(db, headersInput);
    }
    // NOTE: LOCKED, then read, inside the write's transaction: at READ COMMITTED two concurrent
    // PATCHes would both read A, and the second would file "A became C", misattributing B. Same
    // lock-before-snapshot as the other audited families.
    await db.$queryRaw`SELECT 1 FROM "webhook_subscriptions" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.webhookSubscription.findFirst({
      where: { id },
      select: SELECT,
    });
    const res = await db.webhookSubscription.updateMany({
      where: { id },
      data,
    });
    if (res.count === 0 || !current)
      throw new NotFoundError(
        "webhook subscription not found",
        "errors.webhookSubscriptionNotFound",
      );
    // What the receiver refused is no longer what is sent, so a pause for it ends here.
    if (
      (data.url !== undefined && data.url !== current.url) ||
      (data.secretRef !== undefined && data.secretRef !== current.secretRef) ||
      (data.headers !== undefined &&
        !isDeepStrictEqual(data.headers, current.headers))
    )
      await resumeSubscription(db, id);
    const updated = await db.webhookSubscription.findFirst({
      where: { id },
      select: SELECT,
    });
    if (updated) {
      const before = auditProjection(toDto(current));
      const shown = auditProjection(toDto(updated));
      // A destination that moved where the projection cannot show it: two URLs on the same host
      // redact to the same string, and rotating the token of a Discord-shaped endpoint is exactly
      // that shape. The boolean is what the row carries instead — that it changed, never what it
      // changed to.
      const hidden =
        current.url !== updated.url && before.urlMasked === shown.urlMasked;
      const undisclosed = undisclosedMoved(current, updated, UNDISCLOSED);
      const after = hidden ? { ...shown, urlReplaced: true } : shown;
      // The trail records changes: a caller is free to PATCH a field to the value it already holds.
      if (hidden || undisclosed || projectionMoved(before, after)) {
        await auditMutation(db, ctx, {
          action: "webhook.update",
          target: `webhook:${id}`,
          before: undisclosed ? markUndisclosed(before) : before,
          after: undisclosed ? markUndisclosed(after) : after,
        });
      }
    }
    return updated;
  });
  if (!row)
    throw new NotFoundError(
      "webhook subscription not found",
      "errors.webhookSubscriptionNotFound",
    );
  // An update may add/remove `heartbeat` or flip `enabled` — reconcile the per-tenant emitter.
  if (ctx.tenantId !== null) {
    await syncTenantHeartbeat(ctx.tenantId, base);
    if (parsed.contentRetentionDays)
      await armContentRetention(ctx.tenantId, base);
  }
  return toDto(row);
}

// Ends a pause by hand: what is waiting goes out on the next tick. Harmless on a subscription that is
// not paused, which starts its count of refusals over.
export async function resumeWebhookSubscription(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<WebhookSubscriptionDto> {
  return await runScopedOn(base, ctx, async (db) => {
    await db.$queryRaw`SELECT 1 FROM "webhook_subscriptions" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.webhookSubscription.findFirst({
      where: { id },
      select: SELECT,
    });
    if (!current)
      throw new NotFoundError(
        "webhook subscription not found",
        "errors.webhookSubscriptionNotFound",
      );
    await resumeSubscription(db, id);
    const before = pausedUntilNow(current.pausedUntil);
    if (before)
      await auditMutation(db, ctx, {
        action: "webhook.resume",
        target: `webhook:${id}`,
        before: { pausedUntil: before.toISOString() },
        after: { pausedUntil: null },
      });
    return toDto({ ...current, pausedUntil: null });
  });
}

// How long one request deletes deliveries for; past it the caller is told to ask again. It leaves two
// transactions' time before the server cuts a connection that has sent nothing yet.
const DELETE_PASS_MS = Math.max(
  5_000,
  Math.min(20_000, HTTP_IDLE_TIMEOUT_S * 1000 - 11_000),
);

const DELETE_BATCHES: Required<SweepOptions> = {
  batchRows: 1000,
  targetBatchMs: 1000,
  passMs: DELETE_PASS_MS,
  // Between batches, so the turns' own writes get through.
  pauseMs: 20,
};

const subscriptionNotFound = () =>
  new NotFoundError(
    "webhook subscription not found",
    "errors.webhookSubscriptionNotFound",
  );

// A subscription can hold more deliveries than one transaction has time to delete, so they go in
// batches, each its own transaction, and the row goes last. It is disabled first, in a commit of its
// own: nothing new is written to it or sent for it while the batches run. Stopped at any point, what is
// left is a disabled subscription with fewer deliveries, which the same call deletes from there.
export async function deleteWebhookSubscription(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  batches: SweepOptions = {},
): Promise<void> {
  // NOTE: Locked, then read, in both transactions: the row is what the audit records, and the lock is
  // the one the update takes, so an update committing in between cannot leave the trail describing a
  // subscription that no longer looked like that.
  const locked = async (db: ScopedDb) => {
    await db.$queryRaw`SELECT 1 FROM "webhook_subscriptions" WHERE "id" = ${id} FOR UPDATE`;
    const row = await db.webhookSubscription.findFirst({
      where: { id },
      select: SELECT,
    });
    if (!row) throw subscriptionNotFound();
    return toDto(row);
  };
  await runScopedOn(base, ctx, async (db) => {
    const current = await locked(db);
    if (!current.enabled) return;
    await db.webhookSubscription.updateMany({
      where: { id },
      data: { enabled: false },
    });
    const before = auditProjection(current);
    await auditMutation(db, ctx, {
      action: "webhook.update",
      target: `webhook:${id}`,
      before,
      after: { ...before, enabled: false },
    });
  });
  const o = { ...DELETE_BATCHES, ...batches };
  const { done } = await deleteInBatches(
    base,
    ctx,
    `${ctx.tenantId}:webhook.delete`,
    // Asks whether rows are left after a short batch: a second deletion of the same webhook, running at the
    // same time, takes rows this one picked.
    deleteExpiredRechecked(
      "outbound_webhook_deliveries",
      Prisma.sql`subscription_id = ${id}`,
    ),
    Date.now() + o.passMs,
    o,
  );
  if (!done)
    throw new AppError(
      "the webhook is disabled and part of its deliveries is deleted, but there are more than one request can delete: delete it again to continue",
      409,
      "errors.webhookDeleteUnfinished",
    );
  await runScopedOn(base, ctx, async (db) => {
    const current = await locked(db);
    // The foreign key cascades to what an event already on its way when it was disabled wrote since.
    await db.webhookSubscription.deleteMany({ where: { id } });
    await auditMutation(db, ctx, {
      action: "webhook.delete",
      target: `webhook:${id}`,
      before: auditProjection(current),
    });
  });
  // Deleting the last `heartbeat` subscription must cancel the per-tenant emitter.
  if (ctx.tenantId !== null) await syncTenantHeartbeat(ctx.tenantId, base);
}
