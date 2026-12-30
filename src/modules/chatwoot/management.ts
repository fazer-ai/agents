import { z } from "zod";
import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { sweepCheckpoints } from "@/graph/checkpoint-sweep";
import { getCheckpointPool } from "@/graph/checkpointer";
import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import {
  isForeignKeyViolation,
  isUniqueViolation,
  violatedConstraintOf,
} from "@/lib/pg-error";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { isMonitoring } from "@/modules/agents/mode";
import { readAppointmentReminderConfig } from "@/modules/appointments/settings";
import { redactEndpoint } from "@/modules/audit/projection";
import { auditMutation } from "@/modules/audit/service";
import {
  classifyWidgetHealth,
  type WidgetHealth,
  type WidgetHealthStatus,
} from "@/modules/channel-redirect/link";
import { armHeldConversations, ourBotIds } from "@/modules/conversations/held";
import { isGoogleCalendar } from "@/modules/integrations/google-calendar-paths";
import type { TemplateDefinition } from "@/modules/service-window/service";
import { readAppointmentDeclaration } from "@/modules/tool-definitions/appointment";
import {
  switchOffVoiceRouting,
  syncVoiceInboxes,
} from "@/modules/voice-call/inboxes";
import {
  type AccountIdentityDeps,
  readAccountIdentities,
} from "./account-identity";
import {
  assertSafeChatwootUrl,
  ChatwootApiError,
  type ChatwootClient,
  fetchChatwootProfile,
  UNKNOWN_ACCESS_TOKEN,
} from "./client";
import { ensureDeliverySweep } from "./delivery-sweep";
import { type LoadChatwootClientDeps, loadChatwootClient } from "./instance";
import { chatwootAutoRepliesOutOfHours } from "./out-of-office";
import {
  type EnsuredAgentBot,
  ensureAgentBot,
  type RepointDeps,
  repointDeploymentBots,
} from "./provisioning";
import { ensureReconcileSweep } from "./reconcile-sweep";
import { invalidateRouteTokenCache } from "./route-token-cache";

// Chatwoot deployment + account + inbox management (per-tenant). A DEPLOYMENT (base URL + shared admin
// token, registered ONCE per tenant) holds the connection; ACCOUNTS (ChatwootInstance rows) hang off
// it and reuse its token. Tokens are write-only (encrypted at rest, never returned — DTOs expose only
// presence flags). There is NO explicit "provision the bot" step: the Agent Bot is created lazily on
// the first `bindInbox` (see ensureAgentBot). `syncInboxes` pulls the inbox list from Chatwoot
// (admin-token) into the mirror so an operator can see/bind inboxes before any message arrives.

