import { z } from "zod";
import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { isNativeToolName } from "@/graph/tools/catalog";
import { normalizeExpectedStatuses } from "@/graph/tools/http-status";
import { normalizeToolName } from "@/graph/tools/toolName";
import { parseDbId } from "@/lib/db-id";
import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  markUndisclosed,
  redactEndpoint,
  refForAudit,
  undisclosedMoved,
} from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import {
  operatorToolRef,
  readGuardrailsConfig,
} from "@/modules/guardrails/settings";
import {
  ACTED_WHEN_EQUALS_MAX,
  type ActedWhen,
  actedWhenProblem,
  readActedWhen,
} from "@/modules/tool-definitions/acted-when";
import {
  type AppointmentDeclaration,
  readAppointmentDeclaration,
} from "@/modules/tool-definitions/appointment";
import {
  MODEL_RESPONSE_CHAR_MAX,
  MODEL_RESPONSE_CHAR_MIN,
  maxResponseCharsAcceptable,
  readResponseTemplateResult,
  storableResponseTemplate,
} from "@/modules/tool-definitions/response-template";
import { secretTypeHasOperatorFields } from "@/modules/vault/secret-types";
import {
  dialableBaseUrl,
  readableVaultRef,
  readVaultRefFacts,
  requireVaultRef,
} from "@/modules/vault/service";
import { unsupportedBodyShape } from "./body-shape";
import {
  isRagToolName,
  lockToolNames,
  resourceHoldingToolName,
  toolsUnderModelName,
} from "./namespace";
import {
  normalizeToolShapes,
  renderedVariableNames,
  sentVariableNames,
} from "./normalize";
import {
  isProactiveName,
  malformedProactiveToken,
} from "./proactive-placeholder";
import {
  announceFollowedAgents,
  type RenameToolResult,
  renameCustomTool,
  type ToolRowPatch,
} from "./rename";
import {
  isSecretName,
  PLACEHOLDER_NAME_SOURCE,
  SECRET_VAR,
} from "./secret-placeholder";

// Custom HTTP tool definitions (per-tenant). A definition is the LLM-facing parameter schema +
// the server-trusted wiring (urlTemplate, allowedHosts, headers, credentialRef). The credential is
// referenced by vault name, never inlined; the runtime resolves it and the SSRF guard + origin
// allowlist apply at invoke time. Granting a definition to an agent is a separate concern
// (AgentToolSelection, source=HTTP).

// The methods a tool definition may carry. Exported because three writers reach that column: this
// module's zod schema (REST + MCP), the agent import, and the editor's one-shot test run.
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpToolMethod = (typeof HTTP_METHODS)[number];

// The method a definition takes when its author named none. Shared with the editor's test run so
// a definition with no method is tested with the same request it is saved as.
export const DEFAULT_HTTP_METHOD: HttpToolMethod = "POST";

// The label's authoring limit, shared with the import's rename: a label it moves must still be
// savable from the console, which validates against this.
export const TOOL_LABEL_MAX = 200;

// The method a caller sent, or null when it is not one of the five. Uppercases first, because the
// runtime does (`def.method.toUpperCase()`) and a hand-written `get` is the same request.
export function readHttpMethod(raw: unknown): HttpToolMethod | null {
  if (typeof raw !== "string") return null;
  const up = raw.trim().toUpperCase();
  return (HTTP_METHODS as readonly string[]).includes(up)
    ? (up as HttpToolMethod)
    : null;
}

