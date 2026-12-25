import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import {
  buildConnConfig,
  discoverMcpServer,
  httpErrorCode,
} from "@/graph/tools/mcp";
import {
  AppError,
  ConflictError,
  NotFoundError,
  quotingReason,
} from "@/lib/errors";
import {
  hasSafeStdioCommandChars,
  isMcpStdioLauncher,
  MCP_STDIO_LAUNCHERS,
  stdioCommandLauncher,
} from "@/lib/mcp-launchers";
import { parseInput } from "@/lib/parse-input";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  markUndisclosed,
  redactEndpoint,
  refForAudit,
  undisclosedMoved,
} from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import {
  credentialHeaderName,
  type McpHeaders,
  mcpHeadersInput,
  mcpHeadersProblem,
  readMcpHeaders,
} from "@/modules/mcp-connections/headers";
import { ensureAccessToken } from "@/modules/vault/access-token";
import { ensureFreshGoogleAccessToken } from "@/modules/vault/google-oauth";
import { ensureFreshMcpAccessToken } from "@/modules/vault/mcp-oauth";
import {
  handsOutAccessToken,
  secretTypeGrant,
} from "@/modules/vault/secret-types";
import {
  readableVaultRef,
  readVaultRefFacts,
  readVaultRefId,
  requireVaultRef,
  tryResolveVaultEntry,
} from "@/modules/vault/service";

// MCP server connections (per-tenant). The connection is the transport + endpoint + a vault
// credential reference; the per-agent allowlist of discovered tools lives in AgentToolSelection
// (source=MCP). `discover` connects to the server (network, OUTSIDE any tx) to list the tool names
// the UI offers for the allowlist. stdio is RCE on the host and gated by config.mcpStdioEnabled.

const TRANSPORTS = ["streamableHttp", "sse", "stdio"] as const;

