import type {
  InboundAuthStrategy,
  Prisma,
  PrismaClient,
} from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { CONTENT_RETENTION_DAYS_RANGE } from "@/lib/content-retention";
import { AppError, NotFoundError } from "@/lib/errors";
import { inRange } from "@/lib/number-range";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { unstorableProblem } from "@/lib/text";
import {
  markUndisclosed,
  refForAudit,
  undisclosedMoved,
} from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import { armContentRetention } from "@/modules/flowlog/retention";
import { readableVaultRef, requireVaultRef } from "@/modules/vault/service";
import { isUsableHeaderName } from "@/modules/webhooks/inbound/auth";
import {
  generateRouteToken,
  hashRouteToken,
} from "@/modules/webhooks/inbound/route-token";
import {
  isSignatureConfigProblem,
  parseSignatureConfig,
  signatureCoversBody,
  signatureCoversId,
} from "@/modules/webhooks/inbound/signed-message";
import { ensureInboundSweep } from "@/modules/webhooks/inbound/sweep";
import { calendarConfigRangeProblem } from "./calendar-config-ranges";
import { CATALOG, getCatalogEntry } from "./catalog";
import { isFetchBackProblem, parseFetchBackConfig } from "./fetch-back";
import { fetchBackToolProblem } from "./fetch-back-run";
import { isGoogleCalendar } from "./google-calendar-paths";
import { SPREADSHEET_ID_PATTERN } from "./toolpacks/google-sheets";
import type { CatalogEntry } from "./types";

// Integration instances: the per-tenant activation of a catalog entry. Creation mints the opaque
// inbound route token; resolution maps an incoming token to its tenant + instance by a
// constant-time hash lookup (cross-tenant, so asSuperAdmin). The token is stored TWICE:
// `routeTokenHash` is what the inbound path probes, and `routeToken` is an encryptJson() copy so
// the editor can re-show the URL (single-instance read only; older rows decrypt to null and the
// editor offers a rotation). It is an ADDRESS, not the authenticator.

export interface ResolvedInboundRoute {
  id: bigint;
  tenantId: bigint;
  catalogType: string;
  enabled: boolean;
  inboundAuthStrategy: InboundAuthStrategy;
  inboundSecretRef: string | null;
  config: Record<string, unknown>;
}

export async function resolveInboundRouteByToken(
  token: string,
  base: PrismaClient = basePrisma,
): Promise<ResolvedInboundRoute | null> {
  const routeTokenHash = hashRouteToken(token);
  const row = await asSuperAdminOn(base, (db) =>
    db.integrationInstance.findUnique({
      where: { routeTokenHash },
      select: {
        id: true,
        tenantId: true,
        catalogType: true,
        enabled: true,
        inboundAuthStrategy: true,
        inboundSecretRef: true,
        config: true,
      },
    }),
  );
  if (!row) return null;
  return { ...row, config: (row.config ?? {}) as Record<string, unknown> };
}

// `config` is a free-form bag on both writers, and two of its keys are read back as HEADER NAMES by
// the inbound gate, where `request.headers.get` throws on a name outside RFC 7230's token (a 500
// where every other refusal is a uniform 401). This REFUSES rather than trims, so the operator gets
// a refusal naming the key. Only a STRING is judged: a number or null is already ignored by
// `resolveInboundAuthConfig`'s `override`, and refusing it would break an existing row's next save.
// The read refuses too; this one cannot reach rows already written, and that one cannot tell the
// operator.
const HEADER_NAME_KEYS = ["authHeader", "signatureHeader"] as const;

export function assertUsableHeaderNames(config: Record<string, unknown>): void {
  for (const key of HEADER_NAME_KEYS) {
    const value = config[key];
    if (typeof value !== "string") continue;
    if (isUsableHeaderName(value)) continue;
    // NOTE: The sentence names the key because `AppError.field` does not survive every caller: the
    // MCP writer sends `e.message` alone.
    throw new AppError(
      `config.${key} is not a usable header name`,
      400,
      "errors.integrationHeaderNameUnusable",
      { field: `config.${key}` },
      `config.${key}`,
    );
  }
}