export interface ToolDefinitionDto {
  id: string;
  name: string;
  label: string;
  description: string | null;
  method: string;
  urlTemplate: string;
  allowedHosts: string[];
  headers: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
  credentialRef: string | null;
  enabled: boolean;
  expectedStatuses: number[];
  ackEnabled: boolean;
  ackMessage: string | null;
  // What this tool's response declares about an appointment, or null.
  appointment: Record<string, unknown> | null;
  // How its response says the call acted, for a turn review rule, or null (acted-when.ts).
  actedWhen: ActedWhen | null;
  // The GENERIC integration instance this tool hands `{{conversation_ref}}` for, or null.
  conversationRefIntegrationId: string | null;
  // This tool's ceiling on what the model receives, or null for the default.
  maxResponseChars: number | null;
  // A clip of this tool's response is logged at info instead of paging; false is the default.
  silenceTruncationAlert: boolean;
  // Its arguments and result are never recorded; false is the default.
  sensitive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SELECT = {
  id: true,
  name: true,
  label: true,
  description: true,
  method: true,
  urlTemplate: true,
  allowedHosts: true,
  headers: true,
  inputSchema: true,
  outputSchema: true,
  query: true,
  body: true,
  credentialRef: true,
  enabled: true,
  expectedStatuses: true,
  ackEnabled: true,
  ackMessage: true,
  appointment: true,
  actedWhen: true,
  conversationRefIntegrationId: true,
  maxResponseChars: true,
  silenceTruncationAlert: true,
  sensitive: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDto(r: {
  id: bigint;
  name: string;
  label: string;
  description: string | null;
  method: string;
  urlTemplate: string;
  allowedHosts: string[];
  headers: unknown;
  inputSchema: unknown;
  outputSchema: unknown;
  query: unknown;
  body: unknown;
  credentialRef: string | null;
  enabled: boolean;
  expectedStatuses: number[];
  ackEnabled: boolean;
  ackMessage: string | null;
  appointment: unknown;
  actedWhen: unknown;
  conversationRefIntegrationId: bigint | null;
  maxResponseChars: number | null;
  silenceTruncationAlert: boolean;
  sensitive: boolean;
  createdAt: Date;
  updatedAt: Date;
}): ToolDefinitionDto {
  return {
    id: String(r.id),
    name: r.name,
    label: r.label,
    description: r.description,
    method: r.method,
    urlTemplate: r.urlTemplate,
    allowedHosts: r.allowedHosts,
    headers: (r.headers ?? {}) as Record<string, unknown>,
    inputSchema: (r.inputSchema ?? {}) as Record<string, unknown>,
    // NOTE: verbatim, deliberately not re-read through `readResponseTemplateResult` like `appointment`:
    // that would erase a legacy JSON Schema a caller may still read back. The write already stores
    // a declared template normalized.
    outputSchema: (r.outputSchema ?? {}) as Record<string, unknown>,
    query: (r.query ?? {}) as Record<string, unknown>,
    body: (r.body ?? {}) as Record<string, unknown>,
    // NOTE: the stored value only where it NAMES an entry: a legacy row, written before `requireVaultRef`
    // guarded the writers, may hold a secret VALUE, and this DTO goes out over REST and `mcp:read`.
    credentialRef: readableVaultRef(r.credentialRef),
    enabled: r.enabled,
    expectedStatuses: r.expectedStatuses,
    ackEnabled: r.ackEnabled,
    ackMessage: r.ackMessage,
    // Read back through the same reader the runtime uses, so what the editor shows is what would
    // actually be honored: a declaration the reader refuses reads as none, here as well as there.
    appointment: readAppointmentDeclaration(r.appointment) as Record<
      string,
      unknown
    > | null,
    actedWhen: readActedWhen(
      r.actedWhen,
      readAppointmentDeclaration(r.appointment),
    ),
    conversationRefIntegrationId:
      r.conversationRefIntegrationId === null
        ? null
        : String(r.conversationRefIntegrationId),
    maxResponseChars: r.maxResponseChars,
    silenceTruncationAlert: r.silenceTruncationAlert,
    sensitive: r.sensitive,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// What the audit row carries: identity, policy and shape. Every other mutable column is listed in
// `UNDISCLOSED` (compared, never carried); a column in neither half changes without writing a row,
// which `tests/modules/audit-config-families.test.ts` fences. `urlTemplate` is redacted to its
// origin because a token in the path or query is how these templates are actually written. The raw
// `credentialRef` is compared as well, since two different opaque refs project the same.
function auditProjection(r: {
  name: string;
  label: string;
  description: string | null;
  method: string;
  urlTemplate: string;
  allowedHosts: string[];
  headers: unknown;
  inputSchema: unknown;
  outputSchema: unknown;
  query: unknown;
  body: unknown;
  credentialRef: string | null;
  enabled: boolean;
  expectedStatuses: number[];
  ackEnabled: boolean;
  ackMessage: string | null;
  appointment: unknown;
  actedWhen: unknown;
  conversationRefIntegrationId: bigint | null;
  maxResponseChars: number | null;
  silenceTruncationAlert: boolean;
  sensitive: boolean;
}) {
  const cred = refForAudit(r.credentialRef);
  return {
    name: r.name,
    label: r.label,
    method: r.method,
    urlMasked: redactEndpoint(r.urlTemplate),
    // NOTE: the COUNT, not the entries: nothing tells a hostname from a pasted secret (`URL` accepts a
    // token as a host), and this row outlives every correction. The count still shows a widening.
    allowedHostCount: r.allowedHosts.length,
    credentialRef: cred.ref,
    credentialRefOpaque: cred.opaque,
    enabled: r.enabled,
    ackEnabled: r.ackEnabled,
    expectedStatuses: r.expectedStatuses,
    maxResponseChars: r.maxResponseChars,
    silenceTruncationAlert: r.silenceTruncationAlert,
    sensitive: r.sensitive,
    // An id, and the door it names is the point of the trail: a tool starting to hand this
    // conversation to an operator's system is exactly the change a reader of the trail looks for.
    conversationRefIntegrationId:
      r.conversationRefIntegrationId === null
        ? null
        : String(r.conversationRefIntegrationId),
  };
}

// The columns the projection above may not publish, compared and never carried
// (`@/modules/audit/projection`). `urlTemplate` and `credentialRef` are in BOTH halves on purpose:
// what the row shows is the origin and the readable ref, and what moves the trail is the whole
// value, so rotating a token inside the path still records that the tool changed.
const UNDISCLOSED = [
  "allowedHosts",
  "credentialRef",
  "description",
  "urlTemplate",
  "headers",
  "inputSchema",
  "outputSchema",
  "query",
  "body",
  "ackMessage",
  "appointment",
  "actedWhen",
] as const;

export const toolDefinitionCreateSchema = z
  .object({
    // Canonicalized on the way in: `buildHttpTool` offers the model `sanitizeToolName(name)`, so
    // any other spelling stores a name the model never sees, and two spellings collide only there.
    name: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .transform(normalizeToolName),
    label: z.string().min(1).max(TOOL_LABEL_MAX),
    description: z.string().max(2000).nullish(),
    method: z.enum(HTTP_METHODS).optional(),
    urlTemplate: z.string().min(1).max(2000),
    // NOTE: allowedHosts may be empty when urlTemplate is relative (starts with /), because the
    // host comes from the credential's baseUrl; for absolute templates at least one host is required.
    allowedHosts: z.array(z.string().min(1).max(255)).max(50),
    headers: z.record(z.string(), z.unknown()).optional(),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    // What this tool's RESPONSE should look like by the time it reaches the model. Only a declared
    // `mode: "template"` is judged (refused when the reader would not honour it); any other object,
    // such as a legacy JSON Schema written through MCP, is accepted as is.
    outputSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .superRefine((v, ctx) => {
        if (v === undefined) return;
        const r = readResponseTemplateResult(v);
        if (r.declared && !r.ok) {
          ctx.addIssue({ code: "custom", message: r.problem });
        }
      }),
    // Query-string params (Record<string,string> templates), applied for any method.
    query: z.record(z.string(), z.unknown()).optional(),
    // Body shape: { mode: "kv", rows } | { mode: "raw", raw } | legacy { mode: "fields" }, checked
    // by assertSupportedBody rather than a zod refinement: only an AppError reaches the author as a
    // message telling them what to write instead.
    body: z.record(z.string(), z.unknown()).optional(),
    credentialRef: z.string().min(1).max(128).nullish(),
    enabled: z.boolean().optional(),
    // Normalized (deduped/sorted, 2xx and out-of-range dropped) rather than rejected: see
    // graph/tools/http-status. Accepts numeric strings, which a JSON body from REST/MCP often carries.
    expectedStatuses: z.array(z.union([z.number(), z.string()])).optional(),
    // Optional "I'll look into that for you…" ack posted to the customer (with a typing indicator)
    // BEFORE this (typically slow) tool runs. Opt-in per tool.
    ackEnabled: z.boolean().optional(),
    ackMessage: z.string().max(2000).nullish(),
    // What this tool's RESPONSE declares about an appointment. Validated by the reader the runtime
    // uses, so a shape it would silently ignore is rejected instead of stored. Null clears it.
    appointment: z
      .record(z.string(), z.unknown())
      .nullish()
      .refine((v) => v == null || readAppointmentDeclaration(v) !== null, {
        message:
          'appointment must be { action: "book"|"cancel", idPath, startPath (book only), summaryPath?, reminderOffsetsHours?, askConfirmationOnLast? }; a path is dot-separated keys with numeric array indexes, e.g. data.items.0.id',
      }),
    // How this tool's RESPONSE says the call acted, which is what lets it excuse a turn review rule
    // (docs/turn-review.md). `path` is required unless the tool declares an appointment, and
    // `equals` needs a path; judged with the effective appointment by `assertActedWhen`. Null clears it.
    actedWhen: z
      .object({
        path: z.string().max(200).optional(),
        equals: z.string().max(ACTED_WHEN_EQUALS_MAX).optional(),
      })
      .strict()
      .nullish(),
    // The GENERIC integration instance this tool hands `{{conversation_ref}}` for. An id, as a
    // string or a number (REST and MCP both carry either). Checked against the tenant's own
    // instances in the service; null clears it.
    conversationRefIntegrationId: z
      .union([z.string().regex(/^[1-9]\d{0,18}$/), z.number().int().positive()])
      .nullish(),
    // How many characters of the response the model receives; null (or absent) is the default. Any
    // number is let through here and judged by `assertMaxResponseChars`, so the refusal names the band.
    maxResponseChars: z.number().nullish(),
    silenceTruncationAlert: z.boolean().optional(),
    sensitive: z.boolean().optional(),
  })
  .strict();
export type ToolDefinitionCreate = z.infer<typeof toolDefinitionCreateSchema>;

export const toolDefinitionUpdateSchema = toolDefinitionCreateSchema
  .partial()
  .strict();
export type ToolDefinitionUpdate = z.infer<typeof toolDefinitionUpdateSchema>;

export async function listToolDefinitions(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<ToolDefinitionDto[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.toolDefinition.findMany({ select: SELECT, orderBy: { name: "asc" } }),
  );
  return rows.map(toDto);
}

export async function getToolDefinition(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<ToolDefinitionDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.toolDefinition.findUnique({ where: { id }, select: SELECT }),
  );
  if (!row) {
    throw new NotFoundError(
      "tool definition not found",
      "errors.toolDefinitionNotFound",
    );
  }
  return toDto(row);
}

async function assertNameFree(
  db: ScopedDb,
  name: string,
  exceptId?: bigint,
  // The name the row carries now. A save that does not MOVE the name is not asking the namespace
  // question, and the console sends the whole row on every save, so an unrelated edit to a tool
  // that was legal when created must not be refused.
  currentName?: string,
): Promise<void> {
  // Compared through the DERIVATION, not as text: a legacy `Search_Knowledge` and the
  // console's `normalizeToolName(label)` are one identity to the model. `undefined` is a CREATE and
  // stays separate, because `normalizeToolName("")` answers `"tool"`.
  const moving =
    currentName === undefined ||
    normalizeToolName(name) !== normalizeToolName(currentName);
  await lockToolNames(db);
  // NOTE: a native's name is reserved at assembly, so a tool under one would never reach the
  // model. Refused where it is typed; the import renames instead (agents/transfer.ts).
  if (isNativeToolName(name)) {
    throw new ConflictError(
      "tool name belongs to a built-in tool",
      "errors.toolNameReserved",
      "name",
    );
  }
  // One namespace reaches the model, so a code tool's name is taken here too (code-tools/service.ts
  // asks this table the same question).
  // RAG publishes its own built-ins, assembled before either tool table (namespace.ts).
  if (moving && isRagToolName(name)) {
    throw new ConflictError(
      "tool name belongs to a built-in tool",
      "errors.toolNameReserved",
      "name",
    );
  }
  const [under, resource] = await Promise.all([
    // By the name the MODEL sees (namespace.ts): `buildHttpTool` sanitizes, so a row spelled `Foo`
    // and one spelled `foo` are one tool there.
    toolsUnderModelName(db, name),
    // A document template publishes `send_<slug>` and a data table `query_<slug>`, assembled before
    // either tool table.
    moving ? resourceHoldingToolName(db, name) : null,
  ]);
  const existing = under.httpIds.filter((id) => id !== exceptId);
  if (existing.length > 0 || under.codeIds.length > 0 || resource) {
    throw new ConflictError(
      "tool name already in use",
      "errors.toolNameTaken",
      "name",
    );
  }
}

// A tool that renders `{{conversation_ref}}` has to name the GENERIC instance it hands the handle
// for, and the instance has to be one: refused here rather than accepted and then failing every call.
async function resolveConversationRefIntegration(
  db: ScopedDb,
  raw: string | number | null | undefined,
): Promise<bigint | null> {
  if (raw == null) return null;
  const id = parseDbId(String(raw));
  const instance =
    id === null
      ? null
      : await db.integrationInstance.findUnique({
          where: { id },
          select: { catalogType: true },
        });
  if (id !== null && instance?.catalogType === "GENERIC") return id;
  throw new AppError(
    "conversationRefIntegrationId must name a generic webhook integration of this workspace",
    400,
    "errors.toolConversationRefIntegrationInvalid",
    undefined,
    "conversationRefIntegrationId",
  );
}

// What the runtime resolves itself: `{{conversation_ref}}` and `{{proactive.<field>}}`.
function assertRuntimeNames(
  shapes: Parameters<typeof renderedVariableNames>[0],
  integrationId: bigint | null,
): void {
  assertProactiveNames(shapes);
  // The name belongs to the minted ref: a field of that name would put a value the model (or a
  // constant) chose where the receiver expects the handle, and the callback would never correlate.
  const schema = shapes.inputSchema;
  if (
    schema &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    Object.hasOwn(schema, "conversation_ref")
  ) {
    throw new AppError(
      "conversation_ref is reserved for the conversation reference the runtime mints; name the field something else",
      400,
      "errors.toolConversationRefFieldReserved",
      undefined,
      "inputSchema",
    );
  }
  if (integrationId !== null) return;
  // Read normalized, as the call reads them: a field added now can turn a stored `{name}` into a token.
  const { shapes: normalized } = normalizeToolShapes({
    urlTemplate:
      typeof shapes.urlTemplate === "string" ? shapes.urlTemplate : undefined,
    headers: shapes.headers,
    query: shapes.query,
    body: shapes.body,
    inputSchema: shapes.inputSchema,
  });
  if (
    !sentVariableNames({ ...normalized, method: shapes.method }).has(
      "conversation_ref",
    )
  )
    return;
  throw new AppError(
    "this tool sends {{conversation_ref}}, so it has to name the generic webhook integration the reference is for (conversationRefIntegrationId)",
    400,
    "errors.toolConversationRefIntegrationRequired",
    undefined,
    "conversationRefIntegrationId",
  );
}

// A declared `proactive.*` field would be dropped at run time, since the value is the message's, and a
// token the grammar does not read would go out as literal text.
export function assertProactiveNames(
  shapes: Parameters<typeof renderedVariableNames>[0],
): void {
  const schema = shapes.inputSchema;
  if (
    schema &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    Object.keys(schema).some(isProactiveName)
  ) {
    throw new AppError(
      "a field name cannot start with proactive.: that prefix reads the data of a proactive message",
      400,
      "errors.toolProactiveFieldReserved",
      undefined,
      "inputSchema",
    );
  }
  for (const key of [
    "urlTemplate",
    "headers",
    "query",
    "body",
    "inputSchema",
  ] as const) {
    const token = firstMalformedProactive(shapes[key]);
    if (token === null) continue;
    throw new AppError(
      `${token} names no field of a proactive message's data (expected {{proactive.<field>}})`,
      400,
      "errors.toolProactiveTokenInvalid",
      { token },
      key,
    );
  }
}

function firstMalformedProactive(value: unknown): string | null {
  if (typeof value === "string") return malformedProactiveToken(value);
  if (!value || typeof value !== "object") return null;
  for (const v of Object.values(value)) {
    const found = firstMalformedProactive(v);
    if (found !== null) return found;
  }
  return null;
}

// The same questions for a caller that previews without writing (the MCP dry run), asked in a
// scoped read of their own. ADVISORY, like the other preview checks: the apply asks them again inside
// its own transaction, which is the authority.
export async function assertToolConversationRefResolvable(
  ctx: TenantContext,
  shapes: Parameters<typeof renderedVariableNames>[0],
  rawIntegrationId: string | number | null | undefined,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    const id = await resolveConversationRefIntegration(db, rawIntegrationId);
    assertRuntimeNames(shapes, id);
  });
}

function assertSupportedBody(body: unknown): void {
  const reason = unsupportedBodyShape(body);
  if (reason) throw new AppError(reason, 400);
}

// The placeholders `graph/tools/http.ts` neutralizes before parsing a template, so this asks the
// runtime's question at write time. The single-brace form is here too because `normalizeToolShapes`
// rewrites `{name}` into `{{name}}` AFTER this check, so a host placeholder must be caught in both.
const URL_TEMPLATE_PLACEHOLDER = new RegExp(
  `\\{\\{\\s*(?:${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}|\\{\\s*[a-zA-Z0-9_]+\\s*\\}`,
  "g",
);

// Relative (`/path`) is legal and stays legal: the host comes from the credential's baseUrl, which
// this function cannot see and which the runtime resolves per call. What it judges is the shape a
// caller controls entirely.
//
// Three problems and three keys rather than one key and a computed sentence: the catalog answers in
// the reader's language, and a reason built here is English prose that would arrive inside a pt-BR
// template (the rule tests/api/error-catalog.test.ts holds, and the one `refuseUnstorable` follows).
export function urlTemplateProblem(
  urlTemplate: string,
): "not-a-url" | "origin-interpolated" | { protocol: string } | null {
  if (urlTemplate.startsWith("/")) return null;
  const originWith = (filler: string): string | null => {
    try {
      return new URL(urlTemplate.replace(URL_TEMPLATE_PLACEHOLDER, filler))
        .origin;
    } catch {
      return null;
    }
  };
  let parsed: URL;
  try {
    parsed = new URL(urlTemplate.replace(URL_TEMPLATE_PLACEHOLDER, "_"));
  } catch {
    return "not-a-url";
  }
  // NOTE: the scheme the outbound guard allows, refused where it is typed. The guard's other half
  // (private ranges, DNS) is read-backed and time-varying, so it is NOT mirrored here.
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { protocol: parsed.protocol };
  }
  // NOTE: the runtime refuses any interpolation that moves the origin, so a placeholder in the
  // origin fails every call. Two fillers tell a host placeholder from a path one: the origin moves.
  if (originWith("aa") !== originWith("bb")) return "origin-interpolated";
  return null;
}