// One Chatwoot account under the tenant's deployment. baseUrl and admin-token presence are
// deployment-level (see ChatwootDeploymentDto), not on the account DTO.
export interface ChatwootInstanceDto {
  id: string;
  accountId: number;
  accountName: string | null;
  // ISO timestamp when the account was soft-disconnected (rows kept for history), or null when active.
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const SELECT = {
  id: true,
  accountId: true,
  accountName: true,
  disconnectedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDto(r: {
  id: bigint;
  accountId: number;
  accountName: string | null;
  disconnectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): ChatwootInstanceDto {
  return {
    id: String(r.id),
    accountId: r.accountId,
    accountName: r.accountName,
    disconnectedAt: r.disconnectedAt ? r.disconnectedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

// The tenant's Chatwoot deployment (base URL + the shared admin/user token, entered once). The token
// is write-only; the DTO exposes only its presence.
export interface ChatwootDeploymentDto {
  id: string;
  baseUrl: string;
  // Null means the default: PUBLIC_URL for the webhook base, baseUrl for the public address.
  webhookBaseUrl: string | null;
  publicUrl: string | null;
  hasAdminToken: boolean;
  createdAt: string;
  updatedAt: string;
}

const DEPLOYMENT_SELECT = {
  id: true,
  baseUrl: true,
  webhookBaseUrl: true,
  publicUrl: true,
  adminToken: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDeploymentDto(r: {
  id: bigint;
  baseUrl: string;
  webhookBaseUrl: string | null;
  publicUrl: string | null;
  adminToken: string;
  createdAt: Date;
  updatedAt: Date;
}): ChatwootDeploymentDto {
  return {
    id: String(r.id),
    baseUrl: r.baseUrl,
    webhookBaseUrl: r.webhookBaseUrl,
    publicUrl: r.publicUrl,
    hasAdminToken: r.adminToken.length > 0,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function listChatwootInstances(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<ChatwootInstanceDto[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.chatwootInstance.findMany({ select: SELECT, orderBy: { id: "asc" } }),
  );
  return rows.map(toDto);
}

export async function getChatwootInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<ChatwootInstanceDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.chatwootInstance.findUnique({ where: { id }, select: SELECT }),
  );
  if (!row) {
    throw new NotFoundError(
      "chatwoot instance not found",
      "errors.chatwootInstanceNotFound",
    );
  }
  return toDto(row);
}

// ── deployment (the tenant's single Chatwoot connection) ──

// The tenant's deployment + its accounts. `deployment` is null when none is connected yet (the UI
// shows the connect form). `accounts` includes soft-disconnected ones (kept for history); the UI
// distinguishes them by disconnectedAt.
export async function getChatwootDeployment(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<{
  deployment: ChatwootDeploymentDto | null;
  accounts: ChatwootInstanceDto[];
}> {
  return runScopedOn(base, ctx, async (db) => {
    const dep = await db.chatwootDeployment.findFirst({
      select: DEPLOYMENT_SELECT,
    });
    const accounts = await db.chatwootInstance.findMany({
      select: SELECT,
      orderBy: { id: "asc" },
    });
    return {
      deployment: dep ? toDeploymentDto(dep) : null,
      accounts: accounts.map(toDto),
    };
  });
}

// Tear down the tenant's Chatwoot connection entirely — the irreversible "switch servers" path,
// hard-gated by the controller (SUPER_ADMIN + re-typed domain + password). Every account goes the way
// a removed one does, since one cascade of a real tenant outgrows the request's budget; then the
// deployment row, with the contacts no cascade reaches (the next deployment's would collide by
// chatwootContactId). The abandoned Chatwoot's bots are left as-is. Stopped anywhere between, the
// accounts stay disconnected and the same call finishes it. False when `missingOk` and none exists.
export async function disconnectChatwootDeployment(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
  deps: LoadChatwootClientDeps = {},
  { missingOk = false }: { missingOk?: boolean } = {},
): Promise<boolean> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const notFound = () =>
    new NotFoundError(
      "no chatwoot deployment connected",
      "errors.chatwootDeploymentNotFound",
    );
  // While the credentials still exist: the delete takes them with the inboxes. The accounts are
  // marked disconnected first, so a bind refuses them and every sync from then on, this one's or one
  // already in flight, writes the calls off.
  const claimed = await runScopedOn(base, ctx, async (db) => {
    // The deployment and then every account under it, before the counts: the outermost of the
    // module's three lock levels, so a sync or connect committing between the count and the claims
    // cannot add rows the count never mentioned (the deployment lock stops new accounts, the account
    // locks stop their inboxes moving).
    // TODO: an inbox mirrored by inbound traffic (`upsertInbox`, no account lock) can still land in
    // the same instant and be counted low; locking the delivery path for an audit number is not worth it.
    const [dep] = await db.$queryRaw<{ id: bigint; baseUrl: string }[]>`
      SELECT id, base_url AS "baseUrl" FROM chatwoot_deployments FOR NO KEY UPDATE`;
    if (!dep) return null;
    const accounts = await db.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM chatwoot_instances WHERE deployment_id = ${dep.id} ORDER BY id FOR NO KEY UPDATE`;
    // What goes with it, counted before anything is deleted (the widest destructive act the console
    // offers), and recorded by the transaction that deletes the deployment.
    const [inboxes, contacts] = await Promise.all([
      db.inbox.count(),
      db.contact.count(),
    ]);
    const claims =
      accounts.length === 0
        ? new Map<bigint, bigint>()
        : (
            await claimForRemoval(
              db,
              tenantId,
              accounts.map((a) => a.id),
            )
          ).generations;
    return {
      dep,
      claims,
      before: {
        id: String(dep.id),
        baseUrl: redactEndpoint(dep.baseUrl),
        accounts: accounts.length,
        inboxes,
        contacts,
      },
    };
  });
  if (!claimed) {
    if (missingOk) return false;
    throw notFound();
  }
  invalidateRouteTokenCache();
  await switchOffVoiceRouting(ctx, null, base, deps);
  const pending = [...claimed.claims];
  try {
    while (pending.length > 0) {
      const [id, generation] = pending[0] as [bigint, bigint];
      await emptyAndDeleteAccount(ctx, id, generation, base, deps);
      pending.shift();
    }
  } catch (err) {
    // The switch-off above covered every account, and the first one found reconnected stops the
    // teardown: the others not reached yet that were reconnected too get their calls back as well.
    // Best-effort, so the error that stopped the teardown is the one reported.
    try {
      const rows = await runScopedOn(
        base,
        ctx,
        (db) =>
          db.$queryRaw<{ id: bigint; generation: bigint | null }[]>`
          SELECT id, (EXTRACT(EPOCH FROM disconnected_at) * 1000000)::bigint AS generation
            FROM chatwoot_instances WHERE id IN (${Prisma.join(
              pending
                .slice(1)
                .map(([id]) => id)
                .concat([-1n]),
            )})`,
      );
      const back = rows
        .filter((r) => r.generation !== claimed.claims.get(r.id))
        .map((r) => r.id);
      if (back.length > 0) await resyncVoiceOf(ctx, back, base, deps);
    } catch (resyncErr) {
      logger.warn(
        "chatwoot: could not restore the calls of accounts reconnected during a disconnect: %s",
        (resyncErr as Error).message,
      );
    }
    throw err;
  }
  await runScopedOn(base, ctx, async (db) => {
    const [dep] = await db.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM chatwoot_deployments WHERE id = ${claimed.dep.id} FOR NO KEY UPDATE`;
    // A concurrent disconnect finished it.
    if (!dep) throw notFound();
    // Recorded before the delete: `audit_logs.tenant_id` cascades on the tenant, which is not what
    // is deleted here. An account connected since the claims goes with the deployment's cascade.
    await auditMutation(db, ctx, {
      action: "deployment.disconnect",
      target: `chatwoot_deployment:${claimed.dep.id}`,
      before: claimed.before,
    });
    await db.contact.deleteMany({});
    await db.chatwootDeployment.delete({ where: { id: claimed.dep.id } });
  });
  // NOTE: "Everything else" includes every ChatwootAgentBot of the tenant, two cascades down
  // (deployment -> instance -> bot), so this retires every route token the tenant owned.
  invalidateRouteTokenCache();
  return true;
}

// Canonicalize a Chatwoot base URL for storage + global uniqueness: lowercase the origin (URL parse
// already lowercases scheme/host) and strip a trailing slash, so "https://Chat.example.com/" and
// "https://chat.example.com" resolve to the same deployment. Falls back to a trailing-slash strip if
// the string somehow does not parse (the zod `.url()` makes that unreachable in practice).
export function normalizeChatwootBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    u.hash = "";
    u.search = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

// The two optional addresses of a connection, both absolute http(s) with no credentials, query or
// fragment (a bare `?` or `#` included, which `URL` reports as empty yet keeps when printed: the
// webhook mount appended to it would land in the query). Absent leaves the stored value; null or an
// empty string clears it back to the default. Stored canonical, without a trailing slash. The webhook
// base is not checked against the SSRF guard: the agents never call it, the Chatwoot does.
export function isCleanHttpBase(value: string): boolean {
  if (value.includes("?") || value.includes("#")) return false;
  try {
    const u = new URL(value);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.username === "" &&
      u.password === ""
    );
  } catch {
    return false;
  }
}

const optionalDeploymentUrl = z
  .union([z.string().max(2000), z.null()])
  .optional()
  .transform((v) =>
    v === undefined
      ? undefined
      : v === null || v.trim() === ""
        ? null
        : v.trim(),
  )
  .refine((v) => v == null || isCleanHttpBase(v), {
    message:
      "must be an absolute http(s) URL with no credentials, query or fragment",
  })
  .transform((v) =>
    v == null ? v : new URL(v).toString().replace(/\/+$/, ""),
  );

export const chatwootDeploymentConnectSchema = z
  .object({
    baseUrl: z.string().url().max(2000),
    adminToken: z.string().min(1).max(2000),
    webhookBaseUrl: optionalDeploymentUrl,
    publicUrl: optionalDeploymentUrl,
  })
  .strict();
export type ChatwootDeploymentConnectInput = z.input<
  typeof chatwootDeploymentConnectSchema
>;

// One tenant, one Chatwoot server: a connect naming a different base URL than the stored one is
// refused, and disconnecting is the only way to switch. The write and the preview both compare the
// normalized input here, which is also what gets stored, so they cannot disagree.
function assertNotADifferentDeployment(
  existing: { baseUrl: string } | null,
  wantedBaseUrl: string,
): void {
  if (existing && existing.baseUrl !== wantedBaseUrl) {
    throw new ConflictError(
      "this tenant is already connected to a different Chatwoot deployment; disconnect it first to switch servers",
      "errors.chatwootDifferentDeployment",
    );
  }
}

// The database half of `connectChatwootDeployment`'s verdict. ADVISORY, like the uniqueness checks:
// it reads outside the write's transaction, so a tenant with nothing connected here can have a
// deployment by the time the apply lands. What it buys is the refusal that actually happens — an
// operator pointing at a second server — arriving before the preview promises a connection, and
// before the apply spends a round trip validating credentials against a server it will not accept.
export async function assertDeploymentNotSwitching(
  ctx: TenantContext,
  baseUrl: string,
  base: PrismaClient = basePrisma,
): Promise<void> {
  const existing = await runScopedOn(base, ctx, (db) =>
    db.chatwootDeployment.findFirst({ select: { baseUrl: true } }),
  );
  assertNotADifferentDeployment(existing, baseUrl);
}

// What `connectChatwootDeployment` decides about its input before any database: the schema, the
// normalized base URL, and whether it may be reached at all (SSRF verdict, DNS included), so the MCP
// preview asks the same question the apply asks and cannot approve a URL the apply blocks. The
// credential probe stays in the apply: it is a call, which is why a preview cannot promise success.
export async function assertDeploymentConnectable(
  input: ChatwootDeploymentConnectInput,
) {
  const data = parseInput(chatwootDeploymentConnectSchema, input);
  data.baseUrl = normalizeChatwootBaseUrl(data.baseUrl);
  await assertSafeChatwootUrl(data.baseUrl); // DNS lookup OUTSIDE the tx
  return data;
}

// Connect (or re-point the token of) the tenant's Chatwoot deployment from a base URL + admin token,
// entered ONCE. Validates the pair by probing /profile (which also yields the reachable accounts) so a
// bad URL/token never persists. If a deployment already exists: same baseUrl ⇒ rotate the token
// (idempotent re-connect); different baseUrl ⇒ rejected (switching servers would orphan every
// account's per-deployment ids — a destructive teardown, not a connect). Returns the deployment + the
// accounts the token can reach (for the account pick-list). Network/SSRF happen OUTSIDE the tx.
export async function connectChatwootDeployment(
  ctx: TenantContext,
  input: ChatwootDeploymentConnectInput,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  deployment: ChatwootDeploymentDto;
  accounts: ChatwootAccountSummary[];
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const data = await assertDeploymentConnectable(input);
  let webhookMoved = false;
  // NOTE: before the credential round trip. The transaction below remains the authority; asking
  // early avoids sending the admin token to a server we are about to reject, and keeps the refusal
  // the same as the preview's ("different deployment", not "bad credentials").
  await assertDeploymentNotSwitching(ctx, data.baseUrl, base);
  // Validate the credentials (and discover accounts) before persisting anything.
  const accounts = await listChatwootAccounts(
    { baseUrl: data.baseUrl, token: data.adminToken },
    deps,
  );
  // The base URL is intentionally NOT unique across tenants — one Chatwoot server can back many
  // tenants (cross-tenant uniqueness is enforced per ACCOUNT, see connectAccount + serverKey).
  const deployment = await runScopedOn(base, ctx, async (db) => {
    const existing = await db.chatwootDeployment.findFirst({
      select: { id: true, baseUrl: true },
    });
    assertNotADifferentDeployment(existing, data.baseUrl);
    if (existing) {
      await db.$queryRaw`SELECT id FROM chatwoot_deployments WHERE id = ${existing.id} FOR NO KEY UPDATE`;
    }
    const stored = existing
      ? await db.chatwootDeployment.findUniqueOrThrow({
          where: { id: existing.id },
          select: { adminToken: true, webhookBaseUrl: true, publicUrl: true },
        })
      : null;
    const storedToken = stored ? readStoredToken(stored.adminToken) : null;
    const urls = {
      ...(data.webhookBaseUrl !== undefined
        ? { webhookBaseUrl: data.webhookBaseUrl }
        : {}),
      ...(data.publicUrl !== undefined ? { publicUrl: data.publicUrl } : {}),
    };
    const row = existing
      ? await db.chatwootDeployment.update({
          where: { id: existing.id },
          data: { adminToken: encryptJson(data.adminToken), ...urls },
          select: DEPLOYMENT_SELECT,
        })
      : await db.chatwootDeployment.create({
          data: {
            tenantId,
            baseUrl: data.baseUrl,
            adminToken: encryptJson(data.adminToken),
            ...urls,
          },
          select: DEPLOYMENT_SELECT,
        });
    const dto = toDeploymentDto(row);
    // NOTE: the server and how many accounts the token reached, never the token (a documented
    // raw-secret carve-out, `docs/mcp.md`, and this row outlives the deployment). A re-connect with
    // the same token is idempotent and records nothing; asked of the plaintext, because `encryptJson`
    // randomizes.
    if (existing === null) {
      await auditMutation(db, ctx, {
        action: "deployment.connect",
        target: `chatwoot_deployment:${dto.id}`,
        after: {
          id: dto.id,
          // NOTE: The ORIGIN, by the same rule every operator-entered URL answers to: this one is
          // typed by hand, `normalizeChatwootBaseUrl` keeps whatever path and userinfo came with
          // it, and the row outlives the deployment it names.
          baseUrl: redactEndpoint(dto.baseUrl),
          ...(dto.webhookBaseUrl
            ? { webhookBaseUrl: redactEndpoint(dto.webhookBaseUrl) }
            : {}),
          ...(dto.publicUrl
            ? { publicUrl: redactEndpoint(dto.publicUrl) }
            : {}),
          reachableAccounts: accounts.length,
        },
      });
    } else if (storedToken !== data.adminToken) {
      // NOTE: the action names the change, not the door: re-submitting against the connected
      // deployment changes only the admin token, the same write `rotateChatwootDeploymentToken`
      // records as `deployment.rotate_token`. Same write, same name, same projection (nothing about
      // either end of the token).
      await auditMutation(db, ctx, {
        action: "deployment.rotate_token",
        target: `chatwoot_deployment:${dto.id}`,
        after: { id: dto.id, adminTokenRotated: true },
      });
    }
    if (stored) {
      await auditUrlChange(db, ctx, dto, stored);
      if (stored.webhookBaseUrl !== dto.webhookBaseUrl) webhookMoved = true;
    }
    return dto;
  });
  if (webhookMoved) await repointDeploymentBots(tenantId, deps.repoint);
  return { deployment, accounts };
}

// Records a change to either address of the connection, origins only, by the rule every other
// operator-entered URL follows. Nothing is recorded when neither moved.
async function auditUrlChange(
  db: Parameters<Parameters<typeof runScopedOn>[2]>[0],
  ctx: TenantContext,
  dto: ChatwootDeploymentDto,
  before: { webhookBaseUrl: string | null; publicUrl: string | null },
): Promise<void> {
  if (
    before.webhookBaseUrl === dto.webhookBaseUrl &&
    before.publicUrl === dto.publicUrl
  )
    return;
  const origin = (u: string | null) => (u ? redactEndpoint(u) : null);
  await auditMutation(db, ctx, {
    action: "deployment.update_urls",
    target: `chatwoot_deployment:${dto.id}`,
    before: {
      webhookBaseUrl: origin(before.webhookBaseUrl),
      publicUrl: origin(before.publicUrl),
    },
    after: {
      webhookBaseUrl: origin(dto.webhookBaseUrl),
      publicUrl: origin(dto.publicUrl),
    },
  });
}

export const chatwootDeploymentUpdateSchema = z
  .object({
    // A new address for the same Chatwoot (a domain change); verified by `verifyBaseUrlMove`.
    baseUrl: z.string().url().max(2000).optional(),
    adminToken: z.string().min(1).max(2000).optional(),
    webhookBaseUrl: optionalDeploymentUrl,
    publicUrl: optionalDeploymentUrl,
  })
  .strict();
export type ChatwootDeploymentUpdateInput = z.input<
  typeof chatwootDeploymentUpdateSchema
>;

function differentInstallationError(): AppError {
  return new AppError(
    "This URL points to another Chatwoot; to switch instances, create a new connection.",
    422,
    "errors.chatwootDifferentInstallation",
    undefined,
    "baseUrl",
  );
}

function profileUserId(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  return typeof id === "number"
    ? id
    : typeof id === "string" && /^\d+$/.test(id)
      ? Number(id)
      : null;
}

function profileUnreachedError(): AppError {
  return new AppError(
    "could not reach Chatwoot with the provided URL/token",
    502,
    "errors.chatwootProfileFailed",
  );
}

// Chatwoot's own answer to a token it has no row for: 401 with `UNKNOWN_ACCESS_TOKEN` as the error,
// from `authenticate_access_token!`. A 401 with any other body may come from a proxy or from a server that
// is not Chatwoot at all, so it proves nothing about which installation the address reaches.
function isUnknownTokenRefusal(err: unknown): boolean {
  return (
    err instanceof ChatwootApiError &&
    err.status === 401 &&
    err.reason === UNKNOWN_ACCESS_TOKEN
  );
}

// Whether a new base URL is the same Chatwoot the connection already talks to, before anything is
// written: the address passes the connection's SSRF guard, the SAVED token is accepted there (a token
// is a secret of one installation, so this is what ties the two addresses; matching numeric ids are
// not, since every installation has a user 1 and an account 1), a new token answers there as the same
// user, and every connected account is still there under its id. Read-only: the preview asks it too.
export async function verifyBaseUrlMove(
  ctx: TenantContext,
  rawBaseUrl: string,
  newToken: string | undefined,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{ baseUrl: string; from: string; changed: boolean }> {
  const baseUrl = normalizeChatwootBaseUrl(rawBaseUrl);
  const dep = await runScopedOn(base, ctx, async (db) => {
    const row = await db.chatwootDeployment.findFirst({
      select: { id: true, baseUrl: true, adminToken: true },
    });
    if (!row) return null;
    const accounts = await db.chatwootInstance.findMany({
      where: { deploymentId: row.id },
      select: { accountId: true, disconnectedAt: true },
    });
    return {
      ...row,
      accountIds: accounts
        .filter((a) => a.disconnectedAt === null)
        .map((a) => a.accountId),
      allAccountIds: accounts.map((a) => a.accountId),
    };
  });
  if (!dep) {
    throw new NotFoundError(
      "no chatwoot deployment connected",
      "errors.chatwootDeploymentNotFound",
    );
  }
  const from = dep.baseUrl;
  if (baseUrl === normalizeChatwootBaseUrl(from))
    return { baseUrl, from, changed: false };
  await assertSafeChatwootUrl(baseUrl); // DNS lookup OUTSIDE any tx
  const savedToken = readStoredToken(dep.adminToken);
  const token = newToken ?? savedToken;
  const fetchProfile = deps.fetchProfile ?? fetchChatwootProfile;
  // A profile with its user id, or a refusal that says what answered. A success that is not a
  // profile (an empty body, `null`, an object without an id) proves no installation either way.
  const probe = async (t: string) => {
    let raw: unknown;
    try {
      raw = await fetchProfile({ baseUrl, token: t });
    } catch (err) {
      // NOTE: only a Chatwoot that has no row for the SAVED token says it is another installation.
      // A new token it refuses is a token error, and anything else is an address that did not answer.
      if (t === savedToken && isUnknownTokenRefusal(err))
        throw differentInstallationError();
      throw profileUnreachedError();
    }
    const userId = profileUserId(raw);
    if (userId === null) throw profileUnreachedError();
    return { raw, userId };
  };
  const after = await probe(token);
  const viaSaved = token === savedToken ? after : await probe(savedToken);
  if (after.userId !== viaSaved.userId) throw differentInstallationError();
  const reachable = new Set(parseChatwootAccounts(after.raw).map((a) => a.id));
  if (dep.accountIds.some((id) => !reachable.has(id)))
    throw differentInstallationError();
  // No other tenant may hold one of these accounts through the new address.
  if (ctx.tenantId !== null)
    await assertAccountsNotTakenByAnotherTenant(
      base,
      ctx.tenantId,
      [baseUrl],
      dep.allAccountIds,
    );
  return { baseUrl, from, changed: true };
}

// Edit the connection: rotate the admin token (validated against the live deployment, as before)
// and/or set the two optional addresses. A new webhook base moves every live bot of the deployment
// onto it right away, so the operator does not have to re-bind each inbox.
export async function updateChatwootDeployment(
  ctx: TenantContext,
  input: ChatwootDeploymentUpdateInput,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<ChatwootDeploymentDto> {
  const data = parseInput(chatwootDeploymentUpdateSchema, input);
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  // A new base URL is verified first, network included, and nothing is written when it is refused.
  // When it moves, a new token goes with it in the same write: rotating first would validate the
  // token against the old address, which a domain change may have retired.
  const move =
    data.baseUrl === undefined
      ? null
      : await verifyBaseUrlMove(ctx, data.baseUrl, data.adminToken, deps, base);
  const moving = move?.changed === true;
  let dto: ChatwootDeploymentDto | null = null;
  if (data.adminToken !== undefined && !moving) {
    dto = await rotateChatwootDeploymentToken(ctx, data.adminToken, deps, base);
  }
  if (
    !moving &&
    data.webhookBaseUrl === undefined &&
    data.publicUrl === undefined
  ) {
    if (dto) return dto;
    throw nothingToChangeError();
  }
  let webhookMoved = false;
  const updated = await runScopedOn(base, ctx, async (db) => {
    const dep = await db.chatwootDeployment.findFirst({ select: { id: true } });
    if (!dep) {
      throw new NotFoundError(
        "no chatwoot deployment connected",
        "errors.chatwootDeploymentNotFound",
      );
    }
    await db.$queryRaw`SELECT id FROM chatwoot_deployments WHERE id = ${dep.id} FOR NO KEY UPDATE`;
    const before = await db.chatwootDeployment.findUniqueOrThrow({
      where: { id: dep.id },
      select: {
        baseUrl: true,
        serverKey: true,
        formerBaseUrls: true,
        webhookBaseUrl: true,
        publicUrl: true,
      },
    });
    if (moving && move && before.baseUrl !== move.from) {
      throw new ConflictError(
        "the connection changed while the new address was being checked; try again",
        "errors.chatwootDeploymentChanged",
      );
    }
    const row = await db.chatwootDeployment.update({
      where: { id: dep.id },
      data: {
        // The accounts stay reserved under the key they were claimed with: pinned here, so the old
        // address keeps them for every other tenant while the new one is checked by base URL.
        ...(moving && move
          ? {
              baseUrl: move.baseUrl,
              serverKey: deploymentServerKey(before),
              formerBaseUrls: [
                ...new Set([
                  ...before.formerBaseUrls,
                  normalizeChatwootBaseUrl(before.baseUrl),
                ]),
              ],
            }
          : {}),
        ...(moving && data.adminToken !== undefined
          ? { adminToken: encryptJson(data.adminToken) }
          : {}),
        ...(data.webhookBaseUrl !== undefined
          ? { webhookBaseUrl: data.webhookBaseUrl }
          : {}),
        ...(data.publicUrl !== undefined ? { publicUrl: data.publicUrl } : {}),
      },
      select: DEPLOYMENT_SELECT,
    });
    if (moving && move) {
      await auditMutation(db, ctx, {
        action: "deployment.update_base_url",
        target: `chatwoot_deployment:${dep.id}`,
        before: { baseUrl: redactEndpoint(before.baseUrl) },
        after: {
          baseUrl: redactEndpoint(move.baseUrl),
          ...(data.adminToken !== undefined ? { adminTokenRotated: true } : {}),
        },
      });
    }
    const next = toDeploymentDto(row);
    await auditUrlChange(db, ctx, next, before);
    webhookMoved = before.webhookBaseUrl !== next.webhookBaseUrl;
    return next;
  });
  if (webhookMoved) await repointDeploymentBots(tenantId, deps.repoint);
  return updated;
}

// The stored admin token as plaintext, only ever compared. `decryptJson` may throw, like every other
// reader of these columns: swallowing it would only fix the comparison, while the client loader,
// the webhook and the disconnect still throw, so connect would report success on a broken deployment.
function readStoredToken(blob: string): string {
  const v = decryptJson(blob);
  if (typeof v !== "string") {
    throw new AppError("stored Chatwoot admin token is not a string", 500);
  }
  return v;
}

function nothingToChangeError(): AppError {
  return new AppError(
    "Nothing to change: send a new base URL, admin token, webhookBaseUrl or publicUrl.",
    422,
    "errors.chatwootDeploymentNothingToChange",
  );
}

// What `updateChatwootDeployment` refuses before it writes, asked read-only so the MCP preview
// refuses the same calls: an unchanged address with nothing else sent, and a token the live
// deployment does not accept.
export async function previewChatwootDeploymentUpdate(
  ctx: TenantContext,
  data: ChatwootDeploymentUpdateInput,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{ baseUrl: string | null }> {
  const dep = await assertDeploymentConnected(ctx, base);
  const move =
    data.baseUrl === undefined
      ? null
      : await verifyBaseUrlMove(ctx, data.baseUrl, data.adminToken, deps, base);
  const moving = move?.changed === true;
  if (data.adminToken !== undefined && !moving)
    await listChatwootAccounts(
      { baseUrl: dep.baseUrl, token: data.adminToken },
      deps,
    );
  if (
    !moving &&
    data.adminToken === undefined &&
    data.webhookBaseUrl === undefined &&
    data.publicUrl === undefined
  )
    throw nothingToChangeError();
  return { baseUrl: moving ? (move?.baseUrl ?? null) : null };
}

// Rotate the deployment's admin token (the operator pasted a new one). Validated by a /profile probe
// before it persists. Affects every account under the deployment (they share it).
export async function rotateChatwootDeploymentToken(
  ctx: TenantContext,
  adminToken: string,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<ChatwootDeploymentDto> {
  const token = parseInput(
    z.string().min(1).max(2000),
    adminToken,
    "adminToken",
  );
  const dep = await runScopedOn(base, ctx, (db) =>
    db.chatwootDeployment.findFirst({ select: { id: true, baseUrl: true } }),
  );
  if (!dep) {
    throw new NotFoundError(
      "no chatwoot deployment connected",
      "errors.chatwootDeploymentNotFound",
    );
  }
  // Validate the new token against the live deployment before persisting it.
  await listChatwootAccounts({ baseUrl: dep.baseUrl, token }, deps);
  return runScopedOn(base, ctx, async (db) => {
    // NOTE: LOCKED before the token is read, or two identical rotations both read the old value and
    // both record a rotation only one of them performed.
    await db.$queryRaw`SELECT id FROM chatwoot_deployments WHERE id = ${dep.id} FOR NO KEY UPDATE`;
    const current = await db.chatwootDeployment.findUniqueOrThrow({
      where: { id: dep.id },
      select: { adminToken: true },
    });
    const row = await db.chatwootDeployment.update({
      where: { id: dep.id },
      data: { adminToken: encryptJson(token) },
      select: DEPLOYMENT_SELECT,
    });
    const dto = toDeploymentDto(row);
    // That it moved, never to or from what: a row keeping either end would outlive the
    // rotation. Asked of the plaintext, since `encryptJson` randomizes and a ciphertext comparison
    // would report a rotation on every retry.
    const moved = readStoredToken(current.adminToken) !== token;
    if (moved) {
      await auditMutation(db, ctx, {
        action: "deployment.rotate_token",
        target: `chatwoot_deployment:${dto.id}`,
        after: { id: dto.id, adminTokenRotated: true },
      });
    }
    return dto;
  });
}

// Re-list the accounts the deployment's STORED token can reach (for the "manage accounts" editor — no
// token re-entry). Uses the saved baseUrl + decrypted token. 502 (via listChatwootAccounts) when
// Chatwoot is unreachable.
export async function listDeploymentAccounts(
  ctx: TenantContext,
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<ChatwootAccountSummary[]> {
  const dep = await runScopedOn(base, ctx, (db) =>
    db.chatwootDeployment.findFirst({
      select: {
        baseUrl: true,
        adminToken: true,
        serverKey: true,
        formerBaseUrls: true,
      },
    }),
  );
  if (!dep) {
    throw new NotFoundError(
      "no chatwoot deployment connected",
      "errors.chatwootDeploymentNotFound",
    );
  }
  const accounts = await listChatwootAccounts(
    { baseUrl: dep.baseUrl, token: decryptJson<string>(dep.adminToken) },
    deps,
  );
  // Annotate each account with who already owns it across the fleet (a shared server can back many
  // tenants). Superuser read so the picker can flag accounts taken by OTHER tenants (blocked) vs the
  // current tenant's own (reconnectable). Surfacing other tenants' names is fine — this path is
  // SUPER_ADMIN-only (see chatwoot-admin.controller + the mcp:admin gate).
  const claims = await listAccountClaims(
    base,
    deploymentAddresses(dep),
    ctx.tenantId,
  );
  return accounts.map((a) => ({ ...a, claim: claims.get(a.id) ?? null }));
}

// Map of accountId → owning-tenant claim for every ChatwootInstance on this server (active OR
// soft-disconnected — a paused account still belongs to its tenant). Superuser (cross-tenant).
// The key a deployment's accounts are reserved under: the address it was first connected on, pinned
// when its base URL moves (`serverKey`), else its base URL.
function deploymentServerKey(dep: {
  baseUrl: string;
  serverKey?: string | null;
}): string {
  return dep.serverKey ?? normalizeChatwootBaseUrl(dep.baseUrl);
}

// Every address a deployment answers on: its pinned key, its current base URL and every base URL a
// move left behind.
// Claims are read across all of them, so an account reserved under either one is found.
function deploymentAddresses(dep: {
  baseUrl: string;
  serverKey?: string | null;
  formerBaseUrls?: string[];
}): string[] {
  return [
    ...new Set([
      deploymentServerKey(dep),
      normalizeChatwootBaseUrl(dep.baseUrl),
      ...(dep.formerBaseUrls ?? []),
    ]),
  ];
}

// An account is reserved under a deployment's key AND under its current base URL: a deployment that
// moved answers on both, so a tenant connecting through either address finds the claim.
function claimedOn(addresses: string[]) {
  return {
    OR: [
      { serverKey: { in: addresses } },
      { deployment: { baseUrl: { in: addresses } } },
      { deployment: { formerBaseUrls: { hasSome: addresses } } },
    ],
  };
}

async function listAccountClaims(
  base: PrismaClient,
  addresses: string[],
  currentTenantId: bigint | null,
): Promise<Map<number, ChatwootAccountClaim>> {
  return asSuperAdminOn(base, async (db) => {
    const rows = await db.chatwootInstance.findMany({
      where: claimedOn(addresses),
      select: { accountId: true, tenantId: true },
    });
    const names = new Map<bigint, string>();
    if (rows.length > 0) {
      const tenants = await db.tenant.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
        select: { id: true, name: true },
      });
      for (const t of tenants) names.set(t.id, t.name);
    }
    const out = new Map<number, ChatwootAccountClaim>();
    for (const r of rows) {
      out.set(r.accountId, {
        tenantId: String(r.tenantId),
        tenantName: names.get(r.tenantId) ?? null,
        isCurrent: currentTenantId !== null && r.tenantId === currentTenantId,
      });
    }
    return out;
  });
}

// Internal: connect ONE account under the deployment (create, or reactivate a soft-disconnected row).
// No network, no token (those live on the deployment); scoped. Returns the local instance id so the
// caller can sync its inboxes, and whether this call is the one that put the account under the
// fleet: a concurrent request may have connected it first, and then this one changed nothing.
// accountName comes from the /profile probe (best-effort display only).
async function connectAccount(
  ctx: TenantContext,
  deploymentId: bigint,
  accountId: number,
  accountName: string | null,
  accountCreatedAt: Date,
  serverKey: string,
  addresses: string[],
  base: PrismaClient,
): Promise<{ id: bigint; changed: boolean }> {
  const tenantId = ctx.tenantId;
  if (tenantId === null) throw new AppError("tenant required", 400);
  // A Chatwoot account belongs to ONE tenant fleet-wide. RLS hides another tenant's claim from the
  // scoped tx below, so pre-check cross-tenant (superuser read) for a friendly error; the unique
  // index on (accountId, accountCreatedAt) is the race-safe backstop, whatever address each side used.
  await assertAccountsNotTakenByAnotherTenant(
    base,
    tenantId,
    addresses,
    [accountId],
    new Map([[accountId, accountCreatedAt]]),
  );
  const result = await runScopedOn(base, ctx, async (db) => {
    // NOTE: the deployment row first, outermost of the three (deployment, account, inboxes), so the
    // module locks in one order. It also keeps the disconnect's count honest: locking existing
    // accounts cannot block a new one being inserted, and this lock can.
    await db.$queryRaw`SELECT id FROM chatwoot_deployments WHERE id = ${deploymentId} FOR NO KEY UPDATE`;
    const existing = await db.chatwootInstance.findFirst({
      where: { accountId },
      select: { id: true },
    });
    if (existing) {
      // One conditional write decides the row: two overlapping requests both read the account
      // as disconnected under read-committed, and an unconditional update would record a second
      // `instance.connect`. With the condition in the `where`, the loser re-evaluates after the first
      // commits and matches nothing. The metadata rides inside the condition, so the loser does not
      // move `accountName` unrecorded.
      const { count } = await db.chatwootInstance
        .updateMany({
          where: { id: existing.id, disconnectedAt: { not: null } },
          data: {
            disconnectedAt: null,
            deploymentId,
            accountName,
            accountCreatedAt,
            serverKey,
          },
        })
        .catch((err: unknown) => {
          throw isUniqueViolation(err) ? accountTakenError() : err;
        });
      if (count > 0) {
        // NOTE: in this transaction, not with the choice that asked for it: `setConnectedAccounts`
        // connects one account per iteration, and a crash between two must not leave one handled and
        // unrecorded. The disconnect side records a row per account the same way.
        await auditMutation(db, ctx, {
          action: "instance.connect",
          target: `chatwoot_instance:${existing.id}`,
          after: { id: String(existing.id), accountId, accountName },
        });
        return { id: existing.id, reconnected: true, changed: true };
      }
      // Zero has two causes. Either the row is already connected (another request won, no
      // change is right), or `removeChatwootInstance` deleted it (it locks the instance while this
      // holds the deployment, so nothing serializes them). Reading zero as the first would return a
      // dead id and have `setConnectedAccounts` sync and report it. Ask again: still there is
      // idempotent success, gone means the create below is what the caller asked for.
      const stillThere = await db.chatwootInstance.findUnique({
        where: { id: existing.id },
        select: { id: true },
      });
      if (stillThere) {
        return { id: existing.id, reconnected: false, changed: false };
      }
    }
    try {
      const row = await db.chatwootInstance.create({
        data: {
          tenantId,
          deploymentId,
          accountId,
          accountName,
          accountCreatedAt,
          serverKey,
        },
        select: { id: true },
      });
      await auditMutation(db, ctx, {
        action: "instance.connect",
        target: `chatwoot_instance:${row.id}`,
        after: { id: String(row.id), accountId, accountName },
      });
      return { id: row.id, reconnected: false, changed: true };
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw accountTakenError();
      }
      throw err;
    }
  });
  // NOTE: after the commit, never inside: the receiver caches refusals for a disconnected instance by
  // route token, and clearing before `disconnectedAt` commits lets an event re-cache the refusal.
  if (result.reconnected) invalidateRouteTokenCache();
  // NOTE: arm the stranded-delivery sweep here too, not only at boot: a first-run install has no
  // tenants at boot, and connecting an account is when a tenant can first strand a delivery.
  // Idempotent and best-effort (the connection must not fail over it; the next boot arms it).
  try {
    await ensureDeliverySweep(tenantId, base);
  } catch (err) {
    logger.warn(
      { tenantId: String(tenantId), err },
      "delivery sweep arm failed on Chatwoot connect; continuing",
    );
  }
  // The reconciliation from Chatwoot, for the same reason and with the same discipline.
  try {
    await ensureReconcileSweep(tenantId, base);
  } catch (err) {
    logger.warn(
      { tenantId: String(tenantId), err },
      "reconcile sweep arm failed on Chatwoot connect; continuing",
    );
  }
  return { id: result.id, changed: result.changed };
}

function accountTakenError(): ConflictError {
  return new ConflictError(
    "this Chatwoot account is already connected to another tenant; one account belongs to a single tenant",
    "errors.chatwootAccountTaken",
  );
}

// Cross-tenant guard (superuser read bypasses RLS): rejects claiming a (serverKey, accountId) that a
// different tenant owns; the same tenant reconnecting its own account is excluded by tenantId. It
// takes the whole set (one privileged transaction per element over an uncapped array would be
// wasteful) but queries in chunks: each id is a bind parameter and Postgres caps them at 32767, so
// one `IN` crashes on input the published schema accepts. Chunking grows the query count, not its
// width. A realistic call is one chunk.
const CLAIM_CHECK_CHUNK = 1000;

async function assertAccountsNotTakenByAnotherTenant(
  base: PrismaClient,
  tenantId: bigint,
  addresses: string[],
  accountIds: number[],
  identities: Map<number, Date> = new Map(),
): Promise<void> {
  if (accountIds.length === 0) return;
  // The chunks share ONE transaction. Chunking to dodge the parameter ceiling would otherwise
  // hand back the per-element privileged transaction this function was written to remove, just
  // divided by a thousand.
  const taken = await asSuperAdminOn(base, async (db) => {
    for (let i = 0; i < accountIds.length; i += CLAIM_CHECK_CHUNK) {
      const chunk = accountIds.slice(i, i + CLAIM_CHECK_CHUNK);
      const sameAccount = chunk.flatMap((accountId) => {
        const accountCreatedAt = identities.get(accountId);
        return accountCreatedAt ? [{ accountId, accountCreatedAt }] : [];
      });
      const hit = await db.chatwootInstance.findFirst({
        where: {
          tenantId: { not: tenantId },
          OR: [
            { ...claimedOn(addresses), accountId: { in: chunk } },
            ...sameAccount,
          ],
        },
        select: { id: true },
      });
      if (hit) return hit;
    }
    return null;
  });
  if (taken) throw accountTakenError();
}

// What `setConnectedAccounts` decides before it writes or calls anything: the tenant has a
// deployment, and every account it was handed is claimable (not owned by another tenant). Split out
// so the MCP preview asks the same question the apply asks; both halves, because a preflight that
// covers part of its core's judgement reads exactly like one that covers all of it.
export async function assertAccountsClaimable(
  ctx: TenantContext,
  accountIds: number[],
  base: PrismaClient = basePrisma,
): Promise<{
  id: bigint;
  baseUrl: string;
  serverKey: string | null;
  formerBaseUrls: string[];
}> {
  const dep = await assertDeploymentConnected(ctx, base);
  const tenantId = ctx.tenantId;
  if (tenantId === null) throw new AppError("tenant required", 400);
  await assertAccountsNotTakenByAnotherTenant(
    base,
    tenantId,
    deploymentAddresses(dep),
    [...new Set(accountIds)],
  );
  return dep;
}

// Everything `setConnectedAccounts` asks before it writes, so the MCP preview asks the same: the
// claim check by address, the bound by the deployment's own account list (one probe, also the source
// of display names; a failed probe means null names and the fallback cap), then the identity of each
// account not yet active for this tenant, read from Chatwoot, and the claim check by identity.
export async function planAccountClaims(
  ctx: TenantContext,
  accountIds: number[],
  deps: ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  wanted: number[];
  dep: Awaited<ReturnType<typeof assertDeploymentConnected>>;
  nameById: Map<number, string>;
  identities: Map<number, Date>;
}> {
  const tenantId = ctx.tenantId;
  if (tenantId === null) throw new AppError("tenant required", 400);
  const wanted = [...new Set(accountIds)];
  const dep = await assertAccountsClaimable(ctx, wanted, base);
  let nameById = new Map<number, string>();
  let reported: number[] | null = null;
  try {
    const summaries = await listDeploymentAccounts(ctx, deps, base);
    nameById = new Map(summaries.map((s) => [s.id, s.name]));
    reported = summaries.map((s) => s.id);
  } catch {
    // probe failed — proceed with null names (the operator picked these ids deliberately)
  }
  assertAccountsSelectable(wanted, reported);
  const { active, adminToken } = await runScopedOn(base, ctx, async (db) => ({
    active: await db.chatwootInstance.findMany({
      where: { disconnectedAt: null },
      select: { accountId: true },
    }),
    adminToken: (
      await db.chatwootDeployment.findUniqueOrThrow({
        where: { id: dep.id },
        select: { adminToken: true },
      })
    ).adminToken,
  }));
  const activeIds = new Set(active.map((a) => a.accountId));
  const toClaim = wanted.filter((id) => !activeIds.has(id));
  const identities = await readAccountIdentities(
    { baseUrl: dep.baseUrl, token: readStoredToken(adminToken) },
    toClaim,
    deps,
  );
  await assertAccountsNotTakenByAnotherTenant(
    base,
    tenantId,
    deploymentAddresses(dep),
    toClaim,
    identities,
  );
  return { wanted, dep, nameById, identities };
}

// The tenant's connected deployment, or the refusal every account operation owes its caller.
export async function assertDeploymentConnected(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<{
  id: bigint;
  baseUrl: string;
  serverKey: string | null;
  formerBaseUrls: string[];
}> {
  const dep = await runScopedOn(base, ctx, (db) =>
    db.chatwootDeployment.findFirst({
      select: {
        id: true,
        baseUrl: true,
        serverKey: true,
        formerBaseUrls: true,
      },
    }),
  );
  if (!dep) {
    throw new NotFoundError(
      "no chatwoot deployment connected",
      "errors.chatwootDeploymentNotFound",
    );
  }
  return dep;
}

// The bound on `account_ids` is the deployment's own account list: each id not yet active costs a
// row and two sequential HTTP calls, and an id outside `GET /api/v1/profile` is an account the token
// cannot operate (Chatwoot answers 401). `reported === null` is a failed probe and stays fail-open
// (an outage must not refuse ids the operator picked), capped by this number, which is not on the
// published schema so it stays a net rather than the contract.
const UNREPORTED_ACCOUNTS_FALLBACK_MAX = 500;

export function assertAccountsSelectable(
  wanted: number[],
  reported: number[] | null,
): void {
  if (reported === null) {
    if (wanted.length > UNREPORTED_ACCOUNTS_FALLBACK_MAX) {
      throw new AppError(
        `too many account_ids (${wanted.length}); this deployment's account list could not be read, so the request is capped at ${UNREPORTED_ACCOUNTS_FALLBACK_MAX}`,
        400,
        "errors.chatwootTooManyAccounts",
        {
          count: String(wanted.length),
          max: String(UNREPORTED_ACCOUNTS_FALLBACK_MAX),
        },
      );
    }
    return;
  }
  const known = new Set(reported);
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    // The first few, not all of them. The message is read by a person, and a caller that sent
    // forty thousand ids does not need forty thousand back to learn what went wrong.
    const shown = unknown.slice(0, 5).join(", ");
    const rest = unknown.length > 5 ? ` (and ${unknown.length - 5} more)` : "";
    throw new AppError(
      `this deployment does not report account(s) ${shown}${rest}`,
      400,
      "errors.chatwootAccountNotOnDeployment",
      { accounts: `${shown}${rest}` },
    );
  }
}

// Apply the operator's account selection as a diff against the currently-connected accounts:
//   - newly-selected ⇒ connect (create/reactivate) + best-effort inbox sync;
//   - de-selected active account ⇒ soft-disconnect (unbinds agents, keeps history).
// Account names come from the deployment's /profile probe so the caller never has to trust the client.
// All network (probe, sync, unbind) runs outside the scoped writes.
export async function setConnectedAccounts(
  ctx: TenantContext,
  accountIds: number[],
  deps: LoadChatwootClientDeps & ListAccountsDeps = {},
  base: PrismaClient = basePrisma,
): Promise<ChatwootInstanceDto[]> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const { wanted, dep, nameById, identities } = await planAccountClaims(
    ctx,
    accountIds,
    deps,
    base,
  );
  const serverKey = deploymentServerKey(dep);
  const current = await runScopedOn(base, ctx, (db) =>
    db.chatwootInstance.findMany({
      select: { id: true, accountId: true, disconnectedAt: true },
    }),
  );
  const activeIds = new Set(
    current.filter((c) => c.disconnectedAt === null).map((c) => c.accountId),
  );
  // Whether this invocation is the one that moved the set. Each write below decides it for itself,
  // because the snapshot above cannot: two identical requests read the same `activeIds`, and only
  // one of them gets to change a row.
  let moved = false;
  // Disconnect active accounts the operator removed from the selection.
  for (const c of current) {
    if (c.disconnectedAt === null && !wanted.includes(c.accountId)) {
      if (await softDisconnectChatwootInstance(ctx, c.id, base, deps))
        moved = true;
    }
  }
  // Connect (create/reactivate) the newly-selected accounts + best-effort inbox sync.
  for (const accountId of wanted) {
    if (activeIds.has(accountId)) continue; // already active — nothing to do
    const accountCreatedAt = identities.get(accountId);
    // NOTE: only when it was already active as the plan read it, then disconnected in between.
    if (!accountCreatedAt) continue;
    const { id, changed } = await connectAccount(
      ctx,
      dep.id,
      accountId,
      nameById.get(accountId) ?? null,
      accountCreatedAt,
      serverKey,
      deploymentAddresses(dep),
      base,
    );
    if (changed) moved = true;
    try {
      await syncInboxes(ctx, id, deps, base);
    } catch {
      // best-effort: inboxes can be synced manually later
    }
  }
  const instances = await listChatwootInstances(ctx, base);
  // NOTE: the choice as one row, on top of the per-account rows (they are different facts), and only
  // when the set moved, decided by the writes, not the snapshot: a re-submitted form skips both
  // loops, and of two overlapping copies only the one whose conditional write matched changed
  // anything.
  if (moved) {
    // NOTE: best-effort, the only row in this family that is: the writes it summarizes are N
    // transactions by design, and the selection has already been applied, so failing the request
    // would report a change as a failure. The per-account rows are the durable record.
    try {
      await runScopedOn(base, ctx, (db) =>
        auditMutation(db, ctx, {
          action: "deployment.set_accounts",
          target: `chatwoot_deployment:${dep.id}`,
          after: {
            accountIds: wanted,
            connected: instances.filter((a) => a.disconnectedAt === null)
              .length,
          },
        }),
      );
    } catch (err) {
      logger.error(
        { err, tenantId: String(ctx.tenantId), deploymentId: String(dep.id) },
        "chatwoot: the account selection was applied and its audit row was not",
      );
    }
  }
  return instances;
}

// Soft-disconnect an account: unbind every agent from its inboxes (detaching the persona bots in
// Chatwoot so it STOPS delivering events to our webhook) and stamp disconnectedAt. The rows are KEPT
// so history and the dashboard stay intact; the webhook/runtime then ignore the account. Best-effort
// on the Chatwoot side: an unreachable deployment still gets the local unbind and stamp. Returns
// whether THIS call stamped it (a retry or the loser of two overlapping requests gets `false`).
export async function softDisconnectChatwootInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  deps: LoadChatwootClientDeps = {},
): Promise<boolean> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const inst = await runScopedOn(base, ctx, (db) =>
    db.chatwootInstance.findUnique({
      where: { id },
      select: { id: true, accountId: true, disconnectedAt: true },
    }),
  );
  if (!inst) {
    throw new NotFoundError(
      "chatwoot instance not found",
      "errors.chatwootInstanceNotFound",
    );
  }
  // One transaction for the three local writes (clear bindings, stamp, audit row), so a
  // failure cannot leave inboxes bound to nobody on an account still marked active.
  const { stamped, detach, voiceOff } = await runScopedOn(
    base,
    ctx,
    async (db) => {
      // NOTE: the account row first, before any inbox: `syncInboxes` takes the same lock then upserts
      // inboxes, and the other order is an ABBA deadlock. NO KEY UPDATE, not FOR UPDATE (module-wide):
      // an INSERT whose foreign key points here takes KEY SHARE, which FOR UPDATE conflicts with, so
      // the webhook mirror inserting a conversation would deadlock with this. NO KEY UPDATE still
      // excludes itself and ordinary UPDATEs, all the serialization needed.
      await db.$queryRaw`SELECT id FROM chatwoot_instances WHERE id = ${id} FOR NO KEY UPDATE`;
      // `RETURNING`, so the bindings removed are the same set the detach walks, and the count is
      // that set. Listed first and cleared after, a bind in between would leave an inbox unbound here
      // with its bot still attached in Chatwoot. `agent_id IS NOT NULL` makes the write its own filter.
      // biome-ignore lint/plugin/one-conversation-responder: disconnecting the account unbinds every inbox of it.
      const unbound = await db.$queryRaw<{ chatwoot_inbox_id: number }[]>`
      UPDATE inboxes
         SET agent_id = NULL, updated_at = now()
       WHERE tenant_id = ${tenantId}
         AND chatwoot_instance_id = ${id}
         AND agent_id IS NOT NULL
      RETURNING chatwoot_inbox_id`;
      // The voice agents too: the fork would keep routing the calls here, where a disconnected
      // account's route answers nothing. The fork is told after the commit, like the detach below.
      const voiceUnbound = await db.$queryRaw<{ id: bigint }[]>`
      UPDATE inboxes
         SET voice_agent_id = NULL, updated_at = now()
       WHERE tenant_id = ${tenantId}
         AND chatwoot_instance_id = ${id}
         AND voice_agent_id IS NOT NULL
      RETURNING id`;
      // The stamp and row only where the account was still active, decided by the write: a retry
      // would otherwise move the stamp, and two overlapping requests both read `null`.
      const { count } = await db.chatwootInstance.updateMany({
        where: { id, disconnectedAt: null },
        data: { disconnectedAt: new Date() },
      });
      // NOTE: or the unbind, since clearing a binding is a mutation either way: a bind passing its
      // check while the disconnect commits leaves an inbox bound on a disconnected account, and the
      // retry that clears it must still leave a row. `stamped: false` says it completed a disconnect.
      if (count > 0 || unbound.length > 0 || voiceUnbound.length > 0) {
        await auditMutation(db, ctx, {
          action: "instance.disconnect",
          target: `chatwoot_instance:${id}`,
          before: {
            id: String(inst.id),
            accountId: inst.accountId,
            unboundInboxes: unbound.length,
            unboundVoiceInboxes: voiceUnbound.length,
            stamped: count > 0,
          },
        });
      }
      return {
        stamped: count > 0,
        detach: unbound.map((r) => r.chatwoot_inbox_id),
        voiceOff: voiceUnbound,
      };
    },
  );
  // NOTE: the receiver caches "this route token resolves to a live bot". Invalidated once the
  // disconnect is durable and before the network work, which can take a whole timeout while warm
  // entries keep queueing webhooks for a disconnected account.
  invalidateRouteTokenCache();
  // Best-effort like the detach: a write that fails is repaired by the next save of a voice agent.
  await syncVoiceInboxes(ctx, voiceOff, base, deps);
  // NOTE: Chatwoot after our commit: detaching first and then rolling back would leave the account
  // active here while Chatwoot stopped delivering. This way a failed transaction changes nothing and
  // a failed detach is the accepted outcome (disconnected locally, stray events ignored).
  if (detach.length > 0) {
    let client: ChatwootClient | null = null;
    try {
      client = await loadChatwootClient(tenantId, id, {
        base,
        makeClient: deps.makeClient,
      });
    } catch {
      client = null; // Chatwoot unreachable / creds gone — the local disconnect already stands.
    }
    if (client) {
      for (const inboxId of detach) {
        // Re-asked before each call, outside any lock: one unreachable inbox holds the loop for
        // a timeout, in which an operator can reconnect and bind, and pulling that bot would leave
        // an inbox bound here with no bot upstream, which nothing repairs. The binding is the
        // question, not the disconnected flag: the column saying a bot is there authorizes pulling
        // it, and `bindInbox` refuses on a disconnected account, so the flag would add nothing. It
        // narrows the window, not closes it: we never issue a detach our committed state no longer
        // authorizes.
        const authorized = await runScopedOn(base, ctx, (db) =>
          // biome-ignore lint/plugin/one-conversation-responder: whether the inbox is still unbound, before its bot is detached in Chatwoot.
          db.inbox.count({
            where: {
              chatwootInstanceId: id,
              chatwootInboxId: inboxId,
              agentId: null,
            },
          }),
        );
        if (authorized === 0) continue;
        try {
          await client.setInboxAgentBot(inboxId, null);
        } catch {
          // best-effort: a per-inbox failure must not block detaching the rest
        }
      }
    }
  }
  return stamped;
}

// Reconnect a soft-disconnected account: clear disconnectedAt (reusing the stored admin token). The
// operator must re-bind agents to the inboxes afterward (the disconnect intentionally unbound them).
export async function reconnectChatwootInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<ChatwootInstanceDto> {
  const dto = await runScopedOn(base, ctx, async (db) => {
    const inst = await db.chatwootInstance.findUnique({
      where: { id },
      select: { id: true, disconnectedAt: true },
    });
    if (!inst) {
      throw new NotFoundError(
        "chatwoot instance not found",
        "errors.chatwootInstanceNotFound",
      );
    }
    // The account already belongs to the tenant's single deployment, so reconnecting just
    // clears the flag. Conditional, and the condition is the test: two overlapping reconnects both
    // read a non-null flag, and a check before the write would let both record a reconnection.
    const { count: cleared } = await db.chatwootInstance.updateMany({
      where: { id, disconnectedAt: { not: null } },
      data: { disconnectedAt: null },
    });
    const row = await db.chatwootInstance.findUniqueOrThrow({
      where: { id },
      select: SELECT,
    });
    const reconnected = toDto(row);
    // NOTE: no MCP twin, so this name is the action's only door to the trail. Only when the account
    // was disconnected: a retry on an active account changes nothing and a row would be a fake event.
    if (cleared > 0) {
      await auditMutation(db, ctx, {
        action: "instance.reconnect",
        target: `chatwoot_instance:${id}`,
        after: {
          id: reconnected.id,
          accountId: reconnected.accountId,
          disconnectedAt: null,
        },
      });
    }
    return reconnected;
  });
  // NOTE: Mirrors the disconnect, and outside the transaction for the same reason: an event arriving
  // between the clear and the commit would re-cache the refusal it just read.
  invalidateRouteTokenCache();
  return dto;
}

// The tables that grow with an account, emptied a batch per transaction before the account row goes,
// in this order: conversations before contacts, so a contact's `SetNull` finds nothing left to null.
// Each leads an index with (tenant_id, chatwoot_instance_id) except the delivery log, whose own
// leads with chatwoot_instance_id; the batch is found through it either way.
const REMOVAL_BATCHES = [
  "chatwoot_webhook_deliveries",
  "conversations",
  "contacts",
  "agent_threads",
  "attendance_summaries",
  "other_inbox_summaries",
] as const;
const REMOVAL_BATCH_ROWS = 1_000;
// How long before its transaction's budget runs out a checkpoint batch stops committing: past it, the
// lock that batch relies on may already be gone.
const SWEEP_COMMIT_MARGIN_MS = 1_000;

// The bots a removal took off its account's inboxes, taken off in Chatwoot too: should the removal
// stop and the account be reconnected, a bot still attached there would deliver as a binding nothing
// here holds any more. Best-effort, after the commit, each one asked again first, as in
// `softDisconnectChatwootInstance`: a bind or an observe after a reconnect is never undone.
async function detachRemovedBots(
  ctx: TenantContext,
  id: bigint,
  detach: number[],
  unobserved: RemovedObserver[],
  base: PrismaClient,
  deps: LoadChatwootClientDeps,
): Promise<void> {
  const observers = unobserved.filter((o) => o.chatwoot_agent_bot_id !== null);
  if (ctx.tenantId === null || (detach.length === 0 && observers.length === 0))
    return;
  let client: ChatwootClient;
  try {
    client = await loadChatwootClient(ctx.tenantId, id, {
      base,
      makeClient: deps.makeClient,
    });
  } catch {
    return;
  }
  for (const inboxId of detach) {
    const authorized = await runScopedOn(base, ctx, (db) =>
      // biome-ignore lint/plugin/one-conversation-responder: whether the inbox is still unbound, before its bot is detached in Chatwoot.
      db.inbox.count({
        where: {
          chatwootInstanceId: id,
          chatwootInboxId: inboxId,
          agentId: null,
        },
      }),
    );
    if (authorized === 0) continue;
    try {
      await client.setInboxAgentBot(inboxId, null);
    } catch {
      // best-effort: a per-inbox failure must not block detaching the rest
    }
  }
  for (const o of observers) {
    const back = await runScopedOn(base, ctx, (db) =>
      db.inboxObserver.count({
        where: { inboxId: o.inbox_id, agentId: o.agent_id },
      }),
    );
    if (back > 0) continue;
    try {
      await client.removeInboxObserver(
        o.chatwoot_inbox_id,
        o.chatwoot_agent_bot_id as number,
      );
    } catch {
      // best-effort, as above
    }
  }
}

type RemovedObserver = {
  inbox_id: bigint;
  agent_id: bigint;
  chatwoot_inbox_id: number;
  chatwoot_agent_bot_id: number | null;
};

// Deletes up to a thousand rows of `table` matching `where`, skipping rows another transaction holds,
// and returns how many. Picked and deleted in two statements, the second by the ids themselves: in one
// statement the planner joins the picked ids back to the table, and with statistics taken before the
// rows arrived it does so as a nested loop over every row the scope can see, per batch (measured: 6.6 s
// for 1,000 of 70,000 rows; 8 ms in this shape). `key` is the table's primary key column.
export async function deleteBatch(
  db: ScopedDb,
  table: string,
  where: Prisma.Sql,
  key = "id",
): Promise<number> {
  const name = Prisma.raw(table);
  const col = Prisma.raw(key);
  const ids = (
    await db.$queryRaw<{ id: bigint | string }[]>`
      SELECT ${col} AS id FROM ${name} WHERE ${where}
       LIMIT ${REMOVAL_BATCH_ROWS} FOR NO KEY UPDATE SKIP LOCKED`
  ).map((r) => r.id);
  if (ids.length === 0) return 0;
  return db.$executeRaw`DELETE FROM ${name} WHERE ${col} = ANY(${ids})`;
}

// The first step of removing accounts, inside the caller's transaction: their inboxes unbound, their
// observers deleted and the accounts marked disconnected, so no new delivery is admitted under them
// and no follow-up, nudge or observe tick finds an agent on their inboxes to send through while they
// are emptied, or if the removal stops halfway. A delivery already admitted may still write a few rows
// behind a batch; the final cascade takes them. Set-based, so a deployment of many accounts costs the
// same statements as one. `generations` are the disconnects the batches check against, whichever
// removal or disconnect wrote them.
async function claimForRemoval(db: ScopedDb, tenantId: bigint, ids: bigint[]) {
  const accounts = Prisma.join(ids);
  await db.$queryRaw`
    SELECT id FROM chatwoot_instances WHERE id IN (${accounts}) ORDER BY id FOR NO KEY UPDATE`;
  // Every inbox of the accounts locked first, in id order, bound or not: deleting an observer row
  // bumps its inbox (`bump_binding_generation_on_observer`), and `unobserveInbox` locks the inbox
  // before the observer, so taking the observer first would invert that order.
  await db.$queryRaw`
    SELECT id FROM inboxes
     WHERE tenant_id = ${tenantId} AND chatwoot_instance_id IN (${accounts})
     ORDER BY id FOR NO KEY UPDATE`;
  // biome-ignore lint/plugin/one-conversation-responder: disconnecting the accounts unbinds every inbox of them.
  const unbound = await db.$queryRaw<
    { chatwoot_instance_id: bigint; chatwoot_inbox_id: number }[]
  >`
    UPDATE inboxes SET agent_id = NULL, updated_at = now()
     WHERE tenant_id = ${tenantId} AND chatwoot_instance_id IN (${accounts}) AND agent_id IS NOT NULL
    RETURNING chatwoot_instance_id, chatwoot_inbox_id`;
  const unobserved = await db.$queryRaw<
    (RemovedObserver & { chatwoot_instance_id: bigint })[]
  >`
    WITH gone AS (
      DELETE FROM inbox_observers o USING inboxes i
       WHERE o.inbox_id = i.id AND i.tenant_id = ${tenantId} AND i.chatwoot_instance_id IN (${accounts})
      RETURNING o.inbox_id, o.agent_id, i.chatwoot_inbox_id, i.chatwoot_instance_id)
    SELECT g.inbox_id, g.agent_id, g.chatwoot_inbox_id, g.chatwoot_instance_id, b.chatwoot_agent_bot_id
      FROM gone g
      LEFT JOIN chatwoot_agent_bots b
        ON b.tenant_id = ${tenantId} AND b.chatwoot_instance_id = g.chatwoot_instance_id
       AND b.agent_id = g.agent_id`;
  const { count: stamped } = await db.chatwootInstance.updateMany({
    where: { id: { in: ids }, disconnectedAt: null },
    data: { disconnectedAt: new Date() },
  });
  const rows = await db.$queryRaw<{ id: bigint; generation: bigint }[]>`
    SELECT id, (EXTRACT(EPOCH FROM disconnected_at) * 1000000)::bigint AS generation
      FROM chatwoot_instances WHERE id IN (${accounts})`;
  return {
    generations: new Map(rows.map((r) => [r.id, r.generation])),
    stamped,
    unbound,
    unobserved,
  };
}

// The rest of a removal, once `claimForRemoval` has committed: the account's large tables emptied a
// batch per transaction, then the row, whose cascade takes what is left; `onDelete` runs in that last
// transaction. False when a concurrent removal already finished it.
//
// Every batch and the delete first lock the account row and check it still carries the disconnect
// the removal opened with, to the microsecond: a reconnect (`reconnectChatwootInstance`,
// `connectAccount` write the same row) stops the removal, refused, rather than erasing an account
// that takes traffic again, even if it was disconnected once more in between.
async function emptyAndDeleteAccount(
  ctx: TenantContext,
  id: bigint,
  generation: bigint,
  base: PrismaClient,
  deps: LoadChatwootClientDeps,
  onDelete?: (db: ScopedDb) => Promise<void>,
): Promise<boolean> {
  const tenantId = ctx.tenantId as bigint;
  let reconnected = false;
  // `turns` also refuses while a turn of the account is running (below), which reads every thread
  // of the account: once before the table batches, then only where `agent_threads` is already empty.
  const stillRemoving = async (
    db: ScopedDb,
    turns = false,
  ): Promise<boolean> => {
    const [row] = await db.$queryRaw<{ same: boolean }[]>`
      SELECT (EXTRACT(EPOCH FROM disconnected_at) * 1000000)::bigint IS NOT DISTINCT FROM ${generation}
             AS same
        FROM chatwoot_instances WHERE id = ${id} FOR NO KEY UPDATE`;
    if (!row) return false;
    if (!row.same) {
      reconnected = true;
      throw new ConflictError(
        "this Chatwoot account was reconnected while it was being removed; remove it again to finish",
        "errors.chatwootRemovalReconnected",
      );
    }
    if (!turns) return true;
    // A turn admitted before the claim keeps writing its conversation's checkpoints until it ends,
    // behind the sweep below. Its thread claim says it is running, and the removal waits for it the
    // way it waits for a reconnect to be undone: refused, and finished by the same call once it is.
    const [busy] = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM agent_threads
       WHERE tenant_id = ${tenantId} AND chatwoot_instance_id = ${id}
         AND (turn_held_until > now() OR ingest_write_until > now())`;
    if (Number(busy?.n ?? 0) > 0) {
      throw new ConflictError(
        "a conversation of this Chatwoot account is being answered right now; remove it again in a moment to finish",
        "errors.chatwootRemovalTurnRunning",
      );
    }
    return true;
  };
  // Before the first batch: a checkpoint store that cannot be reached stops the removal before it
  // has deleted anything.
  const pool = await getCheckpointPool();
  let turnsChecked = false;
  try {
    for (const table of REMOVAL_BATCHES) {
      // SKIP LOCKED: a row an admitted delivery is writing right now is left for the next batch (or
      // the final cascade) instead of holding this one up to its lock timeout.
      // NO KEY UPDATE, the module's mode (see the lock fence in tests/modules/audit-channel-family).
      for (;;) {
        const deleted = await runScopedOn(base, ctx, async (db) =>
          (await stillRemoving(db, !turnsChecked))
            ? deleteBatch(
                db,
                table,
                Prisma.sql`tenant_id = ${tenantId} AND chatwoot_instance_id = ${id}`,
              )
            : null,
        );
        turnsChecked = true;
        if (deleted === null) {
          invalidateRouteTokenCache();
          return false;
        }
        if (deleted === 0) break;
      }
    }
    // The account's conversation memory, which no cascade reaches (src/graph/checkpoint-sweep.ts):
    // after the tables, so a turn admitted before the claim has long finished writing, and before
    // the row, so a removal stopped here is finished by the same call. A reconnected account keeps
    // its memory, so each batch runs under the account's lock and check, and commits only while the
    // transaction holding them is still open: its budget can end it while the batch, on the
    // checkpointer's own pool, is still running.
    // A fifth of a short budget, so a configured budget of a second or less still leaves the batch
    // most of it.
    const commitMargin = Math.min(
      SWEEP_COMMIT_MARGIN_MS,
      Math.floor(config.dbTx.timeoutMs / 5),
    );
    const swept = await sweepCheckpoints(pool, `${tenantId}:${id}:`, (run) => {
      const opened = Date.now();
      return runScopedOn(base, ctx, async (db) =>
        (await stillRemoving(db, true))
          ? run({
              deadline: opened + config.dbTx.timeoutMs - commitMargin,
              beforeCommit: async () => {
                await stillRemoving(db, true);
              },
            })
          : null,
      );
    });
    if (!swept) {
      invalidateRouteTokenCache();
      return false;
    }
    const done = await runScopedOn(base, ctx, async (db) => {
      if (!(await stillRemoving(db, true))) return false;
      await onDelete?.(db);
      await db.chatwootInstance.delete({ where: { id } });
      return true;
    });
    // NOTE: The delete cascades this instance's ChatwootAgentBot rows (schema.prisma: `onDelete: Cascade`),
    // so every route token it owned now resolves to nothing. Without this the receiver keeps
    // authenticating a retired token from memory, and the detached processing behind it fails on rows
    // that are gone.
    invalidateRouteTokenCache();
    return done;
  } catch (err) {
    // The switch-off before the batches wrote the calls off before the account came back, and a
    // binding saved in between may have been written on before it: the account is staying, so its
    // calls are written again as they stand now.
    if (reconnected) await resyncVoiceOf(ctx, [id], base, deps);
    throw err;
  }
}

// The calls of accounts that stay after a removal switched them off: written again as they stand.
async function resyncVoiceOf(
  ctx: TenantContext,
  ids: bigint[],
  base: PrismaClient,
  deps: LoadChatwootClientDeps,
): Promise<void> {
  const voiced = await runScopedOn(base, ctx, (db) =>
    db.inbox.findMany({
      where: {
        chatwootInstanceId: { in: ids },
        OR: [
          { voiceAgentId: { not: null } },
          { voiceRouteToken: { not: null } },
        ],
      },
      select: { id: true },
    }),
  );
  await syncVoiceInboxes(ctx, voiced, base, deps);
}

// HARD-remove ONE account and everything under it, freeing the (serverKey, accountId) slot so the
// account can be moved to ANOTHER tenant. Irreversible; the controller hard-gates it (SUPER_ADMIN +
// re-typed name + password). Not one transaction, since a real account's cascade outgrows the
// request's budget: the first locks, unbinds and disconnects the account (its abandoned Chatwoot
// bots are left as-is, their webhooks rejected from then on), batches empty its large tables, and
// the last records and deletes the row. Stopped anywhere between, the account stays disconnected
// and the same call finishes it (docs/chatwoot.md).
export async function removeChatwootInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
  deps: LoadChatwootClientDeps = {},
): Promise<void> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const claim = await runScopedOn(base, ctx, async (db) => {
    await db.$queryRaw`SELECT id FROM chatwoot_instances WHERE id = ${id} FOR NO KEY UPDATE`;
    const inst = await db.chatwootInstance.findUnique({
      where: { id },
      select: { id: true, accountId: true },
    });
    if (!inst) {
      throw new NotFoundError(
        "chatwoot instance not found",
        "errors.chatwootInstanceNotFound",
      );
    }
    const claim = await claimForRemoval(db, tenantId, [id]);
    // NOTE: Recorded as the disconnect it is, and only when it changed something, so a retry of a
    // removal that stopped halfway adds no row. `instance.remove` is written by the delete itself.
    if (
      claim.stamped > 0 ||
      claim.unbound.length > 0 ||
      claim.unobserved.length > 0
    ) {
      await auditMutation(db, ctx, {
        action: "instance.disconnect",
        target: `chatwoot_instance:${id}`,
        before: {
          id: String(inst.id),
          accountId: inst.accountId,
          unboundInboxes: claim.unbound.length,
          removedObservers: claim.unobserved.length,
          stamped: claim.stamped > 0,
          removal: true,
        },
      });
    }
    return {
      generation: claim.generations.get(id) as bigint,
      detach: claim.unbound.map((r) => r.chatwoot_inbox_id),
      unobserved: claim.unobserved,
    };
  });
  // NOTE: The account's route tokens stop resolving at the disconnect, not at the delete: the batches
  // take long enough for the receiver to keep authenticating a cached token through all of them.
  invalidateRouteTokenCache();
  // While the credentials still exist, since the final delete takes them with the inboxes; after the
  // disconnect, so a bind refuses the account and a sync already in flight writes the calls off too.
  await switchOffVoiceRouting(ctx, [id], base, deps);
  await detachRemovedBots(ctx, id, claim.detach, claim.unobserved, base, deps);
  await emptyAndDeleteAccount(
    ctx,
    id,
    claim.generation,
    base,
    deps,
    async (db) => {
      // Counted under the account lock, in the transaction that deletes: the cascade takes the
      // inboxes and agent bots with it, so afterwards there is nothing left to describe, and a removal
      // that stopped or was refused before this point never claims to have removed anything. No MCP
      // twin either, so this name is the only record the action has ever had.
      const inst = await db.chatwootInstance.findUniqueOrThrow({
        where: { id },
        select: { id: true, accountId: true, accountName: true },
      });
      await auditMutation(db, ctx, {
        action: "instance.remove",
        target: `chatwoot_instance:${id}`,
        before: {
          id: String(inst.id),
          accountId: inst.accountId,
          accountName: inst.accountName,
          inboxes: await db.inbox.count({ where: { chatwootInstanceId: id } }),
        },
      });
    },
  );
}

export interface InboxDto {
  id: string;
  // The owning Chatwoot instance — `chatwootInboxId`/name are per-account and can collide across
  // instances, so the UI needs this to group/label inboxes when a tenant has more than one.
  chatwootInstanceId: string;
  chatwootInboxId: number;
  name: string;
  channelType: string | null;
  provider: string | null;
  agentId: string | null;
  // The agents watching this inbox: bound as observers on the fork, they receive every event and
  // answer nothing. Independent of `agentId`, the one responder.
  observerAgentIds: string[];
  // The voice agent that answers the inbox's calls, independent of both.
  voiceAgentId: string | null;
}

// biome-ignore lint/plugin/one-conversation-responder: the channels screen shows what each inbox is bound to.
const INBOX_SELECT = {
  id: true,
  chatwootInstanceId: true,
  chatwootInboxId: true,
  name: true,
  channelType: true,
  provider: true,
  agentId: true,
  voiceAgentId: true,
  observers: {
    // NOTE: the stamp travels with the id. The DTO ignores it (a pending row is an observer wherever
    // the answer gates a refusal); the audit line, which describes the state before this call, must
    // not count the pending row this same call just wrote.
    select: { agentId: true, attachedAt: true },
    orderBy: { id: "asc" as const },
  },
} as const;

// The observers Chatwoot has actually agreed to, for the readings that cannot count an intent: every
// observer list on the audit trail. Another agent's observe can hold a pending row on the same inbox,
// and its attach may still fail and take the row back without a line of its own.
function confirmedObserverIds(row: {
  observers: { agentId: bigint; attachedAt: Date | null }[];
}): string[] {
  return row.observers
    .filter((o) => o.attachedAt !== null)
    .map((o) => String(o.agentId));
}

function toInboxDto(r: {
  id: bigint;
  chatwootInstanceId: bigint;
  chatwootInboxId: number;
  name: string;
  channelType: string | null;
  provider: string | null;
  agentId: bigint | null;
  voiceAgentId: bigint | null;
  observers: { agentId: bigint }[];
}): InboxDto {
  return {
    id: String(r.id),
    chatwootInstanceId: String(r.chatwootInstanceId),
    chatwootInboxId: r.chatwootInboxId,
    observerAgentIds: r.observers.map((o) => String(o.agentId)),
    name: r.name,
    channelType: r.channelType,
    provider: r.provider,
    agentId: r.agentId === null ? null : String(r.agentId),
    voiceAgentId: r.voiceAgentId === null ? null : String(r.voiceAgentId),
  };
}

export async function listInboxes(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<InboxDto[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.inbox.findMany({ orderBy: { id: "asc" }, select: INBOX_SELECT }),
  );
  return rows.map(toInboxDto);
}

// The agent's bound inboxes on which Chatwoot sends its own out-of-hours reply, read live, for one
// editor warning (the customer can be told "closed" by one product and served by the other). Live,
// not a column on Inbox: a mirrored flag refreshed only on sync would keep warning long after the
// reply was switched off, and a warning that outlives its subject gets the whole panel ignored. An
// unreadable instance contributes nothing (an outage is no evidence of misconfiguration), but is
// counted, so a caller reporting its own coverage can name the account it never heard from;
// `listOutOfOfficeInboxes` below is the projection for everyone who does not care.
export async function readOutOfOfficeInboxes(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{ inboxes: { id: string; name: string }[]; unreadable: number }> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const bound = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is bound to, whose state its editor warns about.
    db.inbox.findMany({
      where: { agentId },
      orderBy: { id: "asc" },
      select: { id: true, chatwootInstanceId: true, chatwootInboxId: true },
    }),
  );

  // One list call per distinct account (GET /inboxes is account-wide), run concurrently:
  // every request carries a 15s abort, so sequential reads let one unreachable server delay the
  // editor load. Unbounded on purpose: the fan-out is the few accounts the operator connected.
  const perInstance = await Promise.all(
    [...new Set(bound.map((b) => b.chatwootInstanceId))].map(
      async (instanceId) => {
        try {
          const client = await loadChatwootClient(tenantId, instanceId, {
            base,
            makeClient: deps.makeClient,
          });
          const listed = readInboxStates(await client.listInboxes());
          const armed = new Map<number, string>();
          for (const remote of listed.inboxes) {
            if (chatwootAutoRepliesOutOfHours(remote)) {
              armed.set(remote.chatwootInboxId, remote.name);
            }
          }
          return [instanceId, { armed, decided: listed.decided }] as const;
        } catch {
          // unreachable / unauthorized — say nothing about this account's inboxes, and do not let it
          // decide the answer for the others. Counted rather than merely dropped: see the header.
          return null;
        }
      },
    ),
  );
  const byInstance = new Map(perInstance.filter((entry) => entry !== null));

  // Chatwoot's name, not the mirror's (the mirror may be stale). Coverage is counted per bound
  // inbox: one whose account, entry or out-of-hours fields could not be read is one this call cannot
  // vouch for, while every inbox beside it is still reported.
  const inboxes: { id: string; name: string }[] = [];
  let unreadable = 0;
  for (const row of bound) {
    const account = byInstance.get(row.chatwootInstanceId);
    if (!account?.decided?.has(row.chatwootInboxId)) {
      unreadable += 1;
      continue;
    }
    const name = account.armed.get(row.chatwootInboxId);
    if (name !== undefined) inboxes.push({ id: String(row.id), name });
  }
  return { inboxes, unreadable };
}

// The same reading for a caller that has nowhere to put the failure count: the editor's panel, whose
// rule is that an unreachable Chatwoot reports no inboxes rather than a warning it cannot act on.
export async function listOutOfOfficeInboxes(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{ id: string; name: string }[]> {
  return (await readOutOfOfficeInboxes(ctx, agentId, deps, base)).inboxes;
}

export type { WidgetHealth, WidgetHealthStatus };

// Live health of a web-widget inbox's website_url (the WhatsApp→website-chat redirect target).
// Fetches the inbox from Chatwoot (admin token) and classifies its website_url with the SAME
// normalizer the runtime link builder uses, so the editor's Redirect-tab warning matches actual
// redirect behavior. `inboxId` is the mirror Inbox.id (unambiguous — chatwootInboxId can collide
// across instances). An unreachable Chatwoot / unknown inbox surfaces as "unknown" (couldn't verify),
// NOT "invalid" — so a transient outage never raises a false "your Website URL is broken" alert.
export async function getWidgetInboxHealth(
  ctx: TenantContext,
  inboxId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<WidgetHealth> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const row = await runScopedOn(base, ctx, (db) =>
    db.inbox.findUnique({
      where: { id: inboxId },
      select: { chatwootInstanceId: true, chatwootInboxId: true },
    }),
  );
  if (!row) return classifyWidgetHealth(false, null);
  try {
    const client = await loadChatwootClient(tenantId, row.chatwootInstanceId, {
      base,
      makeClient: deps.makeClient,
    });
    const inbox = await client.getWebWidgetInbox(row.chatwootInboxId);
    return classifyWidgetHealth(true, inbox?.websiteUrl ?? null);
  } catch {
    return classifyWidgetHealth(false, null);
  }
}

export type InboxBotStatus = "active" | "missing";

// Live reconcile for the Channels UI: for each BOUND inbox and each OBSERVER binding, is that
// persona's Chatwoot Agent Bot still alive? Read-only (no re-provision; that's the explicit
// Reconnect action, or observing again). Best-effort per instance: an unreachable Chatwoot OMITS
// that instance's inboxes, so the client shows "unverified" rather than a false "removed". A binding
// whose persona has no bot row (shouldn't happen) is reported "missing" → reconnect repairs it.
export type InboxBotStatuses = {
  // inboxId → the responder persona's bot.
  inboxes: Record<string, InboxBotStatus>;
  // `${inboxId}:${agentId}` → that observer's bot. Keyed by the pair because an observer binding is
  // one, and an agent can observe several inboxes.
  observers: Record<string, InboxBotStatus>;
};

export async function reconcileInboxBots(
  ctx: TenantContext,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<InboxBotStatuses> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const inboxes = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the channels screen checks the bot of each binding.
    db.inbox.findMany({
      where: { OR: [{ agentId: { not: null } }, { observers: { some: {} } }] },
      select: {
        id: true,
        chatwootInstanceId: true,
        agentId: true,
        // NOTE: the stamp as well: this is where an operator learns a binding is not what the
        // console shows, and a pending row answers the bot question wrongly (see below).
        observers: { select: { agentId: true, attachedAt: true } },
      },
    }),
  );
  if (inboxes.length === 0) return { inboxes: {}, observers: {} };
  const bots = await runScopedOn(base, ctx, (db) =>
    db.chatwootAgentBot.findMany({
      select: {
        chatwootInstanceId: true,
        agentId: true,
        chatwootAgentBotId: true,
      },
    }),
  );
  const botByKey = new Map<string, number>();
  for (const b of bots) {
    botByKey.set(`${b.chatwootInstanceId}:${b.agentId}`, b.chatwootAgentBotId);
  }
  const byInstance = new Map<bigint, typeof inboxes>();
  for (const ib of inboxes) {
    const list = byInstance.get(ib.chatwootInstanceId) ?? [];
    list.push(ib);
    byInstance.set(ib.chatwootInstanceId, list);
  }
  const result: Record<string, InboxBotStatus> = {};
  const observerResult: Record<string, InboxBotStatus> = {};
  for (const [instanceId, list] of byInstance) {
    let liveIds: Set<number>;
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      liveIds = new Set((await client.listAgentBots()).map((b) => b.id));
    } catch {
      // Unreachable instance → leave its inboxes unreported (client treats absent as "unverified").
      continue;
    }
    for (const ib of list) {
      if (ib.agentId != null) {
        const botId = botByKey.get(`${instanceId}:${ib.agentId}`);
        result[String(ib.id)] =
          botId != null && liveIds.has(botId) ? "active" : "missing";
      }
      // NOTE: the observer's half of the same question: its bot deleted out of band is the same
      // outage as the responder's. Observing again is its Reconnect (idempotent attach, and
      // `ensureAgentBot` re-provisions). A row Chatwoot never confirmed is not an active binding:
      // the bot may exist for another inbox of the persona, so it is reported `missing`, which offers
      // Reconnect, right for both pending shapes (attach never ran, or ran and was never stamped).
      for (const o of ib.observers) {
        const botId = botByKey.get(`${instanceId}:${o.agentId}`);
        observerResult[`${ib.id}:${o.agentId}`] =
          o.attachedAt !== null && botId != null && liveIds.has(botId)
            ? "active"
            : "missing";
      }
    }
  }
  return { inboxes: result, observers: observerResult };
}

// `ensureAgentBot` plus the repair that travels with it. The bot row is one per (instance, agent),
// shared by every inbox the persona answers or watches, so a replacement after an out-of-band delete
// must re-attach all of them, or `reconcileInboxBots` (which asks only whether the bot exists) shows
// them `active` while Chatwoot delivers nothing. Here for every caller (bind, reconnect, observe).
// Re-attaches when the id changed, and always for `reconnectInbox`, so a second click repairs a
// failure of the first. Per inbox, best-effort, at `error`; each binding is re-read right before its
// call so an unbind in between is not undone. Details: docs/chatwoot.md, "Observer binding".
async function ensureAgentBotAndReattach(
  ctx: TenantContext,
  instanceId: bigint,
  agentId: bigint,
  agentName: string,
  client: ChatwootClient,
  // `skipInboxId` is the inbox the CALLER attaches itself, immediately after this returns.
  // `always` re-asserts every other attachment even when the bot was not replaced: the repair path.
  opts: { skipInboxId?: bigint; always?: boolean; base?: PrismaClient } = {},
): Promise<EnsuredAgentBot> {
  const base = opts.base ?? basePrisma;
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const before = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the persona's bot before it is provisioned again.
    db.chatwootAgentBot.findUnique({
      where: {
        tenantId_chatwootInstanceId_agentId: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
        },
      },
      select: { chatwootAgentBotId: true },
    }),
  );
  const bot = await ensureAgentBot(
    tenantId,
    instanceId,
    agentId,
    agentName,
    client,
    { base },
  );
  const replaced =
    before !== null && before.chatwootAgentBotId !== bot.chatwootAgentBotId;
  if (!replaced && opts.always !== true) return bot;
  const [observed, answered] = await runScopedOn(base, ctx, async (db) => [
    await db.inboxObserver.findMany({
      where: {
        tenantId,
        agentId,
        ...(opts.skipInboxId === undefined
          ? {}
          : { inboxId: { not: opts.skipInboxId } }),
        inbox: { chatwootInstanceId: instanceId },
        // NOTE: confirmed bindings only. A pending row is an unfinished observe: attaching it here
        // leaves a bot whose row says "attaching" forever, and stamping it here survives its
        // compensation and detach. Skipped, both sides agree, and observing again repairs it.
        attachedAt: { not: null },
      },
      select: { inboxId: true, inbox: { select: { chatwootInboxId: true } } },
      // NOTE: a stable order: nothing depends on which order, but "what changed between two steps
      // of this loop" is only a reproducible question if there is one.
      orderBy: { inboxId: "asc" },
    }),
    // biome-ignore lint/plugin/one-conversation-responder: the inboxes whose binding puts the persona's new bot back.
    await db.inbox.findMany({
      where: {
        agentId,
        chatwootInstanceId: instanceId,
        ...(opts.skipInboxId === undefined
          ? {}
          : { id: { not: opts.skipInboxId } }),
      },
      select: { id: true, chatwootInboxId: true },
      orderBy: { id: "asc" },
    }),
  ]);
  const reattach = [
    ...observed.map((o) => ({
      inboxId: o.inboxId,
      chatwootInboxId: o.inbox.chatwootInboxId,
      as: "observer" as const,
    })),
    ...answered.map((i) => ({
      inboxId: i.id,
      chatwootInboxId: i.chatwootInboxId,
      as: "responder" as const,
    })),
  ];
  for (const other of reattach) {
    try {
      // Confirmed here too and in the recheck below: an observer can be unobserved and a new
      // observe insert its unstamped row after the snapshot, and attaching for that observe would
      // leave something its own compensation cannot detach.
      const stands = await runScopedOn(base, ctx, async (db) =>
        other.as === "observer"
          ? (await db.inboxObserver.count({
              where: {
                tenantId,
                agentId,
                inboxId: other.inboxId,
                attachedAt: { not: null },
              },
            })) > 0
          : // biome-ignore lint/plugin/one-conversation-responder: whether the binding still stands, before its bot is attached in Chatwoot again.
            (await db.inbox.count({
              where: { id: other.inboxId, agentId },
            })) > 0,
      );
      if (!stands) continue;
      if (other.as === "observer") {
        await client.addInboxObserver(
          other.chatwootInboxId,
          bot.chatwootAgentBotId,
        );
      } else {
        await client.setInboxAgentBot(
          other.chatwootInboxId,
          bot.chatwootAgentBotId,
        );
      }
      // And the binding is asked again afterwards: a rebind to another agent calls Chatwoot
      // before it commits, so this attach can put the old persona back upstream while the database
      // commits the new one (the console shows active, the wrong agent answers). Not closable here
      // (the writers share no ordering); the second read turns that silence into a line naming the
      // inbox, and binding or observing again repairs it.
      const stillStands = await runScopedOn(base, ctx, async (db) =>
        other.as === "observer"
          ? (await db.inboxObserver.count({
              where: {
                tenantId,
                agentId,
                inboxId: other.inboxId,
                attachedAt: { not: null },
              },
            })) > 0
          : // biome-ignore lint/plugin/one-conversation-responder: whether the binding still stood after its bot was attached in Chatwoot again.
            (await db.inbox.count({
              where: { id: other.inboxId, agentId },
            })) > 0,
      ).catch(() => true);
      if (!stillStands) {
        logger.error(
          {
            agentId: String(agentId),
            chatwootInboxId: other.chatwootInboxId,
            as: other.as,
          },
          "chatwoot: this persona's bot was reattached to an inbox whose binding moved while the call was in flight; Chatwoot may now route it to a persona the database no longer names — binding or observing it again repairs it",
        );
      }
    } catch (err) {
      logger.error(
        {
          err,
          agentId: String(agentId),
          chatwootInboxId: other.chatwootInboxId,
          as: other.as,
        },
        "chatwoot: an inbox this persona is on is not attached to its bot and could not be reattached; Chatwoot delivers it nothing while the console still reports it active — binding or observing it again repairs it",
      );
    }
  }
  return bot;
}

// Everything `reconnectInbox` decides before it calls Chatwoot: the inbox exists, it is bound, and
// the agent it names is still there. Split out so the MCP preview can ask the same question the
// apply asks without performing the reconnection.
export async function assertInboxReconnectable(
  ctx: TenantContext,
  inboxId: bigint,
  base: PrismaClient = basePrisma,
) {
  return runScopedOn(base, ctx, async (db) => {
    // biome-ignore lint/plugin/one-conversation-responder: reconnecting an inbox puts back the bot of its binding.
    const row = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        agentId: true,
      },
    });
    if (!row) {
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    }
    if (row.agentId === null) {
      throw new AppError(
        "inbox has no agent to reconnect",
        409,
        "errors.inboxNotBound",
      );
    }
    const agent = await db.agent.findUnique({
      where: { id: row.agentId },
      select: { name: true },
    });
    if (!agent) {
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    }
    return { inbox: row, agentId: row.agentId, agentName: agent.name };
  });
}

// Re-provision + reconnect the persona bot for an inbox — the "Reconnect" action when the bot was
// deleted out-of-band on Chatwoot. Bypasses bindInbox's same-agent no-op; ensureAgentBot self-heals
// (detects the missing bot and re-provisions). Network failure → uniform 502.
export async function reconnectInbox(
  ctx: TenantContext,
  inboxId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<InboxDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const { inbox, agentId, agentName } = await assertInboxReconnectable(
    ctx,
    inboxId,
    base,
  );
  try {
    const client = await loadChatwootClient(
      tenantId,
      inbox.chatwootInstanceId,
      {
        base,
        makeClient: deps.makeClient,
      },
    );
    const bot = await ensureAgentBotAndReattach(
      ctx,
      inbox.chatwootInstanceId,
      agentId,
      agentName,
      client,
      // The repair path: it re-asserts every attachment of this persona whether or not the bot
      // needed replacing, so it is also what repairs a reattachment an earlier one could not make.
      { skipInboxId: inboxId, always: true, base },
    );
    await client.setInboxAgentBot(
      inbox.chatwootInboxId,
      bot.chatwootAgentBotId,
    );
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      "could not reconnect the bot with Chatwoot",
      502,
      "errors.chatwootRebindFailed",
    );
  }
  return runScopedOn(base, ctx, async (db) => {
    const row = await db.inbox.findUniqueOrThrow({
      where: { id: inboxId },
      select: INBOX_SELECT,
    });
    const dto = toInboxDto(row);
    // NOTE: the local binding did not move (Chatwoot is re-pointed at the bot the inbox names), so
    // no `before`. The agent is the one this call acted on, captured before the round trip, not a
    // re-read: a bind landing meanwhile would file the repair under the wrong agent.
    await auditMutation(db, ctx, {
      action: "inbox.reconnect",
      target: `inbox:${inboxId}`,
      after: { id: dto.id, agentId: String(agentId) },
    });
    return dto;
  });
}

export interface AgentTeamDto {
  id: number;
  name: string;
}

// One Chatwoot account an agent serves (derived from its bound inboxes), for the handoff picker.
export interface HandoffAccountDto {
  instanceId: string;
  accountId: number;
  accountName: string | null;
}

// An inbox the agent is bound to (answering or observing) whose Chatwoot member list is empty: no
// person can be assigned from it, and a team handoff sets the team but nobody in it (Chatwoot picks a
// team's assignee among the inbox's members), so the editor says to add members in Chatwoot.
export interface InboxWithoutMembersDto {
  id: string;
  name: string;
}

// The whole listing answers within this budget, under the request's own idle limit: every remote
// read starts at once, and one that has not answered by then is reported as unreadable.
const AGENTS_TEAMS_DEADLINE_MS = 10_000;

// Agents/teams for the handoff "pinned" picker, scoped to the accounts the agent serves (via its
// bound inboxes). The agents are the members of those inboxes and nobody else: someone outside every
// inbox of the agent never sees its conversations. A pinned target is account-scoped, so agents/teams
// are listed ONLY when the agent serves exactly one account; with 0 (no inbox) or ≥2 (multi-account)
// the lists stay empty and the editor disables pinning. `accounts` reports the distinct accounts of
// the local bindings, and `inboxesWithoutMembers` the bound inboxes whose member list came back empty.
export async function listAgentsAndTeams(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps & {
    // Only this one of the agent's inboxes, so its account alone: the picker of something that always
    // goes out on one inbox. Everything returned is then about it.
    inboxId?: bigint;
    // Injectable for tests: resolves when the listing stops waiting.
    deadline?: Promise<void>;
  } = {},
  base: PrismaClient = basePrisma,
): Promise<{
  agents: AgentTeamDto[];
  teams: AgentTeamDto[];
  accounts: HandoffAccountDto[];
  inboxesWithoutMembers: InboxWithoutMembersDto[];
  // A list Chatwoot did not return in time (failed, refused, 404 or past the deadline), so it is
  // empty here without meaning "nobody": the editor then keeps a saved target instead of calling it
  // unavailable.
  unreadable: Array<"members" | "teams">;
  // The accounts this agent ANSWERS inboxes in, counted from its local bindings: the rule the
  // contact-auth runtime (`teamTargetUsable` in webhook.ts) applies to a team saved without its
  // account, so the contact-auth picker judges such a team the same way.
  responderAccountCount: number;
  // Per listed agent, the bound inboxes (of the listed account) they are NOT a member of, by name.
  // An agent pinned there is still assigned every transfer from those inboxes, so the editor names
  // them next to the pin. Absent for an agent in every inbox.
  pinGaps: Record<string, string[]>;
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  // The inboxes it answers and the ones it observes, as for its labels (`agentInboxScope`): a
  // watcher's rules and tools hand off too, to someone in the account it watches.
  const rows = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is bound to, whose teams and people its settings can name.
    db.inbox.findMany({
      where: {
        id: deps.inboxId,
        OR: [{ agentId }, { observers: { some: { agentId } } }],
      },
      select: {
        id: true,
        name: true,
        chatwootInboxId: true,
        agentId: true,
        instance: {
          select: { id: true, accountId: true, accountName: true },
        },
      },
      orderBy: { id: "asc" },
    }),
  );
  const responderAccountCount = new Set(
    rows.filter((r) => r.agentId === agentId).map((r) => String(r.instance.id)),
  ).size;
  const byId = new Map<string, HandoffAccountDto>();
  for (const r of rows) {
    byId.set(String(r.instance.id), {
      instanceId: String(r.instance.id),
      accountId: r.instance.accountId,
      accountName: r.instance.accountName,
    });
  }
  const accounts = [...byId.values()];
  // ONE READ, ONE DEADLINE: every member list and the teams start together, and each answers its
  // value or null (failed, 404, or not back by the deadline). The deadline is the clients'
  // `expiresOn`, so when it passes the reads in flight are aborted and a client still loading
  // dispatches nothing, instead of running on for an answer nobody waits for anymore.
  const expiry = new AbortController();
  const timer = deps.deadline
    ? undefined
    : setTimeout(() => expiry.abort(), AGENTS_TEAMS_DEADLINE_MS);
  void deps.deadline?.then(() => expiry.abort());
  const expired = new Promise<null>((resolve) =>
    expiry.signal.addEventListener("abort", () => resolve(null), {
      once: true,
    }),
  );
  const inTime = <T>(read: Promise<T>): Promise<T | null> =>
    Promise.race([read.catch(() => null), expired]);
  const perAccount = await Promise.all(
    accounts.map(async (account) => {
      // biome-ignore lint/plugin/no-bigint-cast: an instance id this function stringified from its own row a few lines above.
      const instanceId = BigInt(account.instanceId);
      const client = loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
        expiresOn: expiry.signal,
      });
      const [reads, teams] = await Promise.all([
        Promise.all(
          rows
            .filter((r) => r.instance.id === instanceId)
            .map(async (inbox) => ({
              inbox,
              members: await inTime(
                client.then((c) => c.listInboxMembers(inbox.chatwootInboxId)),
              ),
            })),
        ),
        // Teams are listed only for a single account.
        accounts.length === 1
          ? inTime(client.then((c) => c.listTeams()))
          : Promise.resolve(null),
      ]);
      return { reads, teams };
    }),
  );
  clearTimeout(timer);
  const inboxesWithoutMembers: InboxWithoutMembersDto[] = [];
  for (const { reads } of perAccount)
    for (const { inbox, members } of reads)
      if (members?.length === 0)
        inboxesWithoutMembers.push({ id: String(inbox.id), name: inbox.name });
  const unreadable: Array<"members" | "teams"> = perAccount.some((a) =>
    a.reads.some(({ members }) => members === null),
  )
    ? ["members"]
    : [];
  const only = perAccount.length === 1 ? perAccount[0] : undefined;
  if (!only)
    return {
      agents: [],
      teams: [],
      accounts,
      inboxesWithoutMembers,
      unreadable,
      responderAccountCount,
      pinGaps: {},
    };
  // A partial member list would make a member of an unread inbox look like an outsider, so one
  // unreadable inbox withholds the agents (never the teams).
  const agents = new Map<number, AgentTeamDto>();
  if (!unreadable.includes("members"))
    for (const { members } of only.reads)
      for (const m of members ?? []) if (!agents.has(m.id)) agents.set(m.id, m);
  const memberIds = only.reads.map(({ inbox, members }) => ({
    name: inbox.name,
    ids: new Set((members ?? []).map((m) => m.id)),
  }));
  const pinGaps: Record<string, string[]> = {};
  for (const a of agents.values()) {
    const gaps = memberIds
      .filter(({ ids }) => !ids.has(a.id))
      .map(({ name }) => name);
    if (gaps.length > 0) pinGaps[String(a.id)] = gaps;
  }
  if (only.teams === null) unreadable.push("teams");
  return {
    agents: [...agents.values()],
    teams: only.teams ?? [],
    accounts,
    inboxesWithoutMembers,
    unreadable,
    responderAccountCount,
    pinGaps,
  };
}

// The synced definition, so the editor can count a template's parameters and preview it.
export type ServiceWindowTemplateDto = TemplateDefinition;

// Approved WhatsApp HSM templates available to an agent's inbox(es), read live (admin token) across
// the agent's bound inboxes, grouped by instance. `templates` is the picker's list, deduped by name
// and language; `byInbox` keeps each inbox's own, because two accounts can hold the same name with
// different components and a send uses its conversation's inbox. `complete` says every instance
// answered: an unreachable one contributes nothing, so an absence is not proof when false. Empty for
// baileys inboxes (no HSM).
export async function loadAgentTemplateDefinitions(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  templates: TemplateDefinition[];
  byInbox: TemplateDefinition[][];
  complete: boolean;
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const inboxes = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is bound to, whose templates its editor offers.
    db.inbox.findMany({
      where: { agentId },
      select: { chatwootInstanceId: true, chatwootInboxId: true },
    }),
  );
  if (inboxes.length === 0)
    return { templates: [], byInbox: [], complete: true };
  const byInstance = new Map<bigint, number[]>();
  for (const ib of inboxes) {
    const list = byInstance.get(ib.chatwootInstanceId) ?? [];
    list.push(ib.chatwootInboxId);
    byInstance.set(ib.chatwootInstanceId, list);
  }
  const byKey = new Map<string, TemplateDefinition>();
  const byInbox: TemplateDefinition[][] = [];
  let complete = true;
  for (const [instanceId, inboxIds] of byInstance) {
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      for (const inboxId of inboxIds) {
        const defs = await client.listTemplateDefinitions(inboxId);
        byInbox.push(defs);
        for (const tpl of defs) {
          const key = `${tpl.name}\u0000${tpl.language.toLowerCase()}`;
          if (!byKey.has(key)) byKey.set(key, tpl);
        }
      }
    } catch {
      complete = false;
    }
  }
  return { templates: [...byKey.values()], byInbox, complete };
}

// The service-window template picker's listing. Best-effort, as above.
export async function listServiceWindowTemplates(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  templates: ServiceWindowTemplateDto[];
  reminderOffsets: number[];
}> {
  const [{ templates }, reminderOffsets] = await Promise.all([
    loadAgentTemplateDefinitions(ctx, agentId, deps, base),
    agentReminderOffsets(ctx, agentId, base),
  ]);
  return { templates, reminderOffsets };
}

// The hours-before every reminder this agent can arm: its Google Calendar integrations' reminder
// settings and its booking tools' declarations, far to near. The editor offers a template per one of
// these instead of asking the operator to type a number configured on another screen.
export async function agentReminderOffsets(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<number[]> {
  const selections = await runScopedOn(base, ctx, (db) =>
    db.agentToolSelection.findMany({
      where: { agentId },
      select: {
        toolDefinition: { select: { appointment: true } },
        integrationInstance: {
          select: { catalogType: true, enabled: true, config: true },
        },
      },
    }),
  );
  const offsets = new Set<number>();
  for (const sel of selections) {
    // Only a booking declaration carries offsets; a cancel one reads back without them.
    const decl = readAppointmentDeclaration(sel.toolDefinition?.appointment);
    if (decl && "reminderOffsetsHours" in decl) {
      for (const h of decl.reminderOffsetsHours ?? []) offsets.add(h);
    }
    const inst = sel.integrationInstance;
    if (inst?.enabled && isGoogleCalendar(inst.catalogType)) {
      const cfg = readAppointmentReminderConfig(inst.config);
      if (cfg.enabled) for (const h of cfg.offsetsHours) offsets.add(h);
    }
  }
  return [...offsets].sort((a, b) => b - a);
}

// The Chatwoot instances an agent's inboxes live on, plus how many distinct ACCOUNTS they
// span. Every per-account listing below (labels, custom-attribute definitions) unions across the
// instances and warns the editor when accountCount > 1, so the resolution lives in one place.
async function agentInboxScope(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient,
): Promise<{ instanceIds: bigint[]; accountCount: number }> {
  // The inboxes it ANSWERS, the ones whose CALLS it answers, and the ones it OBSERVES: a monitoring
  // agent is attached through `InboxObserver` and answers none, and its editor lists labels and
  // attributes too (the decisions engine's rules write them), as a voice agent's tool preconditions do.
  const inboxes = await runScopedOn(base, ctx, (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: the accounts of the inboxes the agent is bound to, whose labels its editor offers.
    db.inbox.findMany({
      where: {
        OR: [
          { agentId },
          { voiceAgentId: agentId },
          { observers: { some: { agentId } } },
        ],
      },
      select: {
        chatwootInstanceId: true,
        instance: { select: { accountId: true } },
      },
    }),
  );
  return {
    instanceIds: [...new Set(inboxes.map((i) => i.chatwootInstanceId))],
    accountCount: new Set(
      inboxes.map((i) => i.instance?.accountId).filter((a) => a != null),
    ).size,
  };
}

// Account label TITLES available to an agent's inbox(es), for the follow-up step's label picker.
// Reads live (admin token) via the cached vocab, deduped across the agent's instances. Best-effort:
// an unreachable instance contributes nothing. Empty → the editor falls back to a free-text field.
export interface InboxLabel {
  title: string;
  color: string | null;
}

export async function listInboxLabels(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  labels: InboxLabel[];
  // Distinct Chatwoot accounts the agent's inboxes span. Labels are per-account, so when this is >1
  // the union mixes accounts and the editor offers free-text entry with a warning, like the handoff
  // targeting picker.
  accountCount: number;
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const { instanceIds, accountCount } = await agentInboxScope(
    ctx,
    agentId,
    base,
  );
  if (instanceIds.length === 0) return { labels: [], accountCount: 0 };
  const byTitle = new Map<string, InboxLabel>();
  for (const instanceId of instanceIds) {
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      for (const label of await client.listLabelsDetailed()) {
        if (!byTitle.has(label.title)) byTitle.set(label.title, label);
      }
    } catch {
      // best-effort: an unreachable instance contributes no labels
    }
  }
  return { labels: [...byTitle.values()], accountCount };
}

// Custom-attribute DEFINITIONS available to an agent's inbox(es), for the attribute pickers (context,
// preconditions, the attributes set_custom_attribute may write, which also shows each one's rule).
// Same best-effort contract as listInboxLabels, deduped by (model, key). `settingsUrl` is the
// account's attribute settings page, where a pattern is edited; null unless exactly one account.
export interface InboxCustomAttribute {
  key: string;
  displayName: string;
  // NOTE: Chatwoot `attribute_model`: conversation_attribute | contact_attribute | task_attribute …
  model: string;
  displayType: string;
  values: string[];
  regexPattern: string | null;
  regexCue: string | null;
}

export async function listInboxCustomAttributes(
  ctx: TenantContext,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{
  attributes: InboxCustomAttribute[];
  accountCount: number;
  settingsUrl: string | null;
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const { instanceIds, accountCount } = await agentInboxScope(
    ctx,
    agentId,
    base,
  );
  if (instanceIds.length === 0)
    return { attributes: [], accountCount: 0, settingsUrl: null };
  const byKey = new Map<string, InboxCustomAttribute>();
  let settingsUrl: string | null = null;
  for (const instanceId of instanceIds) {
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      for (const def of await client.listCustomAttributeDefinitions()) {
        const id = `${def.model}:${def.key}`;
        if (byKey.has(id)) continue;
        byKey.set(id, {
          key: def.key,
          displayName: def.displayName,
          model: def.model,
          displayType: def.displayType,
          values: def.values,
          regexPattern: def.regexPattern,
          regexCue: def.regexCue,
        });
      }
      if (accountCount === 1) settingsUrl ??= client.attributesSettingsUrl();
    } catch {
      // NOTE: best-effort — an unreachable instance contributes no definitions
    }
  }
  return { attributes: [...byKey.values()], accountCount, settingsUrl };
}

// An unbind asks Chatwoot for one state: no agent bot on this inbox. A 404 from set_agent_bot means
// the inbox (or account) is not there to carry one, which already is that state, so the local
// binding may clear (a deleted inbox answers 404, a lost credential 401). Every other failure keeps
// the fence: a bot may still be connected and delivering that inbox's events.
export function unbindNeedsNothingRemote(err: unknown): boolean {
  return err instanceof ChatwootApiError && err.status === 404;
}

// The bot that answers an inbox on Chatwoot, read before a bind replaces it. `set_agent_bot` swaps
// whatever is attached, so a bot from another vendor (a menu bot, a previous integration) would be
// dropped without a word, and unbinding later sends `agent_bot: null`, which does not bring it back.
// "ours" is any bot this tenant provisioned on the instance, for any agent: a switch between two of
// our agents has its own warning on screen. A failed or unrecognized read is "unreadable", never
// "none": the caller cannot tell an empty inbox from one it failed to look at.
export type InboxBotReading =
  | { kind: "none" }
  | { kind: "ours" }
  | { kind: "foreign"; botId: number; botName: string | null }
  | { kind: "unreadable" };

async function inboxIsGone(
  client: Pick<ChatwootClient, "getInbox">,
  chatwootInboxId: number,
): Promise<boolean> {
  try {
    await client.getInbox(chatwootInboxId);
    return false;
  } catch (err) {
    return err instanceof ChatwootApiError && err.status === 404;
  }
}

export async function readInboxBot(
  ctx: TenantContext,
  chatwootInstanceId: bigint,
  chatwootInboxId: number,
  client: Pick<
    ChatwootClient,
    "inboxAgentBotId" | "listAgentBots" | "getInbox"
  >,
  base: PrismaClient = basePrisma,
): Promise<InboxBotReading> {
  let attached: number | null | undefined;
  try {
    attached = await client.inboxAgentBotId(chatwootInboxId);
  } catch (err) {
    // A 404 is an inbox gone in Chatwoot only if the inbox itself answers 404: then there is no bot
    // left to lose, and the bind fails on its own attach as it always did. A proxy or a Chatwoot
    // without this route answers 404 too, and that inbox may well carry a bot.
    if (
      err instanceof ChatwootApiError &&
      err.status === 404 &&
      (await inboxIsGone(client, chatwootInboxId))
    )
      return { kind: "none" };
    logger.warn({ err }, "chatwoot: could not read the inbox's agent bot");
    return { kind: "unreadable" };
  }
  if (attached === undefined) return { kind: "unreadable" };
  if (attached === null) return { kind: "none" };
  // A deleted agent's bot too, which stays on the inbox until the background pass takes it off.
  const ours = await runScopedOn(base, ctx, (db) =>
    ourBotIds(db, chatwootInstanceId),
  );
  if (ours.has(attached)) return { kind: "ours" };
  const botName = await client
    .listAgentBots()
    .then((bots) => bots.find((b) => b.id === attached)?.name ?? null)
    .catch(() => null);
  return { kind: "foreign", botId: attached, botName };
}

// The same reading for a preview, loading the client itself (the MCP dry run asks it before any write).
// A client that cannot be built is one more way of not being able to look.
export async function readInboxBotForBind(
  ctx: TenantContext,
  inbox: { chatwootInstanceId: bigint; chatwootInboxId: number },
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<InboxBotReading> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  let client: ChatwootClient;
  try {
    client = await loadChatwootClient(ctx.tenantId, inbox.chatwootInstanceId, {
      base,
      makeClient: deps.makeClient,
    });
  } catch (err) {
    logger.warn({ err }, "chatwoot: no client to read the inbox's agent bot");
    return { kind: "unreadable" };
  }
  return readInboxBot(
    ctx,
    inbox.chatwootInstanceId,
    inbox.chatwootInboxId,
    client,
    base,
  );
}

// Refuses a bind that would replace a bot this instance does not own, unless the caller confirmed.
// `field` names the confirmation flag, so the console keys its dialog on it and shows the sentence.
export function assertReplaceableInboxBot(reading: InboxBotReading): void {
  if (reading.kind === "foreign") {
    const bot = reading.botName ?? `#${reading.botId}`;
    throw new AppError(
      `this inbox is answered by the Agent Bot "${bot}", which is not from this instance; binding replaces it and unbinding later does not bring it back`,
      409,
      "errors.inboxHasForeignAgentBot",
      { bot },
      "replaceForeignBot",
    );
  }
  if (reading.kind === "unreadable") {
    throw new AppError(
      "could not read which Agent Bot answers this inbox; if another one is attached, binding replaces it and unbinding later does not bring it back",
      409,
      "errors.inboxAgentBotUnreadable",
      undefined,
      "replaceForeignBot",
    );
  }
}

// Everything `bindInbox` decides before it touches Chatwoot: the inbox exists, its account is still
// connected, and the agent being bound exists. Split out so the MCP preview refuses what the apply
// refuses (a bind onto a disconnected account included).
export async function assertInboxBindable(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint | null,
  base: PrismaClient = basePrisma,
) {
  return runScopedOn(base, ctx, async (db) => {
    // biome-ignore lint/plugin/one-conversation-responder: binding an agent, checked against the one bound now.
    const row = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        agentId: true,
        instance: { select: { disconnectedAt: true } },
      },
    });
    if (!row) {
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    }
    // Binding to a disconnected account would provision a bot on an account we no longer handle.
    // Reject it (the account must be reconnected first); unbinding (agentId null) stays allowed.
    if (agentId !== null && row.instance.disconnectedAt !== null) {
      throw new AppError(
        "this account is disconnected; reconnect it before assigning an agent",
        409,
        "errors.chatwootAccountDisconnected",
      );
    }
    let name = "";
    if (agentId !== null) {
      const agent = await db.agent.findUnique({
        where: { id: agentId },
        select: {
          name: true,
          settings: true,
          enabled: true,
          mode: true,
          kind: true,
        },
      });
      if (!agent) {
        throw new NotFoundError("agent not found", "errors.agentNotFound");
      }
      // A voice agent answers the inbox's calls, through its own binding (modules/voice-call/inboxes).
      if (agent.kind === "voice") {
        throw new AppError(
          "a voice agent answers calls, not messages",
          422,
          "errors.voiceAgentNotResponder",
        );
      }
      // A monitoring agent may be the responder (bound, reading, answering nothing, the
      // conversations starting `pending` for the team). The observer binding is for an inbox
      // somebody else answers. One agent cannot be both on one inbox: the fork delivers once, as the
      // responder, and the receiver would read the route as an observer's.
      const observing = await db.inboxObserver.findFirst({
        where: { inboxId, agentId },
        select: { id: true },
      });
      if (observing) {
        throw new AppError(
          "this agent already observes this inbox",
          422,
          "errors.agentAlreadyObserves",
        );
      }
      name = agent.name;
    }
    return { inbox: row, agentName: name };
  });
}

// The load-bearing binding: which agent answers an inbox. This is the SINGLE operator action that
// wires an inbox end-to-end; there is no separate "provision the bot" step. The bot is per-persona:
//   - bind / switch (→ agent): lazily ensure THAT persona's Agent Bot exists, connect it to this
//     inbox on Chatwoot (set_agent_bot replaces any prior bot on the inbox), then store agentId.
//   - unbind (agent → none): DISCONNECT the bot from this inbox, then clear agentId.
//   - rebinding the SAME agent is a no-op (no network).
// Network I/O (ensure/connect/disconnect) runs OUTSIDE the scoped tx that persists agentId.
export async function bindInbox(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint | null,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
  options: { replaceForeignBot?: boolean } = {},
): Promise<InboxDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;