function fetchBackRefusal(field: string, problem: string): AppError {
  const path = field ? `config.fetchBack.${field}` : "config.fetchBack";
  return new AppError(
    `${path} ${problem}`,
    400,
    "errors.integrationFetchBackUnusable",
    { field: path, problem },
    path,
  );
}

// A GENERIC instance's consult-back, as far as the body can tell: the shape, and that the id it
// looks up is one the instance's authentication vouches for (an HMAC message that does not sign
// where the id comes from would let a captured signature look up any id).
export function assertFetchBackConfig(
  catalogType: string,
  config: Record<string, unknown>,
  strategy: InboundAuthStrategy | undefined,
): void {
  const parsed = parseFetchBackConfig(config.fetchBack);
  if (parsed === undefined) return;
  if (catalogType !== "GENERIC") {
    throw fetchBackRefusal("", "is only for the generic webhook");
  }
  if (isFetchBackProblem(parsed)) {
    throw fetchBackRefusal(parsed.field, parsed.problem);
  }
  const { source, name } = parsed.idFrom;
  if (
    strategy === "HMAC_SHA256" &&
    !(source === "body"
      ? signatureCoversBody(config.signature)
      : signatureCoversId(config.signature, source, name))
  ) {
    throw fetchBackRefusal(
      "idFrom",
      `reads ${source}.${name}, which the signed message does not cover`,
    );
  }
}

// The tool half, which needs the tenant's rows: it exists here, is enabled, takes the id in a field
// the model would fill, and renders nothing that only a conversation has.
export async function assertFetchBackTool(
  db: ScopedDb,
  config: Record<string, unknown>,
): Promise<void> {
  const parsed = parseFetchBackConfig(config.fetchBack);
  if (parsed === undefined || isFetchBackProblem(parsed)) return;
  const tool = await db.toolDefinition.findUnique({
    where: { id: parsed.toolId },
    select: {
      enabled: true,
      method: true,
      urlTemplate: true,
      headers: true,
      query: true,
      body: true,
      inputSchema: true,
    },
  });
  const problem = fetchBackToolProblem(tool, parsed.idArg);
  if (problem) throw fetchBackRefusal("toolId", problem);
}

// What an HMAC instance signs when it is not the body. Refused whole, naming the field, by the same
// parser the gate reads it with, so a stored config the gate would fail closed on cannot be written.
// A toolpack's provider signs the way its catalog entry knows; the signed message is the generic
// webhook's, where the operator describes a gateway the catalog does not.
export function assertSignatureConfig(
  catalogType: string,
  config: Record<string, unknown>,
): void {
  const parsed = parseSignatureConfig(config.signature);
  if (parsed === undefined) return;
  const problem =
    catalogType !== "GENERIC"
      ? { field: "", problem: "is only for the generic webhook" }
      : isSignatureConfigProblem(parsed)
        ? parsed
        : null;
  if (!problem) return;
  const field = problem.field
    ? `config.signature.${problem.field}`
    : "config.signature";
  throw new AppError(
    `${field} ${problem.problem}`,
    400,
    "errors.integrationSignatureUnusable",
    { field, problem: problem.problem },
    field,
  );
}

// The operator's guidance for a GENERIC instance's events: trusted text that reaches the model
// outside the data fence, on every event this instance delivers. Bounded because it rides every one
// of those turns, and refused rather than repaired, like the header names above.
export const GENERIC_INSTRUCTIONS_MAX_CHARS = 2000;

export function assertCatalogConfig(
  catalogType: string,
  config: Record<string, unknown>,
): void {
  if (catalogType !== "GENERIC") return;
  const value = config.instructions;
  if (value === undefined || value === null) return;
  const problem =
    typeof value !== "string"
      ? "must be a string"
      : value.length > GENERIC_INSTRUCTIONS_MAX_CHARS
        ? `is ${value.length} characters, over the ${GENERIC_INSTRUCTIONS_MAX_CHARS} allowed`
        : unstorableProblem(value, "config.instructions") === null
          ? null
          : "contains a character that cannot be stored";
  if (problem === null) return;
  throw new AppError(
    `config.instructions ${problem}`,
    400,
    "errors.integrationInstructionsUnusable",
    { field: "config.instructions" },
    "config.instructions",
  );
}