export interface McpConnectionDto {
  id: string;
  name: string;
  transport: string;
  url: string | null;
  command: string | null;
  credentialRef: string | null;
  headers: McpHeaders;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SELECT = {
  id: true,
  name: true,
  transport: true,
  url: true,
  command: true,
  credentialRef: true,
  headers: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDto(r: {
  id: bigint;
  name: string;
  transport: string;
  url: string | null;
  command: string | null;
  credentialRef: string | null;
  headers: unknown;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}): McpConnectionDto {
  // NOTE: `credentialRef` is handed out only where it NAMES an entry: rows can predate
  // `requireVaultRef` and hold a value no resolver matches, and `mcp_connection_list` returns this DTO
  // under a scope narrower than the console's.
  return {
    ...r,
    id: String(r.id),
    credentialRef: readableVaultRef(r.credentialRef),
    headers: readMcpHeaders(r.headers),
  };
}

// What the audit row carries: identity, policy and shape are PROJECTED, the rest is in `UNDISCLOSED`
// and compared without being carried (a column in neither changes without writing a row). `url` is
// redacted to its origin and `command` projected as its launcher (`bunx`/`uvx`): both can carry a
// token on an append-only row every tenant admin reads; both whole values are still compared. The raw
// `credentialRef` is compared too, since two opaque values project identically and legacy rows can
// hold them. `tests/modules/audit-config-families.test.ts` holds the fence over this model's columns.
function auditProjection(r: {
  name: string;
  transport: string;
  url: string | null;
  command: string | null;
  credentialRef: string | null;
  headers: unknown;
  enabled: boolean;
}) {
  const cred = refForAudit(r.credentialRef);
  return {
    name: r.name,
    transport: r.transport,
    urlMasked: r.url === null ? null : redactEndpoint(r.url),
    commandLauncher:
      r.command === null ? null : stdioCommandLauncher(r.command),
    credentialRef: cred.ref,
    credentialRefOpaque: cred.opaque,
    headerNames: Object.keys(readMcpHeaders(r.headers)).sort(),
    enabled: r.enabled,
  };
}

// The columns the projection above may not publish, compared and never carried
// (`@/modules/audit/projection`). All three are in BOTH halves: the row shows the URL's origin, the
// stdio launcher and the readable ref, and the comparison sees the whole value, so a token moved
// inside a path or an argument still records that the connection changed. `headers` shows its
// names only: a value is a template, but an operator can still type a literal key into one.
const UNDISCLOSED = ["url", "command", "credentialRef", "headers"] as const;

export const mcpConnectionCreateSchema = z
  .object({
    name: z.string().min(1).max(128),
    transport: z.enum(TRANSPORTS),
    url: z.string().url().max(2000).nullish(),
    command: z.string().min(1).max(2000).nullish(),
    credentialRef: z.string().min(1).max(128).nullish(),
    headers: mcpHeadersInput.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type McpConnectionCreate = z.infer<typeof mcpConnectionCreateSchema>;

export const mcpConnectionUpdateSchema = mcpConnectionCreateSchema
  .partial()
  .strict();
export type McpConnectionUpdate = z.infer<typeof mcpConnectionUpdateSchema>;

// Validates transport/url/command coherence + (for network transports) SSRF. Network (DNS) lookup
// happens here, BEFORE the tx. `effective` carries the merged post-update values for re-validation.
async function assertTransportValid(effective: {
  transport: string;
  url?: string | null;
  command?: string | null;
}): Promise<void> {
  if (effective.transport === "stdio") {
    if (!config.mcpStdioEnabled) {
      throw new AppError(
        "stdio transport is disabled on this server",
        400,
        "errors.mcpStdioDisabled",
      );
    }
    if (!effective.command) {
      throw new AppError(
        "stdio transport requires a command",
        400,
        "errors.mcpCommandRequired",
      );
    }
    // The command must launch via a runtime we ship in the image (bunx | uvx). Free-form executables
    // are rejected (the env has no Node/npx/python; an arbitrary path is a footgun + drifts from the
    // image contract). The launcher is the first token; the rest is its args.
    if (!isMcpStdioLauncher(stdioCommandLauncher(effective.command))) {
      throw new AppError(
        `stdio command must start with a supported launcher (${MCP_STDIO_LAUNCHERS.join(", ")})`,
        400,
        "errors.mcpLauncherInvalid",
        { launchers: MCP_STDIO_LAUNCHERS.join(", ") },
      );
    }
    // Defense in depth: reject shell metacharacters / control chars / over-long input. The spawn is
    // shell-free (cross-spawn, shell:false), so `; shutdown now` is already inert — but we refuse it
    // outright rather than rely on that one property staying true.
    if (!hasSafeStdioCommandChars(effective.command)) {
      throw new AppError(
        "stdio command contains unsupported characters",
        400,
        "errors.mcpCommandInvalid",
      );
    }
    return;
  }
  if (!effective.url) {
    throw new AppError(
      "http/sse transport requires a url",
      400,
      "errors.mcpUrlRequired",
    );
  }
  await assertSafeOutboundUrl(effective.url);
}

export function assertHeadersFit(
  headers: Record<string, unknown>,
  transport: string,
  credentialHeader: string | null,
): asserts headers is McpHeaders {
  const problem = mcpHeadersProblem(headers, transport, credentialHeader);
  if (problem) {
    const error = new AppError(
      `invalid headers: ${problem.message}`,
      400,
      "errors.mcpHeadersInvalid",
      { reason: problem.message },
      "headers",
    );
    throw quotingReason(error, problem);
  }
}

async function credentialHeaderFor(
  db: ScopedDb,
  ref: string | null,
): Promise<string | null> {
  if (!ref) return null;
  const entry = await readVaultRefFacts(db, ref);
  return credentialHeaderName(true, entry?.kind, entry?.paramName);
}

// The half of the headers check that needs the credential: a declared header may not be the one the
// credential is sent in. Exported for the MCP dry run, which asks it of the state the write would
// leave; the write asks it again inside its transaction.
export async function assertMcpConnectionHeadersFit(
  ctx: TenantContext,
  state: {
    headers: Record<string, unknown>;
    transport: string;
    credentialRef: string | null;
  },
  base: PrismaClient = basePrisma,
): Promise<void> {
  const credentialHeader = await runScopedOn(base, ctx, (db) =>
    credentialHeaderFor(db, state.credentialRef),
  );
  assertHeadersFit(state.headers, state.transport, credentialHeader);
}

export async function listMcpConnections(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<McpConnectionDto[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.mcpServerConnection.findMany({
      select: SELECT,
      orderBy: { name: "asc" },
    }),
  );
  return rows.map(toDto);
}

export async function getMcpConnection(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<McpConnectionDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.mcpServerConnection.findUnique({ where: { id }, select: SELECT }),
  );
  if (!row) {
    throw new NotFoundError(
      "mcp connection not found",
      "errors.mcpConnectionNotFound",
    );
  }
  return toDto(row);
}

async function assertNameFree(
  db: ScopedDb,
  name: string,
  exceptId?: bigint,
): Promise<void> {
  const existing = await db.mcpServerConnection.findFirst({
    where: { name },
    select: { id: true },
  });
  if (existing && existing.id !== exceptId) {
    throw new ConflictError(
      "mcp connection name already in use",
      "errors.mcpNameTaken",
      "name",
    );
  }
}

// Everything `createMcpConnection` refuses about an input WITHOUT reading the database, as one call,
// so the MCP dry run answers with the apply's verdict. Async only because `assertTransportValid` is;
// it makes no query.
export async function assertMcpConnectionCreatable(input: McpConnectionCreate) {
  const data = parseInput(mcpConnectionCreateSchema, input);
  await assertTransportValid(data);
  const headers = data.headers ?? {};
  assertHeadersFit(headers, data.transport, null);
  return data;
}

// ADVISORY, like `assertToolNameAvailable`: it reads outside the write's transaction, so
// `assertNameFree` inside the tx stays the authority; this lets the preview refuse the common reuse.
// `exceptId` for the update path: a connection keeping its own name is not a collision.
export async function assertMcpConnectionNameAvailable(
  ctx: TenantContext,
  name: string,
  base: PrismaClient = basePrisma,
  exceptId?: bigint,
): Promise<void> {
  await runScopedOn(base, ctx, (db) => assertNameFree(db, name, exceptId));
}

export async function createMcpConnection(
  ctx: TenantContext,
  input: McpConnectionCreate,
  base: PrismaClient = basePrisma,
): Promise<McpConnectionDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const data = await assertMcpConnectionCreatable(input);
  return runScopedOn(base, ctx, async (db) => {
    await assertNameFree(db, data.name);
    const credentialRef = data.credentialRef
      ? await requireVaultRef(db, data.credentialRef, "credentialRef")
      : null;
    const headers = data.headers ?? {};
    assertHeadersFit(
      headers,
      data.transport,
      await credentialHeaderFor(db, credentialRef),
    );
    const row = await db.mcpServerConnection.create({
      data: {
        tenantId,
        name: data.name,
        transport: data.transport,
        url: data.url ?? null,
        command: data.command ?? null,
        credentialRef,
        headers,
        enabled: data.enabled ?? true,
      },
      select: SELECT,
    });
    await auditMutation(db, ctx, {
      action: "mcp_connection.create",
      target: `mcp_connection:${row.id}`,
      after: auditProjection(row),
    });
    return toDto(row);
  });
}

// The judgement `updateMcpConnection` makes about a patch (schema, and that the MERGED
// transport/url/command is coherent and reachable), against a snapshot the CALLER supplies so the MCP
// preview validates and renders from the same row; reading twice could approve one state and
// describe another.
export async function assertMcpConnectionUpdatable(
  patch: McpConnectionUpdate,
  current: {
    transport: string;
    url: string | null;
    command: string | null;
    headers: unknown;
  },
): Promise<McpConnectionUpdate> {
  const data = parseInput(mcpConnectionUpdateSchema, patch);
  const transport = data.transport ?? current.transport;
  // Re-validate the merged result (SSRF/DNS outside the tx).
  await assertTransportValid({
    transport,
    url: data.url !== undefined ? data.url : current.url,
    command: data.command !== undefined ? data.command : current.command,
  });
  const headers = data.headers ?? readMcpHeaders(current.headers);
  assertHeadersFit(headers, transport, null);
  return data;
}

export async function updateMcpConnection(
  ctx: TenantContext,
  id: bigint,
  patch: McpConnectionUpdate,
  base: PrismaClient = basePrisma,
): Promise<McpConnectionDto> {
  const current = await runScopedOn(base, ctx, (db) =>
    db.mcpServerConnection.findUnique({
      where: { id },
      select: { transport: true, url: true, command: true, headers: true },
    }),
  );
  if (!current) {
    throw new NotFoundError(
      "mcp connection not found",
      "errors.mcpConnectionNotFound",
    );
  }
  const data = await assertMcpConnectionUpdatable(patch, current);
  return runScopedOn(base, ctx, async (db) => {
    // LOCKED before the snapshot the trail compares against. The `current` read above is outside
    // this transaction on purpose — it feeds the SSRF check, which does DNS — so it is not the
    // snapshot: at READ COMMITTED two concurrent PATCHes would both read state A, the first commits
    // B, and the second files a row saying A became C, attributing B's change to whoever wrote C.
    await db.$queryRaw`SELECT 1 FROM "mcp_server_connections" WHERE "id" = ${id} FOR UPDATE`;
    const snapshot = await db.mcpServerConnection.findUniqueOrThrow({
      where: { id },
      select: SELECT,
    });
    if (data.name) await assertNameFree(db, data.name, id);
    const credentialRef = data.credentialRef
      ? await requireVaultRef(db, data.credentialRef, "credentialRef")
      : null;
    const headers = data.headers ?? readMcpHeaders(snapshot.headers);
    assertHeadersFit(
      headers,
      data.transport ?? snapshot.transport,
      await credentialHeaderFor(
        db,
        data.credentialRef !== undefined
          ? credentialRef
          : snapshot.credentialRef,
      ),
    );
    await db.mcpServerConnection.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.transport !== undefined ? { transport: data.transport } : {}),
        ...(data.url !== undefined ? { url: data.url ?? null } : {}),
        ...(data.command !== undefined
          ? { command: data.command ?? null }
          : {}),
        ...(data.credentialRef !== undefined ? { credentialRef } : {}),
        ...(data.headers !== undefined ? { headers } : {}),
        ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
      },
    });
    const row = await db.mcpServerConnection.findUniqueOrThrow({
      where: { id },
      select: SELECT,
    });
    const beforeProj = auditProjection(snapshot);
    const afterProj = auditProjection(row);
    const undisclosed = undisclosedMoved(snapshot, row, UNDISCLOSED);
    if (undisclosed || projectionMoved(beforeProj, afterProj)) {
      await auditMutation(db, ctx, {
        action: "mcp_connection.update",
        target: `mcp_connection:${id}`,
        before: undisclosed ? markUndisclosed(beforeProj) : beforeProj,
        after: undisclosed ? markUndisclosed(afterProj) : afterProj,
      });
    }
    return toDto(row);
  });
}