  // 1. Scoped reads: the inbox (+ its Chatwoot coordinates and current binding) and, when
  //    connecting, the target agent (validated + its name, which becomes the bot's display name).
  const { inbox, agentName } = await assertInboxBindable(
    ctx,
    inboxId,
    agentId,
    base,
  );

  // 2. Sync the Chatwoot side OUTSIDE any tx (only when the connection actually changes). A
  //    Chatwoot/network failure surfaces as a uniform 502 (ChatwootApiError carries PII-free status
  //    only); we never persist agentId if this step fails, so our state and Chatwoot stay in sync.
  try {
    // biome-ignore lint/plugin/one-conversation-responder: binding an agent, checked against the one bound now.
    if (agentId !== null && agentId !== inbox.agentId) {
      // bind or switch: ensure the persona's bot and connect it (replaces any prior bot on the inbox).
      const client = await loadChatwootClient(
        tenantId,
        inbox.chatwootInstanceId,
        { base, makeClient: deps.makeClient },
      );
      if (!options.replaceForeignBot) {
        assertReplaceableInboxBot(
          await readInboxBot(
            ctx,
            inbox.chatwootInstanceId,
            inbox.chatwootInboxId,
            client,
            base,
          ),
        );
      }
      const bot = await ensureAgentBotAndReattach(
        ctx,
        inbox.chatwootInstanceId,
        agentId,
        agentName,
        client,
        { skipInboxId: inboxId, base },
      );
      await client.setInboxAgentBot(
        inbox.chatwootInboxId,
        bot.chatwootAgentBotId,
      );
      // biome-ignore lint/plugin/one-conversation-responder: unbinding the agent bound now.
    } else if (agentId === null && inbox.agentId !== null) {
      // unbind: detach whatever persona bot is connected to this inbox.
      const client = await loadChatwootClient(
        tenantId,
        inbox.chatwootInstanceId,
        { base, makeClient: deps.makeClient },
      );
      try {
        await client.setInboxAgentBot(inbox.chatwootInboxId, null);
      } catch (err) {
        if (!unbindNeedsNothingRemote(err)) throw err;
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      "could not sync the bot with Chatwoot",
      502,
      "errors.chatwootBindFailed",
    );
  }

  // 3. Persist the binding (scoped, no network).
  // NOTE: Chatwoot is already attached and this can still fail, leaving the bot upstream while our
  // row names the previous agent. Reported, not compensated: a compensating detach is another remote
  // call with its own failure, and a retry repairs it completely (step 2 sees the binding unchanged,
  // calls Chatwoot again idempotently, and commits). The disconnect orders its remote call the other
  // way because there the retry is a no-op.
  let persisted: { dto: InboxDto; retiredObserverBotId: number | null };
  try {
    persisted = await persistBinding();
  } catch (err) {
    // A failure (audit insert, lock) is a retry away; a refusal decided inside the transaction
    // (account disconnected, agent deleted under us) refuses again. Both leave the bot attached
    // upstream, so both are logged, and only one may say "retry".
    const refused = err instanceof AppError;
    const line = {
      err,
      tenantId: String(tenantId),
      inboxId: String(inboxId),
      agentId: agentId === null ? null : String(agentId),
    };
    if (refused) {
      logger.warn(
        line,
        "chatwoot: the bot was attached in Chatwoot and the write refused the binding; a retry refuses the same way",
      );
    } else {
      logger.error(
        line,
        "chatwoot: the bot was attached in Chatwoot and the binding was not saved — retry the bind",
      );
    }
    throw err;
  }
  // NOTE: the observer attachment the race left on the fork is redundant until this agent is
  // unbound, when it would resume as an observer nothing names. Detached after the commit,
  // best-effort, outside every lock; a failure is what `unobserveInbox` repairs.
  if (persisted.retiredObserverBotId !== null) {
    try {
      // Re-read the binding first: post-commit and unlocked, the retired pair can be observing
      // again by now, and the DELETE would remove a valid attachment (bot-status says active, nothing
      // is delivered). A failed read keeps the attachment. `agentId` is non-null wherever a row was
      // retired, but the signature allows null, so it is narrowed.
      const stands =
        agentId === null
          ? 0
          : await runScopedOn(base, ctx, (db) =>
              db.inboxObserver.count({ where: { inboxId, agentId } }),
            ).catch(() => 1);
      if (stands > 0) return persisted.dto;
      const client = await loadChatwootClient(
        tenantId,
        inbox.chatwootInstanceId,
        { base, makeClient: deps.makeClient },
      );
      await client.removeInboxObserver(
        inbox.chatwootInboxId,
        persisted.retiredObserverBotId,
      );
    } catch (err) {
      if (!unbindNeedsNothingRemote(err)) {
        logger.warn(
          { err, inboxId: String(inboxId), agentId: String(agentId) },
          "chatwoot: the observer attachment the responder binding retired could not be detached — an unobserve repairs it",
        );
      }
    }
  }
  return persisted.dto;

  function persistBinding(): Promise<{
    dto: InboxDto;
    retiredObserverBotId: number | null;
  }> {
    return runScopedOn(base, ctx, async (db) => {
      let retiredObserverBotId: number | null = null;
      // The account row first, re-asking the top read's question, since a disconnect fits in
      // the Chatwoot-call window: it would unbind the inboxes bound then, this would commit
      // `agentId` after, and its detach would pull our new bot, leaving an unrepairable binding.
      // Module order (account, then inbox), so no deadlock with `syncInboxes` or the disconnect.
      const account = await db.$queryRaw<{ disconnected_at: Date | null }[]>`
      SELECT i.disconnected_at
        FROM chatwoot_instances i
       WHERE i.id = ${inbox.chatwootInstanceId}
         FOR NO KEY UPDATE`;
      if (agentId !== null && account[0]?.disconnected_at != null) {
        throw new AppError(
          "this account is disconnected; reconnect it before assigning an agent",
          409,
          "errors.chatwootAccountDisconnected",
        );
      }
      // NOTE: the agent next, locked as a foreign key would (`Inbox.agentId` has no `@relation`), so
      // a `deleteAgent` in the Chatwoot-call window cannot leave a binding to a gone agent. `FOR KEY
      // SHARE` conflicts only with `FOR UPDATE`, so binds do not serialize against each other or an
      // ordinary agent save (those take `FOR NO KEY UPDATE`, since a bind waiting here holds the
      // account row); only deletion conflicts. Before the inbox row: `deleteAgent` takes the agent and
      // then its inboxes, and the other order deadlocks (40P01) on a re-bind. Same order as
      // `updateExperiment`. An unbind references no agent and takes nothing.
      if (agentId !== null) {
        const alive = await db.$queryRaw<Array<{ id: bigint }>>`
      SELECT id
        FROM agents
       WHERE id = ${agentId}
         FOR KEY SHARE`;
        if (alive.length === 0) {
          throw new NotFoundError("agent not found", "errors.agentNotFound");
        }
      }
      // Read inside the transaction with the row locked, because the audit compares against
      // it: an unlocked read would let two overlapping binds both claim to start from null.
      // biome-ignore lint/plugin/one-conversation-responder: the binding before this write, for its audit.
      const locked = await db.$queryRaw<{ agent_id: bigint | null }[]>`
      SELECT agent_id
        FROM inboxes
       WHERE id = ${inboxId}
         FOR NO KEY UPDATE`;
      const beforeWrite = locked[0] ?? null;
      // NOTE: the two bindings are exclusive per (inbox, agent), and an observe of this agent can
      // pass its check in the Chatwoot-call window. The responder wins (the fork delivers once, as the
      // responder), so an observer row is retired here, under the lock, and recorded as a detach.
      // `observeInbox` decides the same race the same way.
      if (agentId !== null) {
        const pre = await db.inbox.findUniqueOrThrow({
          where: { id: inboxId },
          select: INBOX_SELECT,
        });
        const retired = await db.inboxObserver.deleteMany({
          where: { inboxId, agentId },
        });
        if (retired.count > 0) {
          const was = confirmedObserverIds(pre);
          await auditMutation(db, ctx, {
            action: "inbox.unobserve",
            target: `inbox:${inboxId}`,
            before: { observerAgentIds: was },
            after: {
              observerAgentIds: was.filter((id) => id !== String(agentId)),
            },
          });
          // biome-ignore lint/plugin/one-conversation-responder: the bot of the observer being detached.
          const bot = await db.chatwootAgentBot.findUnique({
            where: {
              tenantId_chatwootInstanceId_agentId: {
                tenantId,
                chatwootInstanceId: inbox.chatwootInstanceId,
                agentId,
              },
            },
            select: { chatwootAgentBotId: true },
          });
          retiredObserverBotId = bot?.chatwootAgentBotId ?? null;
        }
      }
      // Stamped only when the binding moves: an observer stands down for the responder's own
      // delivery by asking how old the binding is, so re-stamping on a no-op re-submit would age it
      // forward. An unbind clears it, so the next bind starts its own clock.
      const boundTo = beforeWrite?.agent_id ?? null;
      // NOTE: who routes this inbox moved, and the counter is a database trigger, not stepped here:
      // an application counter is only as good as its list of writers, which misses the previous
      // release during a rolling deploy. The trigger counts both movements here (`agent_id`, the
      // retired observer row); a no-op re-submit moves neither.
      await db.inbox.update({
        where: { id: inboxId },
        data: {
          agentId,
          ...(agentId === null
            ? { responderBoundAt: null }
            : boundTo === agentId
              ? {}
              : { responderBoundAt: new Date() }),
        },
      });
      const row = await db.inbox.findUniqueOrThrow({
        where: { id: inboxId },
        select: INBOX_SELECT,
      });
      const dto = toInboxDto(row);
      const wasBoundTo = boundTo;
      // NOTE: both sides, because an unbind is the same call with a null (the agent lost is known
      // only from the top read). Only when the binding moved, compared against that read.
      if (wasBoundTo !== agentId) {
        await auditMutation(db, ctx, {
          action: "inbox.bind",
          target: `inbox:${inboxId}`,
          before: { agentId: wasBoundTo === null ? null : String(wasBoundTo) },
          after: { agentId: dto.agentId },
        });
        // What the previous agent was holding goes to the new one, or to the team when there is none
        // or it cannot answer (modules/conversations/held.ts). Armed with the binding, so a bind that
        // rolls back moves nobody's conversations.
        await armHeldConversations(db, { tenantId, inboxId });
      }
      return { dto, retiredObserverBotId };
    });
  }
}

// Every refusal an observe makes before it touches Chatwoot, in one place, so the MCP preview says
// the same "no" the apply would (a preview approving an impossible operation is worse than none).
// Read-only and unlocked: the apply re-asks under its own locks what the race can change (the
// exclusivity, the account's connection, the agent's mode).
export async function readObserveTarget(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<{
  inbox: {
    id: bigint;
    chatwootInstanceId: bigint;
    chatwootInboxId: number;
    agentId: bigint | null;
  };
  agentName: string;
  alreadyObserving: boolean;
}> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  return runScopedOn(base, ctx, async (db) => {
    // biome-ignore lint/plugin/one-conversation-responder: an agent cannot observe an inbox it is bound to.
    const row = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        agentId: true,
        instance: { select: { disconnectedAt: true } },
      },
    });
    if (!row) {
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    }
    if (row.instance.disconnectedAt !== null) {
      throw new AppError(
        "this account is disconnected; reconnect it before assigning an agent",
        409,
        "errors.chatwootAccountDisconnected",
      );
    }
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { name: true, mode: true, settings: true, enabled: true },
    });
    if (!agent) {
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    }
    if (row.agentId === agentId) {
      throw new AppError(
        "this agent answers this inbox; it cannot observe it too",
        422,
        "errors.agentIsResponder",
      );
    }
    // This agent's own row, never another watcher's: an inbox carries several, and reading theirs
    // as ours would skip this call's pending row and fail its stamp.
    const own = await db.inboxObserver.findFirst({
      where: { tenantId, inboxId, agentId },
      // NOTE: the stamp as well: the row is written ahead of the fork, so "a row exists" is not "a
      // call completed" (see `alreadyObserving` below).
      select: { attachedAt: true },
    });
    // NOTE: the mode is asked of a new observer only: a production agent can hold an observer row
    // from a promotion inside an attach window, and refusing here would 422 the Reconnect that
    // repairs it.
    if (!isMonitoring(agent.mode) && own === null) {
      throw new AppError(
        "only a monitoring agent can observe an inbox",
        422,
        "errors.observerNotMonitoring",
      );
    }
    return {
      inbox: row,
      agentName: agent.name,
      // NOTE: whether this agent already observed the inbox, so a rollback does not take back an
      // attachment this call did not create. A confirmed row only: reading an overlapping observe's
      // pending row as "already" would write no row and skip the detach, leaving an attachment
      // nothing names if the first call fails. As not-yet, its insert loses to the unique index.
      alreadyObserving: own !== null && own.attachedAt !== null,
    };
  });
}

