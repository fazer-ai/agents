import type {
  StructuredToolInterface,
  ToolRunnableConfig,
} from "@langchain/core/tools";
import { z } from "zod";
import logger from "@/api/lib/logger";
import config, { type InternalTarget } from "@/config";
import { DEFAULT_TIMEZONE, partsInTimezone } from "@/graph/time";
import { acted } from "@/graph/tools/call-scope";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { fenceReporterOf } from "@/graph/tools/fence-report";
import {
  isExpectedResult,
  normalizeExpectedStatuses,
} from "@/graph/tools/http-status";
import { markRead, markReadOnly } from "@/graph/tools/reads";
import { markSensitiveTool, withoutValues } from "@/graph/tools/sensitive";
import { AppError } from "@/lib/errors";
import { fetchBounded, withDeadline } from "@/lib/outbound";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { zonedWallClock } from "@/modules/integrations/toolpacks/calendar-slots";
import {
  bodyShowsActed,
  readActedWhen,
} from "@/modules/tool-definitions/acted-when";
import {
  type ExtractedAppointment,
  extractAppointment,
  readAppointmentDeclaration,
} from "@/modules/tool-definitions/appointment";
import {
  normalizeToolShapes,
  sentVariableNames,
} from "@/modules/tool-definitions/normalize";
import {
  hasProactiveToken,
  isProactiveName,
  noProactiveMessage,
  type ProactiveDataReader,
  proactiveFieldOf,
  proactiveValueText,
} from "@/modules/tool-definitions/proactive-placeholder";
import {
  clipToModelLimit,
  effectiveMaxResponseChars,
  type ProjectedResponse,
  projectToolResponse,
} from "@/modules/tool-definitions/response-template";
import {
  isSecretName,
  PLACEHOLDER_NAME_SOURCE,
  secretFieldOf,
} from "@/modules/tool-definitions/secret-placeholder";
import { renewingFetch } from "@/modules/vault/renewing-fetch";
import {
  resolveSecretInjection,
  secretTypeGrant,
  secretTypeHasOperatorFields,
} from "@/modules/vault/secret-types";
import type { NoEffectReporter } from "./effect-free";
import {
  formValue,
  isFormContentType,
  isJsonContentType,
  jsonStringText,
  RAW_BODY_DEPTH,
  type RawBodyPart,
  type RawBodySlot,
  renderFormBody,
  renderKeyValue,
  renderRawBody,
} from "./raw-body";
import { normalizeToolName } from "./toolName";

// Custom HTTP tools (from ToolDefinition rows): a thin, SECURITY-bounded HTTP client per tool.
//   - interpolation touches PATH/QUERY/BODY only, NEVER the origin (scheme://host:port);
//   - the final host must be in the per-tool allowlist AND pass the SSRF guard before any fetch;
//   - the vault credential flows ONLY where the operator writes {{secret}} or via typed
//     auto-injection, never into the model-visible schema/return or a trace;
//   - no redirects, https-only (unless allowHttp), bounded timeout + response size.
// Fields carry a `source`: "ai" (the model fills it, in the tool schema) or "fixed" (a constant or
// context template such as {{conversation_id}}, sent without the model).

export interface HttpToolDef {
  name: string;
  description?: string | null;
  method: string;
  urlTemplate: string;
  allowedHosts: string[];
  headers: Record<string, string>;
  inputSchema: unknown;
  // Query-string params (Record<string,string> of templates), applied for ANY method. Each value is
  // interpolated (fixed/context/{{secret}}/{{aiField}}) and added to the URL's searchParams.
  query?: unknown;
  // Body shape: { mode: "kv", rows: [{key,value}] } | { mode: "raw", raw } | legacy { mode: "fields" }.
  // "kv" assembles JSON from explicit rows (a lone {{aiField}} value keeps the AI's type); "raw" sends
  // the interpolated template; legacy "fields"/absent assembles JSON from the non-path input fields.
  body?: unknown;
  // HTTP statuses this tool declares as RESULTS rather than integration failures. Empty/absent
  // means every non-2xx is a failure. See ./http-status.
  expectedStatuses?: number[] | null;
  credentialRef?: string | null;
  // Predefined secret type of the credential. When set (non-generic), the resolved secret is
  // auto-injected per the type (header/bearer/basic/query) — the operator need not write {{secret}}.
  credentialKind?: string | null;
  // Header/query param name for generic `header`/`query` credential kinds (from VaultEntry.paramName).
  // Only relevant when credentialKind is "header" or "query" (needsParamName types).
  credentialParamName?: string | null;
  // What the credential's own settings write before its token (resolveSecretInjection).
  credentialTokenPrefix?: string | null;
  // baseUrl from the vault entry (entry.baseUrl). When urlTemplate starts with /, this is prepended
  // to form the effective template. Required for relative templates; ignored for absolute ones.
  credentialBaseUrl?: string | null;
  // Resolved ack message (null when the tool's ack is disabled): posted to the customer before the
  // tool runs. The ack flows only into the conversation, never into the request — it is not a secret.
  ackMessage?: string | null;
  // What this tool's RESPONSE says about an appointment, when it says anything. Read by
  // readAppointmentDeclaration; anything it cannot make sense of declares nothing.
  appointment?: unknown;
  // How this tool's RESPONSE says the call acted, for a turn review rule. Read by readActedWhen;
  // null, or anything it cannot make sense of, says nothing (docs/turn-review.md).
  actedWhen?: unknown;
  // The ref a turn review rule names this tool by (`http:<id>`). A tool built without one, as a
  // test builds it, never reports that it acted.
  actedRef?: string;
  // What this tool's RESPONSE should look like by the time it reaches the model. Read by
  // readResponseTemplate; anything it cannot make sense of declares nothing (raw body plus the clip).
  outputSchema?: unknown;
  // The GENERIC integration instance this tool hands `{{conversation_ref}}` for. A tool
  // whose templates use the variable and name no instance refuses to run: sending an empty handle
  // would be a request the receiver stores and can never use.
  conversationRefIntegrationId?: bigint | null;
  // This tool's ceiling on what the model receives (raw or rendered). Read through
  // `effectiveMaxResponseChars`: absent is the default, and a value outside the band is clamped.
  maxResponseChars?: number | null;
  // The operator expects this tool's response to be cut (a search that always returns the first N
  // results), so a clip is written to the flow log at `info` instead of paging at `warn`.
  silenceTruncationAlert?: boolean;
  // Nothing this tool is handed or answers is recorded (./sensitive.ts).
  sensitive?: boolean;
}

// The context variable an HTTP tool uses to hand the operator's system a handle to THIS
// conversation. Not in `deps.context` like the others: it is minted on demand, only for
// a tool that renders it, because minting is a database write and every other variable is free.
export const CONVERSATION_REF_VAR = "conversation_ref";

// How long a tool call waits before it is aborted, when the caller names nothing. EXPORTED because a
// more patient caller would report a success the runtime never has. OPERATOR-SET because the right
// value belongs to the provider: see HTTP_TOOL_TIMEOUT_MS in ../../config.ts (a provider that caps
// its own request at 30s needs this above that cap, or our abort hides the provider's error).
export const DEFAULT_HTTP_TOOL_TIMEOUT_MS = config.agent.httpToolTimeoutMs;