// A relative template (`/path`) needs a credential whose base URL `buildHttpTool` can prepend, or
// the tool throws on its first call. Read through `dialableBaseUrl`, the runtime's own reader: a
// credential kind whose base URL it ignores supplies no host either. The URL the runtime dials is
// that base joined to the template, so its origin is asked the question an absolute template is
// asked: a field in the base's host moves the origin, and the runtime refuses every such call.
export async function relativeTemplateProblem(
  db: ScopedDb,
  urlTemplate: string | null | undefined,
  credentialRef: string | null | undefined,
): Promise<"no-base" | "origin-interpolated" | null> {
  if (typeof urlTemplate !== "string" || !urlTemplate.startsWith("/")) {
    return null;
  }
  const facts = credentialRef
    ? await readVaultRefFacts(db, credentialRef)
    : null;
  const base = facts ? dialableBaseUrl(facts.kind, facts.baseUrl) : null;
  if (base == null) return "no-base";
  return urlTemplateProblem(`${base}${urlTemplate}`) === "origin-interpolated"
    ? "origin-interpolated"
    : null;
}

export async function assertRelativeTemplateHasBase(
  db: ScopedDb,
  urlTemplate: string | null | undefined,
  credentialRef: string | null | undefined,
): Promise<void> {
  const problem = await relativeTemplateProblem(db, urlTemplate, credentialRef);
  if (problem === null) return;
  if (problem === "origin-interpolated") {
    throw new AppError(
      "the attached credential's base URL puts a placeholder in the scheme, host or port, so this tool's request origin would move on every call: keep the placeholder in the base URL's path, or write an absolute urlTemplate",
      400,
      "errors.urlTemplateBaseOriginInterpolated",
    );
  }
  throw new AppError(
    "a urlTemplate starting with / takes its host from the credential's base URL, and no credential here supplies one",
    400,
    "errors.urlTemplateRelativeWithoutBase",
    undefined,
    "urlTemplate",
  );
}