export async function deleteMcpConnection(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    // Locked, then read before the delete: after `deleteMany` there is nothing left to name what
    // was removed.
    await db.$queryRaw`SELECT 1 FROM "mcp_server_connections" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.mcpServerConnection.findUnique({
      where: { id },
      select: SELECT,
    });
    const res = await db.mcpServerConnection.deleteMany({ where: { id } });
    if (res.count === 0 || !current) {
      throw new NotFoundError(
        "mcp connection not found",
        "errors.mcpConnectionNotFound",
      );
    }
    await auditMutation(db, ctx, {
      action: "mcp_connection.delete",
      target: `mcp_connection:${id}`,
      before: auditProjection(current),
    });
  });
}

export interface McpReferences {
  // Agents that have granted this MCP connection (id for deep-linking to /agents/:id). Deduped.
  agents: { id: string; name: string }[];
}

// Reverse index: which agents granted this MCP connection (AgentToolSelection.mcpServerConnectionId),
// so the UI can list usage and warn before deletion. Deduped by agent. Empty when the id isn't found
// in the tenant (RLS-scoped read).
export async function mcpReferences(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<McpReferences> {
  return runScopedOn(base, ctx, async (db) => {
    const rows = await db.agentToolSelection.findMany({
      where: { mcpServerConnectionId: id },
      select: { agent: { select: { id: true, name: true } } },
    });
    const seen = new Map<string, string>();
    for (const r of rows) {
      if (r.agent) seen.set(String(r.agent.id), r.agent.name);
    }
    return {
      agents: [...seen].map(([agentId, name]) => ({ id: agentId, name })),
    };
  });
}

// One discovered tool's parameter, summarized from its JSON Schema property for display in the
// allowlist UI (name + a readable type label + description + whether it is required).
export interface DiscoveredMcpToolArg {
  name: string;
  type: string | null;
  description: string | null;
  required: boolean;
}

// A tool advertised by a remote MCP server: its bare name (exactly how the model sees it — we set
// prefixToolNameWithServerName:false), the model-facing description, and its argument summary.
export interface DiscoveredMcpTool {
  name: string;
  description: string | null;
  args: DiscoveredMcpToolArg[];
}

// Readable type label for one JSON Schema property (enum → "enum", array → "item[]", union → "a | b").
function jsonSchemaTypeLabel(p: {
  type?: unknown;
  enum?: unknown;
  items?: unknown;
}): string | null {
  if (Array.isArray(p.enum) && p.enum.length > 0) return "enum";
  const ty = p.type;
  if (typeof ty === "string") {
    if (ty === "array") {
      const items = p.items as { type?: unknown } | undefined;
      return typeof items?.type === "string" ? `${items.type}[]` : "array";
    }
    return ty;
  }
  if (Array.isArray(ty)) {
    const parts = ty.filter((x): x is string => typeof x === "string");
    return parts.length > 0 ? parts.join(" | ") : null;
  }
  return null;
}

// Summarizes an MCP tool's JSON Schema (DynamicStructuredTool.schema is the raw JSON Schema here,
// not Zod) into a flat arg list for the UI. Non-object / property-less schemas yield no args.
export function summarizeToolArgs(schema: unknown): DiscoveredMcpToolArg[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as { properties?: unknown; required?: unknown };
  if (!s.properties || typeof s.properties !== "object") return [];
  const required = new Set(
    Array.isArray(s.required)
      ? s.required.filter((r): r is string => typeof r === "string")
      : [],
  );
  return Object.entries(s.properties as Record<string, unknown>).map(
    ([name, raw]) => {
      const p = (raw && typeof raw === "object" ? raw : {}) as {
        type?: unknown;
        description?: unknown;
        enum?: unknown;
        items?: unknown;
      };
      return {
        name,
        type: jsonSchemaTypeLabel(p),
        description: typeof p.description === "string" ? p.description : null,
        required: required.has(name),
      };
    },
  );
}

// Connects to the server and returns its tools — name, description and argument summary — for the
// per-agent allowlist UI. The scoped read (config + credential) is short; the connect/getTools
// network call happens OUTSIDE the tx.
// Discover result: the server's advertised tools plus its server-level `instructions` (MCP
// initialize result), surfaced so the operator sees the server's scope in the UI (and the agent
// runtime injects it into the prompt). instructions is null when the server advertises none.
export interface DiscoveredMcp {
  tools: DiscoveredMcpTool[];
  instructions: string | null;
}

// How long the console's discovery waits for the server: under the ~30s after which the HTTP
// client gives up on the request, so a server that hangs answers with a reason instead of a
// dropped connection. The connection still closes when the SDK's own request timeout fires.
const DISCOVERY_TIMEOUT_MS = 20_000;

class DiscoveryTimeout extends Error {}

function withDiscoveryTimeout<T>(
  work: Promise<T>,
  ms = DISCOVERY_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DiscoveryTimeout(`${ms / 1000}`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

// Error codes the runtime gives a request that never reached a server (Bun's and Node's spellings).
const UNREACHABLE_CODES = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "ETIMEDOUT",
  "FailedToOpenSocket",
]);

function unreachable(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

// A failed discovery is the MCP server's failure, not ours: 502 with a sentence the console shows
// as is, by kind (credential refused, an HTTP status, no answer in time, not reachable, anything
// else). The upstream error's own text stays in the log, since a response body can echo the
// request URL and the credential in its query.
function discoveryError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof DiscoveryTimeout) {
    const seconds = Number(err.message);
    return new AppError(
      `the MCP server did not answer within ${seconds}s`,
      502,
      "errors.mcpDiscoveryTimeout",
      { seconds },
    );
  }
  // Only an HTTP error status counts; a JSON-RPC error carries a negative protocol code
  // (-32601) in the same field, and that is a malformed exchange, not an HTTP answer.
  const code = httpErrorCode(err);
  const status = code !== null && code >= 400 && code < 600 ? code : null;
  if (status === 401 || status === 403) {
    return new AppError(
      `the MCP server refused the credential (HTTP ${status})`,
      502,
      "errors.mcpDiscoveryAuth",
      { status },
    );
  }
  if (status !== null) {
    return new AppError(
      `the MCP server answered HTTP ${status}`,
      502,
      "errors.mcpDiscoveryHttp",
      { status },
    );
  }
  if (unreachable(err)) {
    return new AppError(
      "could not reach the MCP server",
      502,
      "errors.mcpDiscoveryUnreachable",
    );
  }
  return new AppError(
    "the MCP server could not be listed",
    502,
    "errors.mcpDiscoveryFailed",
  );
}

export const __discoveryForTest = { discoveryError, withDiscoveryTimeout };

export async function discoverMcpTools(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<DiscoveredMcp> {
  const sel = await runScopedOn(base, ctx, async (db) => {
    const conn = await db.mcpServerConnection.findUnique({
      where: { id },
      select: {
        name: true,
        transport: true,
        url: true,
        command: true,
        credentialRef: true,
      },
    });
    if (!conn) {
      throw new NotFoundError(
        "mcp connection not found",
        "errors.mcpConnectionNotFound",
      );
    }
    const entry = conn.credentialRef
      ? await tryResolveVaultEntry(db, conn.credentialRef)
      : null;
    return {
      ...conn,
      kind: entry?.kind ?? null,
      paramName: entry?.paramName ?? null,
      tokenPrefix: entry?.tokenPrefix ?? null,
      credentialBaseUrl: entry?.baseUrl ?? null,
      // A kind that hands out an access token carries a JSON blob, not a string; the token is
      // resolved below (outside the tx). Other kinds carry a plain string secret.
      secret:
        !handsOutAccessToken(entry?.kind) && typeof entry?.secret === "string"
          ? entry.secret
          : null,
    };
  });

  // Resolved outside the tx (network) before connecting, so Discover authenticates the same way a
  // live agent turn does.
  let secret = sel.secret;
  let renewCredential:
    | ((rejected: string) => Promise<string | null>)
    | undefined;
  if (handsOutAccessToken(sel.kind) && sel.credentialRef) {
    const id2 = readVaultRefId(sel.credentialRef);
    if (id2 !== null) {
      if (secretTypeGrant(sel.kind)) {
        secret = await ensureAccessToken(ctx, id2, base);
        renewCredential = (rejected) =>
          ensureAccessToken(ctx, id2, base, { rejected });
      } else {
        secret =
          sel.kind === "mcp_oauth"
            ? await ensureFreshMcpAccessToken(ctx, id2, base)
            : await ensureFreshGoogleAccessToken(ctx, id2, base);
      }
    }
  }

  const target = {
    connId: id,
    name: sel.name,
    transport: sel.transport,
    url: sel.url,
    command: sel.command,
    secret,
    credentialBaseUrl: sel.credentialBaseUrl,
    credentialKind: sel.kind,
    credentialParamName: sel.paramName,
    credentialTokenPrefix: sel.tokenPrefix,
    renewCredential,
    enabledTools: [],
  };
  const connConfig = await buildConnConfig(target, {
    stdioEnabled: config.mcpStdioEnabled,
  });
  const { tools, instructions } = await withDiscoveryTimeout(
    discoverMcpServer(target, connConfig),
  ).catch((err: unknown) => {
    logger.warn({ err, mcp: sel.name }, "mcp discovery failed");
    throw discoveryError(err);
  });
  return {
    instructions,
    tools: tools.map((t) => ({
      name: t.name,
      description:
        typeof t.description === "string" && t.description.length > 0
          ? t.description
          : null,
      args: summarizeToolArgs((t as { schema?: unknown }).schema),
    })),
  };
}
