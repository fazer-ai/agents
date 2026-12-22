import { json } from "@codemirror/lang-json";
import type { EditorView } from "@codemirror/view";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { AlertTriangle, Braces, Plus, Trash2 } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  CredentialPicker,
  FormField,
  HelpPopover,
  HighlightedTemplateField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  NumberInput,
  Select,
  Skeleton,
  Switch,
  Textarea,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { CodeMirrorField } from "@/client/components/CodeMirrorField";
import { Tooltip } from "@/client/components/Tooltip";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { firstJsonProblem, reindentJson } from "@/client/lib/sampleJson";
import {
  dialableBaseUrl,
  secretTypeHasOperatorFields,
} from "@/client/lib/secretTypes";
import { templateExtensions } from "@/client/lib/templateEditor";
import {
  recallToolSample,
  rememberToolSample,
  sampleIsNothing,
  sampleTicket,
  type ToolSample,
  vaultGeneration,
} from "@/client/lib/toolSample";
import { cn } from "@/client/lib/utils";
import { isValidUrlTemplate } from "@/client/lib/validation";
import { normalizeToolName } from "@/graph/tools/toolName";
import { readProviderSlug } from "@/modules/appointments/provider";
import { sampleLeaves } from "@/modules/tool-definitions/appointment";
import {
  isUsablePath,
  type SampleLeaf,
  type SampleList,
} from "@/modules/tool-definitions/json-path";
import {
  CONTEXT_VAR_NAMES,
  HTTP_TOOL_ONLY_VAR_NAMES,
  normalizeToolShapes,
  renderedVariableNames,
} from "@/modules/tool-definitions/normalize";
import {
  isProactiveFieldName,
  isProactiveName,
  proactiveToken,
} from "@/modules/tool-definitions/proactive-placeholder";
import {
  clipToModelLimit,
  effectiveMaxResponseChars,
  enclosingBlock,
  MAX_TEMPLATE_CHARS,
  MODEL_RESPONSE_CHAR_LIMIT,
  MODEL_RESPONSE_CHAR_MAX,
  MODEL_RESPONSE_CHAR_MIN,
  MODEL_RESPONSE_CHAR_RANGE,
  maxResponseCharsAcceptable,
  type ProjectedResponse,
  projectToolResponse,
  readResponseTemplateResult,
  readsBodyVerbatim,
  templateItemLeaves,
  templateLeaves,
  templateListAt,
  templateLists,
  templateNeedsBody,
  unmatchedTemplateDelimiter,
  unusableTemplateTokens,
} from "@/modules/tool-definitions/response-template";
import { PLACEHOLDER_NAME_SOURCE } from "@/modules/tool-definitions/secret-placeholder";
import {
  type AiFieldRow,
  AiFieldsPanel,
  aiFieldsFromSchema,
  rid,
  schemaFromAiFields,
  testFieldsFrom,
} from "./AiFieldsPanel";
import { ToolTestModal, type ToolTestTarget } from "./ToolTestModal";

// Kept on this module's surface: the test dialog's boxes are built through it, and
// tests/client/pages/ToolEditModal.test.tsx reads it from here.
export { testFieldsFrom };

type ToolsData = Awaited<ReturnType<typeof api.api.v1.tools.get>>["data"];
export type Tool = NonNullable<ToolsData>["tools"][number];

// Derived from the vault treaty response; never hand-mirrored (see docs/eden-treaty.md).
type VaultEntry = NonNullable<
  Awaited<ReturnType<typeof api.api.v1.vault.get>>["data"]
>["entries"][number];

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function parseJsonOr(value: string, fallback: Record<string, unknown>) {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return JSON.parse(trimmed) as Record<string, unknown>;
}

export type KvRow = { _id: string; key: string; value: string };

// A value that is EXACTLY one {{token}} (no surrounding text). When the token names a declared AI field,
// the runtime keeps the AI value's original type; the editor uses it to badge the row as AI-filled.
const LONE_TOKEN = /^\{\{\s*([a-zA-Z0-9_]+)\s*\}\}$/;
function loneTokenName(value: string): string | null {
  const m = value.match(LONE_TOKEN);
  return m ? (m[1] ?? null) : null;
}

// Non-anchored token pattern matching the runtime (graph/tools/http.ts PLACEHOLDER): {{name}} with an
// alphanumeric/underscore name, `secret.<field>` or `proactive.<field>`. Drives the inline {{token}} highlighting in the URL/query/headers/body.
const TOOL_TOKEN_SOURCE = `\\{\\{\\s*(${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}`;

// Context variable names the runtime interpolates (shared with the normalization module so
// the lists cannot drift; nativeVarItems is held to the same names by test). A {{token}} is "known" (highlighted as a
// valid var, not a typo) when it names a declared AI field, one of these, or {{secret}} (only when
// a credential is selected).
const NATIVE_VAR_NAMES = new Set<string>(CONTEXT_VAR_NAMES);
// Plus the names the runtime mints on the call rather than reads from the conversation
// (`{{conversation_ref}}`): valid in a template, but not a value a test run asks for, because a
// test run has no conversation to mint one for.
const KNOWN_VAR_NAMES = new Set<string>([
  ...CONTEXT_VAR_NAMES,
  ...HTTP_TOOL_ONLY_VAR_NAMES,
]);

// Whether the definition on screen sends `{{conversation_ref}}`, read by the server's own reader
// so the picker below appears exactly when the save would require it.
export function sendsConversationRef(
  payload: {
    urlTemplate?: unknown;
    query?: unknown;
    headers?: unknown;
    body?: unknown;
    inputSchema?: unknown;
  } | null,
): boolean {
  if (!payload) return false;
  const { shapes } = normalizeToolShapes({
    urlTemplate: payload.urlTemplate as string | undefined,
    query: payload.query,
    headers: payload.headers,
    body: payload.body,
    inputSchema: payload.inputSchema,
  });
  return renderedVariableNames(shapes).has("conversation_ref");
}

// Whether the server would refuse this template, in the server's own words, or null when it would
// not. The same function as the service's refinement, and the test puts each shape through both.
export function templateSaveProblem(template: string): string | null {
  const t = template.trim();
  if (!t) return null;
  const r = readResponseTemplateResult({ mode: "template", template: t });
  return r.declared && !r.ok ? r.problem : null;
}

// What the model would be handed for the sample on screen, by the runtime's rule and not a
// friendlier one. `projectResponse` runs on 2xx ALONE: a non-2xx body is an error the model reads
// literally, so a sample from a 404 is previewed RAW, clipped the way the runtime clips, which is
// what the test run's `modelText` reports too. `status: null` is a hand-pasted sample and reads as
// 2xx: nobody pastes an error body to design a success template against. Exported and pure so the
// agreement is a test.
export function templatePreviewFor(args: {
  template: string;
  sample: string;
  status: number | null;
  // The tool's own `maxResponseChars` as the form holds it; absent or null is the default.
  maxResponseChars?: number | null;
}): {
  // The runtime's OWN reason, carried rather than collapsed to a boolean: a 2xx body that is not
  // JSON and a status outside 2xx are different causes with different sentences.
  skipped: ProjectedResponse["skipped"];
  text: string;
  missing: string[];
} | null {
  const template = args.template.trim();
  // VERBATIM, not trimmed: on the raw path the runtime clips the body exactly as it arrived, so
  // dropping leading whitespace here slides the 4000-character window and shows tail content the
  // model would never have reached. Trimmed only where the question is "is there a sample at all".
  const sample = args.sample;
  if (!template) return null;
  // A declaration the reader refuses has its own message under the box; previewing it as "the raw
  // body" would answer a question about a template that cannot be saved.
  const decl = readResponseTemplateResult({ mode: "template", template });
  if (!decl.declared || !decl.ok) return null;
  // NOTE: an empty sample is only "nothing to preview" for a template that reads the body: with
  // neither a token nor a block the template IS the answer (a 204 with no body hands the model the
  // operator's own text).
  if (!sample.trim() && templateNeedsBody(template)) return null;
  // The runtime's own function decides (the 2xx gate, the token-less render, the clip), so
  // the preview cannot drift from it. `status: null` is a hand-pasted sample and reads as 200.
  const maxChars = effectiveMaxResponseChars(args.maxResponseChars);
  const p = projectToolResponse(
    { mode: "template", template },
    args.status ?? 200,
    sample,
    { maxChars },
  );
  return p.text === null
    ? {
        skipped: p.skipped,
        text: clipToModelLimit(sample, maxChars).text,
        missing: [],
      }
    : {
        skipped: null,
        text: clipToModelLimit(p.text, maxChars).text,
        missing: p.missing,
      };
}

// The conversation placeholders a definition actually writes, read off the NORMALIZED shapes: the
// runtime rewrites an OpenAPI-style `{contact_id}` to `{{contact_id}}` before interpolating, so a
// scan of the typed text alone misses it and the test run refuses for a value the dialog offered
// no box for. The runtime's own normalizer also reaches placeholders inside fixed field values.
// Exported and pure so the agreement is a test.
export function contextNamesReferencedBy(
  payload: {
    urlTemplate?: unknown;
    query?: unknown;
    headers?: unknown;
    body?: unknown;
    inputSchema?: unknown;
  } | null,
): string[] {
  const { shapes } = normalizeToolShapes(
    payload
      ? {
          urlTemplate: payload.urlTemplate as string | undefined,
          query: payload.query,
          headers: payload.headers,
          body: payload.body,
          inputSchema: payload.inputSchema,
        }
      : {},
  );
  const found = new Set<string>();
  const scan = (node: unknown): void => {
    if (typeof node !== "string") return;
    for (const m of node.matchAll(new RegExp(TOOL_TOKEN_SOURCE, "g"))) {
      const name = m[1] as string;
      if (NATIVE_VAR_NAMES.has(name) || isProactiveName(name)) found.add(name);
    }
  };
  // NOTE: only the strings the runtime interpolates, paired site for site with
  // `graph/tools/http.ts` (a test checks the pairing). A generic deep walk would also find tokens
  // in a field's DESCRIPTION and in NESTED header or query values, which `buildHttpTool` never
  // interpolates, and ask the operator for a value nothing uses.
  scan(shapes.urlTemplate);
  for (const bag of [shapes.headers, shapes.query]) {
    if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
    // Top level only, and `String(v)` because that is what the runtime does with a non-string.
    for (const v of Object.values(bag)) scan(typeof v === "string" ? v : null);
  }
  const body = shapes.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const bag = body as Record<string, unknown>;
    if (bag.mode === "raw") scan(bag.raw);
    if (bag.mode === "kv" && Array.isArray(bag.rows)) {
      for (const row of bag.rows) {
        if (row && typeof row === "object") {
          scan((row as Record<string, unknown>).value);
        }
      }
    }
  }
  // A legacy FIXED field's value is a template the runtime resolves (`fixedValues`); every other
  // key of a field declaration — type, description, enum — is metadata it never reads as one.
  const schema = shapes.inputSchema;
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    for (const field of Object.values(schema as Record<string, unknown>)) {
      if (field && typeof field === "object" && !Array.isArray(field)) {
        const f = field as Record<string, unknown>;
        if (f.source === "fixed") scan(f.value);
      }
    }
  }
  return [...found];
}
// `secretNames` is what the selected credential answers to: `secret` for a single-value one, one
// `secret.<field>` per field of a `multi_field` one, nothing without a credential.
function isKnownToolToken(
  name: string,
  params: string[],
  secretNames: readonly string[],
  contextOnly = false,
): boolean {
  if (contextOnly) return NATIVE_VAR_NAMES.has(name);
  return (
    params.includes(name) ||
    KNOWN_VAR_NAMES.has(name) ||
    isProactiveName(name) ||
    secretNames.includes(name)
  );
}

// The placeholder names a credential answers to in the editor (see isKnownToolToken).
export function credentialSecretNames(
  credentialRef: string,
  entry: { kind?: string | null; fieldNames?: string[] | null } | null,
): string[] {
  if (!credentialRef) return [];
  if (entry && secretTypeHasOperatorFields(entry.kind)) {
    return (entry.fieldNames ?? []).map((f) => `secret.${f}`);
  }
  return ["secret"];
}