// The preview's half of the rule above. ADVISORY: the check inside the write's transaction is the
// authority, and this one only stops a dry run from approving a row the apply refuses.
export async function assertToolRelativeTemplateResolvable(
  ctx: TenantContext,
  urlTemplate: string | null | undefined,
  credentialRef: string | null | undefined,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, (db) =>
    assertRelativeTemplateHasBase(db, urlTemplate, credentialRef),
  );
}

// The `{{secret}}` family against the attached credential's kind: a `multi_field` entry has no single
// value, so `{{secret}}` on it renders nothing on every call; any other kind has no fields, so a
// `{{secret.<field>}}` renders nothing either. Both are refused where they are written. A field the
// multi-field entry does not have is NOT refused here: fields are edited on the credential, after
// the tool, so that one is a warning (`missingSecretFieldsWarning`) and a per-call report.
export async function assertSecretPlaceholdersFit(
  db: ScopedDb,
  shapes: Parameters<typeof renderedVariableNames>[0],
  credentialRef: string | null | undefined,
): Promise<void> {
  if (!credentialRef) {
    assertNoSecretFieldsUnattached(shapes);
    return;
  }
  const facts = await readVaultRefFacts(db, credentialRef);
  if (!facts) return;
  assertSecretPlaceholdersFitKind(facts.kind, facts.baseUrl, shapes);
  // A multi-field entry whose value does not decrypt, or decrypts to something other than a map of
  // text fields, has no fields to check against, and every call with it fails. Refused rather than
  // passed as "no fields known": an unreadable value is an error, never an absence.
  if (secretTypeHasOperatorFields(facts.kind) && facts.fieldNames === null) {
    throw new AppError(
      "the attached multi-field credential cannot be read: its stored value does not decrypt, or is not a map of text fields. Fill it again in the vault",
      400,
      "errors.vaultFieldsUnreadable",
    );
  }
}