export interface HttpToolDeps {
  // Resolves a vault secret by reference (a short scoped DB read; no network). Returns null when
  // the credential is missing.
  resolveCredential: (ref: string) => Promise<string | null>;
  // A token other than the one the API just answered 401 to, for a credential that obtains its own.
  // Null for any other kind. Absent ⇒ a 401 is always the answer.
  renewCredential?: (ref: string, rejected: string) => Promise<string | null>;
  // Resolves a `multi_field` credential into its fields, for `{{secret.<field>}}`. Asked INSTEAD of
  // `resolveCredential` when the definition's kind has operator-defined fields, since such an entry
  // has no single string to hand out. Absent ⇒ no field resolves (each one is reported missing).
  resolveCredentialFields?: (
    ref: string,
  ) => Promise<Record<string, string> | null>;
  allowHttp?: boolean;
  // The instance's declared internal targets, default `config.ssrf.internalTargets`.
  // Offered to the SSRF guard only for a host this tool's own allowedHosts names: the instance says
  // which internal services exist, the tool says it means to use one, and without both the call
  // gets the full guard. Injectable so a test does not have to reload config.
  internalTargets?: readonly InternalTarget[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  // THE WHOLE-TURN DEADLINE, when the caller has one (the observer's tick). Aborting an invoke
  // stops the CALLER waiting, not this handler: past the budget its POST would still go out after the
  // tick was reported retryable, and the retry would send it twice (same reason as
  // ChatwootClientConfig.expiresOn). Absent ⇒ no deadline, which is every reactive turn.
  expiresOn?: AbortSignal;
  // THE CALLER'S WITHDRAWAL FENCE, asked right before the request goes out. The deadline asks
  // "is there still time"; this asks "is anyone still waiting": a `/reset`, supersede or detach during
  // credential or DNS resolution withdraws the run with the budget alive. Absent ⇒ proceed; only an
  // explicit `false` stops it, since a fence that could not answer is not a withdrawal.
  stillWanted?: () => Promise<boolean>;
  // A test seam over the definition's own `maxResponseChars`; production passes none.
  maxResponseChars?: number;
  // Posts a "I'll look into that…" ack to the customer before a slow tool runs (best-effort). Wired
  // only on a real conversation; absent in the playground (no client / no conversation). An
  // explicit `false` says the run was called off after the ack, and the tool does not run.
  emitAck?: (message: string) => Promise<boolean | undefined>;
  // Reads `{{proactive.<field>}}` off the message that counts for THIS conversation. Absent off a real
  // conversation (the playground) ⇒ a tool that uses the variable refuses to run.
  proactiveData?: ProactiveDataReader;
  // Conversation/contact context for {{placeholder}} interpolation in fixed fields, headers, the URL
  // and a raw body (e.g. {{conversation_id}}, {{contact_name}}). NEVER a secret.
  context?: Record<string, string>;
  // The agent's own IANA timezone, and the ONLY thing that can say what an offset-less start from a
  // declared response means: `14:00` is two in the afternoon where the operator is. Absent in the
  // playground, which registers no appointments anyway. See WallClockResolver.
  timezone?: string;
  // The same two closures the toolpack layer gets, for a tool whose definition DECLARES that its
  // response describes an appointment. Bound to the tenant + this conversation's thread
  // in prepare.ts; absent on the playground, where a tool that books is best-effort like every other
  // side effect. NEVER model args.
  appointmentBooked?: (args: {
    eventId: string;
    // The booking system, and the NAME of the tool that reached this closure. Both default to
    // Google Calendar: `provider` decides the record's identity and whether the Calendar tools can
    // reach the appointment, `tool` which tool a failure is reported against.
    provider?: string;
    tool?: string;
    // The tool is sensitive: a failure is reported without the event id or the start it carried.
    sensitive?: boolean;
    calendarId?: string | null;
    startISO: string;
    credentialRef: string | null;
    reminders: {
      offsetsHours: number[];
      askConfirmationOnLast: boolean;
    } | null;
    summary: string | null;
    calendarLabel: string | null;
  }) => Promise<unknown>;
  cancelAppointment?: (
    eventId: string,
    opts?: { provider?: string; tool?: string; sensitive?: boolean },
  ) => Promise<void>;
  // Mints (or re-reads) this conversation's `{{conversation_ref}}` for a GENERIC instance. Bound to
  // the tenant + THIS conversation's thread in prepare.ts; absent where there is no conversation (the
  // playground) and on a muted turn, whose client must not hand out a door to a later send. Absent ⇒
  // a tool that renders the variable refuses to run.
  conversationRef?: (
    integrationInstanceId: bigint,
  ) => Promise<
    | { ok: true; ref: string }
    | { ok: false; reason: "instance_missing" | "instance_not_generic" }
  >;
  // Called when this tool refuses before sending anything: see effect-free.ts.
  onNoEffect?: NoEffectReporter;
  // Reports what went wrong INSIDE a tool that still returns success to the model, where nothing else
  // would say a word: a declared appointment path that does not resolve (the booking is already
  // made), or a response the template could not render or that was clipped with no template (the
  // model got an answer with a hole in it). Both belong where the operator reads.
  onSideEffectError?: (e: {
    tool: string;
    phase: string;
    detail?: Record<string, unknown>;
    err: unknown;
    level?: "warn" | "info";
  }) => void;
}

// Scalar types serialize cleanly into a string (query/header/path); the richer types (enum/array/
// object) are body-only (array/object flatten to "a,b"/"[object Object]" outside JSON).
type ScalarType = "string" | "integer" | "number" | "boolean";
type FieldType = ScalarType | "enum" | "array" | "object";

const FIELD_TYPES = new Set<FieldType>([
  "string",
  "integer",
  "number",
  "boolean",
  "enum",
  "array",
  "object",
]);
const SCALAR_TYPES = new Set<ScalarType>([
  "string",
  "integer",
  "number",
  "boolean",
]);
function coerceFieldType(t: unknown): FieldType {
  return typeof t === "string" && FIELD_TYPES.has(t as FieldType)
    ? (t as FieldType)
    : "string";
}
function coerceScalarType(t: unknown): ScalarType {
  return typeof t === "string" && SCALAR_TYPES.has(t as ScalarType)
    ? (t as ScalarType)
    : "string";
}

interface FieldSpec {
  type?: FieldType;
  required?: boolean;
  description?: string;
  source?: "ai" | "fixed";
  value?: string;
  // enum: the allowed string values. array: the element scalar type. Ignored for other types.
  enumValues?: string[];
  itemType?: ScalarType;
}

interface ParsedField {
  name: string;
  type: FieldType;
  required: boolean;
  description?: string;
  source: "ai" | "fixed";
  value: string;
  enumValues?: string[];
  itemType?: ScalarType;
}

// Compact tool input schema: a map of field name → {type, required?, description?, enumValues?,
// itemType?, source?, value?}. This is intentionally NOT full JSON Schema — the set of authors is
// small (us / the operator) and a narrow shape keeps the surface auditable. New rows carry only
// AI-filled fields (fixed values live in body/query/headers); legacy rows may still carry
// source:"fixed"+value (honored here for back-compat). Old specs lack `source` ⇒ default "ai".
function parseFields(raw: unknown): ParsedField[] {
  if (!raw || typeof raw !== "object") return [];
  const out: ParsedField[] = [];
  for (const [name, spec] of Object.entries(raw as Record<string, FieldSpec>)) {
    const s = (spec ?? {}) as FieldSpec;
    out.push({
      name,
      type: coerceFieldType(s.type),
      required: !!s.required,
      description: s.description,
      source: s.source === "fixed" ? "fixed" : "ai",
      value: typeof s.value === "string" ? s.value : "",
      enumValues: Array.isArray(s.enumValues)
        ? s.enumValues.filter((v): v is string => typeof v === "string")
        : undefined,
      itemType: s.itemType ? coerceScalarType(s.itemType) : undefined,
    });
  }
  return out;
}

function zodForScalar(t: ScalarType): z.ZodTypeAny {
  return t === "integer"
    ? z.number().int()
    : t === "number"
      ? z.number()
      : t === "boolean"
        ? z.boolean()
        : z.string();
}

function zodFor(f: ParsedField): z.ZodTypeAny {
  let zt: z.ZodTypeAny;
  if (f.type === "enum") {
    // z.enum requires a non-empty tuple; an enum with no values falls back to a free string.
    zt =
      f.enumValues && f.enumValues.length > 0
        ? z.enum(f.enumValues as [string, ...string[]])
        : z.string();
  } else if (f.type === "array") {
    zt = z.array(zodForScalar(f.itemType ?? "string"));
  } else if (f.type === "object") {
    // Generic JSON object: validates the AI passed an object; contents are free-form.
    zt = z.record(z.string(), z.unknown());
  } else {
    zt = zodForScalar(f.type);
  }
  if (f.description) zt = zt.describe(f.description);
  if (!f.required) zt = zt.optional();
  return zt;
}

// Backward-compatible export (used by tests): the zod schema for the AI-filled fields only. A
// JSON-Schema-shaped value is converted to the compact map first, mirroring buildHttpTool.
export function parseToolInputSchema(raw: unknown): z.ZodObject<z.ZodRawShape> {
  const { shapes } = normalizeToolShapes({ inputSchema: raw });
  const shape: Record<string, z.ZodType> = {};
  for (const f of parseFields(shapes.inputSchema)) {
    if (f.source === "ai") shape[f.name] = zodFor(f);
  }
  return z.object(shape);
}

interface KvRow {
  key: string;
  value: string;
}
type BodyConfig =
  | { mode: "raw"; raw: string }
  | { mode: "kv"; rows: KvRow[] }
  | { mode: "fields" };

function parseBody(raw: unknown): BodyConfig {
  if (raw && typeof raw === "object") {
    const b = raw as Record<string, unknown>;
    if (b.mode === "raw") {
      return { mode: "raw", raw: typeof b.raw === "string" ? b.raw : "" };
    }
    if (b.mode === "kv") {
      const rows: KvRow[] = Array.isArray(b.rows)
        ? b.rows
            .map((r) => {
              const row = (r ?? {}) as Record<string, unknown>;
              return {
                key: typeof row.key === "string" ? row.key : "",
                value: typeof row.value === "string" ? row.value : "",
              };
            })
            .filter((r) => r.key.trim())
        : [];
      return { mode: "kv", rows };
    }
  }
  // Legacy / absent ⇒ assemble JSON from the non-path input fields.
  return { mode: "fields" };
}

// Query params: a Record<string,string> of templates (read like headers). A non-string stored
// value is coerced to string so it still interpolates cleanly.
function parseQuery(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v == null) continue;
      out[k] = typeof v === "string" ? v : String(v);
    }
  }
  return out;
}