// A config number outside its range is refused with 422 naming it, instead of stored as typed and run
// as the reader's clamp.
function assertConfigRanges(
  catalogType: string,
  config: Record<string, unknown>,
  stored?: Record<string, unknown>,
): void {
  if (!isGoogleCalendar(catalogType)) return;
  const problem = calendarConfigRangeProblem(config, stored);
  if (!problem) return;
  const { path, range, got } = problem;
  throw new AppError(
    `${path} must be ${range.int ? "a whole number " : ""}between ${range.min} and ${range.max}, got ${JSON.stringify(got)}`,
    422,
    "errors.integrationConfigOutOfRange",
    { field: path, min: range.min, max: range.max },
    path,
  );
}

// The Sheets pack reads the spreadsheet and tab from the config, so a value it could never use is
// refused at the write instead of stored and failing on every call. An instance without both has
// nothing to work on, so a missing one is refused too.
function assertSheetsConfig(
  catalogType: string,
  config: Record<string, unknown>,
): void {
  if (catalogType !== "GOOGLE_SHEETS") return;
  const missing = (field: string, why: string) =>
    new AppError(
      `${field} ${why}`,
      422,
      "errors.integrationSheetsConfigMissing",
      { field },
      field,
    );
  const invalid = (field: string, why: string) =>
    new AppError(
      `${field} ${why}`,
      422,
      "errors.integrationSheetsConfigInvalid",
      { field },
      field,
    );
  const blank = (v: unknown) =>
    v === undefined || v === null || (typeof v === "string" && !v.trim());
  const id = config.spreadsheetId;
  const sheetId = config.sheetId;
  if (blank(id))
    throw missing(
      "config.spreadsheetId",
      "is required: choose the spreadsheet",
    );
  if (!(typeof id === "string" && SPREADSHEET_ID_PATTERN.test(id.trim())))
    throw invalid(
      "config.spreadsheetId",
      "must be the spreadsheet id (the part of its URL between /d/ and /edit), not the URL",
    );
  if (blank(sheetId))
    throw missing("config.sheetId", "is required: choose the tab");
  if (
    !(typeof sheetId === "number" && Number.isInteger(sheetId) && sheetId >= 0)
  )
    throw invalid(
      "config.sheetId",
      "must be the tab's numeric id (the gid in its URL), not its name",
    );
}

// An inbound route that makes the agent message a customer cannot be left open (GENERIC). Checked
// on create AND update, since a later PATCH to NONE opens the same door.
function assertInboundAuthAllowed(
  entry: CatalogEntry | undefined,
  strategy: InboundAuthStrategy | undefined,
): void {
  if (!entry?.requiresInboundAuth || strategy !== "NONE") return;
  throw new AppError(
    "this integration makes the agent message customers, so its webhook needs authentication: choose a static header or an HMAC signature (NONE is not allowed)",
    400,
    "errors.integrationInboundAuthRequired",
    { field: "inboundAuthStrategy" },
    "inboundAuthStrategy",
  );
}

function assertContentRetention(days: number | null | undefined): void {
  if (days == null || inRange(days, CONTENT_RETENTION_DAYS_RANGE)) return;
  const { min, max } = CONTENT_RETENTION_DAYS_RANGE;
  throw new AppError(
    `contentRetentionDays must be a whole number from ${min} to ${max}, or null to keep the content`,
    422,
    "errors.contentRetentionDaysRange",
    { min, max },
    "contentRetentionDays",
  );
}