// The one refusal a bind makes about the observer binding, exported so the MCP preview of
// `inbox_bind` does not approve a pair the apply refuses.
export async function assertBindTargetNotObserving(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    const observing = await db.inboxObserver.findFirst({
      where: { inboxId, agentId },
      select: { id: true },
    });
    if (observing) {
      throw new AppError(
        "this agent already observes this inbox",
        422,
        "errors.agentAlreadyObserves",
      );
    }
  });
}

// Taking back a pending observer row: a transaction of its own (all three call sites run after the
// main transaction, on a road out that is not a completed observe), and top-level so the lock-order
// fence in `audit-channel-family.test.ts` reads it as a separate path. Only ever the row the caller
// wrote, and only while unstamped: a concurrent observe that completed owns it by then.
async function dropPendingObserverRow(
  ctx: TenantContext,
  inboxId: bigint,
  // THE ROW, not the pair it names: see where it is written for what the pair stops identifying
  // once an unobserve and a second observe can both land inside the attach window.
  pendingRowId: bigint,
  agentId: bigint,
  base: PrismaClient,
): Promise<void> {
  try {
    await runScopedOn(base, ctx, async (db) => {
      // NOTE: the inbox first (the module's one lock order): the DELETE's AFTER DELETE trigger waits
      // on the inbox row, while `bindInbox` and `unobserveInbox` lock the inbox then delete the
      // observer row, so the other order is a 40P01 that would be swallowed below, leaving a pending
      // row while the compensation detaches upstream.
      await db.$queryRaw`SELECT id FROM inboxes WHERE id = ${inboxId} FOR NO KEY UPDATE`;
      await db.inboxObserver.deleteMany({
        where: { id: pendingRowId, attachedAt: null },
      });
    });
  } catch (err) {
    // A row left pending is read as an attach in flight: the receiver reports the attach window and
    // the observe tick retries rather than acting. Re-observing stamps it and unobserving removes
    // it, which is the repair every other leak in this path already has.
    logger.warn(
      { err, inboxId: String(inboxId), agentId: String(agentId) },
      "chatwoot: an observer row this call wrote could not be taken back; it stays pending until an observe or an unobserve settles it",
    );
  }
}