// `{{name}}`, plus `{{secret.<field>}}` (secret-placeholder.ts): the dot is accepted only there.
const PLACEHOLDER = new RegExp(
  `\\{\\{\\s*(${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}`,
  "g",
);
// A value that is EXACTLY one placeholder (no surrounding text). Used by the kv body to keep an
// AI-supplied value's original type instead of coercing it to a string.
const LONE_PLACEHOLDER = new RegExp(
  `^\\{\\{\\s*(${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}$`,
);
const SCRUBBED = "‹redacted›";

// Removes each field value of a multi-field credential from a response body before the model, the
// flow log or the trace reads it. First each JSON string written with escapes, on the body as it
// arrived, is decoded, redacted and re-encoded; then the union of every occurrence of each spelling
// the request could carry it in (plus the start of a value the read cap cut). A value echoed as a
// JSON number becomes a JSON string, so the body still parses. Spellings, limits and the reasons are
// in docs/integrations.md (`multi_field` section).
export function scrubCredentialValues(
  text: string,
  values: readonly string[],
  clipped = false,
): string {
  const forms = credentialSpellings(values).map((f) => ({
    text: f,
    fail: prefixFunction(f),
  }));
  if (forms.length === 0) return text;
  const decodedPass = rewriteEscapedStrings(text, (token, terminated) => {
    const body = terminated ? token : withoutSplitEscape(token);
    let decoded: unknown;
    try {
      decoded = JSON.parse(terminated ? body : `${body}"`);
    } catch {
      return token;
    }
    if (typeof decoded !== "string") return token;
    const redacted = redactSpellings(
      decoded,
      forms,
      clipped && !terminated,
      false,
    );
    if (redacted === decoded) return token;
    const encoded = JSON.stringify(redacted);
    return terminated ? encoded : encoded.slice(0, -1);
  });
  return redactSpellings(decodedPass, forms, clipped, true);
}

// A spelling with its KMP failure table, built once per scrub.
interface Spelling {
  text: string;
  fail: Int32Array;
}

// Every spelling a value can travel in. Each encoding is computed on its own: `encodeURIComponent`
// throws on an ill-formed string, `URLSearchParams` does not (it sends U+FFFD's encoding instead).
// The vault refuses an ill-formed value at the write, so only a row stored before that rule reaches
// here with one.
function credentialSpellings(values: readonly string[]): string[] {
  const spellings = new Set<string>();
  for (const v of values) {
    if (!v) continue;
    spellings.add(v);
    // As text of a JSON string, and of a string inside it, as a raw body writes it, and that text
    // encoded, as a query parameter carries it.
    let text = v;
    for (let depth = 0; depth < RAW_BODY_DEPTH; depth++) {
      text = jsonStringText(text);
      spellings.add(text);
      spellings.add(new URLSearchParams({ v: text }).toString().substring(2));
    }
    spellings.add(formValue(v));
    let encoded: string | null = null;
    try {
      encoded = encodeURIComponent(v);
    } catch {
      // no URL-template spelling
    }
    if (encoded !== null) {
      spellings.add(encoded);
      // The URL template is parsed before it is sent, and the parser encodes again where its own
      // sets differ (an apostrophe in the query of an https URL), so the sent spelling is its output.
      const parsed = new URL(`https://h/${encoded}?${encoded}#${encoded}`);
      spellings.add(parsed.pathname.slice(1));
      spellings.add(parsed.search.slice(1));
      spellings.add(parsed.hash.slice(1));
    }
    try {
      spellings.add(new URLSearchParams({ v }).toString().substring(2));
    } catch {
      // no form spelling
    }
  }
  spellings.delete("");
  return [...spellings];
}

// Redacts the union of every occurrence of every form, plus the start of a form the text ends on
// when it was cut, all measured on the text as given. Coverage is kept as the farthest end reached
// from each start, so memory follows the text's length, not the number of overlapping matches. With
// `jsonNumbers`, a range that is a whole JSON number token outside any string becomes a JSON string.
function redactSpellings(
  t: string,
  forms: readonly Spelling[],
  clipped: boolean,
  jsonNumbers: boolean,
): string {
  const reach = new Int32Array(t.length + 1);
  let any = false;
  for (const { text: f, fail } of forms) {
    if (f.length > t.length) continue;
    for (let i = 0, k = 0; i < t.length; i++) {
      while (k > 0 && t[i] !== f[k]) k = fail[k - 1] as number;
      if (t[i] === f[k]) k += 1;
      if (k === f.length) {
        if (i + 1 > (reach[i + 1 - k] as number)) reach[i + 1 - k] = i + 1;
        any = true;
        k = fail[k - 1] as number;
      }
    }
  }
  const cut = clipped ? clippedValueStart(t, forms) : 0;
  if (cut > 0) {
    reach[t.length - cut] = t.length;
    any = true;
  }
  if (!any) return t;
  const inString = jsonNumbers ? stringMask(t) : null;
  let out = "";
  let at = 0;
  // The run of number characters outside any string that the current range starts in, measured
  // once per run so a run holding many matches is read once.
  let runStart = 0;
  let runEnd = -1;
  let runIsNumber = false;
  let runIsToken = false;
  // A match that is a whole number token becomes a JSON string anywhere. Digits around a match are
  // taken into it only when the whole body parses as JSON, so plain text (`[INFO] Order ID: 9…0`)
  // keeps every digit it did not match, and so does a body the read cap cut short of parsing.
  let jsonBody: boolean | undefined;
  for (let i = 0; i < t.length; i++) {
    let end = coveredEnd(reach, i + 1, reach[i] as number);
    if (end <= i) continue;
    let start = i;
    let quoted = false;
    if (
      inString &&
      !(cut > 0 && end === t.length) &&
      isNumberChar(t, inString, i)
    ) {
      if (i >= runEnd) {
        runStart = i;
        while (runStart > 0 && isNumberChar(t, inString, runStart - 1))
          runStart--;
        runEnd = i + 1;
        while (runEnd < t.length && isNumberChar(t, inString, runEnd)) runEnd++;
        runIsNumber = isJsonNumberToken(t, inString, runStart, runEnd);
        jsonBody ??= parsesAsJson(t);
        runIsToken = runIsNumber && jsonBody;
      }
      const exact = runIsNumber && runStart === i && runEnd === end;
      if ((runIsToken || exact) && runStart >= at && end <= runEnd) {
        if (coveredEnd(reach, end, runEnd) === runEnd) {
          start = runStart;
          end = runEnd;
          quoted = true;
        }
      }
    }
    out += t.slice(at, start);
    out += quoted ? `"${SCRUBBED}"` : SCRUBBED;
    at = end;
    i = end - 1;
  }
  return out + t.slice(at);
}

// The farthest end reached by the ranges starting in `[from, end)`, following each one that reaches
// past the current end, so overlapping and touching ranges join.
function coveredEnd(reach: Int32Array, from: number, end: number): number {
  for (let k = from; k < end; k++) {
    if ((reach[k] as number) > end) end = reach[k] as number;
  }
  return end;
}

function parsesAsJson(t: string): boolean {
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

// A character a JSON number is written with, outside any string.
function isNumberChar(t: string, inString: Uint8Array, k: number): boolean {
  return !inString[k] && /[-+.eE0-9]/.test(t[k] as string);
}

// Marks each position inside a JSON string (between a quote and the next quote no backslash
// escapes), in one forward pass.
function stringMask(t: string): Uint8Array {
  const mask = new Uint8Array(t.length);
  let inside = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inside) {
      mask[i] = 1;
      if (c === "\\") {
        if (i + 1 < t.length) mask[i + 1] = 1;
        i += 1;
      } else if (c === '"') inside = false;
    } else if (c === '"') {
      mask[i] = 1;
      inside = true;
    }
  }
  return mask;
}

// A whole JSON number token outside any string, in value position: preceded by the start of the
// text, `:`, `[` or `,` and followed by its end, `,`, `}` or `]` (spaces between allowed).
function isJsonNumberToken(
  t: string,
  inString: Uint8Array,
  s: number,
  e: number,
): boolean {
  if (
    inString[s] ||
    !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(t.slice(s, e))
  ) {
    return false;
  }
  let p = s - 1;
  while (p >= 0 && /\s/.test(t[p] as string)) p--;
  let n = e;
  while (n < t.length && /\s/.test(t[n] as string)) n++;
  return (
    (p < 0 || ":[,".includes(t[p] as string)) &&
    (n >= t.length || ",}]".includes(t[n] as string))
  );
}