// Every refusal a write makes about the body itself, in ONE reader: the service calls it before the
// write and the MCP previews before answering, so a preview never approves what the apply refuses
// (docs/mcp.md, dry-run coherence). `catalogType` is the effective one: the argument on create, the
// row's on update.
export function assertIntegrationWritable(
  catalogType: string,
  params: {
    config?: Record<string, unknown>;
    inboundAuthStrategy?: InboundAuthStrategy;
    contentRetentionDays?: number | null;
  },
  // The row's config on update, so a number stored before the range check existed is not refused
  // when the same value is sent back.
  storedConfig?: Record<string, unknown>,
  // The row's strategy on update, which the consult-back is checked against when the patch keeps it.
  storedStrategy?: InboundAuthStrategy,
): void {
  assertContentRetention(params.contentRetentionDays);
  if (params.config) {
    assertUsableHeaderNames(params.config);
    assertSignatureConfig(catalogType, params.config);
    assertCatalogConfig(catalogType, params.config);
    assertConfigRanges(catalogType, params.config, storedConfig);
    assertSheetsConfig(catalogType, params.config);
  }
  const entry = getCatalogEntry(catalogType);
  assertInboundAuthAllowed(entry, params.inboundAuthStrategy);
  if (params.config || params.inboundAuthStrategy) {
    assertFetchBackConfig(
      catalogType,
      params.config ?? storedConfig ?? {},
      params.inboundAuthStrategy ??
        storedStrategy ??
        (entry?.requiresInboundAuth ? entry.defaultInboundAuth : "NONE"),
    );
  }
}

// A create also stores what it was not sent: no config is stored as `{}`, which a Sheets instance
// cannot work with either. An update without a config keeps the stored one, so it stays on
// assertIntegrationWritable alone.
export function assertIntegrationCreatable(
  catalogType: string,
  params: {
    config?: Record<string, unknown>;
    inboundAuthStrategy?: InboundAuthStrategy;
    contentRetentionDays?: number | null;
  },
): void {
  assertIntegrationWritable(catalogType, params);
  if (!params.config) assertSheetsConfig(catalogType, {});
}

// What the audit row carries: identity, policy and shape are PROJECTED, the rest is in
// `UNDISCLOSED` and compared without being carried. `routeToken` and `routeTokenHash` are in
// neither: the token is the inbound credential, and its change has its own action
// (`integration.rotate_token`). The RAW `credentialRef` is compared as well as projected, because
// two different opaque legacy values both project as `{ref: null, opaque: true}`.
// `tests/modules/audit-config-families.test.ts` holds the fence over this model's columns.
function auditProjection(r: {
  catalogType: string;
  name: string;
  enabled: boolean;
  config: unknown;
  credentialRef: string | null;
  inboundAuthStrategy: string;
  inboundSecretRef: string | null;
  contentRetentionDays: number | null;
}) {
  const cred = refForAudit(r.credentialRef);
  const inbound = refForAudit(r.inboundSecretRef);
  return {
    catalogType: r.catalogType,
    name: r.name,
    enabled: r.enabled,
    credentialRef: cred.ref,
    credentialRefOpaque: cred.opaque,
    inboundAuthStrategy: r.inboundAuthStrategy,
    inboundSecretRef: inbound.ref,
    inboundSecretRefOpaque: inbound.opaque,
    contentRetentionDays: r.contentRetentionDays,
  };
}

// The columns the projection above may not publish, compared and never carried
// (`@/modules/audit/projection`). `config` is `z.record(z.string(), z.unknown())` on both writers,
// so neither its values nor its key names were vouched for by a schema, and a caller-controlled key
// can itself be secret material.
const UNDISCLOSED = ["config", "credentialRef", "inboundSecretRef"] as const;

export interface CreateIntegrationParams {
  catalogType: string;
  name: string;
  config?: Record<string, unknown>;
  credentialRef?: string | null;
  inboundAuthStrategy?: InboundAuthStrategy;
  inboundSecretRef?: string | null;
  enabled?: boolean;
  contentRetentionDays?: number | null;
}