// The kind half of the rule above, on the kind and base URL already read. Pure: no database.
function assertSecretPlaceholdersFitKind(
  kind: string | null,
  baseUrl: string | null,
  shapes: Parameters<typeof renderedVariableNames>[0],
): void {
  const names = [
    ...secretPlaceholderNames(shapes, dialableBaseUrl(kind, baseUrl)),
  ];
  if (names.length === 0) return;
  const multi = secretTypeHasOperatorFields(kind);
  if (multi && names.includes(SECRET_VAR)) {
    throw new AppError(
      "the attached credential has several fields, so {{secret}} has no single value to send; name the field: {{secret.<field>}}",
      400,
      "errors.toolSecretWholeOnMultiField",
    );
  }
  if (!multi && names.some((n) => n !== SECRET_VAR)) {
    throw new AppError(
      `{{secret.<field>}} reads one field of a multi-field credential, and the attached credential is of the "${kind ?? "generic"}" type, which has no fields`,
      400,
      "errors.toolSecretFieldNeedsMultiField",
      { kind: kind ?? "generic" },
    );
  }
}

// A `{{secret.<field>}}` with no credential attached renders empty on every call. Refused like a
// field on a credential that has none. A bare `{{secret}}` without a credential keeps its old
// behavior (it renders empty) and is not refused here.
export function assertNoSecretFieldsUnattached(
  shapes: Parameters<typeof renderedVariableNames>[0],
): void {
  if (![...secretPlaceholderNames(shapes, null)].some((n) => n !== SECRET_VAR))
    return;
  throw new AppError(
    "{{secret.<field>}} reads one field of a multi-field credential, and this tool has no credential attached",
    400,
    "errors.toolSecretFieldWithoutCredential",
  );
}

// The `{{secret}}` family a tool renders, the credential's base URL included when the template is
// relative: `buildHttpTool` prepends that base before it interpolates anything, so a placeholder
// stored there is rendered on every call like one the tool wrote itself. The templates are read
// normalized, as `buildHttpTool` reads them: a stored row may still hold a single-brace `{secret}`.
export function secretPlaceholderNames(
  shapes: Parameters<typeof renderedVariableNames>[0],
  dialableBase: string | null,
): Set<string> {
  const relative =
    typeof shapes.urlTemplate === "string" &&
    shapes.urlTemplate.startsWith("/");
  const normalized = normalizeToolShapes({
    urlTemplate:
      typeof shapes.urlTemplate === "string" ? shapes.urlTemplate : undefined,
    headers: shapes.headers,
    query: shapes.query,
    body: shapes.body,
    inputSchema: shapes.inputSchema,
  }).shapes;
  const names = new Set(
    [...renderedVariableNames({ ...normalized, method: shapes.method })].filter(
      isSecretName,
    ),
  );
  if (relative && dialableBase) {
    for (const n of renderedVariableNames({ urlTemplate: dialableBase })) {
      if (isSecretName(n)) names.add(n);
    }
  }
  return names;
}

// The preview's half of the rule above, ADVISORY like `assertToolRelativeTemplateResolvable`.
export async function assertToolSecretPlaceholdersFit(
  ctx: TenantContext,
  shapes: Parameters<typeof renderedVariableNames>[0],
  credentialRef: string | null | undefined,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, (db) =>
    assertSecretPlaceholdersFit(db, shapes, credentialRef),
  );
}

// Exported for the editor's test run, which refuses what the save refuses.
// The write's question about `actedWhen`, for a preview that never reaches the apply: the stored row's
// appointment, or the one the write carries.
export function assertActedWhenStorable(
  raw: unknown,
  appointment: unknown,
): void {
  storableActedWhen(raw, readAppointmentDeclaration(appointment));
}