// One forward pass over the text's JSON strings (a quote, then up to the next quote no backslash
// escapes): each that holds an escape goes through `fix`, the last one with `terminated` false when
// the text ends inside it. Linear: no string is scanned twice.
function rewriteEscapedStrings(
  t: string,
  fix: (token: string, terminated: boolean) => string,
): string {
  let out = "";
  let last = 0;
  let i = 0;
  while (i < t.length) {
    const q = t.indexOf('"', i);
    if (q === -1) break;
    let j = q + 1;
    let escaped = false;
    while (j < t.length && t[j] !== '"') {
      if (t[j] === "\\") {
        escaped = true;
        j += 2;
      } else j += 1;
    }
    const terminated = j < t.length;
    const end = terminated ? j + 1 : t.length;
    if (escaped) {
      out += t.slice(last, q) + fix(t.slice(q, end), terminated);
      last = end;
    }
    i = end;
  }
  return out + t.slice(last);
}

// An unterminated string token without the escape the cut split (`\` or `\u` and fewer than four
// hex digits at its end), so what remains decodes.
function withoutSplitEscape(token: string): string {
  let k = 1;
  while (k < token.length) {
    if (token[k] !== "\\") {
      k += 1;
      continue;
    }
    const size = token[k + 1] === "u" ? 6 : 2;
    if (k + size > token.length) return token.slice(0, k);
    k += size;
  }
  return token;
}

// KMP failure table: for each prefix of `f`, the length of its longest proper prefix that is also
// its suffix.
function prefixFunction(f: string): Int32Array {
  const fail = new Int32Array(f.length);
  for (let i = 1, k = 0; i < f.length; i++) {
    while (k > 0 && f[i] !== f[k]) k = fail[k - 1] as number;
    if (f[i] === f[k]) k += 1;
    fail[i] = k;
  }
  return fail;
}

// The length of the longest proper start of any form that the text ends on, found with a KMP
// automaton over the text's last `length - 1` characters (too few to hold a whole form): linear in
// the form, whatever the text repeats.
function clippedValueStart(text: string, forms: readonly Spelling[]): number {
  let best = 0;
  for (const { text: f, fail } of forms) {
    if (f.length < 2) continue;
    let state = 0;
    for (
      let i = Math.max(0, text.length - f.length + 1);
      i < text.length;
      i++
    ) {
      while (state > 0 && text[i] !== f[state])
        state = fail[state - 1] as number;
      if (text[i] === f[state]) state += 1;
    }
    if (state > best) best = state;
  }
  return best;
}

// The model-supplied (optional) holding message arg; consumed for the ack, NEVER sent in the request.
export const WAIT_MESSAGE_ARG = "__wait_message";
// Marks an HTTP tool built with an acknowledgement, whose `__wait_message` is the holding message the
// model writes. On the object rather than read off the schema: a code or MCP tool may declare an
// argument of that name for its own use.
export const ASKS_WAIT_MESSAGE = Symbol("asksWaitMessage");

function interpolate(
  template: string,
  lookup: (name: string) => string | undefined,
): string {
  return template.replace(PLACEHOLDER, (_, name: string) => lookup(name) ?? "");
}

// The same template as `interpolate` reads, cut at its placeholders. Each one is an object of its own.
function rawBodyParts(
  template: string,
  slot: (name: string) => RawBodySlot,
): RawBodyPart[] {
  const parts: RawBodyPart[] = [];
  let at = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    parts.push(template.slice(at, m.index), slot(m[1] as string));
    at = m.index + m[0].length;
  }
  parts.push(template.slice(at));
  return parts;
}

function placeholderNames(template: string): Set<string> {
  const names = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER)) names.add(m[1] as string);
  return names;
}

// LangChain/provider tool names must be [a-zA-Z0-9_-]; the operator-friendly stored name (which may
// carry spaces/accents) is normalized here via the shared helper (NFD + lowercase + "_").
export const sanitizeToolName = normalizeToolName;

// Whether a 2xx response proves the call acted by the tool's own declaration. A body that is not
// JSON, or was cut before it ended, proves nothing.
function declaredActed(
  def: HttpToolDef,
  rawBody: string,
  whole: boolean,
): boolean {
  if (!whole) return false;
  const appointment = readAppointmentDeclaration(def.appointment);
  const when = readActedWhen(def.actedWhen, appointment);
  if (!when) return false;
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return false;
  }
  return bodyShowsActed(when, appointment, body);
}

// The declared appointment, taken off a successful response and handed to the same two closures the
// Calendar toolpack uses. Best-effort by construction: the tool has ALREADY succeeded and the
// booking already exists in the operator's system, so nothing here may change what the model is
// told, and nothing here may throw into the turn.
//
// Every way this can go wrong is reported rather than swallowed, because each one is silent
// otherwise and each one has a different fix: a body that is not JSON, a path that does not resolve
// (named, so the operator knows which), and a write that failed.
async function registerDeclaredAppointment(
  def: HttpToolDef,
  deps: HttpToolDeps,
  rawBody: string,
): Promise<void> {
  const decl = readAppointmentDeclaration(def.appointment);
  if (!decl) return;
  const report = (
    phase: string,
    err: unknown,
    detail?: Record<string, unknown>,
  ) => deps.onSideEffectError?.({ tool: def.name, phase, detail, err });
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    report(
      "appointment_declaration",
      new Error("the response is not JSON, so no declared path can be read"),
    );
    return;
  }
  // The wall clock resolver, bound to this turn's timezone. Returns the SAME wall clock carrying an
  // explicit offset, so every later reader agrees on the instant while the string the reminder reads
  // aloud keeps the time the operator's system stated. Null for a wall clock that does not exist in
  // the zone (a DST gap), which the extractor reports as an unresolved path.
  const tz = deps.timezone ?? DEFAULT_TIMEZONE;
  const resolveWallClock = (wall: string): string | null => {
    const local = wall.replace(" ", "T");
    // `zonedWallClock`, not `zonedWallClockToInstant`: the second is single-pass and resolves a
    // skipped hour to a best-effort instant, which is the guess this reader must not make. The first
    // does the round trip and REPORTS whether the wall clock exists, which is exactly the question
    // and the reason its own header says the two callers want opposite things with the answer.
    const { ms, exists } = zonedWallClock(local, tz);
    // `exists` answers the SPRING-FORWARD half: an hour the zone skipped is not a time at all.
    if (!exists || !Number.isFinite(ms)) return null;
    // And this answers the FALL-BACK half, which `exists` cannot see: `01:30` on a fall-back
    // night happens TWICE, and zonedWallClock returns whichever it lands on, so the second occurrence
    // would book and remind an hour early. Two instants rendering the same wall clock is the test.
    // The cost is one ambiguous hour a year for an offset-less API: reported as an unresolved start
    // (the booking stands in the operator's system) instead of guessed.
    const wallOf = (at: number): string => {
      const q = partsInTimezone(new Date(at), tz);
      return `${q.YYYY}-${q.MM}-${q.DD}T${q.HH}:${q.mm}:${q.ss}`;
    };
    const here = wallOf(ms);
    // Every shift size a real zone has used, both directions. A half hour is Lord Howe; two hours is
    // historical, and costs one comparison to keep covered.
    for (const minutes of [-120, -60, -30, 30, 60, 120]) {
      if (wallOf(ms + minutes * 60_000) === here) return null;
    }
    const asUtc = Date.parse(`${local}Z`);
    if (!Number.isFinite(asUtc)) return null;
    const offsetMin = Math.round((asUtc - ms) / 60_000);
    const sign = offsetMin < 0 ? "-" : "+";
    const abs = Math.abs(offsetMin);
    const hh = String(Math.floor(abs / 60)).padStart(2, "0");
    const mm = String(abs % 60).padStart(2, "0");
    return `${local}${sign}${hh}:${mm}`;
  };
  const got = extractAppointment(decl, body, resolveWallClock);
  if (!got.ok) {
    report(
      "appointment_declaration",
      new Error(
        `declared path(s) did not resolve in the response: ${got.missing.join(", ")}`,
      ),
      { missing: got.missing },
    );
    return;
  }
  try {
    await applyExtractedAppointment(got.value, deps, def);
  } catch (err) {
    report("appointment_register", err, { externalId: got.value.externalId });
  }
}