// The observer binding, next to the responder above. A monitoring agent's bot is attached to the
// inbox on the fork as an observer: it receives every event on its own route and owns nothing, so
// the inbox keeps starting conversations `open` for whoever answers it. Same shape as `bindInbox`:
// scoped reads, the network outside any transaction, the row persisted once Chatwoot agreed. Only a
// monitoring agent may observe, never the inbox's own responder (the fork delivers once, as the
// responder, and the receiver reads a route by `InboxObserver` first).
export async function observeInbox(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<InboxDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;

  const { inbox, agentName, alreadyObserving } = await readObserveTarget(
    ctx,
    inboxId,
    agentId,
    base,
  );

  // 2. Chatwoot, outside any transaction, as in `bindInbox`. The window between the fork's
  //    agreement and the stamp is covered by the receiver (`observerRuntimeForRoute` reads the
  //    route from what the delivery proves), and a lost answer is repaired by a retry (idempotent
  //    POST). The pending-row protocol: docs/chatwoot.md, "Observer binding".
  // NOTE: declared above `bindingStands`, which must be able to name this call's own row, the one
  // row its compensation must not count. Assigned where the row is written.
  let pendingRowId: bigint | null = null;
  // Whether anything committed still needs the attachment. Two first-time observes share one
  // idempotent attachment upstream, so the loser's compensation re-reads the rows now and skips the
  // detach when one stands (the start-of-call `alreadyObserving` is stale). It skips exactly one
  // row, by id: this call's own pending row. Another call's pending row is a dependency in the
  // making (it has already attached) and counts.
  const bindingStands = async (): Promise<boolean> => {
    try {
      return await runScopedOn(
        base,
        ctx,
        async (db) =>
          (await db.inboxObserver.count({
            where: {
              tenantId,
              inboxId,
              agentId,
              // NOTE: every row of this pair except this call's own while unstamped. A concurrent
              // call that completed did so by stamping this row (the unique is on the pair), so
              // excluding by id alone would miss the winner's commit; an unstamped row that is not
              // ours is another call in flight.
              ...(pendingRowId === null
                ? {}
                : { NOT: { id: pendingRowId, attachedAt: null } }),
            },
          })) > 0,
      );
    } catch (err) {
      // Unreadable: keep the attachment. Leaving one nothing names is what `unobserveInbox` repairs
      // on demand; pulling one a committed row depends on is a silent outage nothing repairs.
      logger.warn(
        { err, inboxId: String(inboxId), agentId: String(agentId) },
        "chatwoot: could not check whether an observer row still needs this attachment; leaving it in place",
      );
      return true;
    }
  };
  // Taking back the intent on every road out that is not a completed observe: only the row
  // this call wrote, only while unstamped (a concurrent observe that completed owns it by then).
  const dropPendingRow = async () => {
    if (pendingRowId === null) return;
    await dropPendingObserverRow(ctx, inboxId, pendingRowId, agentId, base);
  };
  let client: ChatwootClient | null = null;
  let botId: number | null = null;
  try {
    client = await loadChatwootClient(tenantId, inbox.chatwootInstanceId, {
      base,
      makeClient: deps.makeClient,
    });
    const bot = await ensureAgentBotAndReattach(
      ctx,
      inbox.chatwootInstanceId,
      agentId,
      agentName,
      client,
      // This call attaches the current inbox itself, on the line below.
      { skipInboxId: inboxId, base },
    );
    botId = bot.chatwootAgentBotId;
    // NOTE: the intent, written here and not earlier: it must exist while the fork is asked (a
    // delivery arriving then needs a row to read), and written only once this call holds a client
    // and a bot id, so a pending row always means a call that can still take its attachment back.
    // Nothing is attached for this inbox before this point (`skipInboxId`). A unique violation means
    // another observe of this same agent wrote the pair first; this call settles that row by the
    // pair below. Not written when already observing (this call is the repair, and must not delete
    // a row it never made). Its id is kept, because `(tenantId, inboxId, agentId)` names a slot, not
    // a row, across an unobserve.
    if (!alreadyObserving) {
      try {
        const created = await runScopedOn(base, ctx, async (db) => {
          // The agent's own row, locked in the insert's transaction: the insert's foreign key
          // takes only `KEY SHARE`, compatible with `updateAgent`'s `FOR NO KEY UPDATE`, so without
          // this a promotion and the pending row could both commit, leaving a production agent with
          // an unsettleable pending observer. Same lock as the promotion, so one sees the other.
          // Order agent then inbox, as `deleteAgent` (the insert's trigger takes the inbox row).
          const rows = await db.$queryRaw<Array<{ mode: string }>>`
            SELECT mode FROM agents WHERE id = ${agentId} FOR NO KEY UPDATE`;
          const modeNow = rows[0]?.mode;
          // Gone between the preflight and here: the same answer the foreign key gives on the insert
          // below, and the same one the transaction gives for the same race.
          if (modeNow === undefined) {
            throw new NotFoundError("agent not found", "errors.agentNotFound");
          }
          if (!isMonitoring(modeNow)) {
            throw new AppError(
              "only a monitoring agent can observe an inbox",
              422,
              "errors.observerNotMonitoring",
            );
          }
          return db.inboxObserver.create({
            // NOTE: explicitly null, against the column default: the default makes anything unaware
            // of pending rows (the previous release in a rolling deploy, a fixture, a manual repair)
            // write a confirmed one, and this is the single writer that means the null.
            data: { tenantId, inboxId, agentId, attachedAt: null },
            select: { id: true },
          });
        });
        pendingRowId = created.id;
      } catch (err) {
        // NOTE: a foreign key here names the inbox, not the agent: the agent is locked two statements
        // up, while `removeInbox` can delete the mirror after the read that found it. The constraint's
        // name says which (`violatedConstraintOf`), so a foreign key added later reports itself.
        if (isForeignKeyViolation(err)) {
          const field = violatedConstraintOf(err) ?? "";
          if (field.includes("agent_id")) {
            throw new NotFoundError("agent not found", "errors.agentNotFound");
          }
          throw new NotFoundError("inbox not found", "errors.inboxNotFound");
        }
        if (!isUniqueViolation(err)) throw err;
      }
    }
    try {
      await client.addInboxObserver(inbox.chatwootInboxId, botId);
    } catch (err) {
      // NOTE: a 404 here is either the route (a Chatwoot older than the fork's observer binding) or
      // the inbox gone upstream with its mirror kept (`remoteInboxIsGone`). They point the operator
      // opposite ways, so the inbox is asked before either is claimed.
      if (err instanceof ChatwootApiError && err.status === 404) {
        let gone = false;
        try {
          await client.getInbox(inbox.chatwootInboxId);
        } catch (probe) {
          if (!remoteInboxIsGone(probe)) throw probe;
          gone = true;
        }
        if (gone) {
          throw new NotFoundError(
            "this inbox no longer exists in Chatwoot; remove its mirror",
            "errors.inboxGoneRemote",
          );
        }
        throw new AppError(
          "this Chatwoot has no observer binding on inboxes",
          502,
          "errors.chatwootObserverUnsupported",
        );
      }
      throw err;
    }
  } catch (err) {
    // NOTE: the intent goes back with the failed call: a row left behind would report an attach in
    // flight that nothing is flying.
    await dropPendingRow();
    // NOTE: a POST whose answer was lost is an attachment nothing names: without a row the mode and
    // deletion refusals do not apply, so a later promotion would leave a production bot attached.
    // Taken back here, best-effort; a failed detach is what `unobserveInbox` repairs.
    if (
      botId !== null &&
      client !== null &&
      !alreadyObserving &&
      !(await bindingStands())
    ) {
      try {
        await client.removeInboxObserver(inbox.chatwootInboxId, botId);
      } catch (undo) {
        if (!unbindNeedsNothingRemote(undo)) {
          logger.warn(
            {
              err: undo,
              inboxId: String(inboxId),
              agentId: String(agentId),
              why: "the attach failed and could not be taken back",
            },
            "chatwoot: an observer attachment nothing here names could not be detached — an unobserve repairs it",
          );
        }
      }
    }
    if (err instanceof AppError) throw err;
    throw new AppError(
      "could not sync the bot with Chatwoot",
      502,
      "errors.chatwootBindFailed",
    );
  }

  // The attachment the fork now holds, taken back when what landed meanwhile made it wrong: nothing
  // else can name it afterwards. Best-effort and outside every lock; a detach that fails leaves what
  // `unobserveInbox` repairs, since that asks the fork whether or not a row is there.
  const detachQuietly = async (why: string) => {
    if (client === null || botId === null) return;
    if (await bindingStands()) return;
    try {
      await client.removeInboxObserver(inbox.chatwootInboxId, botId);
    } catch (err) {
      if (!unbindNeedsNothingRemote(err)) {
        logger.warn(
          { err, inboxId: String(inboxId), agentId: String(agentId), why },
          "chatwoot: an observer attachment nothing here names could not be detached — an unobserve repairs it",
        );
      }
    }
  };

  // 3. Persist the binding (scoped, no network). The account row first, re-asking the top read
  //    (a disconnect fits in the Chatwoot window); then the inbox row, locked, because the audit
  //    compares against the observer list read under it. Then the agent row, locked, its mode
  //    re-asked: a promotion in the window would leave the fork attached for an agent that answers,
  //    read by the receiver as the responder. Same lock as `updateAgent`, so either order ends well.
  //    The module's one lock order (account, inbox, then agent last).
  let persisted: { dto: InboxDto; responderWon: boolean };
  try {
    persisted = await runScopedOn(base, ctx, async (db) => {
      const account = await db.$queryRaw<{ disconnected_at: Date | null }[]>`
        SELECT i.disconnected_at
          FROM chatwoot_instances i
         WHERE i.id = ${inbox.chatwootInstanceId}
           FOR NO KEY UPDATE`;
      if (account[0]?.disconnected_at != null) {
        throw new AppError(
          "this account is disconnected; reconnect it before assigning an agent",
          409,
          "errors.chatwootAccountDisconnected",
        );
      }
      await db.$queryRaw`SELECT id FROM inboxes WHERE id = ${inboxId} FOR NO KEY UPDATE`;
      const before = await db.inbox.findUniqueOrThrow({
        where: { id: inboxId },
        select: INBOX_SELECT,
      });
      // The module's one lock mode, which is enough here: it conflicts with the stronger lock
      // `updateAgent` takes on the same row, so the two serialize, while a lock that blocks a
      // child insert would deadlock against the webhook mirror (see the fence in
      // tests/modules/audit-channel-family.test.ts).
      const agentNow = await db.$queryRaw<Array<{ mode: string }>>`
        SELECT mode FROM agents WHERE id = ${agentId} FOR NO KEY UPDATE`;
      // NOTE: asked of a new observer only: re-observing is the console's repair for a row whose
      // bot needs re-provisioning. A vanished agent falls through to the upsert's foreign key
      // (P2003, below). The exemption is a confirmed row, never this call's own pending one:
      // `updateAgent` and the pending insert do not serialize, so a promotion can commit beside it.
      if (
        agentNow[0] !== undefined &&
        !isMonitoring(agentNow[0].mode) &&
        !before.observers.some(
          (o) => o.agentId === agentId && o.attachedAt !== null,
        )
      ) {
        throw new AppError(
          "only a monitoring agent can observe an inbox",
          422,
          "errors.observerNotMonitoring",
        );
      }
      // NOTE: the exclusivity check predates the Chatwoot calls, and a bind of this agent fits in
      // between. The responder wins (the fork delivers once, as the responder): no row is written and
      // the attachment is taken back below. `bindInbox` retires the row from its side the same way.
      if (before.agentId === agentId) {
        // NOTE: the intent goes here, not in the outer compensation, because the DTO returned is read
        // in this transaction and would list this call's pending row. By id: another call's row can
        // sit in the same slot by now.
        if (pendingRowId !== null) {
          await db.inboxObserver.deleteMany({
            where: { id: pendingRowId, attachedAt: null },
          });
        }
        const settled = await db.inbox.findUniqueOrThrow({
          where: { id: inboxId },
          select: INBOX_SELECT,
        });
        return { dto: toInboxDto(settled), responderWon: true };
      }
      // Already observing means a confirmed row: this call's own pending row is in `before`,
      // and counting it would make every first observe look like a repeat.
      const already =
        (await db.inboxObserver.findFirst({
          where: { tenantId, inboxId, agentId, attachedAt: { not: null } },
          select: { id: true },
        })) !== null;
      // The stamp, on the row this call wrote, by id: `(tenantId, inboxId, agentId)` names a slot, and an
      // unobserve plus a second observe in the attach window would put a stranger's intent there.
      // Where no row was written, the pair is the right address: this call is settling the row it
      // deferred to (the confirmed one it repairs, or the unique violation's winner), which names
      // exactly this inbox and agent; it is also the repair for a row abandoned mid-attach.
      const stampedAt = new Date();
      const settled = await db.inboxObserver.updateMany({
        where:
          pendingRowId !== null
            ? { id: pendingRowId, attachedAt: null }
            : { tenantId, inboxId, agentId },
        data: { attachedAt: stampedAt },
      });
      // NOTE: nothing to stamp means the intent was taken back meanwhile. Refused, never recreated:
      // recreating could revive a binding an unobserve just removed.
      if (settled.count === 0) {
        // NOTE: two causes. With a row of its own (or a repair of a confirmed binding), an unobserve
        // took it back. With neither, this call deferred to another observe's row, which that call's
        // compensation deleted: a retry, not a decision. Writing the row here cannot tell them apart.
        // Two throws, not a ternary: the error-catalog fence reads the message beside each key at the
        // call site (tests/api/error-catalog.test.ts).
        if (pendingRowId === null && !alreadyObserving) {
          throw new AppError(
            "another observe of this inbox was in flight and did not complete",
            409,
            "errors.observeRacedAnother",
          );
        }
        throw new AppError(
          "this observe was taken back while the attach was in flight",
          409,
          "errors.observeTakenBack",
        );
      }
      const row = await db.inbox.findUniqueOrThrow({
        where: { id: inboxId },
        select: INBOX_SELECT,
      });
      const dto = toInboxDto(row);
      // NOTE: Only when the list MOVED. Observing again is a second click on the same switch, or
      // the retry above with nothing left to repair: Chatwoot was asked again, nothing here
      // changed, and a row would report a change that is not one. Same rule as `bindInbox`
      // re-submitted with its agent.
      if (!already) {
        await auditMutation(db, ctx, {
          action: "inbox.observe",
          target: `inbox:${inboxId}`,
          // NOTE: the state before this call, not the rows before this write: this call's own pending
          // row is in `before` too.
          before: { observerAgentIds: confirmedObserverIds(before) },
          after: { observerAgentIds: confirmedObserverIds(row) },
        });
      }
      return { dto, responderWon: false };
    });
  } catch (err) {
    // NOTE: the intent goes back with every refusal here, before the detach and the throw: a row
    // left pending would be read as an attach still in flight.
    await dropPendingRow();
    // NOTE: The agent deleted between the checks at the top and this row. `deleteAgent` refuses
    // only while a row exists, and the row is what this transaction was about to write; the
    // foreign key says so, the bot row went with the agent, and the fork is attached to a bot
    // nothing here can name any more — so it is detached now, because no retry can.
    if (isForeignKeyViolation(err)) {
      await detachQuietly("the agent was deleted during the attach");
      throw new NotFoundError("agent not found", "errors.agentNotFound");
    }
    // NOTE: any other throw leaves the row unwritten (a refusal inside the Chatwoot window, or a
    // failed write), so the upstream attachment is the only trace and would observe past the mode
    // and deletion refusals: taken back, since no retry can. Only what this call attached: a
    // re-observe that found the binding must leave it (a disconnect keeps observers). That is a
    // question about now, not the start of the call: `detachQuietly` reads a confirmed row of this
    // pair and leaves the attachment when one stands.
    await detachQuietly("the observe did not complete after the attach");
    throw err;
  }
  if (persisted.responderWon) {
    // NOTE: the bind retires the observer row from its side only if it could see it; this call's
    // pending row was written after that read, so it goes back here with the attachment.
    await dropPendingRow();
    await detachQuietly("the responder binding won the race");
  }
  return persisted.dto;
}