// Returns the plaintext route token for inbound-capable integrations; outbound-only ones
// (Calendar/Drive) carry no token (routeTokenHash null, no inbound auth). Callers surface it to the
// operator who pastes it into the provider; it stays re-readable via getIntegrationInstance.
export async function createIntegrationInstance(
  ctx: TenantContext,
  params: CreateIntegrationParams,
  base: PrismaClient = basePrisma,
): Promise<{ id: bigint; routeToken: string | null }> {
  const entry = getCatalogEntry(params.catalogType);
  if (!entry) {
    throw new AppError(`unknown catalogType: ${params.catalogType}`, 400);
  }
  assertIntegrationCreatable(entry.catalogType, params);
  // Only inbound-capable catalog entries mint a route token; the rest get no inbound surface.
  const minted = entry.supportsInbound ? generateRouteToken() : null;
  const tenantId = ctx.tenantId as bigint;
  const created = await runScopedOn(base, ctx, async (db) => {
    const credentialRef = params.credentialRef
      ? await requireVaultRef(db, params.credentialRef, "credentialRef")
      : null;
    const inboundSecretRef =
      minted && params.inboundSecretRef
        ? await requireVaultRef(db, params.inboundSecretRef, "inboundSecretRef")
        : null;
    await assertFetchBackTool(db, params.config ?? {});
    const row = await db.integrationInstance.create({
      data: {
        tenantId,
        catalogType: params.catalogType,
        name: params.name,
        enabled: params.enabled ?? true,
        config: (params.config ?? {}) as Prisma.InputJsonValue,
        credentialRef,
        inboundAuthStrategy: minted
          ? (params.inboundAuthStrategy ??
            (entry.requiresInboundAuth ? entry.defaultInboundAuth : "NONE"))
          : "NONE",
        inboundSecretRef,
        contentRetentionDays: params.contentRetentionDays ?? null,
        routeTokenHash: minted?.hash ?? null,
        routeToken: minted ? encryptJson(minted.token) : null,
      },
      select: INSTANCE_SELECT,
    });
    await auditMutation(db, ctx, {
      action: "integration.create",
      target: `integration:${row.id}`,
      after: auditProjection(row),
    });
    return row;
  });
  // NOTE: The first inbound instance is the moment a tenant can start stranding deliveries, and the
  // boot arm only reaches tenants that had one then. After the commit, and best-effort: the
  // instance exists either way, and the next boot arms the sweep if this did not.
  if (minted) {
    await ensureInboundSweep(tenantId, base).catch((err) =>
      logger.warn(
        { tenantId: String(tenantId), err },
        "inbound sweep arm failed on integration create; next boot arms it",
      ),
    );
  }
  if (params.contentRetentionDays) await armContentRetention(tenantId, base);
  return { id: created.id, routeToken: minted?.token ?? null };
}

// ── management (per-tenant CRUD over the REST surface) ──

export function listCatalog(): ReadonlyArray<CatalogEntry> {
  return CATALOG;
}

export interface IntegrationInstanceDto {
  id: string;
  catalogType: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  credentialRef: string | null;
  inboundAuthStrategy: InboundAuthStrategy;
  inboundSecretRef: string | null;
  // For how many days the content of what it received is kept; null keeps it for good.
  contentRetentionDays: number | null;
  // NOTE: The inbound webhook token, decrypted. Populated ONLY by getIntegrationInstance (the
  // editor needs it to show the URL); the list leaves it null so N tokens are not sprayed to a
  // screen that shows none of them. `routeTokenStatus` says WHY it is null when it is — see
  // readRouteToken; the list always reports "absent" because it never reads the column.
  routeToken: string | null;
  routeTokenStatus: RouteTokenStatus;
  createdAt: Date;
  updatedAt: Date;
}

const INSTANCE_SELECT = {
  id: true,
  catalogType: true,
  name: true,
  enabled: true,
  config: true,
  credentialRef: true,
  inboundAuthStrategy: true,
  inboundSecretRef: true,
  contentRetentionDays: true,
  createdAt: true,
  updatedAt: true,
} as const;

// Why the three states are distinct. A blob that fails to decrypt does NOT throw here —
// nothing downstream makes a security decision on this value (it is an address for the operator to
// copy), and throwing would 500 the edit modal of every integration on the instance. But it must
// not collapse into `absent` either: that would tell the operator "this predates the feature" when
// the truth is "the key can no longer read it", which sends them looking in the wrong place. So the
// failure keeps its own status, and the logger.warn stays as the ops signal. Both non-present
// states resolve the same way — rotate — but the editor says which one it is.
export type RouteTokenStatus = "present" | "absent" | "unreadable";