async function applyExtractedAppointment(
  value: ExtractedAppointment,
  deps: HttpToolDeps,
  def: { name: string; sensitive?: boolean },
): Promise<void> {
  const toolName = def.name;
  const sensitive = def.sensitive === true ? { sensitive: true } : {};
  if (value.action === "cancel") {
    await deps.cancelAppointment?.(value.externalId, {
      provider: value.provider,
      tool: toolName,
      ...sensitive,
    });
    return;
  }
  if (!value.startISO) return;
  await deps.appointmentBooked?.({
    eventId: value.externalId,
    provider: value.provider,
    tool: toolName,
    ...sensitive,
    // NOTE: No calendar is involved. `calendarId` null leaves the column empty; `credentialRef` null
    // tells the reminder handler there is no Google to ask; the provider tells the per-turn context
    // block the same thing, since a record carries no credential.
    calendarId: null,
    startISO: value.startISO,
    credentialRef: null,
    reminders: value.reminderOffsetsHours
      ? {
          offsetsHours: value.reminderOffsetsHours,
          askConfirmationOnLast: value.askConfirmationOnLast === true,
        }
      : null,
    summary: value.summary ?? null,
    calendarLabel: null,
  });
}

// The operator's response template, applied to one response. Returns the text the model should be
// given, or null for "hand over the raw body" (no template, or a response this cannot render).
// ONLY 2xx: a non-2xx body is the provider's own error, needed verbatim, and a template pointed at
// success fields would paper it over with absent markers. `expectedStatuses` does not change this:
// a 404 declared as "no record" is a RESULT, but its body still lacks the success fields.
function projectResponse(
  def: HttpToolDef,
  deps: HttpToolDeps,
  status: number,
  rawBody: string,
  maxChars: number,
): ProjectedResponse {
  // The decision is `projectToolResponse`'s, in `modules/tool-definitions/response-template.ts`,
  // because the editor's preview has to make the identical one and a second copy of the rules is
  // how a preview stops being one. What is left here is the REPORTING, which is the runtime's
  // alone: there is no operator standing in front of a turn.
  const { text, missing, skipped } = projectToolResponse(
    def.outputSchema,
    status,
    rawBody,
    // The clip this text will meet, so a block renders under it with its count intact.
    { maxChars },
  );
  const report = (err: Error, detail?: Record<string, unknown>) =>
    deps.onSideEffectError?.({
      tool: def.name,
      phase: "response_template",
      detail,
      err,
    });
  if (skipped === "not-json") {
    // The raw body still goes to the model: the request succeeded and refusing the call would be
    // wrong, and an empty render would be worse than the body it replaced.
    report(
      new Error(
        "the response is not JSON, so the response template could not be applied and the raw body was sent to the model",
      ),
    );
  }
  if (missing.length > 0) {
    // The model was handed an explicit marker rather than a blank, so this is not a silent hole for
    // it. It IS a silent hole for the operator, whose template promises a field the API is not
    // answering with — and naming the path is the only channel that exists for it.
    report(
      new Error(
        `response template path(s) did not resolve: ${missing.join(", ")}`,
      ),
      { missing },
    );
  }
  // The reason travels with the text, because the clip notice below has to give DIFFERENT advice
  // depending on it: "declare a template" is wrong for a tool that has one.
  return { text, missing, skipped };
}