export function objToKv(obj: Record<string, unknown>): KvRow[] {
  return Object.entries(obj ?? {}).map(([key, value]) => ({
    _id: rid(),
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
}
export function kvToObj(rows: KvRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    const key = r.key.trim();
    if (key) out[key] = r.value;
  }
  return out;
}

function emptyForm() {
  return {
    label: "",
    description: "",
    method: "POST" as (typeof METHODS)[number],
    urlTemplate: "",
    allowedHosts: "",
    aiFields: [] as AiFieldRow[],
    queryRows: [] as KvRow[],
    headerRows: [] as KvRow[],
    headersMode: "kv" as "kv" | "raw",
    headersRaw: "",
    bodyRows: [] as KvRow[],
    bodyMode: "kv" as "kv" | "raw",
    bodyRaw: "",
    credentialRef: "",
    // NOTE: the GENERIC integration this tool hands `{{conversation_ref}}` for, by id.
    conversationRefIntegrationId: "",
    expectedStatuses: "",
    // NOTE: the tool's ceiling on what the model receives, as typed; empty is the default.
    maxResponseChars: "",
    silenceTruncationAlert: false,
    sensitive: false,
    ackEnabled: false,
    ackMessage: "",
    // NOTE: the response template, edited as the plain markdown the operator writes; the
    // {mode, template} envelope is assembled on save. Empty means "hand the model the raw response".
    outputTemplate: "",
    // NOTE: whatever else `outputSchema` carries, kept verbatim so editing a tool cannot silently
    // delete it: a row may hold a JSON Schema written through MCP that someone still reads back,
    // and a form that renders nothing for it would send `{}` on the next save.
    outputSchemaOther: null as Record<string, unknown> | null,
    outputSchemaProblem: null as string | null,
    apptAction: "" as "" | "book" | "cancel",
    apptProvider: "",
    apptIdPath: "",
    apptStartPath: "",
    apptSummaryPath: "",
    apptOffsets: "",
    apptAskConfirm: false,
    // NOTE: whether the response says the call acted, for a turn review rule (`actedWhen`): the
    // switch, the path and the expected value. An empty value asks only that the path be there.
    actedOn: false,
    actedPath: "",
    actedEquals: "",
    // NOTE: the sample is never submitted or stored server-side. This tab remembers it
    // (`client/lib/toolSample`) BY THE SAVE, so pasting one is an unsaved change and the discard
    // dialog on close is correct; otherwise a sample said to survive a reopen is lost on close.
    sample: "",
    sampleStatus: null as number | null,
  };
}

// Parses the operator's comma/space separated list into the numbers the API takes. Deliberately
// permissive: the server normalizes (dedupes, sorts, drops 2xx and out-of-range values), so a stray
// separator or a repeated entry is not something to reject a save over. Exported for the tests.
export function parseExpectedStatuses(raw: string): number[] {
  return raw
    .split(/[\s,;]+/)
    .map((part) => Number(part))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// The response limit as the API takes it: empty is null (the default), anything else the number typed,
// NaN included, so the field's own check can say what is wrong with it. Exported for the tests.
export function parseMaxResponseChars(raw: string): number | null {
  const v = raw.trim();
  return v === "" ? null : Number(v);
}

type ToolForm = ReturnType<typeof emptyForm>;

// The payload keys that cannot change WHICH RESPONSE comes back. A sample followed by an edit to
// the URL, method, headers, body, query or credential describes a call the tool no longer makes,
// and would still pass the revision check (the save is what sets that revision). An EXCLUSION list
// on purpose: a key added later counts as response-affecting until someone says otherwise, so the
// failure is a sample dropped too eagerly rather than a stale one kept.
const NOT_RESPONSE_AFFECTING = new Set([
  "name",
  "label",
  "description",
  "outputSchema",
  "expectedStatuses",
  "maxResponseChars",
  "silenceTruncationAlert",
  "sensitive",
  "ackEnabled",
  "ackMessage",
  "appointment",
  "actedWhen",
]);

export function requestShapeOf(payload: unknown): string {
  if (payload === null || typeof payload !== "object") return "";
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(payload as Record<string, unknown>).sort())
    if (!NOT_RESPONSE_AFFECTING.has(key))
      kept[key] = (payload as Record<string, unknown>)[key];
  return JSON.stringify(kept);
}

// The credential is part of the request without being part of the payload: `credentialRef` is a
// name, and editing that vault row's base URL or secret changes the host a relative `urlTemplate`
// reaches and the authorization it carries while the payload stays the same. So the marker carries
// this tab's vault generation at capture, and a save after a vault edit finds it no longer matches.
// NUL as the separator because no JSON `JSON.stringify` produces holds one.
export function captureShapeOf(payload: unknown): string {
  const shape = requestShapeOf(payload);
  // Only for a tool that names a credential. A definition with none cannot be changed by a
  // vault edit, and prefixing it anyway would make any vault save refuse a sample nothing invalidated.
  const ref = (payload as { credentialRef?: unknown } | null)?.credentialRef;
  return typeof ref === "string" && ref !== ""
    ? `${vaultGeneration()}\u0000${shape}`
    : shape;
}

// Which definition the sample on screen was captured against, decided here for every site that
// records one. The shape changes only when a NEW sample arrives: a sample restored from this tab's
// memory records the form it opens into, and Format (no capture) keeps the shape it had, so neither
// hides a later edit to the URL from the save. `against` is the form the sample is going into, or
// null for an arrival that carries no capture with it.
export function shapeOfArrival(args: {
  text: string;
  status: number | null;
  against: ToolForm | null;
  previous: string | null;
}): string | null {
  // The module's own rule, asked here rather than spelled out again: an empty body with a status is
  // a sample, and it is one that describes a definition like any other.
  if (sampleIsNothing(args.text, args.status)) return null;
  if (args.against === null) return args.previous;
  return captureShapeOf(payloadOf(args.against));
}

// THE ARRIVAL AN OPEN IS: the form as the server just answered it, carrying whatever this tab kept
// for that tool. A function rather than the call spelled out at the two open sites, so what an open
// records is a value a test can ask about instead of a shape a fence has to read off the source.
export function shapeOfOpening(form: ToolForm): string | null {
  return shapeOfArrival({
    text: form.sample,
    status: form.sampleStatus,
    against: form,
    previous: null,
  });
}

// WHETHER THE SAMPLE ON SCREEN STILL DESCRIBES THE REQUEST BEING SAVED, which is the question the
// revision cannot answer: the save is what sets the revision, so a response captured against one URL
// and saved after the URL changed passes that check by construction.
export function sampleDescribes(
  shape: string | null,
  payload: unknown,
): boolean {
  // NOTE: null means no sample was captured, so nothing can have stopped describing anything, and
  // whether the save keeps one is the module's emptiness rule. Every arrival that carries a sample
  // records a shape (`shapeOfArrival`), so null never stands for a sample that escapes this check.
  if (shape === null) return true;
  return shape === captureShapeOf(payload);
}

// What a save hands the module, as a value rather than an object literal assembled at the call
// site, so a test catches a field taken from the wrong place (`credentialRef` read from the form
// instead of the payload, or dropped for null).
export function sampleToRemember(args: {
  revision: string | null;
  text: string;
  status: number | null;
  payload: { credentialRef: string | null };
}): ToolSample | null {
  // `revisionForSave` saying there is nothing to keep: the sample describes another definition, or
  // neither revision is known.
  if (args.revision === null) return null;
  return {
    revision: args.revision,
    text: args.text,
    status: args.status,
    // NOTE: from the payload and not from the form, so it is the reference the request that was
    // just saved carries. A change of SELECTION is caught by the shape; this is for the credential
    // being edited under the same name.
    credentialRef: args.payload.credentialRef,
  };
}

// Whether this save has anything for the server. Pasting a sample is an unsaved change, but
// `payloadOf` sends nothing about it: with the persisted half untouched, a PATCH would rewrite the
// definition from a form loaded before someone else's edit and advance `updatedAt` for a change
// the row does not contain. Only ever true for an edit with a baseline and a known revision: a
// create has nothing to compare against and must always be sent.
export function sendsNothing(args: {
  editing: boolean;
  opened: string | null;
  openedRevision: string | null;
  payload: unknown;
}): boolean {
  if (!args.editing) return false;
  if (args.opened === null || args.openedRevision === null) return false;
  return (
    JSON.stringify(payloadOf(JSON.parse(args.opened) as ToolForm)) ===
    JSON.stringify(args.payload)
  );
}

// Which definition the sample describes, decided here and returned rather than judged at the call
// site. When the save sent something, it is the row that came back, because the save moved the
// revision. When it sent nothing (a sample-only change), the row did not move, so the revision this
// dialog opened with is still the answer. Null means neither is known, and nothing is kept.
export function revisionForSave(
  row: { updatedAt: unknown } | null,
  opened: string | null,
  // Whether the sample on screen still describes the definition being saved. False is not a
  // revision at all rather than a different one: there is nothing to keep, and folding it in here
  // is what makes the caller's guard load-bearing instead of a second judgement beside it.
  describesThis: boolean,
): string | null {
  if (!describesThis) return null;
  return row ? String(row.updatedAt) : opened;
}

// The body this modal writes, from the form it renders. ONE function, because it is also what a
// refusal is matched against: `capture` compares the value that was SENT with the value the inputs
// hold NOW, and two spellings of "the payload" would disagree about a field nobody edited. `null`
// when the headers are not parseable JSON, a client-side check with no server sentence behind it.
export function payloadOf(form: ToolForm) {
  let headers: Record<string, unknown>;
  try {
    headers =
      form.headersMode === "raw"
        ? parseJsonOr(form.headersRaw, {})
        : kvToObj(form.headerRows);
  } catch {
    return null;
  }
  const isWrite =
    form.method === "POST" || form.method === "PUT" || form.method === "PATCH";
  return {
    // The model-facing identifier is always derived from the display name (single source of truth).
    name: normalizeToolName(form.label.trim()),
    label: form.label.trim(),
    description: form.description.trim() || undefined,
    method: form.method,
    urlTemplate: form.urlTemplate.trim(),
    allowedHosts: form.allowedHosts
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    headers,
    // inputSchema is the AI contract only; fixed values live as literal rows in query/headers/body.
    inputSchema: schemaFromAiFields(form.aiFields),
    query: kvToObj(form.queryRows),
    body: isWrite
      ? form.bodyMode === "raw"
        ? { mode: "raw", raw: form.bodyRaw }
        : {
            mode: "kv",
            rows: form.bodyRows
              .filter((r) => r.key.trim())
              .map((r) => ({ key: r.key.trim(), value: r.value })),
          }
      : { mode: "kv", rows: [] },
    credentialRef: form.credentialRef || null,
    conversationRefIntegrationId: form.conversationRefIntegrationId || null,
    expectedStatuses: parseExpectedStatuses(form.expectedStatuses),
    maxResponseChars: parseMaxResponseChars(form.maxResponseChars),
    silenceTruncationAlert: form.silenceTruncationAlert,
    sensitive: form.sensitive,
    ackEnabled: form.ackEnabled,
    ackMessage: form.ackEnabled ? form.ackMessage.trim() || null : null,
    // A written template wins; an empty field falls back to whatever else the column held, which is
    // how a legacy JSON Schema survives an edit that never showed it.
    outputSchema: form.outputTemplate.trim()
      ? { mode: "template", template: form.outputTemplate.trim() }
      : (form.outputSchemaOther ?? {}),
    // NOTE: what the tool's response says about an appointment, or null when it says nothing. Here
    // because this function is the one place the body is built, and the refusal reader below keys
    // off exactly these fields.
    appointment: appointmentPayload(form),
    actedWhen: actedWhenPayload(form),
  };
}

// The declaration as the API takes it: null with the switch off, otherwise the path and the expected
// value, each left out when empty (no path is how a tool that declares an appointment says its id is
// enough, and a condition it carries besides is kept).
export function actedWhenPayload(form: {
  actedOn: boolean;
  actedPath: string;
  actedEquals: string;
  apptAction: "" | "book" | "cancel";
}): { path?: string; equals?: string } | null {
  if (!form.actedOn) return null;
  const path = form.actedPath.trim();
  // The expected value is compared as written, spaces included, so it is sent as typed.
  const equals = form.actedEquals;
  return {
    ...(path ? { path } : {}),
    ...(path && equals !== "" ? { equals } : {}),
  };
}

// An edit sends the declaration only when this editor changed it: the rest of the body is the whole
// tool as edited, but a declaration switched on, or a condition rewritten, in another tab since this
// one opened would otherwise be switched off or rolled back here without the warning that names the
// rules it excuses (`switchActed`).
export function withoutUnchangedActedWhen<P extends { actedWhen?: unknown }>(
  payload: P,
  opened: string | null,
): P {
  if (opened === null) return payload;
  const before = actedWhenPayload(JSON.parse(opened) as ToolForm);
  if (JSON.stringify(before) !== JSON.stringify(payload.actedWhen))
    return payload;
  const { actedWhen: _unchanged, ...rest } = payload;
  return rest as P;
}

// The server's own names for what this modal renders, which are the keys of the body above. `name`
// is derived from the label rather than typed, so a refusal about it is marked on the label — the
// input the operator can actually change.
const TOOL_FIELDS = [
  "name",
  "label",
  "description",
  "method",
  "urlTemplate",
  "allowedHosts",
  "headers",
  "inputSchema",
  "query",
  "outputSchema",
  "credentialRef",
  "conversationRefIntegrationId",
  "expectedStatuses",
  "maxResponseChars",
] as const;

// The two this modal draws behind a switch. Both stay in the BODY when their control is gone —
// `body` becomes an empty kv bag for a GET, `ackMessage` becomes null — so the server can still
// refuse either by name with nothing on screen to mark.
const TOOL_BODY_FIELDS = ["body"] as const;
const TOOL_ACK_FIELDS = ["ackMessage"] as const;

// Maps a stored tool (any of the new or legacy shapes) into the editor form. Legacy tools carry their
// fixed values + body assembly inside inputSchema/body.mode==="fields"; we reconstruct them as explicit
// rows so the operator sees what was previously assembled by magic. Saving then writes the new shape.
// Exported for the load/save tests (pure over its argument).
export function formFromTool(tool: Tool) {
  // Legacy rows authored programmatically may still carry pre-normalization shapes
  // (JSON-Schema inputSchema, single-brace {var}); render the canonical form so the real AI
  // fields show up.
  const { shapes } = normalizeToolShapes({
    urlTemplate: tool.urlTemplate,
    query: tool.query ?? {},
    headers: tool.headers ?? {},
    body: tool.body ?? {},
    inputSchema: tool.inputSchema ?? {},
  });
  let urlTemplate = (shapes.urlTemplate ?? tool.urlTemplate) as string;
  const schema = (shapes.inputSchema ?? {}) as Record<string, unknown>;
  const bodyCfg = (shapes.body ?? {}) as {
    mode?: string;
    raw?: string;
    rows?: { key?: unknown; value?: unknown }[];
  };
  const aiFields = aiFieldsFromSchema(schema);
  const inUrl = new Set(
    [...urlTemplate.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map(
      (m) => m[1],
    ),
  );
  // NOTE: a legacy fixed field bound to a URL placeholder has no editor row (aiFields skips fixed;
  // the row reconstruction skips URL names), so saving would drop its binding and leave an
  // unresolved {{token}}. Inline the fixed field's value template into the visible URL: the
  // operator sees the effective URL and saving preserves the semantics.
  for (const [name, raw] of Object.entries(schema)) {
    const s = (raw ?? {}) as Record<string, unknown>;
    if (s.source !== "fixed" || !inUrl.has(name)) continue;
    const value = typeof s.value === "string" ? s.value : "";
    urlTemplate = urlTemplate.replace(
      new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, "g"),
      () => value,
    );
  }

  const query = (shapes.query ?? {}) as Record<string, unknown>;
  const queryRows: KvRow[] =
    Object.keys(query).length > 0 ? objToKv(query) : [];

  let bodyMode: "kv" | "raw" = "kv";
  let bodyRaw = "";
  let bodyRows: KvRow[] = [];
  if (bodyCfg.mode === "raw") {
    bodyMode = "raw";
    bodyRaw = typeof bodyCfg.raw === "string" ? bodyCfg.raw : "";
  } else if (bodyCfg.mode === "kv") {
    bodyRows = (bodyCfg.rows ?? []).map((r) => ({
      _id: rid(),
      key: typeof r.key === "string" ? r.key : "",
      value: typeof r.value === "string" ? r.value : "",
    }));
  } else {
    // Legacy "fields"/absent: rebuild the assembled rows. Write methods placed non-path fields in the
    // body; GET/DELETE placed them in the query. AI fields → {{name}}; fixed fields → their literal value.
    const isWrite =
      tool.method === "POST" ||
      tool.method === "PUT" ||
      tool.method === "PATCH";
    for (const [name, raw] of Object.entries(schema)) {
      if (inUrl.has(name)) continue;
      const s = (raw ?? {}) as Record<string, unknown>;
      const value =
        s.source === "fixed"
          ? typeof s.value === "string"
            ? s.value
            : ""
          : `{{${name}}}`;
      (isWrite ? bodyRows : queryRows).push({ _id: rid(), key: name, value });
    }
  }

  return {
    ...emptyForm(),
    label: tool.label,
    description: tool.description ?? "",
    method: tool.method as (typeof METHODS)[number],
    urlTemplate,
    allowedHosts: tool.allowedHosts.join(", "),
    aiFields,
    queryRows,
    headerRows: objToKv((shapes.headers ?? {}) as Record<string, unknown>),
    headersMode: "kv" as const,
    headersRaw: "",
    bodyRows,
    bodyMode,
    bodyRaw,
    credentialRef: tool.credentialRef ?? "",
    conversationRefIntegrationId: tool.conversationRefIntegrationId ?? "",
    expectedStatuses: (tool.expectedStatuses ?? []).join(", "),
    maxResponseChars:
      tool.maxResponseChars == null ? "" : String(tool.maxResponseChars),
    silenceTruncationAlert: tool.silenceTruncationAlert,
    sensitive: tool.sensitive,
    ackEnabled: tool.ackEnabled,
    ackMessage: tool.ackMessage ?? "",
    ...outputSchemaForm(tool.outputSchema),
    ...appointmentForm(tool.appointment),
    ...actedWhenForm(tool.actedWhen),
    ...sampleForm(tool),
  };
}

// The sample comes back from this tab alone: nothing about it is stored anywhere, so a reload, a
// second tab or a second machine gets no offer, and "Send a test request" is the way back.
function sampleForm(tool: Tool) {
  // `String(...)` because the treaty TYPES this as `Date` while the wire carries a string: the
  // client runs with `parseDate: false`, so nothing ever constructs one (`docs/eden-treaty.md`).
  // Comparing whatever arrives against whatever was stored is what this needs, and stringifying
  // both ends answers the same either way.
  const kept = recallToolSample(tool.id, String(tool.updatedAt));
  return { sample: kept?.text ?? "", sampleStatus: kept?.status ?? null };
}

// The stored `outputSchema`, split into the part this form edits and the part it must not lose. The
// same reader the runtime uses decides which is which, so a declaration the runtime would ignore
// shows here as no template. A legacy non-template schema is kept in `outputSchemaOther`; a
// declaration the reader refuses (`{mode:"template", template:42}`) is dropped with the reader's
// sentence in `outputSchemaProblem`, because resent verbatim the service would refuse every save
// and lock the operator out of editing the tool.
export function outputSchemaForm(raw: unknown) {
  const read = readResponseTemplateResult(raw);
  const isBag = !!raw && typeof raw === "object" && !Array.isArray(raw);
  if (read.declared) {
    return {
      outputTemplate: read.ok ? read.template : "",
      outputSchemaOther: null as Record<string, unknown> | null,
      outputSchemaProblem: read.ok ? null : read.problem,
    };
  }
  return {
    outputTemplate: "",
    outputSchemaOther: isBag ? (raw as Record<string, unknown>) : null,
    outputSchemaProblem: null as string | null,
  };
}

// The stored declaration, back into the flat fields the form edits. The server hands back what its
// READER made of the row, so a declaration it would ignore shows here as none — the editor never
// displays a rule the runtime is not following.
function appointmentForm(raw: unknown) {
  const a = (raw ?? {}) as Record<string, unknown>;
  const action = a.action === "book" || a.action === "cancel" ? a.action : "";
  return {
    apptAction: action as "" | "book" | "cancel",
    // The reader always answers with a provider, and the shared default is not worth showing: an
    // operator with one booking system has nothing to disambiguate, and a prefilled "declared" only
    // invites them to change it to something the paired cancel tool will not carry.
    apptProvider:
      typeof a.provider === "string" && a.provider !== "declared"
        ? a.provider
        : "",
    apptIdPath: typeof a.idPath === "string" ? a.idPath : "",
    apptStartPath: typeof a.startPath === "string" ? a.startPath : "",
    apptSummaryPath: typeof a.summaryPath === "string" ? a.summaryPath : "",
    apptOffsets: Array.isArray(a.reminderOffsetsHours)
      ? a.reminderOffsetsHours.join(", ")
      : "",
    apptAskConfirm: a.askConfirmationOnLast === true,
  };
}

// The stored declaration, back into the switch and its two fields.
function actedWhenForm(raw: unknown) {
  const a =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  return {
    actedOn: a !== null,
    actedPath: typeof a?.path === "string" ? a.path : "",
    actedEquals: typeof a?.equals === "string" ? a.equals : "",
  };
}

// The sample field's grammar, built once. `CodeMirrorField` reconfigures on this value's identity,
// so a fresh array per render would reconfigure per render.
const SAMPLE_LANGUAGE = [json()];

// Pick a path instead of typing one: the form's gates catch a MALFORMED path, but a well-formed path
// aimed at the wrong key is silent all the way to production (no appointment is ever recorded), and
// clicking the operator's OWN response removes that class. Rendered as a sibling of its FormField,
// never inside it: the <label> would forward a click on the field title to a button in here.
// The template's picker also offers the sample's LISTS (inserted as a block) and, inside a block,
// that list's item fields; the caller decides what `onPick` inserts. With `emptyLabel` set an empty
// offer keeps the toggle, so the operator can move the caret and ask again.
export function PathPicker({
  leaves,
  lists = [],
  heading,
  emptyLabel,
  open,
  onToggle,
  onPick,
  onPickList,
  openLabel,
  closeLabel,
  listsLabel,
  listLength,
  restoresFocus = false,
}: {
  leaves: SampleLeaf[];
  lists?: SampleList[];
  // Shown above the offers when they are relative to something (the items of a block).
  heading?: string | null;
  // Shown instead of nothing when the offer is empty; without it an empty offer hides the control.
  emptyLabel?: string;
  open: boolean;
  onToggle: () => void;
  onPick: (path: string) => void;
  onPickList?: (path: string) => void;
  openLabel: string;
  closeLabel: string;
  listsLabel?: string;
  listLength?: (n: number) => string;
  // Declares that this caller's `onPick` puts focus somewhere ITSELF (only the template does, at
  // the caret it wrote), so Radix's return to the trigger is suppressed or it would land a frame
  // later and take the focus back. The picker cannot observe that later move, hence the flag.
  restoresFocus?: boolean;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const anchorRef = useRef<HTMLDivElement | null>(null);
  // Set by a pick when this caller restores focus itself, read once by `onCloseAutoFocus`.
  // Every other way out of the offer keeps Radix's return to the trigger.
  const pickedRef = useRef(false);
  // NOTE: The filter is per visit, and clearing it in `onOpenChange` would miss the ordinary way out.
  // Every caller closes by setting the controlled `open` prop from its own `onPick`, which Radix
  // never sees: `onOpenChange` fires for the interactions IT handles, not for a prop the parent
  // changed. So the transition itself is what clears, whoever caused it.
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  const q = query.trim().toLowerCase();
  // Filtered by PATH, never by the sample value beside it: the value is a preview of one response
  // and typing part of it would offer paths that hold something else on the next call.
  const shownLeaves = q
    ? leaves.filter((l) => l.path.toLowerCase().includes(q))
    : leaves;
  const shownLists = q
    ? lists.filter((l) => l.path.toLowerCase().includes(q))
    : lists;
  const empty = leaves.length === 0 && lists.length === 0;
  if (empty && !emptyLabel) return null;
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (next !== open) onToggle();
      }}
    >
      <div className="-mt-2 flex flex-col gap-1" ref={anchorRef}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            className="text-text-secondary hover:text-text-primary self-start text-xs underline underline-offset-2"
          >
            {open ? closeLabel : openLabel}
          </button>
        </PopoverPrimitive.Trigger>
      </div>
      {/* INTO THE DIALOG, not into `document.body`. The modal's scroll lock (`react-remove-scroll`,
          which Radix's Dialog installs) cancels wheel events whose target sits outside its subtree,
          so a popover portalled to the body has a list that clicks fine and does not scroll — the
          `overflow-y: auto` is honoured, `scrollTop` moves programmatically, and the wheel arrives
          already `preventDefault`ed. Portalling into the dialog keeps the offer out of the FIELD's
          flow container, which is what the portal was for, without leaving the area the lock allows.
          Falls back to the default body portal outside a dialog, which is where the unit tests
          render it. */}
      <PopoverPrimitive.Portal
        container={anchorRef.current?.closest<HTMLElement>('[role="dialog"]')}
      >
        <PopoverPrimitive.Content
          side="bottom"
          align="start"
          sideOffset={6}
          // NOTE: portalled so opening the offer never pushes the field below it down mid-edit.
          // `--z-popover` (85), not a Tailwind `z-*`: `z-50` is `--z-drawer`, BELOW `--z-modal`
          // (80), so the offer would render invisible behind the dialog (happy-dom has no stacking
          // context, so only a browser shows it).
          className="border-border bg-bg-secondary z-(--z-popover) w-[min(28rem,calc(100vw-2rem))] rounded-md border shadow-lg"
          // Radix renders this as `role="dialog"`, and this screen opens three of them from three
          // fields that differ only in what they fill. The filter's own label names the input, never
          // the dialog around it, so an unnamed one is announced as a bare dialog.
          aria-label={openLabel}
          // NOTE: the caret restore wins over Radix's focus return, FOR A PICK. `insertToken` refocuses
          // the textarea in a `requestAnimationFrame` and puts the caret after the token it wrote;
          // Radix's default close behaviour focuses the TRIGGER, which lands after that frame and
          // takes the caret away from the box the operator is writing in.
          //
          // Only for a pick BY A CALLER THAT RESTORES FOCUS: anywhere else (Escape, an outside
          // click, a single-path field's pick) preventing it drops focus to the document body and
          // restarts the keyboard operator's next Tab from the top of the page.
          onCloseAutoFocus={(e) => {
            if (!pickedRef.current) return;
            pickedRef.current = false;
            e.preventDefault();
          }}
        >
          <div className="border-border border-b p-2">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("tools.pathPickerFilter", "Filter paths…")}
              aria-label={t("tools.pathPickerFilter", "Filter paths…")}
              className="border-border-hover bg-bg-tertiary text-text-primary focus:border-border-focus focus:ring-accent-soft w-full rounded-md border px-2 py-1 text-sm transition-colors focus:ring-2 focus:outline-none"
            />
          </div>
          <ul className="max-h-48 overflow-y-auto">
            {heading && (
              <li className="text-text-secondary px-2 py-1 text-xs">
                {heading}
              </li>
            )}
            {empty && (
              <li className="text-text-secondary px-2 py-1 text-xs">
                {emptyLabel}
              </li>
            )}
            {!empty && shownLeaves.length === 0 && shownLists.length === 0 && (
              <li className="text-text-secondary px-2 py-1 text-xs">
                {t("tools.pathPickerNoMatch", "No path matches that.")}
              </li>
            )}
            {shownLeaves.map((leaf) => (
              <li key={leaf.path}>
                <button
                  type="button"
                  onClick={() => {
                    pickedRef.current = restoresFocus;
                    onPick(leaf.path);
                  }}
                  className="hover:bg-bg-hover flex w-full items-baseline gap-2 px-2 py-1 text-left text-xs"
                >
                  <code className="text-text-primary shrink-0">
                    {leaf.path}
                  </code>
                  <span className="text-text-secondary truncate">
                    {leaf.value}
                  </span>
                </button>
              </li>
            ))}
            {shownLists.length > 0 && listsLabel && (
              <li className="border-border text-text-secondary border-t px-2 py-1 text-xs">
                {listsLabel}
              </li>
            )}
            {shownLists.map((list) => (
              <li key={`each:${list.path}`}>
                <button
                  type="button"
                  onClick={() => {
                    pickedRef.current = restoresFocus;
                    onPickList?.(list.path);
                  }}
                  className="hover:bg-bg-hover flex w-full items-baseline gap-2 px-2 py-1 text-left text-xs"
                >
                  <code className="text-text-primary shrink-0">
                    {list.path}
                  </code>
                  <span className="text-text-secondary truncate">
                    {listLength ? listLength(list.length) : list.length}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// The offsets field, read the ONE way, by the form's gate and by what it submits alike. Null means
// the text names something that would not survive the trip: a token that is not a number, one
// outside the server's own [1, 8760], or more than the five the server keeps. The empty field is an
// ordinary answer, not an error — it is how an operator whose system already reminds says so.
//
// Refusing rather than filtering, because filtering is INVISIBLE: `24h` and `0` would be dropped
// while the field goes on showing them, and no reminder is armed. Same rule as the path and
// provider gates below, and the one the field's own hint states.
export function readOffsetsField(raw: string): number[] | null {
  const tokens = raw.split(/[,\s]+/).filter((t) => t !== "");
  if (tokens.length === 0) return [];
  if (tokens.length > 5) return null;
  const out: number[] = [];
  for (const token of tokens) {
    const n = Number(token);
    // Fractions pass: the server rounds them (normalizeOffsets), so 2.7 IS honoured, as 3. What
    // cannot be honoured is a value that is not a number at all, or one the clamp would move.
    if (!Number.isFinite(n) || n < 1 || n > 8760) return null;
    out.push(n);
  }
  return out;
}

// The flat fields back into the declaration the API takes, or null for "this tool has nothing to do
// with appointments", which is what an empty action means.
function appointmentPayload(form: {
  apptAction: "" | "book" | "cancel";
  apptProvider: string;
  apptIdPath: string;
  apptStartPath: string;
  apptSummaryPath: string;
  apptOffsets: string;
  apptAskConfirm: boolean;
}): Record<string, unknown> | null {
  if (!form.apptAction) return null;
  const offsets = readOffsetsField(form.apptOffsets) ?? [];
  const provider = form.apptProvider.trim()
    ? { provider: form.apptProvider.trim() }
    : {};
  if (form.apptAction === "cancel") {
    return { action: "cancel", ...provider, idPath: form.apptIdPath.trim() };
  }
  return {
    action: "book",
    ...provider,
    idPath: form.apptIdPath.trim(),
    startPath: form.apptStartPath.trim(),
    ...(form.apptSummaryPath.trim()
      ? { summaryPath: form.apptSummaryPath.trim() }
      : {}),
    ...(offsets.length > 0
      ? {
          reminderOffsetsHours: offsets,
          askConfirmationOnLast: form.apptAskConfirm,
        }
      : {}),
  };
}

// The native context variables the runtime interpolates into values, headers, the URL and a raw body
// (NEVER the secret). Offered by every value picker, alongside the declared AI fields and {{secret}}.
export function nativeVarItems(
  t: ReturnType<typeof useTranslation>["t"],
): { name: string; label: string; description: string }[] {
  return [
    {
      name: "conversation_id",
      label: t("tools.vars.conversationId", "Conversation ID"),
      description: t(
        "tools.vars.conversationIdDesc",
        "Chatwoot conversation id.",
      ),
    },
    {
      name: "message_id",
      label: t("tools.vars.messageId", "Message ID"),
      description: t(
        "tools.vars.messageIdDesc",
        "Chatwoot id of the message that triggered this turn.",
      ),
    },
    {
      name: "contact_id",
      label: t("tools.vars.contactId", "Contact ID"),
      description: t("tools.vars.contactIdDesc", "Chatwoot contact id."),
    },
    {
      name: "contact_name",
      label: t("tools.vars.contactName", "Contact name"),
      description: t(
        "tools.vars.contactNameDesc",
        "The contact's display name.",
      ),
    },
    {
      name: "contact_email",
      label: t("tools.vars.contactEmail", "Contact email"),
      description: t(
        "tools.vars.contactEmailDesc",
        "The contact's email, if known.",
      ),
    },
    {
      name: "contact_phone",
      label: t("tools.vars.contactPhone", "Contact phone"),
      description: t(
        "tools.vars.contactPhoneDesc",
        "The contact's phone, if known.",
      ),
    },
    {
      name: "contact_identifier",
      label: t("tools.vars.contactIdentifier", "Contact identifier"),
      description: t(
        "tools.vars.contactIdentifierDesc",
        "The Chatwoot contact identifier (the id your own system gave this customer), if known.",
      ),
    },
    {
      name: "inbox_id",
      label: t("tools.vars.inboxId", "Inbox ID"),
      description: t("tools.vars.inboxIdDesc", "Chatwoot inbox (channel) id."),
    },
    {
      name: "inbox_name",
      label: t("tools.vars.inboxName", "Inbox name"),
      description: t("tools.vars.inboxNameDesc", "The channel's display name."),
    },
    {
      name: "agent_name",
      label: t("tools.vars.agentName", "Agent name"),
      description: t("tools.vars.agentNameDesc", "This agent's name."),
    },
    {
      name: "conversation_ref",
      label: t("tools.vars.conversationRef", "Conversation reference"),
      description: t(
        "tools.vars.conversationRefDesc",
        "A reference to this conversation for your own system to send events back through a generic webhook integration.",
      ),
    },
    {
      name: "company_name",
      label: t("tools.vars.companyName", "Company name"),
      description: t(
        "tools.vars.companyNameDesc",
        "Your workspace/company name.",
      ),
    },
  ];
}

// Inserts `token` at the caret of the given input/textarea (or appends when there's no element),
// then restores focus just past it. Mirrors the prompt editor's insert-variable helper (GeneralTab).
function insertToken(
  el: HTMLInputElement | HTMLTextAreaElement | null,
  current: string,
  token: string,
  setValue: (v: string) => void,
) {
  if (!el) {
    setValue(current + token);
    return;
  }
  const start = el.selectionStart ?? current.length;
  const end = el.selectionEnd ?? current.length;
  setValue(spliceSelection(current, start, end, () => token));
  requestAnimationFrame(() => {
    el.focus();
    const pos = start + token.length;
    el.setSelectionRange(pos, pos);
  });
}

// The one cut both inserts make: a selection is a boundary the browser chose, never the inside of
// a surrogate pair, which is why `tests/lib/astral-cap-sweep.test.ts` lists this file under
// "index". `insert` sees what is on either side, so an insert that wants a line of its own can
// decide whether it needs a line break first.
function spliceSelection(
  current: string,
  start: number,
  end: number,
  insert: (before: string, after: string) => string,
): string {
  const before = current.slice(0, start);
  const after = current.slice(end);
  return before + insert(before, after) + after;
}

// The edit itself, apart from who applies it (the appointment textareas and the template's
// CodeMirror), so the line-break rule cannot differ between them: a block whose opening marker is
// not standalone renders a blank line per item.
export function eachBlockEdit(
  current: string,
  start: number,
  end: number,
  path: string,
): { insert: string; caret: number } {
  const before = current.slice(0, start);
  const after = current.slice(end);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  const tail = after === "" || after.startsWith("\n") ? "" : "\n";
  const open = `${lead}{{#each ${path}}}\n`;
  // The caret lands on the empty line BETWEEN the markers: that is the line the operator writes,
  // and asking for the offer from there answers with the items' fields.
  return { insert: `${open}\n{{/each}}${tail}`, caret: start + open.length };
}

// Inserts a `{{#each path}}` block at the caret, markers on lines of their own (so each takes its
// line with it when rendered), and leaves the caret on the empty line BETWEEN them: reopening the
// picker from there offers the items' fields. A caret mid-line gets a line break first, so the
// opening marker lands standalone; the same for the text after it.
export function insertEachBlock(
  el: HTMLTextAreaElement | null,
  current: string,
  path: string,
  setValue: (v: string) => void,
): void {
  const start = el?.selectionStart ?? current.length;
  const end = el?.selectionEnd ?? current.length;
  const { insert, caret } = eachBlockEdit(current, start, end, path);
  setValue(spliceSelection(current, start, end, () => insert));
  if (!el) return;
  requestAnimationFrame(() => {
    el.focus();
    el.setSelectionRange(caret, caret);
  });
}

// The same two inserts, applied to a CodeMirror document. A dispatch and not a string splice: the
// document is the view's, so writing through the controlled prop would race the editor's own state
// and land the caret wherever the re-render put it.
export function insertIntoView(
  view: EditorView | null,
  edit: (
    current: string,
    start: number,
    end: number,
  ) => {
    insert: string;
    caret: number;
  },
): void {
  if (!view) return;
  const { from, to } = view.state.selection.main;
  const { insert, caret } = edit(view.state.doc.toString(), from, to);
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: caret },
  });
  view.focus();
}

// Section header inside the variable picker dropdown. Stronger weight/color than the item descriptions
// plus a top divider (when it follows another section) so the group boundaries read clearly.
function PickerSectionLabel({
  children,
  divider = false,
}: {
  children: ReactNode;
  divider?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.Label
      className={cn(
        "text-text-secondary px-2 pb-1 text-[10px] font-semibold tracking-wider uppercase",
        {
          "border-border mt-1 border-t pt-2.5": divider,
          "pt-1.5": !divider,
        },
      )}
    >
      {children}
    </DropdownMenuPrimitive.Label>
  );
}

// One selectable variable in the picker: a {{token}} the operator drops into the field at the caret.
function VarItem({
  token,
  label,
  description,
  onInsert,
}: {
  token: string;
  label: string;
  description?: string;
  onInsert: (token: string) => void;
}) {
  return (
    <DropdownMenuPrimitive.Item
      className="text-text-secondary data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-sm transition-colors outline-none"
      onSelect={() => onInsert(token)}
    >
      <span className="flex items-center gap-2">
        <code className="text-accent font-mono text-xs">{token}</code>
        <span className="truncate">{label}</span>
      </span>
      {description && (
        <span className="text-text-muted text-xs">{description}</span>
      )}
    </DropdownMenuPrimitive.Item>
  );
}

// `{{proactive.<field>}}` for a field typed here: the names are the external system's own, so there is
// no list to pick from. The keys stay in the box, or the menu would take them as a search.
function ProactiveVarInsert({
  onInsert,
}: {
  onInsert: (token: string) => void;
}) {
  const { t } = useTranslation();
  const [field, setField] = useState("");
  const name = field.trim();
  const valid = isProactiveFieldName(name);
  const insert = () => {
    if (valid) onInsert(proactiveToken(name));
  };
  return (
    <div className="flex flex-col gap-1.5 px-2 py-1.5">
      <span className="text-text-muted text-xs">
        {t(
          "tools.varsProactiveDesc",
          "A value your system sent with the latest message the customer can still answer. Without one, the tool does not run.",
        )}
      </span>
      <div className="flex items-center gap-1.5">
        <Input
          value={field}
          onChange={(e) => setField(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") return;
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              insert();
            }
          }}
          aria-label={t("tools.varsProactiveField", "Field name")}
          placeholder={t("tools.varsProactiveField", "Field name")}
          wrapperClassName="min-w-0 flex-1"
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!valid}
          onClick={insert}
        >
          {t("tools.varsProactiveInsert", "Insert")}
        </Button>
      </div>
    </div>
  );
}