function readRouteToken(blob: string | null | undefined): {
  token: string | null;
  status: RouteTokenStatus;
} {
  if (!blob) return { token: null, status: "absent" };
  try {
    return { token: decryptJson<string>(blob), status: "present" };
  } catch {
    logger.warn("integration route token failed to decrypt (rotation needed)");
    return { token: null, status: "unreadable" };
  }
}

function toInstanceDto(r: {
  id: bigint;
  catalogType: string;
  name: string;
  enabled: boolean;
  config: unknown;
  credentialRef: string | null;
  inboundAuthStrategy: InboundAuthStrategy;
  inboundSecretRef: string | null;
  contentRetentionDays: number | null;
  routeToken?: string | null;
  createdAt: Date;
  updatedAt: Date;
}): IntegrationInstanceDto {
  return {
    id: String(r.id),
    catalogType: r.catalogType,
    name: r.name,
    enabled: r.enabled,
    config: (r.config ?? {}) as Record<string, unknown>,
    // NOTE: Both refs only where they NAME an entry (see `readableVaultRef`): older rows of either
    // column can hold a value no resolver ever matched, and this DTO is what `integration_list`
    // returns over `mcp:read`.
    credentialRef: readableVaultRef(r.credentialRef),
    inboundAuthStrategy: r.inboundAuthStrategy,
    inboundSecretRef: readableVaultRef(r.inboundSecretRef),
    contentRetentionDays: r.contentRetentionDays,
    ...(() => {
      const { token, status } = readRouteToken(r.routeToken);
      return { routeToken: token, routeTokenStatus: status };
    })(),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export async function listIntegrationInstances(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<IntegrationInstanceDto[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.integrationInstance.findMany({
      select: INSTANCE_SELECT,
      orderBy: { name: "asc" },
    }),
  );
  return rows.map(toInstanceDto);
}

// The only read that returns the decrypted routeToken — this is what backs the webhook URL
// field in the editor. Keep it out of the list (see IntegrationInstanceDto.routeToken).
export async function getIntegrationInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<IntegrationInstanceDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.integrationInstance.findUnique({
      where: { id },
      select: { ...INSTANCE_SELECT, routeToken: true },
    }),
  );
  if (!row) {
    throw new NotFoundError(
      "integration instance not found",
      "errors.integrationInstanceNotFound",
    );
  }
  return toInstanceDto(row);
}

export interface UpdateIntegrationParams {
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  credentialRef?: string | null;
  inboundAuthStrategy?: InboundAuthStrategy;
  inboundSecretRef?: string | null;
  contentRetentionDays?: number | null;
}