// The observer's unbind, idempotent on both sides: the fork is asked to detach whenever a bot of this
// persona exists, row or no row, and a 404 means the state asked for already holds (as in
// `unbindNeedsNothingRemote`). Asking regardless of the row makes this the repair for every
// attachment no row names (a lost answer, a race leftover, an overlapping observe and unobserve).
// A row that was never there records nothing.
export async function unobserveInbox(
  ctx: TenantContext,
  inboxId: bigint,
  agentId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<InboxDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;

  const inbox = await runScopedOn(base, ctx, async (db) => {
    const row = await db.inbox.findUnique({
      where: { id: inboxId },
      select: { id: true, chatwootInstanceId: true, chatwootInboxId: true },
    });
    if (!row) {
      throw new NotFoundError("inbox not found", "errors.inboxNotFound");
    }
    // biome-ignore lint/plugin/one-conversation-responder: the bot of the observer being detached.
    const bot = await db.chatwootAgentBot.findUnique({
      where: {
        tenantId_chatwootInstanceId_agentId: {
          tenantId,
          chatwootInstanceId: row.chatwootInstanceId,
          agentId,
        },
      },
      select: { chatwootAgentBotId: true },
    });
    return { ...row, chatwootAgentBotId: bot?.chatwootAgentBotId ?? null };
  });

  // No bot row means nothing of ours is attached on Chatwoot under this persona; only the local
  // binding is left to clear.
  if (inbox.chatwootAgentBotId !== null) {
    try {
      const client = await loadChatwootClient(
        tenantId,
        inbox.chatwootInstanceId,
        { base, makeClient: deps.makeClient },
      );
      await client.removeInboxObserver(
        inbox.chatwootInboxId,
        inbox.chatwootAgentBotId,
      );
    } catch (err) {
      if (!unbindNeedsNothingRemote(err)) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          "could not sync the bot with Chatwoot",
          502,
          "errors.chatwootBindFailed",
        );
      }
    }
  }

  // The inbox row locked for the same reason as in `observeInbox`: the list the audit compares
  // against is read under it. No account lock and no disconnected check, because detaching stays
  // allowed on a disconnected account, as `bindInbox`'s unbind does.
  return runScopedOn(base, ctx, async (db) => {
    await db.$queryRaw`SELECT id FROM inboxes WHERE id = ${inboxId} FOR NO KEY UPDATE`;
    const before = await db.inbox.findUniqueOrThrow({
      where: { id: inboxId },
      select: INBOX_SELECT,
    });
    const { count } = await db.inboxObserver.deleteMany({
      where: { inboxId, agentId },
    });
    const row = await db.inbox.findUniqueOrThrow({
      where: { id: inboxId },
      select: INBOX_SELECT,
    });
    const dto = toInboxDto(row);
    // NOTE: `count` says whether a row was there when the delete ran; a concurrent unobserve that
    // landed first, or a binding that never had one, records nothing.
    if (count > 0) {
      await auditMutation(db, ctx, {
        action: "inbox.unobserve",
        target: `inbox:${inboxId}`,
        before: { observerAgentIds: confirmedObserverIds(before) },
        after: { observerAgentIds: confirmedObserverIds(row) },
      });
    }
    return dto;
  });
}