// "Insert variable" picker that drops a {{token}} into the field at the caret. The declared AI fields
// are offered when `params` is passed (the URL/query/headers/body — never an AI field's own metadata);
// the native context variables are always offered; {{secret}} only when a credential is selected.
// `compact` renders an icon-only trigger that sits inline next to the input (vs the labeled button below
// a textarea).
// `contextOnly` offers the conversation variables alone, for a template the runtime resolves from
// the turn and nothing else (an MCP connection's headers).
function VariablePicker({
  params,
  secretNames = [],
  onInsert,
  compact,
  contextOnly,
}: {
  params?: string[];
  secretNames?: readonly string[];
  onInsert: (token: string) => void;
  compact?: boolean;
  contextOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const paramList = (params ?? []).filter(Boolean);
  const vars = nativeVarItems(t).filter(
    (v) => !contextOnly || NATIVE_VAR_NAMES.has(v.name),
  );
  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={setOpen}>
      <DropdownMenuPrimitive.Trigger asChild>
        {compact ? (
          <button
            type="button"
            aria-label={t("tools.insertVariable", "Insert variable")}
            className="border-border bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary shrink-0 rounded-lg border p-1.5"
          >
            <Braces className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="border-border bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary mt-1.5 inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs"
          >
            <Braces className="h-3.5 w-3.5" aria-hidden="true" />
            {t("tools.insertVariable", "Insert variable")}
          </button>
        )}
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          align="end"
          sideOffset={4}
          className="border-border bg-bg-secondary z-(--z-popover) max-h-72 w-72 overflow-y-auto rounded-lg border p-1 shadow-lg"
        >
          {paramList.length > 0 && (
            <>
              <PickerSectionLabel>
                {t("tools.varsAiFields", "AI fields")}
              </PickerSectionLabel>
              {paramList.map((p) => (
                <VarItem
                  key={p}
                  token={`{{${p}}}`}
                  label={p}
                  onInsert={onInsert}
                />
              ))}
            </>
          )}
          <PickerSectionLabel divider={paramList.length > 0}>
            {t("tools.varsNative", "Context variables")}
          </PickerSectionLabel>
          {vars.map((v) => (
            <VarItem
              key={v.name}
              token={`{{${v.name}}}`}
              label={v.label}
              description={v.description}
              onInsert={onInsert}
            />
          ))}
          {!contextOnly && (
            <>
              <PickerSectionLabel divider>
                {t("tools.varsProactive", "Proactive message data")}
              </PickerSectionLabel>
              <ProactiveVarInsert
                onInsert={(token) => {
                  setOpen(false);
                  onInsert(token);
                }}
              />
            </>
          )}
          {secretNames.length > 0 && (
            <>
              <PickerSectionLabel divider>
                {t("tools.varsCredential", "Credential")}
              </PickerSectionLabel>
              {secretNames.map((name) =>
                name === "secret" ? (
                  <VarItem
                    key={name}
                    token="{{secret}}"
                    label={t("tools.varsSecret", "Selected credential")}
                    description={t(
                      "tools.varsSecretDesc",
                      "Inserts the credential where auto-injection doesn't reach.",
                    )}
                    onInsert={onInsert}
                  />
                ) : (
                  <VarItem
                    key={name}
                    token={`{{${name}}}`}
                    label={name.slice("secret.".length)}
                    description={t(
                      "tools.varsSecretField",
                      "A field of the selected credential.",
                    )}
                    onInsert={onInsert}
                  />
                ),
              )}
            </>
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

// Reusable create/edit modal for an HTTP tool definition. Shared by the Components → Tools panel and
// the agent editor's Tools tab (so a tool can be created/edited without leaving the agent). On edit
// the full tool is fetched by id (the agent editor only knows the id); `onSaved` lets the caller
// refetch + auto-select. `sharedNotice` warns that the edit affects every agent using the tool.
export function ToolEditModal({
  modal,
  onSaved,
  sharedNotice,
}: {
  modal: ModalController<{ id?: string }>;
  onSaved?: (saved: { id: string; name: string }, isNew: boolean) => void;
  sharedNotice?: boolean;
}) {
  const { t } = useTranslation();
  const ackId = useId();
  const silenceClipId = useId();
  const sensitiveId = useId();
  const apptAskConfirmId = useId();
  const actedId = useId();
  const { showToast } = useToast();
  const [form, setForm] = useState(emptyForm());
  // The generic webhook integrations a tool can hand `{{conversation_ref}}` for, read on
  // open. Null until loaded; an empty list is an answer, and the picker says so.
  const [genericIntegrations, setGenericIntegrations] = useState<
    { id: string; name: string }[] | null
  >(null);
  // The CURRENT form, readable from inside a request that started before it: the operator can type
  // during the save, and a refusal about a value they have already replaced belongs in the banner
  // rather than under a box that no longer holds it.
  const formRef = useRef(form);
  formRef.current = form;
  // The pasted (or tested) sample response, and the STATUS it came back under. ONE sample
  // for the whole screen: the template and the appointment declaration read the same body. The
  // status matters because the runtime projects on 2xx alone, so a 404 sample previews RAW; null
  // (pasted by hand) reads as 2xx.
  const sample = form.sample;
  const sampleStatus = form.sampleStatus;
  // Always together: a body and the status it is judged under are one fact, and setting the text
  // while leaving the previous run's status judges this body by that one's.
  // The definition the sample on screen describes, recorded when it is put there (including a
  // restore on open). Null when there is no sample.
  const sampleShapeRef = useRef<string | null>(null);

  const setSample = (text: string, status: number | null) =>
    setForm((f) => {
      const next = { ...f, sample: text, sampleStatus: status };
      // Recorded from the form this sample is being put INTO, inside the updater so it is the state
      // React is about to commit and not a render behind it.
      sampleShapeRef.current = shapeOfArrival({
        text,
        status,
        against: next,
        previous: sampleShapeRef.current,
      });
      return next;
    });

  // THE SAME SAMPLE, RE-INDENTED, which is why it does not re-capture: Format changes whitespace and
  // never a value, so the definition this response came back from is the one it already had.
  const reformatSample = (text: string) =>
    setForm((f) => {
      const next = { ...f, sample: text };
      sampleShapeRef.current = shapeOfArrival({
        text,
        status: f.sampleStatus,
        against: null,
        previous: sampleShapeRef.current,
      });
      return next;
    });

  const [apptPicker, setApptPicker] = useState<
    "id" | "start" | "summary" | null
  >(null);
  const [actedPicker, setActedPicker] = useState(false);
  // Asked before the switch goes off on a saved tool whose name a turn review rule carries: the rule
  // stays, and this tool stops excusing it.
  const actedOffConfirm = useModalController<ConfirmPayload>();
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  // Where the caret was when the picker was opened. Read THEN and not on every keystroke: the
  // offer only has to be right for the click that follows it, and clicking the picker's button
  // moves focus off the field without moving its selection.
  const [templateCaret, setTemplateCaret] = useState(0);
  // The template field is a CodeMirror, so the caret is a position in ITS document and the
  // picker writes through a dispatch. Held as state and not a ref because the completion's
  // extensions are memoized against the sample, and the view has to exist before they matter.
  const templateViewRef = useRef<EditorView | null>(null);
  const testModal = useModalController<ToolTestTarget>();
  const [saving, setSaving] = useState(false);
  const [loadingForm, setLoadingForm] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [selectedCredential, setSelectedCredential] =
    useState<VaultEntry | null>(null);
  // What the selected credential answers to in a template: {{secret}}, or {{secret.<field>}} per
  // field of a multi-field credential. Offered by every Insert variable menu next to the URL,
  // query, headers and body, and listed under the credential picker.
  const secretNames = credentialSecretNames(
    form.credentialRef,
    selectedCredential,
  );
  // `fieldNames: null` on a multi-field entry is a value the server could not decrypt, which is not
  // the same as a pending entry with no fields yet (`[]`): every call with it fails.
  const secretFieldList =
    secretNames.map((n) => `{{${n}}}`).join(", ") ||
    (selectedCredential?.fieldNames === null
      ? t(
          "tools.credentialFieldsUnreadable",
          "unreadable: the stored value cannot be decrypted, so every call fails until it is filled again",
        )
      : t("tools.credentialNoFieldsYet", "none yet"));
  const baselineRef = useRef<string | null>(null);
  // The `updatedAt` of the row this dialog opened, so a save that sends nothing can still say
  // which definition its sample describes. Null on a create, and while the edit fetch is in flight.
  const openedRevisionRef = useRef<string | null>(null);
  // Identity of the current opening (see the open handler).
  const sessionRef = useRef<object | null>(null);
  // Targets for the variable picker (cursor insertion into the free-text template fields). Union type
  // because the highlighted field forwards its ref to either an <input> or a <textarea>.
  const urlRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const headersRawRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);

  const editId = modal.payload?.id;
  // Declared AI field names offered by the variable picker in the URL/query/headers/body.
  const aiFieldNames = form.aiFields.map((f) => f.name.trim()).filter(Boolean);
  const isWriteMethod =
    form.method === "POST" || form.method === "PUT" || form.method === "PATCH";
  // A test run has no conversation, so these are the values nobody can supply but the operator —
  // and offering the whole catalog would ask them to fill ten boxes for a tool that references one.
  const referencedContextNames = useMemo(
    // Null only when the headers are unparseable, and `openTest` refuses on that before this list
    // is ever read.
    () => contextNamesReferencedBy(payloadOf(form)),
    [form],
  );

  const sendsRef = useMemo(() => sendsConversationRef(payloadOf(form)), [form]);

  const refusal = useFieldRefusal(
    modal.isOpen
      ? [
          ...TOOL_FIELDS,
          ...(isWriteMethod ? TOOL_BODY_FIELDS : []),
          ...(form.ackEnabled ? TOOL_ACK_FIELDS : []),
        ]
      : [],
  );
  // What the inputs hold right now, in the server's vocabulary. The marks are keyed by VALUE, so
  // this has to be the same function the save sends. Null only while the headers are unparseable,
  // which is a client-side check the banner already answers.
  const current = payloadOf(form) ?? ({} as Record<string, unknown>);

  useOnModalOpen(modal, () => {
    // The component outlives the dialog, so a mark from the last session is still held here.
    refusal.clear();
    setFormError(null);
    setLoadError(false);
    setSelectedCredential(null);
    // The sample belongs to the tool being edited, so it does not survive into the next one: a
    // response pasted for tool A offering its paths while editing tool B is worse than no offer.
    setApptPicker(null);
    setTemplatePickerOpen(false);
    const payloadId = modal.payload?.id;
    // This opening, told apart from the next one: the GET below outlives the dialog it was started
    // for, so an answer that arrives after a close-and-reopen would fill the NEW session's form
    // with the old tool and let Save patch the new id with it. Same guard in CodeToolEditModal.
    const session = {};
    sessionRef.current = session;
    const mine = () => sessionRef.current === session;
    setGenericIntegrations(null);
    void (async () => {
      try {
        const { data } = await api.api.v1.integrations.instances.get();
        if (!mine() || !data) return;
        setGenericIntegrations(
          data.instances
            .filter((i) => i.catalogType === "GENERIC")
            .map((i) => ({ id: String(i.id), name: i.name })),
        );
      } catch {
        // The picker stays in its loading state; the save still names the problem if there is one.
      }
    })();
    if (payloadId) {
      // Edit: fetch the full tool by id (the agent editor only carries the id). Baseline is captured
      // once the loaded tool populates the form, so isDirty stays false until the operator edits.
      baselineRef.current = null;
      openedRevisionRef.current = null;
      setLoadingForm(true);
      void (async () => {
        try {
          const { data, error } = await api.api.v1
            .tools({ id: payloadId })
            .get();
          if (!mine()) return;
          if (error || !data) {
            setLoadError(true);
            return;
          }
          const initial = formFromTool(data.tool);
          setForm(initial);
          // NOTE: a kept sample describes the definition it is restored beside (`recallToolSample`
          // only answers for the revision that just loaded). Left null, an edit to the URL after a
          // reopen would save the old response against the new definition.
          sampleShapeRef.current = shapeOfOpening(initial);
          baselineRef.current = JSON.stringify(initial);
          openedRevisionRef.current = String(data.tool.updatedAt);
        } catch {
          if (mine()) setLoadError(true);
        } finally {
          if (mine()) setLoadingForm(false);
        }
      })();
    } else {
      // NOTE: reset here too: the session token drops the previous opening's answer, so nothing
      // else clears this flag and the create form would stay skeletonized. Every state this
      // handler sets belongs to THIS opening.
      setLoadingForm(false);
      const initial = emptyForm();
      setForm(initial);
      // Through the same rule as the other open, and it answers null: a create form has no sample.
      // Written as the call rather than as the answer, so there is one place that decides.
      sampleShapeRef.current = shapeOfOpening(initial);
      baselineRef.current = JSON.stringify(initial);
      // A create has no revision yet, and no persisted half to compare against either.
      openedRevisionRef.current = null;
    }
    // NOTE: ONE `useOnModalOpen` per dialog, with no early return above: a second one is a second
    // reset site that must repeat every clear (`tests/client/field-refusal-fence.test.ts`). The
    // test dialog belongs to this session, so closing the editor takes it along instead of leaving
    // it describing a definition no longer on screen (`docs/modals.md`, "parent close invalidates
    // nested state").
    return () => {
      sessionRef.current = null;
      testModal.close();
      actedOffConfirm.close();
    };
  });

  // NAMED rather than inline, and the reason is a fence: the toast scanner
  // (`tests/client/error-toast-reason.test.ts`) abstains on a handler it cannot name, and an
  // anonymous one then has to be waived by hand. The fixed sentence here is legitimate — the
  // headers are unparseable on the CLIENT, with no server call behind it to have worded anything.
  function openTest() {
    const payload = payloadOf(form);
    if (!payload) {
      setFormError(t("tools.invalidJson", "Headers must be valid JSON."));
      return;
    }
    // NOTE: the server refuses the same value; the field already says why.
    if (
      !maxResponseCharsAcceptable(parseMaxResponseChars(form.maxResponseChars))
    ) {
      return;
    }
    // NOTE: a test run has no conversation to hand a reference for; the server refuses the same
    // way, and saying it here spares the round trip.
    if (sendsConversationRef(payload)) {
      setFormError(
        t(
          "tools.conversationRefNoTest",
          "This tool sends the conversation reference, which only exists inside a conversation, so it cannot be tested here. Try it from a test conversation.",
        ),
      );
      return;
    }
    testModal.open({
      definition: payload as unknown as Record<string, unknown>,
      aiFields: testFieldsFrom(
        (payload as Record<string, unknown>).inputSchema,
      ),
      contextNames: referencedContextNames,
    });
  }

  function formatBodyRaw() {
    try {
      const parsed = JSON.parse(form.bodyRaw);
      setForm((f) => ({ ...f, bodyRaw: JSON.stringify(parsed, null, 2) }));
      setFormError(null);
    } catch {
      setFormError(t("tools.invalidBodyJson", "The body must be valid JSON."));
    }
  }

  async function switchActed(on: boolean) {
    if (on || !editId) {
      setForm((f) => ({ ...f, actedOn: on }));
      return;
    }
    // The opening this lookup belongs to: an answer arriving after the editor closed, or moved on to
    // another tool, must not switch that one off.
    const session = sessionRef.current;
    const data = await api.api.v1
      .tools({ id: editId })
      .references.get()
      .then((r) => r.data)
      .catch(() => null);
    if (sessionRef.current !== session) return;
    // A lookup that failed is not "no rule names it": the switch goes off only once the operator
    // says so knowing the rules were not checked.
    const agents = data ? (data.references.turnRuleAgents ?? []) : null;
    if (agents !== null && agents.length === 0) {
      setForm((f) => ({ ...f, actedOn: false }));
      return;
    }
    actedOffConfirm.open({
      title: t("tools.actedOffTitle", "Turn off for turn review?"),
      message:
        agents === null
          ? t(
              "tools.ruleRefsUnknown",
              "Could not check which turn review rules name this tool. A rule that names it stays, and this tool will no longer excuse it.",
            )
          : t(
              "tools.actedOffWarning",
              "Turn review rules of these agents name this tool: {{agents}}. The rules stay, and this tool will no longer excuse them.",
              { agents: agents.map((a) => a.name).join(", ") },
            ),
      confirmLabel:
        agents === null
          ? t("tools.actedOffAnyway", "Turn off anyway")
          : t("tools.actedOffConfirm", "Turn off"),
      onConfirm: () => setForm((f) => ({ ...f, actedOn: false })),
    });
  }

  async function save() {
    // The opening this save belongs to. A slow save can still be dismissed (Esc, outside, X — only
    // Cancel is disabled while saving), and the continuation below would then close the dialog the
    // operator reopened and write this tool's state into it (docs/modals.md).
    const session = sessionRef.current;
    // Read BEFORE the request, handed to the write below. A save can be in flight while this
    // tool is deleted or the session ends, and both clear what this tab remembers; without the
    // ticket, the response arriving afterwards would put the sample back.
    const ticket = sampleTicket();
    // Read here too, because this is a REF: in the continuation it would answer for whatever
    // opening followed a dismissed slow save, and compare this payload against that capture.
    const captured = sampleShapeRef.current;
    setFormError(null);
    const payload = payloadOf(form);
    if (payload === null) {
      setFormError(t("tools.invalidJson", "Headers must be valid JSON."));
      return;
    }
    setSaving(true);
    const fallback = t("tools.saveError", "Could not save.");
    const held = (e: unknown) =>
      refusal.capture(e, fallback, payload, payloadOf(formRef.current) ?? {});
    try {
      // A sample-only change sends nothing (see `sendsNothing`).
      const untouched = sendsNothing({
        editing: !!editId,
        opened: baselineRef.current,
        openedRevision: openedRevisionRef.current,
        payload,
      });
      const saved = untouched
        ? null
        : await (editId
            ? api.api.v1
                .tools({ id: editId })
                .patch(withoutUnchangedActedWhen(payload, baselineRef.current))
            : api.api.v1.tools.post(payload));
      if (saved && (saved.error || !saved.data)) {
        if (sessionRef.current === session) setFormError(held(saved.error));
        return;
      }
      const row = saved?.data?.tool ?? null;
      // A SAMPLE THAT NO LONGER DESCRIBES THIS DEFINITION IS NOT KEPT: captured against one URL and
      // saved after the URL changed, it would pass the revision check, because this very save is
      // what set that revision.
      const revision = revisionForSave(
        row,
        openedRevisionRef.current,
        sampleDescribes(captured, payload),
      );
      const id = row?.id ?? (editId as string);
      // NOTE: remembered in THIS tab on save (not per keystroke), so what comes back is the sample
      // the tool was last saved with (`toolSample.ts`). Handed over whole: what counts as nothing
      // is the module's rule. Called UNCONDITIONALLY, null included: null deletes the previous
      // entry, which would otherwise hold a response nobody can be served and occupy a slot.
      rememberToolSample(
        id,
        sampleToRemember({
          revision,
          text: sample,
          status: sampleStatus,
          payload,
        }),
        ticket,
      );
      // Dismissed and reopened while this was out: the row was written, and it is the CALLER's list
      // that has to hear about it, not the dialog now on screen. Nothing was written when nothing
      // was sent, so there is nothing for the list to hear either.
      if (sessionRef.current !== session) {
        if (row) onSaved?.({ id: row.id, name: row.name }, !editId);
        return;
      }
      refusal.clear();
      showToast(t("tools.saved", "Tool saved."), "success");
      modal.close();
      if (row) onSaved?.({ id: row.id, name: row.name }, !editId);
    } catch (e) {
      // Same rule as the branch above: a transport failure of a save whose dialog is gone has
      // nowhere to land, and would mark the form the operator has open now.
      if (sessionRef.current === session) setFormError(held(e));
    } finally {
      setSaving(false);
    }
  }

  // The DIALABLE base, not the stored one: a relative url_template is valid only when a
  // credential supplies a base the runtime will actually prepend, and a stray value on a kind that
  // takes none is not one.
  const credBaseUrl = dialableBaseUrl(
    selectedCredential?.kind,
    selectedCredential?.baseUrl,
  );
  // A relative path (starts with /) is valid only when a credential provides its base.
  const isRelativeTemplate =
    form.urlTemplate.trim().startsWith("/") &&
    !form.urlTemplate.trim().startsWith("//");
  const relativeWithoutBase = isRelativeTemplate && !credBaseUrl;
  const urlTemplateInvalid =
    !relativeWithoutBase && !isValidUrlTemplate(form.urlTemplate);
  const apptOn = form.apptAction !== "";
  const sampleParse = useMemo(() => {
    const raw = sample.trim();
    const none = {
      leaves: [] as SampleLeaf[],
      templates: [] as SampleLeaf[],
      lists: [] as SampleList[],
      body: undefined as unknown,
    };
    if (raw === "") return { state: "empty" as const, ...none };
    try {
      const body: unknown = JSON.parse(raw);
      // NOTE: TWO offers from one sample, because the two readers accept different things: an
      // appointment id may not be a boolean or the empty string, and a template that could not render
      // `"active": false` would show the model a blank where the API said no. Each picker offers
      // exactly what its own reader takes. The lists are the template's third offer: what a block
      // may repeat over.
      return {
        state: "ok" as const,
        leaves: sampleLeaves(body),
        templates: templateLeaves(body),
        lists: templateLists(body),
        body,
      };
    } catch {
      // NOTE: `JSON.parse` decides whether this is readable, because it is what produced the values
      // above and a second opinion could hide the offer while the line below called the text fine.
      // The POSITION comes from the editor's own grammar, because the engine's message does not
      // carry one portably: V8 appends `at position N` to some errors and not others, and JSC
      // (Safari) to none. When the two disagree the sentence simply says less.
      return {
        state: "invalid" as const,
        // NOTE: the SAMPLE, not the trimmed copy above: the operator reads this position in their
        // own document, and the trimmed one would point at line 1 for a break on line 3.
        problem: firstJsonProblem(sample),
        ...none,
      };
    }
  }, [sample]);
  // The formatted sample, or null with the NAME of why there is nothing to write. The button
  // is gated on this and not on `sampleParse`, so "enabled" always means a different text is ready
  // (the two readers can disagree, e.g. on a byte-order mark). The reason is carried so the row
  // beside the button says why it is disabled.
  const sampleFormat = useMemo((): {
    text: string | null;
    why: "verbatim" | "unreadable" | "too-large" | "already" | null;
  } => {
    // NOTE: a body the model reads VERBATIM is kept verbatim: `templatePreviewFor` shows a non-2xx
    // sample raw, so reformatting it would preview a document the API never sent. The status
    // question is asked of the runtime's own function.
    if (sampleStatus !== null && readsBodyVerbatim(sampleStatus)) {
      return { text: null, why: "verbatim" };
    }
    const tidy = reindentJson(sample);
    if (!tidy.ok) return { text: null, why: tidy.why };
    if (tidy.text === sample) return { text: null, why: "already" };
    return { text: tidy.text, why: null };
  }, [sample, sampleStatus]);
  // What the template picker offers for the caret it was opened at: outside every block, the
  // absolute fields and the lists; inside one, the fields of that list's items, relative. The
  // block is read leniently (`enclosingBlock`), because at the moment the operator most wants the
  // item fields, just after typing or inserting `{{#each xs}}`, the block is not closed yet.
  const templateOffer = useMemo(() => {
    const block = enclosingBlock(form.outputTemplate, templateCaret);
    if (block === null) {
      return {
        block: null,
        leaves: sampleParse.templates,
        lists: sampleParse.lists,
      };
    }
    const items = templateListAt(sampleParse.body, block);
    return {
      block,
      leaves: items === null ? [] : templateItemLeaves(items),
      lists: [] as SampleList[],
    };
  }, [form.outputTemplate, templateCaret, sampleParse]);
  // The grammar the template field is edited with: the token highlighting and the completion over
  // the sample's own paths. Memoized because `CodeMirrorField` reconfigures on this value's
  // IDENTITY, so a fresh array per render would reconfigure per keystroke; keyed on the sample
  // because that is what the offer is computed from, and on the language because the list's
  // "N items" is a translated string.
  const templateGrammar = useMemo(
    () =>
      templateExtensions(
        {
          body: sampleParse.body,
          leaves: sampleParse.templates,
          lists: sampleParse.lists,
        },
        t,
      ),
    // NOTE: `t` alone covers the language. `useTranslation` hands back a new one when the language
    // changes, so naming `i18n.language` beside it is a second spelling of the same trigger.
    [sampleParse, t],
  );
  // What the model would be handed, rendered against the pasted sample. The point of the whole
  // section: a template is a promise about the model's input, and this is the only place the
  // operator can read that input before a customer does.
  const templatePreview = useMemo(
    () =>
      templatePreviewFor({
        template: form.outputTemplate,
        sample,
        status: sampleStatus,
        maxResponseChars: parseMaxResponseChars(form.maxResponseChars),
      }),
    [form.outputTemplate, sample, sampleStatus, form.maxResponseChars],
  );
  const badTemplateTokens = unusableTemplateTokens(form.outputTemplate);
  // A `{{` or `}}` that is not part of a token: `{{a}` is not an unusable token, it is not a token,
  // so the scan above sees nothing and the runtime would put the typo in front of the model
  // verbatim. Same gate, because it is the same defect.
  const strayTemplateDelimiter = unmatchedTemplateDelimiter(
    form.outputTemplate,
  );
  // The gate is the READER's, not the sum of the two checks above: those phrase two problems
  // well, but the reader (the same function the service refines with) also refuses a template past
  // MAX_TEMPLATE_CHARS or holding a NUL or lone surrogate, which the checks above would let through.
  const templateDeclProblem = useMemo(
    () => templateSaveProblem(form.outputTemplate),
    [form.outputTemplate],
  );
  const templateTooLong =
    form.outputTemplate.trim().length > MAX_TEMPLATE_CHARS;
  // The server stores no appointment declaration it would not follow: a book without a usable
  // id and start path is REFUSED, and an unusable provider or summary path is silently dropped,
  // with only a generic error in the modal. So the same reader answers here, per field, before
  // there is anything to save: a value the runtime will not honour is not a value to save.
  const apptIdPathInvalid = apptOn && !isUsablePath(form.apptIdPath.trim());
  const apptStartPathInvalid =
    form.apptAction === "book" && !isUsablePath(form.apptStartPath.trim());
  const apptSummaryPathInvalid =
    form.apptAction === "book" &&
    form.apptSummaryPath.trim() !== "" &&
    !isUsablePath(form.apptSummaryPath.trim());
  const apptProviderInvalid =
    apptOn &&
    form.apptProvider.trim() !== "" &&
    readProviderSlug(form.apptProvider) === null;
  const apptOffsetsInvalid =
    form.apptAction === "book" && readOffsetsField(form.apptOffsets) === null;
  // The same answer the server gives (`actedWhenProblem`): on, the switch needs a path unless the
  // tool declares an appointment, and a path has the appointment paths' grammar.
  const actedPathTyped = form.actedPath.trim();
  const actedPathMissing = form.actedOn && !apptOn && actedPathTyped === "";
  const actedPathInvalid =
    form.actedOn && actedPathTyped !== "" && !isUsablePath(actedPathTyped);
  // The ack tone example is required when the holding message is enabled: the runtime gate keys off a
  // non-empty ackMessage, so saving it blank would silently turn the feature off.
  const ackInvalid = form.ackEnabled && !form.ackMessage.trim();
  const maxResponseCharsInvalid = !maxResponseCharsAcceptable(
    parseMaxResponseChars(form.maxResponseChars),
  );
  const valid =
    !loadingForm &&
    !loadError &&
    form.label.trim() &&
    form.urlTemplate.trim() &&
    !relativeWithoutBase &&
    !urlTemplateInvalid &&
    !apptIdPathInvalid &&
    !apptStartPathInvalid &&
    !apptSummaryPathInvalid &&
    !apptProviderInvalid &&
    !apptOffsetsInvalid &&
    !actedPathMissing &&
    !actedPathInvalid &&
    templateDeclProblem === null &&
    !ackInvalid &&
    !maxResponseCharsInvalid;
  // Baseline is captured on open (create defaults / loaded tool); null while never opened or
  // while the edit fetch is in flight.
  const isDirty =
    baselineRef.current !== null &&
    JSON.stringify(form) !== baselineRef.current;

  return (
    <>
      <Modal
        modal={modal}
        size="lg"
        unsavedChanges={isDirty}
        title={
          editId
            ? t("tools.editTitle", "Edit tool")
            : t("tools.addTitle", "New HTTP tool")
        }
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-error text-xs">{formError}</span>
            <div className="flex gap-2">
              <ModalCancelButton disabled={saving} />
              <Button
                onClick={save}
                loading={saving}
                disabled={!valid}
                holdOnRange
              >
                {t("common.save", "Save")}
              </Button>
            </div>
          </div>
        }
      >
        {loadingForm ? (
          <div className="flex flex-col gap-3" role="status">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : loadError ? (
          <p className="text-error text-sm">
            {t("tools.loadError", "Could not load this tool.")}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {sharedNotice && editId && (
              <div className="border-warning bg-warning-soft text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                <AlertTriangle
                  className="text-warning mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {t(
                    "tools.sharedNotice",
                    "This is a shared tool definition. Changes affect every agent that uses it.",
                  )}
                </span>
              </div>
            )}
            <FormField
              label={t("tools.name", "Display name")}
              required
              description={t(
                "tools.nameHint",
                "How the tool is shown in the console. Spaces and accents are allowed; the identifier the AI calls is derived from it automatically.",
              )}
              error={
                refusal.at("label", current.label) ??
                refusal.at("name", current.name)
              }
            >
              <Input
                value={form.label}
                onChange={(e) =>
                  setForm((f) => ({ ...f, label: e.target.value }))
                }
                placeholder={t("tools.namePlaceholder", "Look up order")}
              />
              {form.label.trim() && (
                <p className="text-text-muted mt-1 flex flex-wrap items-center gap-1 text-xs">
                  <span>{t("tools.identifierPreview", "Identifier:")}</span>
                  <code className="bg-bg-tertiary rounded px-1 py-0.5 font-mono">
                    {normalizeToolName(form.label)}
                  </code>
                </p>
              )}
            </FormField>

            <FormField
              label={t("tools.description", "Description")}
              error={refusal.at("description", current.description)}
            >
              <Textarea
                value={form.description}
                onChange={(e) =>
                  setForm({ ...form, description: e.target.value })
                }
                rows={2}
                placeholder={t(
                  "tools.descriptionHint",
                  "When the agent should use this and what it does, e.g. 'Look up an order's status by its number.'",
                )}
              />
            </FormField>

            <FormField
              error={refusal.at("inputSchema", current.inputSchema)}
              label={t("tools.aiFields", "AI fields")}
              group
              description={t(
                "tools.aiFieldsHint",
                "Describe each AI input and insert {{name}} where it goes; put constants and {{context}} directly in the field.",
              )}
            >
              <AiFieldsPanel
                value={form.aiFields}
                onChange={(aiFields) => setForm({ ...form, aiFields })}
              />
            </FormField>

            <div className="grid gap-4 sm:grid-cols-[120px_1fr]">
              <FormField
                label={t("tools.method", "Method")}
                error={refusal.at("method", current.method)}
              >
                <Select
                  value={form.method}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      method: e.target.value as (typeof METHODS)[number],
                    })
                  }
                >
                  {METHODS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField
                label={t("tools.url", "URL template")}
                // NOTE: the children are a highlighted field PLUS a variable picker, so `group`:
                // there is no single control for the label to name.
                group
                required
                description={
                  relativeWithoutBase
                    ? t(
                        "tools.relativeRequiresBase",
                        "A relative URL requires a credential with a base URL.",
                      )
                    : credBaseUrl
                      ? t(
                          "tools.relativeHint",
                          "Paths starting with / are resolved against the credential's base. Its host is automatically allowed.",
                        )
                      : undefined
                }
                error={
                  urlTemplateInvalid && form.urlTemplate.trim()
                    ? t(
                        "tools.invalidUrlTemplate",
                        "Must start with / or be a full http(s) URL.",
                      )
                    : refusal.at("urlTemplate", current.urlTemplate)
                }
              >
                {credBaseUrl && (
                  <Tooltip content={credBaseUrl} side="top">
                    <p className="text-text-muted mb-1 truncate font-mono text-xs">
                      {credBaseUrl}
                    </p>
                  </Tooltip>
                )}
                <div className="flex items-center gap-1.5">
                  <HighlightedTemplateField
                    ref={urlRef}
                    value={form.urlTemplate}
                    onChange={(v) => setForm({ ...form, urlTemplate: v })}
                    isKnownToken={(n) =>
                      isKnownToolToken(n, aiFieldNames, secretNames)
                    }
                    patternSource={TOOL_TOKEN_SOURCE}
                    invalid={relativeWithoutBase}
                    placeholder={
                      credBaseUrl
                        ? "/v1/resource/{{id}}"
                        : "https://api.example.com/orders/{{orderId}}"
                    }
                    className="flex-1"
                    aria-label={t("tools.url", "URL template")}
                  />
                  <VariablePicker
                    compact
                    params={aiFieldNames}
                    secretNames={secretNames}
                    onInsert={(tok) =>
                      insertToken(urlRef.current, form.urlTemplate, tok, (v) =>
                        setForm({ ...form, urlTemplate: v }),
                      )
                    }
                  />
                </div>
              </FormField>
            </div>

            {/* The allowlist the runtime enforces. It is also the per-tool half of reaching an
                internal service: SSRF_INTERNAL_TARGETS opens a host only for a tool that names it
                here. */}
            <FormField
              label={t("tools.allowedHosts", "Allowed hosts")}
              description={t(
                "tools.allowedHostsHint",
                "Comma-separated, e.g. api.example.com. Empty allows any public host. A tool reaches an internal service declared by the instance only when that host is listed here.",
              )}
              error={refusal.at("allowedHosts", current.allowedHosts)}
            >
              <Input
                value={form.allowedHosts}
                onChange={(e) =>
                  setForm({ ...form, allowedHosts: e.target.value })
                }
                placeholder="api.example.com"
              />
            </FormField>

            <FormField
              error={refusal.at("credentialRef", current.credentialRef)}
              label={t("tools.credential", "Credential")}
              group
              description={
                selectedCredential?.kind === "header" &&
                selectedCredential.paramName
                  ? t(
                      "tools.credentialHintHeader",
                      "Will be injected automatically into the {{name}} header.",
                      { name: selectedCredential.paramName },
                    )
                  : selectedCredential?.kind === "query" &&
                      selectedCredential.paramName
                    ? t(
                        "tools.credentialHintQuery",
                        "Will be injected automatically as the {{name}} query parameter.",
                        { name: selectedCredential.paramName },
                      )
                    : secretTypeHasOperatorFields(selectedCredential?.kind)
                      ? t(
                          "tools.credentialHintFields",
                          "Sent only where a template names a field. Fields: {{fields}}. Insert one from Insert variable next to the headers, URL, query or body.",
                          { fields: secretFieldList },
                        )
                      : t(
                          "tools.credentialHint",
                          "Injected into every request's auth, per the credential's type.",
                        )
              }
            >
              <CredentialPicker
                value={form.credentialRef}
                onChange={(v) => setForm({ ...form, credentialRef: v })}
                onEntryChange={setSelectedCredential}
                ariaLabel={t("tools.credential", "Credential")}
              />
            </FormField>

            {(sendsRef || form.conversationRefIntegrationId) && (
              <FormField
                label={t(
                  "tools.conversationRefIntegration",
                  "Webhook for the conversation reference",
                )}
                description={t(
                  "tools.conversationRefIntegrationHint",
                  "The generic webhook integration your system sends events to with the reference this tool hands it. Required while the tool sends the conversation reference.",
                )}
                error={refusal.at(
                  "conversationRefIntegrationId",
                  current.conversationRefIntegrationId,
                )}
              >
                <Select
                  value={form.conversationRefIntegrationId}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      conversationRefIntegrationId: e.target.value,
                    })
                  }
                >
                  <option value="">
                    {genericIntegrations === null
                      ? t("common.loading", "Loading…")
                      : genericIntegrations.length === 0
                        ? t(
                            "tools.conversationRefIntegrationNone",
                            "No generic webhook integration yet: create one under Integrations",
                          )
                        : t(
                            "tools.conversationRefIntegrationPick",
                            "Choose an integration",
                          )}
                  </option>
                  {(genericIntegrations ?? []).map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                    </option>
                  ))}
                  {form.conversationRefIntegrationId &&
                    genericIntegrations !== null &&
                    !genericIntegrations.some(
                      (i) => i.id === form.conversationRefIntegrationId,
                    ) && (
                      <option value={form.conversationRefIntegrationId}>
                        {t(
                          "tools.conversationRefIntegrationGone",
                          "Integration no longer available",
                        )}
                      </option>
                    )}
                </Select>
              </FormField>
            )}

            <FormField
              error={refusal.at("query", current.query)}
              label={t("tools.query", "Query string")}
              group
              description={t(
                "tools.queryHint",
                "Key/value params added to the URL (any method). Use Insert variable for an AI field, {{context}} or {{secret}}.",
              )}
            >
              <KvEditor
                rows={form.queryRows}
                onChange={(queryRows) => setForm({ ...form, queryRows })}
                params={aiFieldNames}
                aiFields={form.aiFields}
                secretNames={secretNames}
                keyPlaceholder={t("tools.queryKey", "Param")}
                addLabel={t("tools.addQueryParam", "Add param")}
              />
            </FormField>

            <FormField
              error={refusal.at("headers", current.headers)}
              label={t("tools.headers", "Headers")}
              group
              description={
                <button
                  type="button"
                  className="text-accent text-xs font-normal hover:underline"
                  onClick={() =>
                    setForm({
                      ...form,
                      headersMode: form.headersMode === "raw" ? "kv" : "raw",
                    })
                  }
                >
                  {form.headersMode === "raw"
                    ? t("tools.editAsFields", "Edit as fields")
                    : t("tools.editAsJson", "Edit as JSON")}
                </button>
              }
            >
              {form.headersMode === "raw" ? (
                <>
                  <HighlightedTemplateField
                    ref={headersRawRef}
                    value={form.headersRaw}
                    onChange={(v) => setForm({ ...form, headersRaw: v })}
                    isKnownToken={(n) =>
                      isKnownToolToken(n, aiFieldNames, secretNames)
                    }
                    patternSource={TOOL_TOKEN_SOURCE}
                    multiline
                    rows={4}
                    textClassName="font-mono text-xs"
                    placeholder={'{ "Content-Type": "application/json" }'}
                    aria-label={t("tools.headers", "Headers")}
                  />
                  <VariablePicker
                    params={aiFieldNames}
                    secretNames={secretNames}
                    onInsert={(tok) =>
                      insertToken(
                        headersRawRef.current,
                        form.headersRaw,
                        tok,
                        (v) => setForm({ ...form, headersRaw: v }),
                      )
                    }
                  />
                </>
              ) : (
                <KvEditor
                  rows={form.headerRows}
                  onChange={(headerRows) => setForm({ ...form, headerRows })}
                  params={aiFieldNames}
                  aiFields={form.aiFields}
                  secretNames={secretNames}
                  keyPlaceholder={t("tools.headerKey", "Header")}
                  addLabel={t("tools.addHeader", "Add header")}
                />
              )}
            </FormField>

            {isWriteMethod && (
              <FormField
                error={refusal.at("body", current.body)}
                label={t("tools.body", "Request body")}
                group
                description={
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      className="text-accent text-xs font-normal hover:underline"
                      onClick={() =>
                        setForm({
                          ...form,
                          bodyMode: form.bodyMode === "raw" ? "kv" : "raw",
                        })
                      }
                    >
                      {form.bodyMode === "raw"
                        ? t("tools.editAsFields", "Edit as fields")
                        : t("tools.editAsJson", "Edit as JSON")}
                    </button>
                    {form.bodyMode === "raw" && (
                      <button
                        type="button"
                        className="text-accent text-xs font-normal hover:underline"
                        onClick={formatBodyRaw}
                      >
                        {t("tools.formatJson", "Format")}
                      </button>
                    )}
                  </div>
                }
              >
                {form.bodyMode === "raw" ? (
                  <>
                    <HighlightedTemplateField
                      ref={bodyRef}
                      value={form.bodyRaw}
                      onChange={(v) => setForm({ ...form, bodyRaw: v })}
                      isKnownToken={(n) =>
                        isKnownToolToken(n, aiFieldNames, secretNames)
                      }
                      patternSource={TOOL_TOKEN_SOURCE}
                      multiline
                      rows={6}
                      textClassName="font-mono text-xs"
                      placeholder={'{ "id": "{{conversation_id}}" }'}
                      aria-label={t("tools.body", "Request body")}
                    />
                    <VariablePicker
                      params={aiFieldNames}
                      secretNames={secretNames}
                      onInsert={(tok) =>
                        insertToken(bodyRef.current, form.bodyRaw, tok, (v) =>
                          setForm({ ...form, bodyRaw: v }),
                        )
                      }
                    />
                  </>
                ) : (
                  <KvEditor
                    rows={form.bodyRows}
                    onChange={(bodyRows) => setForm({ ...form, bodyRows })}
                    params={aiFieldNames}
                    aiFields={form.aiFields}
                    secretNames={secretNames}
                    keyPlaceholder={t("tools.bodyKey", "Field")}
                    addLabel={t("tools.addBodyField", "Add field")}
                  />
                )}
              </FormField>
            )}

            <FormField
              label={t(
                "tools.expectedStatuses",
                "Statuses that mean 'no result'",
              )}
              help={t(
                "tools.expectedStatusesHelp",
                'These codes identify ordinary responses that arrive with an error status, such as 404 for "not found."\n\nAdding them stops those responses from counting as failures or raising alerts. The AI receives the same response either way.\n\nIf the field is empty, every status outside 200 to 299 counts as a failure.',
              )}
              // INLINE, because a format example is what no state can reveal (docs/ui.md), and here
              // the cost of not saying it is silence: `parseExpectedStatuses` splits on comma, space
              // or semicolon and drops whatever is not a positive integer, so `404/410` yields an
              // EMPTY list, no refusal, and a tool that goes on treating both as failures. The
              // placeholder shows one code and says nothing about how to write two.
              description={t(
                "tools.expectedStatusesHint",
                "Comma-separated, e.g. 404, 410.",
              )}
              error={refusal.at("expectedStatuses", current.expectedStatuses)}
            >
              <Input
                value={form.expectedStatuses}
                onChange={(e) =>
                  setForm({ ...form, expectedStatuses: e.target.value })
                }
                placeholder="404"
              />
            </FormField>

            <div className="border-border flex flex-col gap-3 rounded-md border p-3">
              <p className="text-text-primary text-xs font-semibold tracking-wider uppercase">
                {t("tools.responseSection", "The response")}
              </p>
              <FormField
                label={t("tools.sample", "Sample response (optional)")}
                description={t(
                  "tools.sampleHint",
                  "One response from this API, so you can pick fields instead of typing their paths. It is never saved: it stays open for as long as this tab is, and is gone after a reload.",
                )}
                group
                // NOTE: THE FIELD'S OWN ERROR, not a line beside the buttons. Through
                // `FormField` it reaches the accessibility tree the way every other field's does:
                // the `role="group"` wrapper carries `aria-describedby` to this message and
                // `aria-invalid`, so entering the editor announces the line and column instead of
                // announcing only that something is wrong.
                error={
                  sampleParse.state === "invalid"
                    ? sampleParse.problem
                      ? t(
                          "tools.sampleInvalidAt",
                          "Not valid JSON at line {{line}}, column {{column}}, so there is nothing to pick from. The fields below still work if you type the paths.",
                          {
                            line: sampleParse.problem.line,
                            column: sampleParse.problem.column,
                          },
                        )
                      : t(
                          "tools.sampleInvalid",
                          "That is not valid JSON, so there is nothing to pick from. The fields below still work if you type the paths.",
                        )
                    : undefined
                }
              >
                <CodeMirrorField
                  value={sample}
                  onChange={(next) => {
                    // NOTE: typed or pasted by hand, so there is no status behind it.
                    setSample(next, null);
                  }}
                  extensions={SAMPLE_LANGUAGE}
                  invalid={sampleParse.state === "invalid"}
                  minHeight="6rem"
                  // NOTE: capped so a response with a thousand records scrolls inside the field
                  // instead of pushing the template and appointment controls off the screen.
                  maxHeight="24rem"
                  placeholder='{"data": {"id": "ap_1", "start": "2026-09-02T14:00:00-03:00"}}'
                  aria-label={t("tools.sample", "Sample response (optional)")}
                />
              </FormField>
              {/* One row for both buttons and one sentence: they are the same decision (fill the
                  sample, tidy the sample), and the modal is already tall. */}
              <div className="-mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
                <Button
                  variant="secondary"
                  size="sm"
                  // Same gate Save carries, and for a sharper reason: the server refuses a
                  // declared template it would not honour, so leaving this enabled spends a REAL
                  // request against the provider to come back with a 400 the box above already
                  // knows about.
                  disabled={
                    !form.urlTemplate.trim() ||
                    urlTemplateInvalid ||
                    // NOTE: Deliberately separate from `urlTemplateInvalid`, which is false for a
                    // relative template on purpose. `buildHttpTool` refuses that shape before a
                    // request goes out, so without this the button spends a real round trip to be
                    // told what the form already knows, as Save does.
                    relativeWithoutBase ||
                    templateDeclProblem !== null
                  }
                  onClick={openTest}
                >
                  {t("tools.testOpen", "Send a test request")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  // NOTE: formatting requires reading, so on a paste that does not read it could
                  // only drop text the operator cannot get back from us. The line beside this
                  // button is the refusal, and it says where.
                  disabled={sampleFormat.text === null}
                  onClick={() => {
                    const tidy = sampleFormat.text;
                    if (tidy === null) return;
                    // NOTE: neither the status nor the captured definition is touched here,
                    // unlike on a keystroke: re-indenting changes the whitespace and never a value,
                    // so the last run's status still describes this body and so does the definition
                    // it came back from.
                    reformatSample(tidy);
                  }}
                >
                  {t("tools.sampleFormat", "Format")}
                </Button>
                {/* ONE sentence, and it belongs to whatever the operator cannot see for themselves.
                    The two reasons Format is off on a sample that READS fine come first — a
                    disabled button beside a sentence about something else is the silent refusal
                    this field exists to remove. The parse error is not here: it is the field's own
                    error, under the editor, where the group announces it. */}
                {sampleFormat.why === "verbatim" && sampleStatus !== null ? (
                  <span className="text-text-secondary text-xs">
                    {t(
                      "tools.sampleVerbatimStatus",
                      "Kept exactly as the API sent it: with status {{status}} the agent reads this body as it arrived, so the preview below has to show the same thing.",
                      { status: sampleStatus },
                    )}
                  </span>
                ) : sampleFormat.why === "too-large" ? (
                  <span className="text-text-secondary text-xs">
                    {t(
                      "tools.sampleTooNestedToFormat",
                      "Too deeply nested to format: laying this out would produce something no one could read, so it is left as it arrived. Everything else on this screen still works.",
                    )}
                  </span>
                ) : (
                  <span className="text-text-secondary text-xs">
                    {t(
                      "tools.testOpenHint",
                      "Runs this tool once against the real API and fills the sample above with the answer.",
                    )}
                  </span>
                )}
              </div>
              <FormField
                label={t("tools.outputTemplate", "What the agent receives")}
                help={t(
                  "tools.outputTemplateHelp",
                  "By default the agent gets the whole response, cut off at the response limit below (4000 characters unless you change it), so a long answer loses its end, and an agent that cannot see a field tends to make one up.\n\nWrite the few lines you actually want instead. {{campo}} is replaced with that field from the response; a field the API does not return shows as (not returned) rather than a blank. Leave it empty to keep the whole response.\n\nFor a list of results, wrap one line in {{#each results}} … {{/each}}: it repeats per item, the fields inside are the item's own, and {{.}} is the item itself when the list holds plain values. At most 50 items are shown; the rest is counted.",
                )}
                description={t(
                  "tools.outputTemplateHint",
                  "Markdown, with {{path.to.field}} for each value and {{#each list}}…{{/each}} around what repeats per item. A number picks a list position: data.items.0.name",
                )}
                group
                // NOTE: same shape as the sample above: a CodeMirror has no single labelable
                // control for a `<label for>` to point at, so the wrapper carries the group role and
                // this message reaches the editor through `aria-describedby`.
                error={
                  refusal.at("outputSchema", current.outputSchema) ??
                  (badTemplateTokens.length > 0
                    ? t(
                        "tools.outputTemplateBadTokens",
                        "These are not paths into the response: {{tokens}}. A path is dot-separated keys, with a number for a list position: data.items.0.name",
                        {
                          tokens: badTemplateTokens
                            .map((tok) => `{{${tok}}}`)
                            .join(", "),
                        },
                      )
                    : strayTemplateDelimiter !== null
                      ? t(
                          "tools.outputTemplateStrayBrace",
                          'There is an unmatched brace near "{{stray}}". A field takes two braces on each side, and a stray one would reach the agent as literal text.',
                          { stray: strayTemplateDelimiter },
                        )
                      : templateTooLong
                        ? t(
                            "tools.outputTemplateTooLong",
                            "This is {{length}} characters and the limit is {{max}}. It is sent to the agent on every call of this tool.",
                            {
                              length: form.outputTemplate.trim().length,
                              max: MAX_TEMPLATE_CHARS,
                            },
                          )
                        : // Whatever else the reader refused — an unstorable character, say. Its
                          // own sentence names the offending code point, which is the part that
                          // makes it fixable.
                          (templateDeclProblem ?? undefined))
                }
              >
                <CodeMirrorField
                  value={form.outputTemplate}
                  onChange={(next) =>
                    setForm((f) => ({ ...f, outputTemplate: next }))
                  }
                  extensions={templateGrammar}
                  onView={(v) => {
                    templateViewRef.current = v;
                  }}
                  invalid={templateDeclProblem !== null}
                  minHeight="6rem"
                  // Same ceiling as the sample: a template is a handful of lines, and a long one
                  // must not push the appointment controls under it off the screen.
                  maxHeight="24rem"
                  placeholder={
                    "**{{razao_social}}** — {{municipio}}\nSituação: {{descricao_situacao_cadastral}}"
                  }
                  aria-label={t(
                    "tools.outputTemplate",
                    "What the agent receives",
                  )}
                />
              </FormField>
              <PathPicker
                leaves={templateOffer.leaves}
                lists={templateOffer.lists}
                heading={
                  templateOffer.block === null
                    ? null
                    : t(
                        "tools.outputTemplatePickInside",
                        "Fields of each item in {{path}}",
                        { path: templateOffer.block },
                      )
                }
                emptyLabel={
                  // NOTE: only while the sample offers SOMETHING: with no sample there is nothing
                  // to move the caret towards, and the control stays hidden.
                  sampleParse.templates.length + sampleParse.lists.length > 0
                    ? t(
                        "tools.outputTemplatePickNone",
                        "Nothing to pick here: {{path}} is not a list in the sample, or its items have no fields. Move the cursor and open this again.",
                        { path: templateOffer.block ?? "" },
                      )
                    : undefined
                }
                open={templatePickerOpen}
                restoresFocus
                onToggle={() => {
                  if (!templatePickerOpen) {
                    // The caret in the EDITOR's document. Read when the offer opens, because
                    // opening it moves focus off the field without moving its selection.
                    setTemplateCaret(
                      templateViewRef.current?.state.selection.main.head ??
                        form.outputTemplate.length,
                    );
                  }
                  setTemplatePickerOpen(!templatePickerOpen);
                }}
                onPick={(path) => {
                  // INSERTS at the cursor rather than replacing the field: this box holds a whole
                  // block of text, unlike the single-path fields below it. Through the view rather
                  // than through the controlled prop, so the caret lands where the edit put it
                  // instead of wherever the re-render leaves it.
                  insertIntoView(templateViewRef.current, (_doc, start) => ({
                    insert: `{{${path}}}`,
                    caret: start + `{{${path}}}`.length,
                  }));
                  setTemplatePickerOpen(false);
                }}
                onPickList={(path) => {
                  insertIntoView(
                    templateViewRef.current,
                    (current, start, end) =>
                      eachBlockEdit(current, start, end, path),
                  );
                  setTemplatePickerOpen(false);
                }}
                openLabel={t("tools.outputTemplatePick", "Insert a field")}
                closeLabel={t("tools.appointmentPickClose", "Close")}
                listsLabel={t(
                  "tools.outputTemplatePickLists",
                  "Lists: insert a block that repeats per item",
                )}
                listLength={(n) =>
                  t("tools.outputTemplateListLength", "{{count}} items", {
                    count: n,
                  })
                }
              />
              {templatePreview && (
                <FormField
                  group
                  label={t("tools.outputTemplatePreview", "Preview")}
                  description={t(
                    "tools.outputTemplatePreviewHint",
                    "Exactly what the agent would receive for the sample above.",
                  )}
                >
                  <pre className="border-border bg-bg-tertiary text-text-primary max-h-40 overflow-auto rounded-md border p-2 text-xs break-words whitespace-pre-wrap">
                    {templatePreview.text}
                  </pre>
                </FormField>
              )}
              {form.outputSchemaProblem && (
                <p className="text-warning -mt-2 text-xs">
                  {t(
                    "tools.outputTemplateDropped",
                    "This tool had a response template stored that could not be read, so it was not applied and is not shown: {{problem}}. Saving replaces it with whatever is in the box above.",
                    { problem: form.outputSchemaProblem },
                  )}
                </p>
              )}
              {templatePreview?.skipped === "not-2xx" && (
                <p className="text-warning -mt-2 text-xs">
                  {t(
                    "tools.outputTemplateNotApplied",
                    "This sample came back as HTTP {{status}}, and the template only applies to a successful response. Outside 2xx the agent reads the body as it came, so it can read the error.",
                    { status: sampleStatus },
                  )}
                </p>
              )}
              {templatePreview?.skipped === "not-json" && (
                <p className="text-warning -mt-2 text-xs">
                  {t(
                    "tools.outputTemplateNotJson",
                    "This sample is not JSON, so there is nothing for the fields to point at and the agent reads the body as it came. The call still succeeded — only the template does not apply to it.",
                  )}
                </p>
              )}
              {templatePreview && templatePreview.missing.length > 0 && (
                <p className="text-warning -mt-2 text-xs">
                  {t(
                    "tools.outputTemplateMissing",
                    "Not in the sample response: {{paths}}. The agent would see (not returned) there.",
                    { paths: templatePreview.missing.join(", ") },
                  )}
                </p>
              )}
              <FormField
                label={t(
                  "tools.maxResponseChars",
                  "Response limit (characters)",
                )}
                description={t(
                  "tools.maxResponseCharsHint",
                  "How much of the response the agent reads; the rest is cut off. Empty uses {{default}}. From {{min}} to {{max}}.",
                  {
                    default: MODEL_RESPONSE_CHAR_LIMIT,
                    min: MODEL_RESPONSE_CHAR_MIN,
                    max: MODEL_RESPONSE_CHAR_MAX,
                  },
                )}
                error={
                  maxResponseCharsInvalid
                    ? t(
                        "tools.maxResponseCharsInvalid",
                        "Use a whole number from {{min}} to {{max}}, or leave it empty.",
                        {
                          min: MODEL_RESPONSE_CHAR_MIN,
                          max: MODEL_RESPONSE_CHAR_MAX,
                        },
                      )
                    : refusal.at("maxResponseChars", current.maxResponseChars)
                }
              >
                <NumberInput
                  range={MODEL_RESPONSE_CHAR_RANGE}
                  step={500}
                  optional
                  inputMode="numeric"
                  value={form.maxResponseChars}
                  onChange={(e) =>
                    setForm({ ...form, maxResponseChars: e.target.value })
                  }
                  placeholder={String(MODEL_RESPONSE_CHAR_LIMIT)}
                />
              </FormField>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor={silenceClipId}
                    data-clickable="true"
                    className="text-text-primary text-sm"
                  >
                    {t(
                      "tools.silenceTruncationAlert",
                      "Don't alert when the response is cut",
                    )}
                  </label>
                  <HelpPopover
                    content={t(
                      "tools.silenceTruncationAlertHelp",
                      "Turn this on when the cut is expected, like a search that always returns only the first results.\n\nThe cut is still recorded in the logs, as information, and no longer reaches the alert channels.\n\nThe tool's other failures still alert.",
                    )}
                    label={t(
                      "tools.silenceTruncationAlert",
                      "Don't alert when the response is cut",
                    )}
                  />
                </div>
                <Switch
                  id={silenceClipId}
                  checked={form.silenceTruncationAlert}
                  onCheckedChange={(v) =>
                    setForm({ ...form, silenceTruncationAlert: v })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor={sensitiveId}
                    data-clickable="true"
                    className="text-text-primary text-sm"
                  >
                    {t(
                      "tools.sensitive",
                      "Sensitive data: don't record arguments or result",
                    )}
                  </label>
                  <HelpPopover
                    content={t(
                      "tools.sensitiveHelp",
                      "Turn this on when the tool sends or receives personal data that must not be stored, like a customer's full name and date of birth.\n\nThe logs keep the call (name, status, duration and size) without its arguments or result, even with tool values logging on. In Langfuse, the call and the replies that read its result are sent redacted, even with content sending on.\n\nThe agent still receives the result as usual.",
                    )}
                    label={t(
                      "tools.sensitive",
                      "Sensitive data: don't record arguments or result",
                    )}
                  />
                </div>
                <Switch
                  id={sensitiveId}
                  checked={form.sensitive}
                  onCheckedChange={(v) => setForm({ ...form, sensitive: v })}
                />
              </div>
            </div>

            <div className="border-border flex flex-col gap-3 rounded-md border p-3">
              <FormField
                label={t(
                  "tools.appointment",
                  "This tool books or cancels an appointment",
                )}
                help={t(
                  "tools.appointmentHelp",
                  "This option identifies when the tool creates or cancels an appointment.\n\nThe platform pauses follow-up messages while the appointment is active and sends the configured reminders.\n\nPoint it at where the id and the start time sit in the tool's response.",
                )}
              >
                <Select
                  value={form.apptAction}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      apptAction: e.target.value as "" | "book" | "cancel",
                    })
                  }
                >
                  <option value="">
                    {t(
                      "tools.appointmentNone",
                      "Neither — it is not about appointments",
                    )}
                  </option>
                  <option value="book">
                    {t("tools.appointmentBook", "It books one")}
                  </option>
                  <option value="cancel">
                    {t("tools.appointmentCancel", "It cancels one")}
                  </option>
                </Select>
              </FormField>
              {form.apptAction !== "" && (
                <>
                  {sampleParse.state === "ok" &&
                    sampleParse.leaves.length === 0 && (
                      <p className="text-text-secondary text-xs">
                        {t(
                          "tools.appointmentSampleEmpty",
                          "Nothing in the sample response above can be pointed at from here: an id or a start time can only be a piece of text or a number, and every key along the way has to be made of letters, digits, - or _.",
                        )}
                      </p>
                    )}
                  <FormField
                    label={t("tools.appointmentIdPath", "Where the id is")}
                    // INLINE, not behind the `?`, and docs/ui.md names this exact case: a cross-field
                    // dependency is the one kind of help the field can never reveal, because the fact
                    // lives on another screen. Nothing here can detect that the cancellation tool
                    // answers with a different id; the cancellation just never finds the appointment.
                    description={t(
                      "tools.appointmentIdPathHint",
                      "Dot-separated keys, with a number for a list position: data.items.0.id. The tool that cancels has to answer with this same id.",
                    )}
                  >
                    <Input
                      value={form.apptIdPath}
                      onChange={(e) =>
                        setForm({ ...form, apptIdPath: e.target.value })
                      }
                      placeholder="data.id"
                      error={apptIdPathInvalid}
                      errorMessage={
                        apptIdPathInvalid
                          ? t(
                              "tools.appointmentPathInvalid",
                              "Dot-separated keys, with a number for a list position: data.items.0.id",
                            )
                          : undefined
                      }
                    />
                  </FormField>
                  <PathPicker
                    leaves={sampleParse.leaves}
                    open={apptPicker === "id"}
                    onToggle={() =>
                      setApptPicker(apptPicker === "id" ? null : "id")
                    }
                    onPick={(path) => {
                      setForm({ ...form, apptIdPath: path });
                      setApptPicker(null);
                    }}
                    openLabel={t(
                      "tools.appointmentPick",
                      "Pick from the sample",
                    )}
                    closeLabel={t("tools.appointmentPickClose", "Close")}
                  />
                  <FormField
                    label={t("tools.appointmentProvider", "Booking system")}
                    description={t(
                      "tools.appointmentProviderHint",
                      "Only for multiple booking systems: use the same name on the tools that book and cancel.",
                    )}
                  >
                    <Input
                      value={form.apptProvider}
                      onChange={(e) =>
                        setForm({ ...form, apptProvider: e.target.value })
                      }
                      placeholder="feegow"
                      error={apptProviderInvalid}
                      errorMessage={
                        apptProviderInvalid
                          ? t(
                              "tools.appointmentProviderInvalid",
                              'Lowercase letters, digits, - and _ only, and not "google_calendar".',
                            )
                          : undefined
                      }
                    />
                  </FormField>
                  {form.apptAction === "book" && (
                    <>
                      <FormField
                        label={t(
                          "tools.appointmentStartPath",
                          "Where the start time is",
                        )}
                        description={t(
                          "tools.appointmentStartPathHint",
                          "Dot-separated keys, with a number for a list position: data.items.0.start.",
                        )}
                      >
                        <Input
                          value={form.apptStartPath}
                          onChange={(e) =>
                            setForm({ ...form, apptStartPath: e.target.value })
                          }
                          placeholder="data.start"
                          error={apptStartPathInvalid}
                          errorMessage={
                            apptStartPathInvalid
                              ? t(
                                  "tools.appointmentPathInvalid",
                                  "Dot-separated keys, with a number for a list position: data.items.0.id",
                                )
                              : undefined
                          }
                        />
                      </FormField>
                      <PathPicker
                        leaves={sampleParse.leaves}
                        open={apptPicker === "start"}
                        onToggle={() =>
                          setApptPicker(apptPicker === "start" ? null : "start")
                        }
                        onPick={(path) => {
                          setForm({ ...form, apptStartPath: path });
                          setApptPicker(null);
                        }}
                        openLabel={t(
                          "tools.appointmentPick",
                          "Pick from the sample",
                        )}
                        closeLabel={t("tools.appointmentPickClose", "Close")}
                      />
                      <FormField
                        label={t(
                          "tools.appointmentSummaryPath",
                          "Where the title is (optional)",
                        )}
                        description={t(
                          "tools.appointmentSummaryPathHint",
                          "Only used to describe the appointment to the AI. Leave empty if the response has no title.",
                        )}
                      >
                        <Input
                          value={form.apptSummaryPath}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              apptSummaryPath: e.target.value,
                            })
                          }
                          placeholder="data.title"
                          error={apptSummaryPathInvalid}
                          errorMessage={
                            apptSummaryPathInvalid
                              ? t(
                                  "tools.appointmentPathInvalid",
                                  "Dot-separated keys, with a number for a list position: data.items.0.id",
                                )
                              : undefined
                          }
                        />
                      </FormField>
                      <PathPicker
                        leaves={sampleParse.leaves}
                        open={apptPicker === "summary"}
                        onToggle={() =>
                          setApptPicker(
                            apptPicker === "summary" ? null : "summary",
                          )
                        }
                        onPick={(path) => {
                          setForm({ ...form, apptSummaryPath: path });
                          setApptPicker(null);
                        }}
                        openLabel={t(
                          "tools.appointmentPick",
                          "Pick from the sample",
                        )}
                        closeLabel={t("tools.appointmentPickClose", "Close")}
                      />
                      <FormField
                        label={t(
                          "tools.appointmentOffsets",
                          "Remind the customer this many hours before",
                        )}
                        description={t(
                          "tools.appointmentOffsetsHint",
                          // NOTE: the last sentence is a WARNING, kept: a booking system that
                          // reminds the customer itself plus reminders here is two notifications
                          // for one appointment, and nothing on this screen can tell. Inline by the
                          // outcome-1 test in docs/ui.md.
                          "Enter up to five lead times from 1 to 8760 hours, separated by commas, such as 24, 1; empty disables reminders only. Leave it empty if your own booking system already reminds them.",
                        )}
                      >
                        <Input
                          value={form.apptOffsets}
                          onChange={(e) =>
                            setForm({ ...form, apptOffsets: e.target.value })
                          }
                          placeholder="24, 1"
                          error={apptOffsetsInvalid}
                          errorMessage={
                            apptOffsetsInvalid
                              ? t(
                                  "tools.appointmentOffsetsInvalid",
                                  "Up to five values, each between 1 and 8760 hours.",
                                )
                              : undefined
                          }
                        />
                      </FormField>
                      {form.apptOffsets.trim() !== "" && (
                        <div className="flex items-center justify-between gap-3">
                          <label
                            htmlFor={apptAskConfirmId}
                            data-clickable="true"
                            className="text-text-primary text-sm"
                          >
                            {t(
                              "tools.appointmentAskConfirm",
                              "On the last reminder, ask if they will attend",
                            )}
                          </label>
                          <Switch
                            id={apptAskConfirmId}
                            checked={form.apptAskConfirm}
                            onCheckedChange={(v) =>
                              setForm({ ...form, apptAskConfirm: v })
                            }
                          />
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>

            <div className="border-border flex flex-col gap-3 rounded-md border p-3">
              <p className="text-text-primary text-sm font-medium">
                {t("tools.turnReview", "Turn review")}
              </p>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor={actedId}
                    data-clickable="true"
                    className="text-text-primary text-sm"
                  >
                    {t(
                      "tools.actedWhen",
                      "This tool can excuse turn review rules",
                    )}
                  </label>
                  <HelpPopover
                    content={t(
                      "tools.actedWhenHelp",
                      "The call counts as done when it comes back with a 2xx status outside the 'no result' statuses and the response meets the condition.",
                    )}
                    label={t(
                      "tools.actedWhen",
                      "This tool can excuse turn review rules",
                    )}
                  />
                </div>
                <Switch
                  id={actedId}
                  checked={form.actedOn}
                  onCheckedChange={(v) => void switchActed(v)}
                />
              </div>
              {form.actedOn && apptOn && (
                <p className="text-text-secondary text-xs">
                  {t(
                    "tools.actedWhenAppointment",
                    "This tool already counts as done when the response carries the appointment's id.",
                  )}
                </p>
              )}
              {form.actedOn && (!apptOn || actedPathTyped !== "") && (
                <>
                  <FormField
                    label={t("tools.actedWhenPath", "Path in the response")}
                  >
                    <Input
                      value={form.actedPath}
                      onChange={(e) =>
                        setForm({ ...form, actedPath: e.target.value })
                      }
                      placeholder="data.status"
                      error={actedPathMissing || actedPathInvalid}
                      errorMessage={
                        actedPathInvalid
                          ? t(
                              "tools.appointmentPathInvalid",
                              "Dot-separated keys, with a number for a list position: data.items.0.id",
                            )
                          : actedPathMissing
                            ? t(
                                "tools.actedWhenPathRequired",
                                "Choose the path in the response that shows the call was done.",
                              )
                            : undefined
                      }
                    />
                  </FormField>
                  <PathPicker
                    leaves={sampleParse.templates}
                    open={actedPicker}
                    onToggle={() => setActedPicker(!actedPicker)}
                    onPick={(path) => {
                      setForm({ ...form, actedPath: path });
                      setActedPicker(false);
                    }}
                    openLabel={t(
                      "tools.appointmentPick",
                      "Pick from the sample",
                    )}
                    closeLabel={t("tools.appointmentPickClose", "Close")}
                  />
                  <FormField
                    label={t("tools.actedWhenEquals", "Expected value")}
                    description={t(
                      "tools.actedWhenEqualsHint",
                      "Empty: the path only has to be in the response.",
                    )}
                  >
                    <Input
                      value={form.actedEquals}
                      onChange={(e) =>
                        setForm({ ...form, actedEquals: e.target.value })
                      }
                      placeholder="confirmed"
                      disabled={actedPathTyped === ""}
                    />
                  </FormField>
                </>
              )}
            </div>

            <div className="border-border flex flex-col gap-3 rounded-md border p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor={ackId}
                    data-clickable="true"
                    className="text-text-primary text-sm font-medium"
                  >
                    {t("tools.ack", "Send a holding message")}
                  </label>
                  <HelpPopover
                    content={t(
                      "tools.ackHelp",
                      "This option makes the agent notify the customer before starting a slow tool.\n\nThe tool starts only after the agent sends this message.\n\nThe example below sets the tone, but is never sent unchanged.",
                    )}
                    label={t("tools.ack", "Send a holding message")}
                  />
                </div>
                <Switch
                  id={ackId}
                  checked={form.ackEnabled}
                  onCheckedChange={(v) => setForm({ ...form, ackEnabled: v })}
                />
              </div>
              {form.ackEnabled && (
                <div className="flex flex-col gap-1">
                  <span className="text-text-muted text-xs">
                    {t(
                      "tools.ackExampleLabel",
                      "Tone example (the AI writes its own message):",
                    )}
                  </span>
                  <Input
                    value={form.ackMessage}
                    onChange={(e) =>
                      setForm({ ...form, ackMessage: e.target.value })
                    }
                    placeholder={t(
                      "tools.ackPlaceholder",
                      "Let me look into that for you…",
                    )}
                    error={
                      ackInvalid ||
                      !!refusal.at("ackMessage", current.ackMessage)
                    }
                    errorMessage={
                      ackInvalid
                        ? t(
                            "tools.ackRequired",
                            "Add a tone example, or turn this off.",
                          )
                        : (refusal.at("ackMessage", current.ackMessage) ??
                          undefined)
                    }
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
      <ConfirmDialog modal={actedOffConfirm} />
      <ToolTestModal
        modal={testModal}
        onResponse={(raw, status) => {
          // Formatted on arrival, on a status whose body gets a template: an API answers
          // minified, and the operator did not write it. A body that does not read (HTML, XML,
          // text) is kept as sent, since the raw body IS the diagnosis, and a body the model reads
          // VERBATIM (non-2xx) is kept verbatim so the preview shows what the API sent.
          // `reindentJson` copies every literal verbatim, so an id past JS number precision survives.
          const tidy = readsBodyVerbatim(status) ? null : reindentJson(raw);
          setSample(tidy?.ok ? tidy.text : raw, status);
        }}
      />
    </>
  );
}

// One key/value row (query, headers, body fields). The key and value inputs share width EQUALLY
// (both flex-1); the inline variable picker and the remove control are compact trailing icons, so the
// value is never squeezed by the key. When the value is exactly a declared AI field ({{name}}), a
// small badge below marks the row as AI-filled with its type.
function KvRowItem({
  row,
  onKey,
  onValue,
  onRemove,
  params,
  secretNames,
  aiFields,
  keyPlaceholder,
  contextOnly,
}: {
  row: KvRow;
  onKey: (v: string) => void;
  onValue: (v: string) => void;
  onRemove: () => void;
  params: string[];
  secretNames: readonly string[];
  aiFields: AiFieldRow[];
  keyPlaceholder: string;
  contextOnly?: boolean;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const loneName = loneTokenName(row.value);
  const aiField = loneName
    ? aiFields.find((f) => f.name.trim() === loneName)
    : undefined;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input
          value={row.key}
          onChange={(e) => onKey(e.target.value)}
          placeholder={keyPlaceholder}
          wrapperClassName="min-w-0 flex-1"
        />
        <HighlightedTemplateField
          ref={ref}
          value={row.value}
          onChange={onValue}
          isKnownToken={(n) =>
            isKnownToolToken(n, params, secretNames, contextOnly)
          }
          patternSource={TOOL_TOKEN_SOURCE}
          placeholder={t("tools.kvValue", "Value")}
          className="flex-1"
          aria-label={t("tools.kvValue", "Value")}
        />
        <VariablePicker
          compact
          params={params}
          secretNames={secretNames}
          contextOnly={contextOnly}
          onInsert={(tok) => insertToken(ref.current, row.value, tok, onValue)}
        />
        <button
          type="button"
          onClick={onRemove}
          aria-label={t("common.remove", "Remove")}
          className="text-text-muted hover:text-error shrink-0 rounded p-1.5"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {aiField && (
        <span className="text-accent pl-1 text-[10px]">
          {t("tools.aiFilledType", "Filled by AI: {{type}}", {
            type: aiField.type,
          })}
        </span>
      )}
    </div>
  );
}

// Key-value editor (query, headers, body fields). Each row carries its own inline variable picker so
// {{aiField}}/{{context}}/{{secret}} placeholders drop into that row's value at the caret.
export function KvEditor({
  rows,
  onChange,
  params,
  secretNames,
  aiFields,
  keyPlaceholder,
  addLabel,
  contextOnly,
}: {
  rows: KvRow[];
  onChange: (rows: KvRow[]) => void;
  params: string[];
  secretNames: readonly string[];
  aiFields: AiFieldRow[];
  keyPlaceholder: string;
  addLabel: string;
  contextOnly?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row, i) => (
        <KvRowItem
          key={row._id}
          row={row}
          params={params}
          secretNames={secretNames}
          aiFields={aiFields}
          keyPlaceholder={keyPlaceholder}
          contextOnly={contextOnly}
          onKey={(v) =>
            onChange(rows.map((r, idx) => (idx === i ? { ...r, key: v } : r)))
          }
          onValue={(v) =>
            onChange(rows.map((r, idx) => (idx === i ? { ...r, value: v } : r)))
          }
          onRemove={() => onChange(rows.filter((_, idx) => idx !== i))}
        />
      ))}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => onChange([...rows, { _id: rid(), key: "", value: "" }])}
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        {addLabel}
      </Button>
    </div>
  );
}