export async function updateIntegrationInstance(
  ctx: TenantContext,
  id: bigint,
  params: UpdateIntegrationParams,
  base: PrismaClient = basePrisma,
): Promise<IntegrationInstanceDto> {
  if (params.config) assertUsableHeaderNames(params.config);
  const saved = await runScopedOn(base, ctx, async (db) => {
    // LOCKED before the snapshot the trail compares against: at READ COMMITTED two concurrent
    // PATCHes both read state A, the first commits B, and the second's `update` blocks, wakes and
    // writes C — filing a row that says A became C and attributing B's change to whoever wrote C.
    await db.$queryRaw`SELECT 1 FROM "integration_instances" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.integrationInstance.findUnique({
      where: { id },
      select: INSTANCE_SELECT,
    });
    if (!current) {
      throw new NotFoundError(
        "integration instance not found",
        "errors.integrationInstanceNotFound",
      );
    }
    assertIntegrationWritable(
      current.catalogType,
      params,
      (current.config ?? {}) as Record<string, unknown>,
      current.inboundAuthStrategy,
    );
    if (params.config) await assertFetchBackTool(db, params.config);
    const credentialRef = params.credentialRef
      ? await requireVaultRef(db, params.credentialRef, "credentialRef")
      : null;
    const inboundSecretRef = params.inboundSecretRef
      ? await requireVaultRef(db, params.inboundSecretRef, "inboundSecretRef")
      : null;
    await db.integrationInstance.update({
      where: { id },
      data: {
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
        ...(params.config !== undefined
          ? { config: params.config as Prisma.InputJsonValue }
          : {}),
        ...(params.credentialRef !== undefined ? { credentialRef } : {}),
        ...(params.inboundAuthStrategy !== undefined
          ? { inboundAuthStrategy: params.inboundAuthStrategy }
          : {}),
        ...(params.inboundSecretRef !== undefined ? { inboundSecretRef } : {}),
        ...(params.contentRetentionDays !== undefined
          ? { contentRetentionDays: params.contentRetentionDays }
          : {}),
      },
    });
    const row = await db.integrationInstance.findUniqueOrThrow({
      where: { id },
      select: INSTANCE_SELECT,
    });
    const beforeProj = auditProjection(current);
    const afterProj = auditProjection(row);
    const undisclosed = undisclosedMoved(current, row, UNDISCLOSED);
    if (undisclosed || projectionMoved(beforeProj, afterProj)) {
      await auditMutation(db, ctx, {
        action: "integration.update",
        target: `integration:${id}`,
        before: undisclosed ? markUndisclosed(beforeProj) : beforeProj,
        after: undisclosed ? markUndisclosed(afterProj) : afterProj,
      });
    }
    return toInstanceDto(row);
  });
  if (params.contentRetentionDays && ctx.tenantId !== null)
    await armContentRetention(ctx.tenantId, base);
  return saved;
}

// Mints a NEW inbound route token, invalidating the old URL the instant it commits. Two
// reasons it exists: an instance created before `routeToken` was stored has no readable URL (only
// the hash survives), and a leaked URL needs a way out. The caller must warn the operator that the
// provider's dashboard has to be updated — nothing else can reach the old address afterwards.
export async function rotateIntegrationRouteToken(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ routeToken: string }> {
  return runScopedOn(base, ctx, async (db) => {
    // Locked BEFORE the snapshot, like every other audited write in this family. At READ COMMITTED
    // a rename committing between this read and the update below is invisible to it, and the row
    // then files a rotation against a name the instance no longer has — the one identifying detail
    // it carries, since neither token is on it.
    await db.$queryRaw`SELECT 1 FROM "integration_instances" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.integrationInstance.findUnique({
      where: { id },
      select: { catalogType: true, name: true },
    });
    if (!current) {
      throw new NotFoundError(
        "integration instance not found",
        "errors.integrationInstanceNotFound",
      );
    }
    // Outbound-only entries (Calendar/Drive) have no inbound surface, so there is no URL to rotate.
    if (!getCatalogEntry(current.catalogType)?.supportsInbound) {
      throw new AppError(
        `integration ${current.catalogType} has no inbound webhook`,
        400,
        "errors.integrationNoInboundWebhook",
        { integration: current.catalogType },
      );
    }
    const minted = generateRouteToken();
    await db.integrationInstance.update({
      where: { id },
      data: {
        routeTokenHash: minted.hash,
        routeToken: encryptJson(minted.token),
      },
    });
    // NOTE: Recorded because the old URL stops answering the instant this commits, and the provider
    // keeps posting to an address nothing serves. NEITHER token is in the projection: the row is
    // readable by every tenant admin and outlives the instance, and the token IS the inbound
    // credential.
    await auditMutation(db, ctx, {
      action: "integration.rotate_token",
      target: `integration:${id}`,
      after: { catalogType: current.catalogType, name: current.name },
    });
    return { routeToken: minted.token };
  });
}

export async function deleteIntegrationInstance(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    // Locked, then read before the delete: after `deleteMany` there is nothing left to name what
    // was removed.
    await db.$queryRaw`SELECT 1 FROM "integration_instances" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.integrationInstance.findUnique({
      where: { id },
      select: INSTANCE_SELECT,
    });
    const res = await db.integrationInstance.deleteMany({ where: { id } });
    if (res.count === 0 || !current) {
      throw new NotFoundError(
        "integration instance not found",
        "errors.integrationInstanceNotFound",
      );
    }
    await auditMutation(db, ctx, {
      action: "integration.delete",
      target: `integration:${id}`,
      before: auditProjection(current),
    });
  });
}