export function buildHttpTool(
  def: HttpToolDef,
  given: HttpToolDeps,
): StructuredToolInterface {
  const deps: HttpToolDeps = def.sensitive
    ? { ...given, onSideEffectError: withoutValues(given.onSideEffectError) }
    : given;
  const baseContext = deps.context ?? {};
  // Self-heal shapes that skipped write-time normalization (legacy rows, or rows written
  // straight to the DB): a JSON-Schema-shaped inputSchema becomes the compact map and known
  // single-brace {var} placeholders become {{var}}, so such rows work without re-creation.
  const { shapes } = normalizeToolShapes(
    {
      urlTemplate: def.urlTemplate,
      query: def.query,
      headers: def.headers,
      body: def.body,
      inputSchema: def.inputSchema,
    },
    {},
    Object.keys(baseContext),
  );
  const urlTemplate = shapes.urlTemplate as string;
  const headerTemplates = (shapes.headers ?? {}) as Record<string, string>;
  const bodyCfg = parseBody(shapes.body);
  const method = def.method.toUpperCase();
  const isBodyMethod =
    method === "POST" || method === "PUT" || method === "PATCH";
  // A declared field with the name of a message's data is no field at all: the value is the message's,
  // and the model neither sees nor supplies it.
  const fields = parseFields(shapes.inputSchema).filter(
    (f) => !isProactiveName(f.name),
  );
  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_HTTP_TOOL_TIMEOUT_MS;
  const maxChars =
    deps.maxResponseChars ?? effectiveMaxResponseChars(def.maxResponseChars);
  const expectedStatuses = normalizeExpectedStatuses(def.expectedStatuses);

  // Schema = the AI-filled fields. When an ack is configured, the model MUST write the holding message
  // itself (__wait_message is required, not optional): the operator's ackMessage is only a TONE example,
  // never sent verbatim. A missing/empty value fails zod validation, so the model gets the error and
  // retries the call with a message. The arg is popped for the ack and never reaches the request.
  const shape: Record<string, z.ZodType> = {};
  for (const f of fields) if (f.source === "ai") shape[f.name] = zodFor(f);
  if (def.ackMessage) {
    shape[WAIT_MESSAGE_ARG] = z
      .string()
      .min(
        1,
        "A wait message is required: write a short message to send to the user before this tool runs.",
      )
      .describe(
        `REQUIRED. A short holding message YOU write and that is sent to the user before this (slow) tool runs, in the tone of: "${def.ackMessage}". Do not leave it empty.`,
      );
  }
  const schema = z.object(shape);

  // Resolve relative template: if urlTemplate starts with /, credential must supply a baseUrl.
  const isRelative = urlTemplate.startsWith("/");
  if (isRelative && !def.credentialBaseUrl) {
    throw new AppError(
      `tool ${def.name}: relative urlTemplate requires a credential with a base URL`,
      400,
    );
  }
  // A credential serves many tools, so its base URL takes no message's data. The save refuses it, and a
  // row from before that refuses its own calls: a throw here would take every tool of the agent down.
  const baseNeedsMessage =
    isRelative && hasProactiveToken(def.credentialBaseUrl ?? "");
  const effectiveTemplate = isRelative
    ? `${def.credentialBaseUrl}${urlTemplate}`
    : urlTemplate;

  // Whether the request left: a throw before it (the credential, the SSRF check) sent nothing.
  const handle = async (
    rawInput: Record<string, unknown>,
    callConfig: ToolRunnableConfig,
    sent: { request: boolean; reported: boolean },
  ) => {
    // The run's deadline and, when the caller gives one, the invocation's own (a call's tool turn).
    const expiresOn = callConfig?.signal
      ? withDeadline(deps.expiresOn, callConfig.signal)
      : deps.expiresOn;
    let input = rawInput;
    // The call sent nothing: said to the caller that asked on this call's config (a decisions
    // rule, whose latch is released), besides the turn's own count where the step counts it.
    const sentNothing = (count: boolean) => {
      if (count) deps.onNoEffect?.(def.name);
      fenceReporterOf(callConfig)?.({ noEffect: true });
      sent.reported = true;
    };
    // 0a. `{{conversation_ref}}`, minted BEFORE anything is sent (the ack included)
    // and before the request, because the receiver may call back while this call is still running
    // and the ref has to correlate by then. Every refusal here sends nothing, and says why in the
    // words the model can pass on.
    let context = baseContext;
    // Asked of THIS call, over the URL it goes to: a part the call drops chooses no message and mints
    // no reference.
    const sentNames = sentVariableNames(
      { ...shapes, urlTemplate: effectiveTemplate, method },
      { input: rawInput, context: baseContext },
    );
    const usesConversationRef = sentNames.has(CONVERSATION_REF_VAR);
    const proactiveNames = new Set([...sentNames].filter(isProactiveName));
    const proactiveFields = [...proactiveNames].map(
      (n) => proactiveFieldOf(n) as string,
    );
    const refused = (why: string): string => {
      sentNothing(true);
      return `Could not call the tool (${why}).`;
    };
    if (baseNeedsMessage) {
      return refused(
        "the base URL of its credential cannot use {{proactive.<field>}}",
      );
    }
    if (usesConversationRef) {
      if (def.conversationRefIntegrationId == null) {
        return refused(
          "it sends a conversation reference but names no integration to hand it for",
        );
      }
      if (!deps.conversationRef) {
        return refused("there is no conversation here to hand a reference for");
      }
      const minted = await deps.conversationRef(
        def.conversationRefIntegrationId,
      );
      if (!minted.ok) {
        return refused(
          minted.reason === "instance_missing"
            ? "the integration it hands the conversation reference for no longer exists"
            : "the integration it hands the conversation reference for is not a generic webhook",
        );
      }
      context = { ...baseContext, [CONVERSATION_REF_VAR]: minted.ref };
      // The minted ref is the only value the name can have. The write refuses a field of that name,
      // and this covers a row that reached the table another way: every renderer reads the input
      // before the context, so a model-filled `conversation_ref` would otherwise go out instead.
      if (CONVERSATION_REF_VAR in input) {
        const { [CONVERSATION_REF_VAR]: _shadow, ...rest } = input;
        input = rest;
      }
    }
    // 0b. `{{proactive.<field>}}`, read before anything is sent, for the same reasons.
    let proactiveData: Record<string, unknown> = {};
    if (proactiveNames.size > 0) {
      let read: Record<string, unknown> | null;
      try {
        read = deps.proactiveData
          ? await deps.proactiveData(proactiveFields)
          : null;
      } catch (err) {
        // The reason stays in the server log, as in a code tool: a database driver's message can carry
        // the query, a host or a role, and a throw here would hand it to the model.
        logger.warn({ err, tool: def.name }, "HTTP tool proactive read failed");
        sentNothing(true);
        return toolFailure(
          "Could not call the tool (the proactive message could not be read). Nothing was sent.",
        );
      }
      if (!read) return refused(noProactiveMessage(proactiveFields));
      proactiveData = read;
      context = { ...context };
      for (const name of proactiveNames) {
        context[name] = proactiveValueText(
          read[proactiveFieldOf(name) as string],
        );
      }
      input = Object.fromEntries(
        Object.entries(input).filter(([k]) => !proactiveNames.has(k)),
      );
    }
    // Both are waits, and the ack below asks the send fence only AFTER it has sent. So they are fenced
    // here, before anything can leave: an agent switched off, flipped to monitoring or taken over
    // meanwhile sends neither the ack nor the request. A minted ref stays, which costs nothing: it is
    // stable per conversation and correlates nothing new.
    if (
      (usesConversationRef || proactiveNames.size > 0) &&
      deps.stillWanted &&
      !(await deps.stillWanted().catch(() => true))
    ) {
      return refused("the run was called off before the request was sent");
    }

    // 0. Ack (the model-written holding message): required when an ack is configured. The schema
    // already enforces non-empty, so this is a defensive guard — if a provider somehow let an empty
    // value through, return an error string (and DON'T run the request) so the model retries the
    // call WITH a message, instead of sending a blank/placeholder ack. Best-effort emit — a failed
    // ack send must never block the actual tool call. Only wired on a real conversation (deps.emitAck
    // is undefined in the playground, where the arg is still required but simply not sent).
    if (def.ackMessage) {
      const dyn = input[WAIT_MESSAGE_ARG];
      const msg = typeof dyn === "string" ? dyn.trim() : "";
      if (!msg) {
        sentNothing(false);
        return "Error: a wait message is required. Call this tool again with a short __wait_message to send to the user before it runs.";
      }
      if (deps.emitAck && (await deps.emitAck(msg)) === false) {
        sentNothing(false);
        return "The run was called off after the acknowledgement; the tool did not run.";
      }
    }

    // Resolve the credential up front. It flows ONLY via {{secret}} into the request the operator
    // wrote (headers, the URL path/query, a raw body, a fixed value) and via the typed auto-injection
    // below — never into the model-visible schema/return or a trace. The origin pin keeps {{secret}}
    // out of the host, so it can only land in the path/query.
    let secret: string | null = null;
    // A `multi_field` credential has no single value: its fields are read by `{{secret.<field>}}`
    // alone, and `{{secret}}` resolves to nothing (the write refuses that pairing).
    let secretFields: Record<string, string> | null = null;
    if (def.credentialRef) {
      if (secretTypeHasOperatorFields(def.credentialKind)) {
        secretFields =
          (await deps.resolveCredentialFields?.(def.credentialRef)) ?? null;
      } else {
        secret = await deps.resolveCredential(def.credentialRef);
      }
    }
    // Field names a template asked for and the credential does not have. Reported by NAME once the
    // request is built; the value of a field never enters a report.
    const missingSecretFields = new Set<string>();
    // `{{secret}}` or `{{secret.<field>}}`. A field resolves only off the credential's OWN keys, so a
    // `{{secret.toString}}` is a missing field and never a prototype member's source text.
    const secretValue = (n: string): string | null => {
      const field = secretFieldOf(n);
      if (field === null) return secret;
      if (secretFields && Object.hasOwn(secretFields, field)) {
        return secretFields[field] as string;
      }
      missingSecretFields.add(field);
      return null;
    };

    // Precompute fixed-field values (interpolated with CONTEXT + {{secret}} — never model input).
    // NOTE: unresolved dependencies interpolate to "" (headers/body semantics) but are tracked
    // per field, so the URL guard below can refuse to fetch with an incomplete URL segment.
    const ctxLookup = (n: string) => (n in context ? context[n] : undefined);
    const fixedValues: Record<string, string> = {};
    const fixedMissingDeps = new Map<string, Set<string>>();
    for (const f of fields) {
      if (f.source === "fixed" && f.name !== CONVERSATION_REF_VAR) {
        const missing = new Set<string>();
        fixedValues[f.name] = interpolate(f.value, (n) => {
          const v = isSecretName(n) ? secretValue(n) : ctxLookup(n);
          if (v == null) missing.add(n);
          return v ?? undefined;
        });
        if (missing.size > 0) fixedMissingDeps.set(f.name, missing);
      }
    }

    // Resolver for URL / body / query (NO secret): AI input → fixed value → context.
    const valueLookup = (n: string): string | undefined => {
      if (n in input && input[n] != null) return String(input[n]);
      if (n in fixedValues) return fixedValues[n];
      if (n in context) return context[n];
      return undefined;
    };

    // 1. Build the URL by interpolating the RAW template (values URL-encoded so a hostile value
    // cannot break out of its path/query segment), then assert the origin is unchanged — the
    // origin is NEVER interpolatable. A probe with neutral placeholders gives the expected
    // origin; if the real interpolation differs, a placeholder tried to alter the host.
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(effectiveTemplate.replace(PLACEHOLDER, "_"))
        .origin;
    } catch {
      throw new AppError(`tool ${def.name}: invalid urlTemplate`, 400);
    }
    const pathFields = placeholderNames(effectiveTemplate);
    const isAiFieldName = (n: string): boolean =>
      fields.some((f) => f.name === n && f.source !== "fixed");
    // A URL placeholder that resolves to nothing produces a request that cannot be right (an
    // empty path segment / dangling query value). Instead of silently sending it, tell the model
    // which value is missing so it can retry with the field (or explain what it needs).
    const missingUrlNames = new Set<string>();
    const interpolated = interpolate(effectiveTemplate, (n) => {
      const v = isSecretName(n) ? secretValue(n) : valueLookup(n);
      if (v == null) {
        missingUrlNames.add(n);
        return undefined;
      }
      // A fixed field whose own {{secret}}/context dependency was unavailable resolved to
      // "" above; surface the missing dependency instead of fetching an incomplete URL. AI input
      // never shadows a fixed name (the schema excludes fixed fields), so the map lookup is safe.
      const missingDeps = !(n in input && input[n] != null)
        ? fixedMissingDeps.get(n)
        : undefined;
      if (missingDeps) {
        for (const d of missingDeps) missingUrlNames.add(d);
        return undefined;
      }
      return encodeURIComponent(v);
    });
    if (missingUrlNames.size > 0) {
      const secretNames = [...missingUrlNames].filter(isSecretName);
      // NOTE: an unresolved {{secret}} or {{secret.<field>}} is an operator/config problem (missing
      // or unresolvable credential, a field it does not have): the model can never supply it, so a
      // retry hint would just loop. Throw like the other config errors in this file.
      if (secretNames.length > 0) {
        throw new AppError(
          `tool ${def.name}: the URL requires ${secretNames
            .map((n) => `{{${n}}}`)
            .join(
              ", ",
            )} (directly or via a fixed field) but the credential resolved no value for it`,
          400,
        );
      }
      // Context variables, fixed-field dependencies and unknown tokens are injected by the
      // platform, never supplied by the model, so those also throw; the retry message is reserved
      // for placeholders the model can actually provide (AI-source input fields).
      const nonInput = [...missingUrlNames].filter((n) => !isAiFieldName(n));
      if (nonInput.length > 0) {
        throw new AppError(
          `tool ${def.name}: no value available for URL placeholder(s) ${nonInput
            .map((n) => `{{${n}}}`)
            .join(", ")} (resolved from context/config, not model input)`,
          400,
        );
      }
      sentNothing(false);
      return `Error: no value available for URL placeholder(s): ${[
        ...missingUrlNames,
      ]
        .map((n) => `{{${n}}}`)
        .join(
          ", ",
        )}. Call the tool again providing the missing input field(s).`;
    }
    let url: URL;
    try {
      url = new URL(interpolated);
    } catch {
      throw new AppError(`tool ${def.name}: invalid urlTemplate`, 400);
    }
    if (url.origin !== expectedOrigin) {
      throw new AppError(
        `tool ${def.name}: interpolation altered the origin`,
        400,
      );
    }

    // For relative templates the host comes from the credential's baseUrl, which is implicitly
    // trusted — the check passes when the list is empty OR the host is listed OR the host
    // matches the credential base host. For absolute templates the current strict behavior
    // (must be in the non-empty allowlist) is unchanged.
    const credHost =
      isRelative && def.credentialBaseUrl
        ? new URL(def.credentialBaseUrl).hostname
        : null;
    if (
      def.allowedHosts.length > 0 &&
      !def.allowedHosts.includes(url.hostname) &&
      !(isRelative && credHost === url.hostname)
    ) {
      throw new AppError(
        `tool ${def.name}: host ${url.hostname} not in allowlist`,
        400,
      );
    }

    // 2. Headers: the credential is available here via {{secret}}, alongside context + field values
    // (e.g. an {{conversation_id}} header).
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(headerTemplates)) {
      headers[k] = interpolate(String(v), (n) =>
        isSecretName(n) ? (secretValue(n) ?? "") : valueLookup(n),
      );
    }

    // 3. Query params (any method), then the body (write methods). Context + {{secret}} resolve in
    // query values, fixed values and the raw body; {{aiField}} resolves from model input.
    const lookupWithSecret = (n: string): string | undefined =>
      isSecretName(n) ? (secretValue(n) ?? "") : valueLookup(n);

    // A placeholder of a query value or of the body. A fixed field takes its own template along.
    const plain = (n: string): RawBodySlot => ({
      value: lookupWithSecret(n) ?? "",
    });
    const fixedParts = (f: ParsedField): RawBodyPart[] =>
      rawBodyParts(f.value, (d) =>
        isSecretName(d) ? plain(d) : { value: ctxLookup(d) ?? "" },
      );
    // A fixed field sent as a key or a parameter of its own.
    const fixedText = (f: ParsedField): string | undefined =>
      f.name in fixedValues ? renderKeyValue(fixedParts(f)) : undefined;
    const slot = (n: string): RawBodySlot => {
      const fixed =
        n in fixedValues && input[n] == null && !isSecretName(n)
          ? fields.find((f) => f.name === n && f.source === "fixed")
          : undefined;
      return fixed ? { ...plain(n), parts: fixedParts(fixed) } : plain(n);
    };

    // Query: explicit Record<string,string> templates, applied for ANY method. Interpolated but NOT
    // pre-encoded (searchParams.set encodes once — pre-encoding would double-encode). A param already
    // on the URL (hand-written) wins; an empty resolution is skipped.
    const queryMap = parseQuery(shapes.query);
    const hasExplicitQuery = Object.keys(queryMap).length > 0;
    for (const [k, tpl] of Object.entries(queryMap)) {
      const v = renderKeyValue(rawBodyParts(tpl, slot));
      if (v !== "" && !url.searchParams.has(k)) url.searchParams.set(k, v);
    }

    let body: string | undefined;
    if (isBodyMethod) {
      const contentTypes = Object.entries(headers)
        .filter(([h]) => h.toLowerCase() === "content-type")
        .map(([, v]) => v);
      if (contentTypes.length === 0)
        headers["Content-Type"] = "application/json";
      if (bodyCfg.mode === "raw") {
        const parts = rawBodyParts(bodyCfg.raw, slot);
        body =
          contentTypes.length > 0 && contentTypes.every(isFormContentType)
            ? renderFormBody(parts)
            : renderRawBody(parts, contentTypes.every(isJsonContentType));
      } else if (bodyCfg.mode === "kv") {
        // Explicit key/value rows. A LONE {{aiField}} the model supplied keeps its original
        // type; a known aiField the model OMITTED is skipped (never emit ""); anything else
        // interpolates to a string. Null-prototype because `payload[k] = v` with k "__proto__" on
        // a plain object hits the inherited setter and JSON.stringify silently drops the row.
        const payload: Record<string, unknown> = Object.create(null);
        for (const { key, value } of bodyCfg.rows) {
          const k = key.trim();
          if (!k) continue;
          // A field placeholder is resolved off the credential, never off model input: an AI field
          // called `secret.token` does not shadow the vault, as it does not elsewhere.
          const lone = value.match(LONE_PLACEHOLDER)?.[1];
          const ph = lone && secretFieldOf(lone) === null ? lone : undefined;
          if (ph && proactiveNames.has(ph)) {
            // Alone in a row it goes as the data holds it, as a fixed action's argument does.
            payload[k] = proactiveData[proactiveFieldOf(ph) as string];
          } else if (ph && ph in input) {
            if (input[ph] != null) payload[k] = input[ph];
          } else if (
            ph &&
            isAiFieldName(ph) &&
            !(ph === CONVERSATION_REF_VAR && CONVERSATION_REF_VAR in context)
          ) {
            // known aiField the model omitted → omit the key
          } else {
            payload[k] = renderKeyValue(rawBodyParts(value, slot));
          }
        }
        body = JSON.stringify(payload);
      } else {
        // Legacy "fields": assemble JSON from the non-path input fields (AI input keeps its
        // type; a fixed field contributes its interpolated value). Null-prototype, same "__proto__" silent-drop reason as the kv branch above.
        const payload: Record<string, unknown> = Object.create(null);
        for (const f of fields) {
          if (pathFields.has(f.name)) continue;
          if (f.source === "fixed") payload[f.name] = fixedText(f);
          else if (input[f.name] != null) payload[f.name] = input[f.name];
        }
        body = JSON.stringify(payload);
      }
    } else if (bodyCfg.mode === "fields" && !hasExplicitQuery) {
      // Legacy derivation: non-path fields → query, ONLY for a legacy "fields" body with no explicit
      // query (a new tool sets kv/raw + explicit query, so it never double-adds its params here).
      for (const f of fields) {
        if (pathFields.has(f.name)) continue;
        const v = f.source === "fixed" ? fixedText(f) : input[f.name];
        if (v != null && !url.searchParams.has(f.name)) {
          url.searchParams.set(f.name, String(v));
        }
      }
    }

    // A template named a field the credential does not have: the value went out empty, which the
    // upstream will answer as an auth failure. Said where the operator reads, by field NAME.
    if (missingSecretFields.size > 0) {
      const fields = [...missingSecretFields].sort();
      deps.onSideEffectError?.({
        tool: def.name,
        phase: "secret_field_missing",
        detail: { fields },
        err: new Error(
          `the credential has no field ${fields
            .map((f) => `"${f}"`)
            .join(
              ", ",
            )}, so {{secret.<field>}} rendered empty; add the field to the credential or fix the template`,
        ),
      });
    }

    // NOTE: 3b. Auto-inject the credential per its predefined secret type, so a typed
    // credential needs no hand-written header. Skips if the operator already set the target header/
    // param manually (their explicit value wins, including a {{secret}} they wrote themselves).
    if (secret && def.credentialKind) {
      const inj = resolveSecretInjection(
        def.credentialKind,
        secret,
        def.credentialParamName,
        def.credentialTokenPrefix,
      );
      if (inj?.target === "header") {
        const already = Object.keys(headers).some(
          (h) => h.toLowerCase() === inj.name.toLowerCase(),
        );
        if (!already) headers[inj.name] = inj.value;
      } else if (inj?.target === "query" && !url.searchParams.has(inj.name)) {
        url.searchParams.set(inj.name, inj.value);
      }
    }

    // 4. SSRF guard on the FINAL URL, immediately before the fetch.
    const assertSafe = (target: string) =>
      assertSafeOutboundUrl(target, {
        allowHttp: deps.allowHttp,
        ...(def.allowedHosts.includes(url.hostname)
          ? {
              internalTargets:
                deps.internalTargets ?? config.ssrf.internalTargets,
            }
          : {}),
      });
    await assertSafe(url.toString());

    // NOTE: 5. Fetch, no redirects, with one bound over the WHOLE exchange: `fetchBounded` reads
    // the body under the same timer (a provider can stall mid-body) and caps what it retains.
    // The budget is checked HERE, not at handler entry, to catch it running out during the waits
    // above (DB read, ack, the withdrawal check). Refused rather than thrown so the model is told the tool did not run.
    // Asked HERE, past every wait this handler makes (the ack, the credential, the SSRF lookup)
    // and immediately before the send. See `stillWanted` on the deps.
    if (deps.stillWanted && !(await deps.stillWanted().catch(() => true))) {
      // NOTE: Nothing left the process here: the acknowledgement, when there is one, went out
      // ABOVE and is a message the customer already got.
      sentNothing(true);
      return "Could not call the tool (the run was called off before the request was sent).";
    }
    // After the withdrawal check, which awaits: a budget that ran out during it sends nothing.
    if (expiresOn?.aborted) {
      sentNothing(false);
      return "Could not call the tool (the run's time budget ran out before the request was sent).";
    }
    // A 401 with a token the credential can renew: sent once more with the new one, past the same
    // fences, since renewing is one more wait.
    const { credentialRef } = def;
    const renew = deps.renewCredential;
    const obtainsToken = secretTypeGrant(def.credentialKind) !== null;
    const sentTokens = obtainsToken && secret ? [secret] : [];
    const send =
      credentialRef && secret && renew && obtainsToken
        ? renewingFetch(
            doFetch,
            [
              {
                token: secret,
                renew: async (rejected) => {
                  const token = await renew(credentialRef, rejected);
                  if (token) sentTokens.push(token);
                  return token;
                },
              },
            ],
            {
              beforeResend: async (target) => {
                await assertSafe(target);
                if (
                  deps.stillWanted &&
                  !(await deps.stillWanted().catch(() => true))
                )
                  return false;
                return !expiresOn?.aborted;
              },
            },
          )
        : doFetch;
    sent.request = true;
    const { res, body: responseBody } = await fetchBounded(
      url.toString(),
      // NOTE: The deadline rides in `init.signal`, which `bounded` relays onto its own
      // controller, so a sent request is cancelled when the budget ends. Not a new option: that
      // timer must also cut the BODY read, and two controllers racing for it lose the body bound.
      { method, headers, body, redirect: "error", signal: expiresOn },
      { timeoutMs, fetchImpl: send },
    );

    // Scrubbed BEFORE the projection, the appointment reader and the clip: every reader below gets
    // the body without the multi-field credential's values and without a token the credential
    // obtained. Other single-value credentials are left as they were (an upstream that echoes
    // `{{secret}}` keeps doing so), see docs/tools.md.
    const scrubbed = secretFields ? Object.values(secretFields) : sentTokens;
    const text = scrubbed.length
      ? scrubCredentialValues(
          responseBody.text,
          scrubbed,
          responseBody.chars > responseBody.text.length,
        )
      : responseBody.text;
    // THE PROJECTION runs BEFORE the clip: the fields a template wants can sit past the
    // clip point, where rendering after the cut could never reach them. The clip still applies
    // to the rendered text as a backstop (many tokens, or one long value, can overrun).
    const rendered = projectResponse(def, deps, res.status, text, maxChars);
    const modelBody = rendered.text ?? text;
    const trimmed = clipToModelLimit(modelBody, maxChars).text;
    // A TRIM THE TOOL'S SERVER MADE. An integration that fits its answer to the limit returns a
    // body under it, so the clip below never fires and the model still lost the tail; the header
    // is how it says so. Its value is the original size in characters, when it gives one.
    const declared = declaredTrim(res.headers);
    const reportClip = (detail: Record<string, unknown>, err: Error) =>
      deps.onSideEffectError?.({
        tool: def.name,
        phase: "response_clipped",
        ...(def.silenceTruncationAlert
          ? { level: "info" as const, detail: { ...detail, silenced: true } }
          : { detail }),
        err,
      });
    // NOTE: The clip is otherwise invisible from both ends: the model reads `…[truncated]` as an
    // end, the operator a plausible answer. Reported for a TEMPLATED response too (same lost
    // tail), with different ADVICE: "did not render" splits into no template versus a template
    // that deliberately does not apply here, where "declare a template" would be wrong.
    if (modelBody.length > maxChars) {
      const templated = rendered.text !== null;
      // A SECOND CUT, upstream: past the read cap the body arrives truncated, so JSON stops
      // parsing and the template reports "not JSON". Without this branch the advice would blame
      // a sound template and report the cap instead of the provider's real size.
      const capped = responseBody.chars > responseBody.text.length;
      const advice =
        rendered.skipped === null
          ? "shorten it or point it at fewer fields"
          : rendered.skipped === "no-template"
            ? "declare a response template so it gets the fields you want instead of the beginning of the body"
            : rendered.skipped === "not-2xx"
              ? "this tool's response template does not apply outside 2xx, where the body is the error the model has to read"
              : capped
                ? `only the first ${responseBody.text.length} characters of the body were read, so it could not be parsed as JSON and this tool's response template was not applied`
                : "this tool's response template could not be applied because the body is not JSON";
      reportClip(
        {
          chars: templated ? modelBody.length : responseBody.chars,
          limit: maxChars,
          templated,
          ...(capped ? { readCap: responseBody.text.length } : {}),
          ...(rendered.skipped ? { skipped: rendered.skipped } : {}),
          ...(declared
            ? {
                declared: true,
                ...(declared.chars !== undefined
                  ? { declaredChars: declared.chars }
                  : {}),
              }
            : {}),
        },
        new Error(
          `${
            templated
              ? `the response template rendered ${modelBody.length} characters`
              : `the response was ${responseBody.chars} characters`
          } and the model was given the first ${maxChars}; ${advice}`,
        ),
      );
    } else if (declared) {
      // NOTE: One line per call: when the platform cut too, the line above carries the declaration.
      reportClip(
        {
          declared: true,
          ...(declared.chars !== undefined ? { chars: declared.chars } : {}),
          limit: maxChars,
          templated: rendered.text !== null,
        },
        new Error(
          `the tool's server reported that it trimmed its response${
            declared.chars !== undefined
              ? ` from ${declared.chars} characters`
              : ""
          } to fit this tool's limit of ${maxChars}; raise the tool's response limit or have the server return less`,
        ),
      );
    }
    // By default every non-2xx is an integration failure worth alerting on (a broken
    // credential, an outage, a rejected payload) unless the operator declared this status a result
    // for this tool. The model sees the same "HTTP <status>" body either way.
    const resultText = `HTTP ${res.status}\n${trimmed}`;
    // NOTE: THE REGISTRATION hangs off 2xx alone, not `isExpectedResult`: a lookup may declare its
    // 404 a result ("no record"), and registering on it would record an appointment out of the
    // response that says there is none.
    if (res.status >= 200 && res.status < 300) {
      await registerDeclaredAppointment(def, deps, text);
      if (
        def.actedRef !== undefined &&
        declaredActed(
          def,
          responseBody.text,
          responseBody.chars === responseBody.text.length,
        )
      )
        fenceReporterOf(callConfig)?.({ declaredActed: def.actedRef });
    } else {
      // A declared non-2xx is a result to the alerts, not an accepted call: an observation goes on
      // so the model reads it (graph.ts `endsOnWrites`).
      fenceReporterOf(callConfig)?.({ declined: true });
    }
    return isExpectedResult(res.status, expectedStatuses)
      ? resultText
      : toolFailure(resultText);
  };

  const tool = failableTool(
    async (rawInput: Record<string, unknown>, callConfig) => {
      const sent = { request: false, reported: false };
      try {
        // Somebody else's system: a request that left is a call that acted, whatever the body
        // says. What sent nothing, or was declined, is said on the call's config (`sentNothing`,
        // `declined`), which the tools node hears.
        const out = await handle(rawInput, callConfig, sent);
        return typeof out === "string" ? acted(out) : out;
      } catch (err) {
        // A throw before the request left (the credential, the SSRF lookup) sent nothing: said to
        // the rule that asked and to the turn's count, so an observation with nothing sent retries.
        if (!sent.request && !sent.reported) {
          deps.onNoEffect?.(def.name);
          fenceReporterOf(callConfig)?.({ noEffect: true });
        }
        throw err;
      }
    },
    {
      name: sanitizeToolName(def.name),
      description: def.description ?? `HTTP tool ${def.name}`,
      schema,
    },
  );
  if (def.ackMessage) {
    (tool as { [ASKS_WAIT_MESSAGE]?: true })[ASKS_WAIT_MESSAGE] = true;
  }
  if (def.sensitive) markSensitiveTool(tool);
  // A GET answers with what the model asked for, so an observation goes on to read it. It is
  // read-only, so the factual-grounding rewrite may call it, only when nothing rides on the call: an
  // ack posts a message to the customer, and a declared appointment is registered from the response.
  if (method !== "GET") return tool;
  return def.ackMessage || def.appointment != null
    ? markRead(tool)
    : markReadOnly(markRead(tool));
}

// The header a tool's server sends when it trimmed its own response to fit. Present at all declares
// the trim; a positive integer value is the size the response had before it.
export const TRUNCATED_HEADER = "X-Tool-Truncated";

export function declaredTrim(headers: Headers): { chars?: number } | null {
  const raw = headers.get(TRUNCATED_HEADER);
  if (raw === null) return null;
  // `Headers` already strips the value's surrounding whitespace.
  return /^[1-9]\d{0,15}$/.test(raw) ? { chars: Number(raw) } : {};
}