// The declaration as stored, or a refusal naming what is missing. `appointment` is the one the row
// will carry beside it.
function storableActedWhen(
  raw: unknown,
  appointment: AppointmentDeclaration | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const problem = actedWhenProblem(raw, appointment);
  if (problem === "path_required")
    throw new AppError(
      "actedWhen needs a path in the response, unless the tool declares an appointment",
      400,
      "errors.toolActedWhenPathRequired",
      undefined,
      "actedWhen.path",
    );
  if (problem === "equals_needs_path")
    throw new AppError(
      "actedWhen.equals needs a path to compare",
      400,
      "errors.toolActedWhenEqualsNeedsPath",
      undefined,
      "actedWhen.path",
    );
  if (problem === "shape")
    throw new AppError(
      "actedWhen must be { path?, equals? }; a path is dot-separated keys with numeric array indexes, e.g. data.items.0.id",
      400,
      "errors.toolActedWhenInvalid",
      undefined,
      "actedWhen",
    );
  const when = readActedWhen(raw, appointment);
  return when === null
    ? Prisma.DbNull
    : (when as unknown as Prisma.InputJsonValue);
}

export function assertMaxResponseChars(value: number | null | undefined): void {
  if (maxResponseCharsAcceptable(value)) return;
  throw new AppError(
    `maxResponseChars must be an integer from ${MODEL_RESPONSE_CHAR_MIN} to ${MODEL_RESPONSE_CHAR_MAX}, or null for the default`,
    400,
    "errors.toolMaxResponseCharsOutOfRange",
    { min: MODEL_RESPONSE_CHAR_MIN, max: MODEL_RESPONSE_CHAR_MAX },
    "maxResponseChars",
  );
}

function assertUsableUrlTemplate(urlTemplate: string | undefined): void {
  if (urlTemplate === undefined) return;
  const problem = urlTemplateProblem(urlTemplate);
  if (problem === null) return;
  if (problem === "not-a-url") {
    throw new AppError(
      "urlTemplate must be an http(s) URL, or a path starting with / when the credential carries a base URL",
      400,
      "errors.urlTemplateNotAUrl",
      undefined,
      "urlTemplate",
    );
  }
  if (problem === "origin-interpolated") {
    throw new AppError(
      "urlTemplate may not put a placeholder in the scheme, host or port: the origin is fixed when the tool is written",
      400,
      "errors.urlTemplateOriginInterpolated",
      undefined,
      "urlTemplate",
    );
  }
  throw new AppError(
    `urlTemplate must be http or https; ${problem.protocol} is not sent by this tool`,
    400,
    "errors.urlTemplateNotHttp",
    { protocol: problem.protocol },
    "urlTemplate",
  );
}

// Everything `createToolDefinition` decides about its INPUT (schema, URL template, body shape)
// before any database is involved, so the MCP preview asks the same question the apply asks.
export function assertToolDefinitionCreatable(input: ToolDefinitionCreate) {
  const data = parseInput(toolDefinitionCreateSchema, input);
  assertSupportedBody(data.body);
  assertUsableUrlTemplate(data.urlTemplate);
  assertMaxResponseChars(data.maxResponseChars);
  return data;
}

// The half of `createToolDefinition`'s verdict that has to READ, for the preview. ADVISORY: it
// reads outside the write's transaction and can be overtaken; `assertNameFree` inside the tx and
// the unique index are what keep one name to one tool.
export async function assertToolNameAvailable(
  ctx: TenantContext,
  name: string,
  base: PrismaClient = basePrisma,
  // The row being renamed, and the name it carries now: a tool keeping its own name is not
  // colliding with itself, and a save that does not MOVE the name is not asking the newer rules
  // (`assertNameFree`).
  exceptId?: bigint,
  currentName?: string,
): Promise<void> {
  await runScopedOn(base, ctx, (db) =>
    assertNameFree(db, name, exceptId, currentName),
  );
}

// The patch an update would apply, judged before any database is involved (the twin of
// `assertToolDefinitionCreatable`), so the MCP preview asks what the apply asks. An undefined field
// is NOT judged: an MCP patch may name only the description.
export function assertToolDefinitionPatchValid(
  patch: ToolDefinitionUpdate,
): ToolDefinitionUpdate {
  const data = parseInput(toolDefinitionUpdateSchema, patch);
  assertSupportedBody(data.body);
  assertUsableUrlTemplate(data.urlTemplate);
  assertMaxResponseChars(data.maxResponseChars);
  return data;
}

export async function createToolDefinition(
  ctx: TenantContext,
  input: ToolDefinitionCreate,
  base: PrismaClient = basePrisma,
): Promise<ToolDefinitionDto> {
  if (ctx.tenantId === null) {
    throw new AppError("tenant required", 400);
  }
  const tenantId = ctx.tenantId;
  const data = assertToolDefinitionCreatable(input);
  // Canonicalize programmatic authoring shapes (JSON-Schema inputSchema, single-brace
  // {var}) so storage always holds what the runtime executes.
  const { shapes } = normalizeToolShapes({
    urlTemplate: data.urlTemplate,
    query: data.query,
    headers: data.headers,
    body: data.body,
    inputSchema: data.inputSchema,
  });
  return runScopedOn(base, ctx, async (db) => {
    await assertNameFree(db, data.name);
    const credentialRef = data.credentialRef
      ? await requireVaultRef(db, data.credentialRef, "credentialRef")
      : null;
    await assertRelativeTemplateHasBase(
      db,
      (shapes.urlTemplate ?? data.urlTemplate) as string,
      credentialRef,
    );
    await assertSecretPlaceholdersFit(
      db,
      { ...shapes, method: data.method ?? DEFAULT_HTTP_METHOD },
      credentialRef,
    );
    const conversationRefIntegrationId =
      await resolveConversationRefIntegration(
        db,
        data.conversationRefIntegrationId,
      );
    assertRuntimeNames(
      { ...shapes, method: data.method ?? DEFAULT_HTTP_METHOD },
      conversationRefIntegrationId,
    );
    const row = await db.toolDefinition.create({
      data: {
        tenantId,
        name: data.name,
        label: data.label,
        description: data.description ?? null,
        method: data.method ?? DEFAULT_HTTP_METHOD,
        urlTemplate: (shapes.urlTemplate ?? data.urlTemplate) as string,
        allowedHosts: data.allowedHosts,
        headers: (shapes.headers ?? {}) as Prisma.InputJsonValue,
        inputSchema: (shapes.inputSchema ?? {}) as Prisma.InputJsonValue,
        outputSchema: storableResponseTemplate(
          data.outputSchema,
        ) as Prisma.InputJsonValue,
        query: (shapes.query ?? {}) as Prisma.InputJsonValue,
        body: (shapes.body ?? {}) as Prisma.InputJsonValue,
        credentialRef,
        enabled: data.enabled ?? true,
        expectedStatuses: normalizeExpectedStatuses(data.expectedStatuses),
        ackEnabled: data.ackEnabled ?? false,
        ackMessage: data.ackMessage ?? null,
        // Stored as the READER understands it, not as it arrived: the zod refine above already
        // refused anything unreadable, and normalizing here means the row can never hold a key the
        // runtime would ignore.
        appointment: (readAppointmentDeclaration(data.appointment) ??
          Prisma.DbNull) as unknown as Prisma.InputJsonValue,
        actedWhen: storableActedWhen(
          data.actedWhen,
          readAppointmentDeclaration(data.appointment),
        ),
        conversationRefIntegrationId,
        maxResponseChars: data.maxResponseChars ?? null,
        silenceTruncationAlert: data.silenceTruncationAlert ?? false,
        sensitive: data.sensitive ?? false,
      },
      select: SELECT,
    });
    await auditMutation(db, ctx, {
      action: "tool.create",
      target: `tool:${row.id}`,
      after: auditProjection(row),
    });
    return toDto(row);
  });
}