// Whether Chatwoot answered that this inbox does not exist, the single fact that authorizes
// destroying an operator's mirror row, so deliberately narrow: our own error type and a 404 only.
// Anything else means we did not get an answer. A 403 proves the inbox exists (`authorize` runs
// after the `find`). Separate from `unbindNeedsNothingRemote` though the body matches: the two
// routes agree only because both resolve through the same `find`, and a wrong answer here deletes
// a row where there it only skips a call.
export function remoteInboxIsGone(err: unknown): boolean {
  return err instanceof ChatwootApiError && err.status === 404;
}

// Read the mirror row and ask Chatwoot whether its inbox still exists. Shared by the removal and by
// the removal's PREVIEW, so a dry run answers the same question the write answers: a preview that
// replies from its arguments alone approves exactly what the write then refuses.
async function loadInboxAndAsk(
  ctx: TenantContext,
  inboxId: bigint,
  deps: LoadChatwootClientDeps,
  base: PrismaClient,
): Promise<{ inbox: InboxDto; gone: boolean }> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;

  const row = await runScopedOn(base, ctx, (db) =>
    db.inbox.findUnique({ where: { id: inboxId }, select: INBOX_SELECT }),
  );
  if (!row) {
    throw new NotFoundError("inbox not found", "errors.inboxNotFound");
  }

  // Ask, OUTSIDE any tx. NOTE: unlike `bindInbox`, an AppError raised while loading the client is
  // NOT rethrown as itself — every way of failing to get an answer collapses into the same refusal,
  // because the only thing that matters downstream is that we did not get the 404.
  try {
    const client = await loadChatwootClient(tenantId, row.chatwootInstanceId, {
      base,
      makeClient: deps.makeClient,
    });
    await client.getInbox(row.chatwootInboxId);
  } catch (err) {
    if (!remoteInboxIsGone(err)) {
      // NOTE: the sentence says "confirm", not "reach": this branch also carries answers that did
      // reach us (401, 403, 500), and "could not reach" would be false for those.
      throw new AppError(
        "could not confirm with Chatwoot that this inbox was deleted",
        502,
        "errors.chatwootInboxProbeFailed",
      );
    }
    return { inbox: toInboxDto(row), gone: true };
  }
  return { inbox: toInboxDto(row), gone: false };
}

// The preview half, for a transport that offers a dry run before it writes.
export async function previewInboxRemoval(
  ctx: TenantContext,
  inboxId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<{ inbox: InboxDto; gone: boolean }> {
  return loadInboxAndAsk(ctx, inboxId, deps, base);
}

// Remove the mirror of an inbox that no longer exists in Chatwoot (sync deliberately never prunes: a
// sync that cannot reach an inbox would delete a configured binding). The fence is the feature: the
// mirror recreates an `Inbox` row for any inbox sending traffic (`upsertInbox`), so deleting a live
// inbox's mirror only rebinds it to nobody, and removal is correct only for an inbox Chatwoot says
// is gone. Reads Chatwoot, never writes. Conversations are kept (`onDelete: SetNull`); llm_usage and
// execution_logs keep a dangling `inbox_id` (no foreign key), shown as an unnamed bucket.
export async function removeInbox(
  ctx: TenantContext,
  inboxId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<void> {
  const { gone } = await loadInboxAndAsk(ctx, inboxId, deps, base);
  if (!gone) {
    throw new AppError(
      "this inbox still exists in Chatwoot; delete it there first",
      409,
      "errors.inboxStillExists",
    );
  }

  // NOTE: a writer already in flight (a sync listed before the upstream deletion, a webhook being
  // mirrored) can put the row back, deliberately: a tombstone would make `upsertInbox` refuse to
  // recreate a row for traffic, leaving customers reaching nobody with no repair. The window costs
  // a row reappearing unbound. `deleteMany`, not `delete`: a concurrent removal after the read would
  // make `delete` answer P2025 (a 500) for two operators doing the same correct thing.
  await runScopedOn(base, ctx, async (db) => {
    // NOTE: re-read under the row lock, not from `inbox` above: a sync or bind can write in the
    // window left open above, and the trail describes what was removed, not what was read.
    await db.$queryRaw`SELECT id FROM inboxes WHERE id = ${inboxId} FOR NO KEY UPDATE`;
    // biome-ignore lint/plugin/one-conversation-responder: what an inbox being removed was bound to, for its audit.
    const current = await db.inbox.findUnique({
      where: { id: inboxId },
      select: {
        id: true,
        name: true,
        chatwootInboxId: true,
        agentId: true,
        // NOTE: the watchers go with it (`InboxObserver` cascades on the inbox), so they are in the
        // projection, read under the same lock: the trail names who was watching, on the one
        // action that cannot be undone.
        observers: { select: { agentId: true, attachedAt: true } },
      },
    });
    const { count } = await db.inbox.deleteMany({ where: { id: inboxId } });
    // NOTE: Only when THIS call is the one that removed it. `deleteMany` is idempotent on purpose (two
    // operators doing the same correct thing must not produce a 500), and a row per attempt would
    // put the same removal on the trail as many times as it was retried.
    if (count > 0 && current) {
      await auditMutation(db, ctx, {
        action: "inbox.remove",
        target: `inbox:${inboxId}`,
        before: {
          id: String(current.id),
          name: current.name,
          chatwootInboxId: current.chatwootInboxId,
          agentId: current.agentId === null ? null : String(current.agentId),
          // NOTE: the cascade's casualties, on the removal's row rather than a separate
          // `inbox.unobserve`: one action happened.
          observerAgentIds: confirmedObserverIds(current),
        },
      });
    }
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface RemoteInbox {
  chatwootInboxId: number;
  name: string;
  channelType: string | null;
  // WhatsApp provider (whatsapp_cloud | default | baileys | zapi) — only meaningful for
  // Channel::Whatsapp; null otherwise. Surfaced by the inbox serializer (json.provider).
  provider: string | null;
  // Chatwoot's OWN out-of-hours auto-reply, the two halves of it that are configuration
  // (json.working_hours_enabled / json.out_of_office_message on the same serializer). Kept because an
  // agent can be bound to an inbox that already answers out of hours on a schedule this product
  // cannot see — chatwootAutoRepliesOutOfHours (./out-of-office.ts) is the rule that reads them.
  workingHoursEnabled: boolean;
  outOfOfficeMessage: string | null;
}

// Which inboxes' out-of-hours state was read, per inbox, which is the unit the answer is about: an
// account-wide flag would throw away the inboxes read correctly. `parseInboxList` keeps dropping
// what it cannot read, right for the caller that draws the result; this names the ids it decided,
// so a caller reporting coverage can name the others. "Decided" means the two fields the rule reads
// (`chatwootAutoRepliesOutOfHours`) arrived in the promised shape: a boolean switch and, when on, a
// string message. A default standing in for an unreadable value is the silence this breaks.
export function readInboxStates(raw: unknown): {
  inboxes: RemoteInbox[];
  decided: Set<number> | null;
} {
  const payload = isRecord(raw) ? raw.payload : raw;
  // Not a list at all: nothing was decided, and there is no id to name. The caller reads `null` as
  // "this account said nothing I could use", which is different from an account that listed zero.
  if (!Array.isArray(payload)) return { inboxes: [], decided: null };
  const decided = new Set<number>();
  for (const item of payload) {
    if (!isRecord(item)) continue;
    const id =
      typeof item.id === "number"
        ? item.id
        : typeof item.id === "string" && /^\d+$/.test(item.id)
          ? Number(item.id)
          : null;
    if (id === null) continue;
    if (typeof item.working_hours_enabled !== "boolean") continue;
    if (
      item.working_hours_enabled &&
      // NOTE: an explicit `null` is a read answer (the column is nullable and null by default, so
      // "working hours on, no message" is the ordinary state). Rejecting it would put nearly every
      // install into `unchecked`. `undefined` (key absent) and other types stay unreadable.
      item.out_of_office_message !== null &&
      typeof item.out_of_office_message !== "string"
    ) {
      continue;
    }
    decided.add(id);
  }
  return { inboxes: parseInboxList(raw), decided };
}

// Pure parse of the Chatwoot inbox-list response. Confirmed against the chatwoot-pro fork:
// `{ payload: [{ id, name, channel_type, … }] }`. Tolerant of a bare array and of
// missing name/channel_type; skips entries without a numeric id.
export function parseInboxList(raw: unknown): RemoteInbox[] {
  const payload = isRecord(raw) ? raw.payload : raw;
  const arr = Array.isArray(payload) ? payload : [];
  const out: RemoteInbox[] = [];
  for (const item of arr) {
    if (!isRecord(item)) continue;
    const id =
      typeof item.id === "number"
        ? item.id
        : typeof item.id === "string" && /^\d+$/.test(item.id)
          ? Number(item.id)
          : null;
    if (id === null) continue;
    out.push({
      chatwootInboxId: id,
      name: typeof item.name === "string" ? item.name : `Inbox ${id}`,
      channelType:
        typeof item.channel_type === "string" ? item.channel_type : null,
      provider: typeof item.provider === "string" ? item.provider : null,
      // Strict boolean, like every other operator switch read off a wire we do not own: absent,
      // "true" and 1 all read as off, so a shape change can only ever stop the warning, never invent
      // one about an inbox that answers nothing.
      workingHoursEnabled: item.working_hours_enabled === true,
      outOfOfficeMessage:
        typeof item.out_of_office_message === "string"
          ? item.out_of_office_message
          : null,
    });
  }
  return out;
}

// ── account discovery (instance-setup helper) ──

export interface ChatwootAccountClaim {
  tenantId: string;
  tenantName: string | null;
  // True when the owner is the tenant currently being configured (a reconnectable own account),
  // false when another tenant owns it (blocked).
  isCurrent: boolean;
}

export interface ChatwootAccountSummary {
  id: number;
  name: string;
  role: string | null;
  // Which tenant already owns this Chatwoot account (server + id), if any — for the super-admin
  // account picker on a shared server. Populated only by listDeploymentAccounts (it has the
  // deployment's serverKey); undefined on the stateless pre-connect probe.
  claim?: ChatwootAccountClaim | null;
}

export const chatwootAccountsProbeSchema = z
  .object({
    baseUrl: z.string().url().max(2000),
    token: z.string().min(1).max(2000),
  })
  .strict();
export type ChatwootAccountsProbeInput = z.infer<
  typeof chatwootAccountsProbeSchema
>;

// Pure parse of the Chatwoot `/api/v1/profile` response. The owner's reachable accounts live under
// `accounts: [{ id, name, role, … }]`. Tolerant of a bare array, a missing `accounts`, a string id,
// and a missing name/role; skips entries without a numeric id. Returns [] when the token is valid
// but attached to no account (the caller then offers the manual-id fallback).
export function parseChatwootAccounts(raw: unknown): ChatwootAccountSummary[] {
  const accounts = isRecord(raw) ? raw.accounts : raw;
  const arr = Array.isArray(accounts) ? accounts : [];
  const out: ChatwootAccountSummary[] = [];
  for (const item of arr) {
    if (!isRecord(item)) continue;
    const id =
      typeof item.id === "number"
        ? item.id
        : typeof item.id === "string" && /^\d+$/.test(item.id)
          ? Number(item.id)
          : null;
    if (id === null) continue;
    out.push({
      id,
      name: typeof item.name === "string" ? item.name : `Account ${id}`,
      role: typeof item.role === "string" ? item.role : null,
    });
  }
  return out;
}

export interface ListAccountsDeps extends AccountIdentityDeps {
  fetchProfile?: (p: { baseUrl: string; token: string }) => Promise<unknown>;
  // How the bots are moved when the webhook base changes (tests inject the Chatwoot client).
  repoint?: RepointDeps;
}

// Turns a (baseUrl, token) pair into the list of accounts that token can reach, for the
// instance-setup form (so the operator never types the numeric accountId by hand). Stateless: no DB
// write, the token is NOT persisted (it is provided again at create-time). Network/SSRF/auth failure
// surfaces as a clean 502 the UI converts into the manual-id fallback.
export async function listChatwootAccounts(
  input: ChatwootAccountsProbeInput,
  deps: ListAccountsDeps = {},
): Promise<ChatwootAccountSummary[]> {
  const data = parseInput(chatwootAccountsProbeSchema, input);
  const fetchProfile = deps.fetchProfile ?? fetchChatwootProfile;
  let raw: unknown;
  try {
    raw = await fetchProfile({ baseUrl: data.baseUrl, token: data.token });
  } catch {
    // NOTE: never surface the underlying message (it can echo the URL) and never log the token —
    // a uniform 502 + i18n key keeps the response predictable for the manual-id fallback.
    throw new AppError(
      "could not reach Chatwoot with the provided URL/token",
      502,
      "errors.chatwootProfileFailed",
    );
  }
  return parseChatwootAccounts(raw);
}

export interface SyncInboxesResult {
  total: number;
  created: number;
  updated: number;
}

// Pull the inbox list from Chatwoot (admin-token) and reconcile the local mirror: upsert by
// (tenant, instance, chatwootInboxId), refreshing name/channelType. The agent BINDING
// (`Inbox.agentId`) is owned locally and PRESERVED — sync never clears it. Inboxes removed upstream
// are left in place (keeping a binding beats pruning it; an explicit unbind is a separate action).
// DNS + the GET happen OUTSIDE the tx; only the upserts run inside the scoped tx.
export async function syncInboxes(
  ctx: TenantContext,
  instanceId: bigint,
  deps: LoadChatwootClientDeps = {},
  base: PrismaClient = basePrisma,
): Promise<SyncInboxesResult> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  // Confirm the instance belongs to the tenant (scoped) before any network.
  const instance = await runScopedOn(base, ctx, (db) =>
    db.chatwootInstance.findUnique({
      where: { id: instanceId },
      select: { id: true },
    }),
  );
  if (!instance) {
    throw new NotFoundError(
      "chatwoot instance not found",
      "errors.chatwootInstanceNotFound",
    );
  }
  // Network OUTSIDE the tx.
  const client = await loadChatwootClient(tenantId, instanceId, {
    base,
    makeClient: deps.makeClient,
  });
  const remote = parseInboxList(await client.listInboxes());

  // Best-effort: refresh the account display name (Chatwoot can rename it). Sync is the operator's
  // explicit "reconcile with Chatwoot" gesture, so it is the natural moment. A failure is ignored —
  // the stored name (or null) is kept and the #id badge still identifies the account.
  let accountName: string | undefined;
  try {
    const name = await client.getAccountName();
    if (name) accountName = name;
  } catch {
    // ignore — keep the stored name
  }

  // Reconcile (scoped tx, no network).
  return runScopedOn(base, ctx, async (db) => {
    // NOTE: the whole reconcile serializes on the account row, the one lock that covers an inbox
    // that does not exist yet: two first-time syncs (auto-sync on load plus the button) would both
    // read `existing` as null. Syncs of different accounts never contend.
    await db.$queryRaw`SELECT id FROM chatwoot_instances WHERE id = ${instanceId} FOR NO KEY UPDATE`;
    // The rename is its own conditional write, so a name Chatwoot did not change does not
    // count as one. The `null` arm is not decoration: `accountName <> 'x'` is NULL for a row whose
    // name is NULL, so a plain `not` would silently skip the very rows that most need the name.
    let renamed = false;
    if (accountName !== undefined) {
      const { count } = await db.chatwootInstance.updateMany({
        where: {
          id: instanceId,
          OR: [{ accountName: null }, { accountName: { not: accountName } }],
        },
        data: { accountName },
      });
      renamed = count > 0;
    }
    let created = 0;
    let updated = 0;
    for (const inbox of remote) {
      // The comparison lives inside the write: a webhook's `upsertInbox` (no account lock) can
      // commit a rename between a read and an upsert, which would then overwrite it and record no
      // change. Raw SQL because it must be one statement: a create-then-catch cannot work (P2002
      // aborts the scoped transaction) and Prisma's upsert cannot "update only if it differs".
      // `xmax = 0` separates inserted from updated; a matching conflict returns no row.
      const [touched] = await db.$queryRaw<{ inserted: boolean }[]>`
        INSERT INTO inboxes
          (tenant_id, chatwoot_instance_id, chatwoot_inbox_id, name, channel_type, provider,
           created_at, updated_at)
        VALUES (${tenantId}::bigint, ${instanceId}::bigint, ${inbox.chatwootInboxId}::int,
                ${inbox.name}::text, ${inbox.channelType}::text, ${inbox.provider}::text,
                now(), now())
        ON CONFLICT (tenant_id, chatwoot_instance_id, chatwoot_inbox_id) DO UPDATE
           SET name = EXCLUDED.name,
               channel_type = EXCLUDED.channel_type,
               provider = EXCLUDED.provider,
               -- The mirror's inbox clock described the name and channel this replaces, and
               -- the list carries no clock of its own: cleared, so the mirror falls back to its
               -- position rule instead of letting a delivery older than this read write it back.
               metadata_clock = CASE
                 WHEN inboxes.name IS DISTINCT FROM EXCLUDED.name
                   OR inboxes.channel_type IS DISTINCT FROM EXCLUDED.channel_type
                 THEN NULL ELSE inboxes.metadata_clock END,
               updated_at = now()
         WHERE inboxes.name IS DISTINCT FROM EXCLUDED.name
            OR inboxes.channel_type IS DISTINCT FROM EXCLUDED.channel_type
            OR inboxes.provider IS DISTINCT FROM EXCLUDED.provider
        RETURNING (xmax = 0) AS inserted`;
      if (touched?.inserted) created++;
      else if (touched) updated++;
    }
    const result = { total: remote.length, created, updated };
    // NOTE: `updated` counts inboxes this sync changed, not ones that existed: the Channels page
    // auto-syncs every active account on open, and a reconcile that moved nothing is a read, which
    // gets no trail row and no "3 updated" toast.
    if (created > 0 || updated > 0 || renamed) {
      await auditMutation(db, ctx, {
        action: "instance.sync_inboxes",
        target: `chatwoot_instance:${instanceId}`,
        after: { ...result, accountRenamed: renamed },
      });
    }
    return result;
  });
}