export async function updateToolDefinition(
  ctx: TenantContext,
  id: bigint,
  patch: ToolDefinitionUpdate,
  base: PrismaClient = basePrisma,
): Promise<ToolDefinitionDto> {
  const data = assertToolDefinitionPatchValid(patch);
  let followed: RenameToolResult["agents"] = [];
  const dto = await runScopedOn(base, ctx, async (db) => {
    // NOTE: the row is locked before the snapshot the audit trail compares against, or two
    // concurrent PATCHes at READ COMMITTED file a row attributing one's change to the other.
    // The NAMESPACE lock comes first, unconditionally: an agent import takes it before any tool row
    // (agents/transfer.ts), so the reverse order deadlocks. Re-taking it in `assertNameFree` is
    // free (`pg_advisory_xact_lock` is re-entrant within a transaction).
    await lockToolNames(db);
    await db.$queryRaw`SELECT 1 FROM "tool_definitions" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.toolDefinition.findUnique({
      where: { id },
      select: SELECT,
    });
    if (!current) {
      throw new NotFoundError(
        "tool definition not found",
        "errors.toolDefinitionNotFound",
      );
    }
    if (data.name) await assertNameFree(db, data.name, id, current.name);
    // Canonicalize the patched shapes; the current row supplies the rest so the placeholder
    // allowlist sees the effective field set on partial updates.
    const { shapes } = normalizeToolShapes(
      {
        urlTemplate: data.urlTemplate,
        query: data.query,
        headers: data.headers,
        body: data.body,
        inputSchema: data.inputSchema,
      },
      {
        urlTemplate: current.urlTemplate,
        query: current.query,
        headers: current.headers,
        body: current.body,
        inputSchema: current.inputSchema,
      },
    );
    const patchData: ToolRowPatch = {};
    if (data.label !== undefined) patchData.label = data.label;
    if (data.description !== undefined)
      patchData.description = data.description ?? null;
    if (data.method !== undefined) patchData.method = data.method;
    if (data.urlTemplate !== undefined)
      patchData.urlTemplate = (shapes.urlTemplate ??
        data.urlTemplate) as string;
    if (data.allowedHosts !== undefined)
      patchData.allowedHosts = data.allowedHosts;
    if (data.headers !== undefined)
      patchData.headers = shapes.headers as Prisma.InputJsonValue;
    if (data.inputSchema !== undefined)
      patchData.inputSchema = shapes.inputSchema as Prisma.InputJsonValue;
    if (data.outputSchema !== undefined)
      patchData.outputSchema = storableResponseTemplate(
        data.outputSchema,
      ) as Prisma.InputJsonValue;
    if (data.query !== undefined)
      patchData.query = shapes.query as Prisma.InputJsonValue;
    if (data.body !== undefined)
      patchData.body = shapes.body as Prisma.InputJsonValue;
    if (data.credentialRef !== undefined)
      patchData.credentialRef = data.credentialRef
        ? await requireVaultRef(db, data.credentialRef, "credentialRef")
        : null;
    // NOTE: the EFFECTIVE pair, patch over stored, judged only when the patch NAMES one of the two,
    // so a legacy row stays editable through everything else.
    if (data.urlTemplate !== undefined || data.credentialRef !== undefined) {
      await assertRelativeTemplateHasBase(
        db,
        patchData.urlTemplate !== undefined
          ? (patchData.urlTemplate as string)
          : current.urlTemplate,
        patchData.credentialRef !== undefined
          ? (patchData.credentialRef as string | null)
          : current.credentialRef,
      );
    }
    // The EFFECTIVE templates and credential, judged when the patch names either, like the pair above.
    if (
      data.credentialRef !== undefined ||
      data.method !== undefined ||
      data.urlTemplate !== undefined ||
      data.headers !== undefined ||
      data.query !== undefined ||
      data.body !== undefined ||
      data.inputSchema !== undefined
    ) {
      await assertSecretPlaceholdersFit(
        db,
        {
          method: data.method ?? current.method,
          urlTemplate: shapes.urlTemplate ?? current.urlTemplate,
          headers: shapes.headers ?? current.headers,
          query: shapes.query ?? current.query,
          body: shapes.body ?? current.body,
          inputSchema: shapes.inputSchema ?? current.inputSchema,
        },
        patchData.credentialRef !== undefined
          ? (patchData.credentialRef as string | null)
          : current.credentialRef,
      );
    }
    if (data.enabled !== undefined) patchData.enabled = data.enabled;
    if (data.expectedStatuses !== undefined)
      patchData.expectedStatuses = normalizeExpectedStatuses(
        data.expectedStatuses,
      );
    if (data.ackEnabled !== undefined) patchData.ackEnabled = data.ackEnabled;
    if (data.ackMessage !== undefined)
      patchData.ackMessage = data.ackMessage ?? null;
    if (data.maxResponseChars !== undefined)
      patchData.maxResponseChars = data.maxResponseChars;
    if (data.silenceTruncationAlert !== undefined)
      patchData.silenceTruncationAlert = data.silenceTruncationAlert;
    if (data.sensitive !== undefined) patchData.sensitive = data.sensitive;
    if (data.appointment !== undefined)
      patchData.appointment = (readAppointmentDeclaration(data.appointment) ??
        Prisma.DbNull) as unknown as Prisma.InputJsonValue;
    // The EFFECTIVE pair: a patch that removes the appointment is judged against the declaration
    // the row keeps, which may have leaned on it for its path.
    if (data.actedWhen !== undefined || data.appointment !== undefined)
      patchData.actedWhen = storableActedWhen(
        data.actedWhen !== undefined ? data.actedWhen : current.actedWhen,
        readAppointmentDeclaration(
          data.appointment !== undefined
            ? data.appointment
            : current.appointment,
        ),
      );
    // The EFFECTIVE pair again, and for the same reason as the relative template above: judged only
    // when the patch names a template or the instance, so a legacy row stays editable elsewhere.
    const nextRefIntegration =
      data.conversationRefIntegrationId !== undefined
        ? await resolveConversationRefIntegration(
            db,
            data.conversationRefIntegrationId,
          )
        : current.conversationRefIntegrationId;
    if (data.conversationRefIntegrationId !== undefined) {
      patchData.conversationRefIntegration =
        nextRefIntegration === null
          ? { disconnect: true }
          : { connect: { id: nextRefIntegration } };
    }
    if (
      data.conversationRefIntegrationId !== undefined ||
      data.method !== undefined ||
      data.urlTemplate !== undefined ||
      data.headers !== undefined ||
      data.query !== undefined ||
      data.body !== undefined ||
      data.inputSchema !== undefined
    ) {
      assertRuntimeNames(
        {
          urlTemplate: shapes.urlTemplate ?? current.urlTemplate,
          headers: shapes.headers ?? current.headers,
          query: shapes.query ?? current.query,
          body: shapes.body ?? current.body,
          inputSchema: shapes.inputSchema ?? current.inputSchema,
          method: data.method ?? current.method,
        },
        nextRefIntegration,
      );
    }
    // NOTE: The rename first, so it resolves who owns the old name against the row as it was: an
    // `enabled` in the same patch would otherwise make this row the owner of a name it did not hold.
    if (data.name !== undefined && data.name !== current.name) {
      followed = (
        await renameCustomTool(db, {
          kind: "http",
          id,
          from: current.name,
          to: data.name,
          reason: "console",
        })
      ).agents;
    }
    await db.toolDefinition.update({ where: { id }, data: patchData });
    const row = await db.toolDefinition.findUniqueOrThrow({
      where: { id },
      select: SELECT,
    });
    const beforeProj = auditProjection(current);
    const afterProj = auditProjection(row);
    const undisclosed = undisclosedMoved(current, row, UNDISCLOSED);
    // Only when something MOVED: the console PATCHes a whole editor tab per save, so a row per
    // apply would fill the trail with saves that changed nothing (`docs/api-and-fleet.md`).
    if (undisclosed || projectionMoved(beforeProj, afterProj)) {
      await auditMutation(db, ctx, {
        action: "tool.update",
        target: `tool:${id}`,
        before: undisclosed ? markUndisclosed(beforeProj) : beforeProj,
        after: undisclosed ? markUndisclosed(afterProj) : afterProj,
      });
    }
    return toDto(row);
  });
  announceFollowedAgents(ctx, followed);
  return dto;
}

export async function deleteToolDefinition(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    // Locked, then read before the delete: after `deleteMany` there is nothing left to name what
    // was removed, and the same lock keeps a concurrent update from making the row describe a
    // definition that never looked like that.
    // The namespace lock on the DELETE too, for the reason `deleteCodeTool` in
    // modules/code-tools/service.ts spells out: an import resolves a grant and inserts the
    // selection rows under this lock, and a delete committing in that window fails a foreign key
    // that has already been read, taking the whole import down with it.
    await lockToolNames(db);
    await db.$queryRaw`SELECT 1 FROM "tool_definitions" WHERE "id" = ${id} FOR UPDATE`;
    const current = await db.toolDefinition.findUnique({
      where: { id },
      select: SELECT,
    });
    const res = await db.toolDefinition.deleteMany({ where: { id } });
    if (res.count === 0 || !current) {
      throw new NotFoundError(
        "tool definition not found",
        "errors.toolDefinitionNotFound",
      );
    }
    await auditMutation(db, ctx, {
      action: "tool.delete",
      target: `tool:${id}`,
      before: auditProjection(current),
    });
  });
}

export interface ResourceReferences {
  // Agents that have granted this resource (id for deep-linking to /agents/:id). Deduped.
  agents: { id: string; name: string }[];
  // Agents with a turn review rule that names this tool, granted or not: switching off its
  // `actedWhen` or deleting it leaves the rule with no tool that excuses it. HTTP tools only.
  turnRuleAgents?: { id: string; name: string }[];
}

// Reverse index: which agents granted this HTTP tool (AgentToolSelection.toolDefinitionId), so the
// UI can list usage and warn before deletion. Deduped by agent. Empty when the id isn't found in the
// tenant (RLS-scoped read).
export async function toolReferences(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<ResourceReferences> {
  return runScopedOn(base, ctx, async (db) => {
    const rows = await db.agentToolSelection.findMany({
      where: { toolDefinitionId: id },
      select: { agent: { select: { id: true, name: true } } },
    });
    const seen = new Map<string, string>();
    for (const r of rows) {
      if (r.agent) seen.set(String(r.agent.id), r.agent.name);
    }
    const tool = await db.toolDefinition.findUnique({
      where: { id },
      select: { id: true },
    });
    const ref = tool ? operatorToolRef(tool.id) : null;
    const agents = ref
      ? await db.agent.findMany({
          select: { id: true, name: true, settings: true },
          orderBy: { id: "asc" },
        })
      : [];
    return {
      agents: [...seen].map(([agentId, name]) => ({ id: agentId, name })),
      turnRuleAgents: agents
        .filter((a) =>
          readGuardrailsConfig(a.settings).turnReview.rules.some((r) =>
            r.unlessTools.includes(ref as string),
          ),
        )
        .map((a) => ({ id: String(a.id), name: a.name })),
    };
  });
}
