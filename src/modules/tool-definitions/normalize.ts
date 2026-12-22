// Normalization of programmatically-authored HTTP tool shapes. The canonical contract (what the
// runtime executes and the UI produces) is a COMPACT input-schema map ({field: {type, required?,
// description?, enumValues?, itemType?}}) and {{var}} placeholders. API and MCP authors write
// standard JSON Schema and single-brace {var} path params, which would never interpolate; this
// converts them. Called at every write edge, at tool build time (so older rows self-heal) and by the
// editor. Pure and dependency-free: safe to import from the client bundle.

import { isProactiveName } from "./proactive-placeholder";
import { isSecretName, PLACEHOLDER_NAME_SOURCE } from "./secret-placeholder";

export interface ToolShapePatch {
  urlTemplate?: string;
  query?: unknown;
  headers?: unknown;
  body?: unknown;
  inputSchema?: unknown;
}

export interface NormalizedToolShapes {
  // Only the keys present in the patch, normalized.
  shapes: ToolShapePatch;
  warnings: string[];
}

// conversation/contact context variable names the runtime interpolates (mirror of the
// httpToolContext built in graph/prepare.ts + the conversation_id/message_id merged at buildToolset
// time). Used as the write-time allowlist for single-brace normalization.
export const CONTEXT_VAR_NAMES = [
  "conversation_id",
  "message_id",
  "contact_id",
  "contact_name",
  "contact_email",
  "contact_phone",
  "contact_identifier",
  "inbox_id",
  "inbox_name",
  "company_name",
  "agent_name",
] as const;

// Names only an HTTP tool's templates can render, and not in `CONTEXT_VAR_NAMES` because a code
// tool's `context` does not carry them. `conversation_ref` is minted on demand for a tool that names
// a GENERIC integration, which a code tool, having no network, never is.
export const HTTP_TOOL_ONLY_VAR_NAMES = ["conversation_ref"] as const;

const JSON_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
]);

const SCALAR_TYPES = new Set(["string", "integer", "number", "boolean"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Parsed JSON can carry an own "__proto__" key; plain assignment on a fresh {} would invoke
// the inherited setter and silently drop it. Define an own property instead wherever a
// caller-controlled key lands in an output map.
function setOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// A valid compact map has ONLY plain-object values (one FieldSpec per field). Standard JSON Schema
// is recognized by `properties` being a map of plain objects PLUS a structural marker no compact
// map can produce: a string `type`, an array `required`, or every top-level key being a JSON Schema
// keyword. Requiring every `properties` value to be an object protects the pathological compact
// field literally named "properties" ({properties: {type: "object"}} has the string value "object"
// under it, so it stays compact).
export function isJsonSchemaShape(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  const props = raw.properties;
  if (!isPlainObject(props)) return false;
  if (!Object.values(props).every(isPlainObject)) return false;
  return (
    typeof raw.type === "string" ||
    Array.isArray(raw.required) ||
    Object.keys(raw).every((k) => JSON_SCHEMA_KEYWORDS.has(k))
  );
}

// JSON Schema → compact map. Flat scalar/enum/array-of-scalar properties convert faithfully;
// anything deeper (nested properties, anyOf/oneOf, explicit type "object") degrades to the generic
// "object" field type. The top-level `required` array marks per-field required flags. `warnings`
// (optional collector) receives notes about lossy conversions.
export function compactFromJsonSchema(
  raw: Record<string, unknown>,
  warnings?: string[],
): Record<string, unknown> {
  const props = raw.properties as Record<string, unknown>;
  const required = new Set(
    Array.isArray(raw.required)
      ? raw.required.filter((v): v is string => typeof v === "string")
      : [],
  );
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(props)) {
    const s = isPlainObject(spec) ? spec : {};
    const field: Record<string, unknown> = {};
    if (Array.isArray(s.enum) && s.enum.length > 0) {
      if (s.enum.every((v) => typeof v === "string")) {
        field.type = "enum";
        field.enumValues = s.enum as string[];
      } else {
        // NOTE: the compact contract only expresses string enums. Degrade a numeric/boolean enum
        // to its base scalar type (wider but never rejects a declared value) instead of silently
        // dropping the values and validating as a free string.
        field.type = s.enum.every((v) => typeof v === "number")
          ? s.enum.every((v) => Number.isInteger(v))
            ? "integer"
            : "number"
          : s.enum.every((v) => typeof v === "boolean")
            ? "boolean"
            : "string";
        warnings?.push(
          `field "${name}": non-string enum values are not expressible in the compact schema; degraded to type "${field.type}" (allowed values are no longer enforced)`,
        );
      }
    } else if (s.type === "array") {
      field.type = "array";
      const items = isPlainObject(s.items) ? s.items : {};
      const scalarItem =
        typeof items.type === "string" && SCALAR_TYPES.has(items.type)
          ? items.type
          : null;
      field.itemType = scalarItem ?? "string";
      if (!scalarItem && items.type !== undefined) {
        warnings?.push(
          `field "${name}": array item type "${String(items.type)}" is not expressible in the compact schema; items validate as "string"`,
        );
      }
    } else if (
      s.type === "object" ||
      isPlainObject(s.properties) ||
      Array.isArray(s.anyOf) ||
      Array.isArray(s.oneOf) ||
      Array.isArray(s.allOf)
    ) {
      field.type = "object";
      // NOTE: a bare {type: "object"} maps faithfully; only a discarded sub-schema is lossy.
      if (
        isPlainObject(s.properties) ||
        Array.isArray(s.anyOf) ||
        Array.isArray(s.oneOf) ||
        Array.isArray(s.allOf)
      ) {
        warnings?.push(
          `field "${name}": nested/union sub-schema is not expressible in the compact schema; degraded to a generic "object" (structural validation lost)`,
        );
      }
    } else {
      field.type =
        typeof s.type === "string" && SCALAR_TYPES.has(s.type)
          ? s.type
          : "string";
    }
    if (typeof s.description === "string" && s.description) {
      field.description = s.description;
    }
    if (required.has(name)) field.required = true;
    setOwn(out, name, field);
  }
  return out;
}

// A single-brace {name} that is not part of a {{name}} token. Lookarounds keep {{name}} (and
// the ambiguous {name}} / {{name} halves) untouched, which also makes the rewrite idempotent.
const SINGLE_BRACE = /(?<!\{)\{\s*([a-zA-Z0-9_]+)\s*\}(?!\})/g;

function rewriteSingleBraces(template: string, names: Set<string>): string {
  return template.replace(SINGLE_BRACE, (match, name: string) =>
    names.has(name) ? `{{${name}}}` : match,
  );
}

function collectUnknownTokens(
  template: string,
  names: Set<string>,
  into: Set<string>,
): void {
  for (const m of template.matchAll(SINGLE_BRACE)) {
    const name = m[1] as string;
    if (!names.has(name)) into.add(name);
  }
}

// Every {{name}} a tool's templates RENDER: the URL, header values, query values, a raw body, kv body
// values and legacy fixed fields. For what the request carries, ask `sentVariableNames`.
const DOUBLE_BRACE = new RegExp(
  `\\{\\{\\s*(${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}`,
  "g",
);
const LONE_DOUBLE_BRACE = new RegExp(
  `^\\{\\{\\s*(${PLACEHOLDER_NAME_SOURCE})\\s*\\}\\}$`,
);

export function renderedVariableNames(shapes: {
  urlTemplate?: unknown;
  headers?: unknown;
  query?: unknown;
  body?: unknown;
  inputSchema?: unknown;
  // When given, a body is read only for a method that sends one (POST, PUT, PATCH), as at runtime.
  method?: unknown;
}): Set<string> {
  const names = new Set<string>();
  const add = (tpl: unknown) => {
    if (typeof tpl !== "string") return;
    for (const m of tpl.matchAll(DOUBLE_BRACE)) names.add(m[1] as string);
  };
  add(shapes.urlTemplate);
  // Header and query values are read the way the runtime reads them: a stored non-string is
  // stringified (`["{{secret}}"]` becomes `{{secret}}`), a null query value is skipped, and a legacy
  // array-shaped map is walked by its entries like an object. A value that cannot be stringified is
  // skipped rather than thrown: this scan runs while an agent's tools are assembled, where one bad
  // row must not take the others down (its own call still fails, as it always did).
  for (const v of storedValues(shapes.headers)) add(stringified(v));
  for (const v of storedValues(shapes.query))
    if (v != null) add(stringified(v));
  const body = sendsBody(shapes.method) ? shapes.body : undefined;
  if (isPlainObject(body)) {
    if (body.mode === "raw") add(body.raw);
    if (body.mode === "kv" && Array.isArray(body.rows)) {
      for (const row of body.rows) if (isPlainObject(row)) add(row.value);
    }
  }
  for (const f of storedValues(shapes.inputSchema)) {
    if (isPlainObject(f) && f.source === "fixed") add(f.value);
  }
  return names;
}

// What of `renderedVariableNames` the request CARRIES. `buildHttpTool` drops a query value whose key the
// URL already has, a body its method does not send, a body row a later one replaces, and a fixed field
// nothing reads. A name found only there must not choose a message, ask for one or mint a reference.
//
// Given a call's values, the answer is that call's. Without them it is every name some call may carry:
// a part whose fate depends on the values counts. Of a relative URL so do every fixed field and every
// query value: the credential's base URL in front of it may read one, or change what the `?` starts.
export function sentVariableNames(
  shapes: Parameters<typeof renderedVariableNames>[0],
  call?: CallValues,
): Set<string> {
  const { urlTemplate, headers, method } = shapes;
  // An older row may hold the fields as an array, which the runtime reads by its entries.
  const schema: Record<string, unknown> =
    typeof shapes.inputSchema === "object" && shapes.inputSchema !== null
      ? { ...shapes.inputSchema }
      : {};
  const baseUnseen =
    typeof urlTemplate === "string" && urlTemplate.startsWith("/");
  const inUrl = baseUnseen
    ? new Set<string>()
    : urlQueryKeys(urlTemplate, schema, call);
  const given = Object.entries(
    typeof shapes.query === "object" && shapes.query !== null
      ? shapes.query
      : {},
  ).filter(([, v]) => v != null);
  const query = Object.fromEntries(given.filter(([k]) => !inUrl.has(k)));
  const stored = shapes.body;
  const body =
    isPlainObject(stored) && stored.mode === "kv" && Array.isArray(stored.rows)
      ? { ...stored, rows: keptRows(stored.rows, schema, call) }
      : stored;
  const names = renderedVariableNames({
    urlTemplate,
    headers,
    query,
    body,
    method,
  });
  // A body that is neither raw nor kv is the older shape, where the fields themselves are the body, or
  // the query of a method with no body and no query of its own.
  const mode = isPlainObject(shapes.body) ? shapes.body.mode : undefined;
  const byField = mode !== "raw" && mode !== "kv";
  const fields = Object.entries(schema).filter(([name]) => {
    // A field named like the credential is never read by its name: the credential is.
    if (baseUnseen || (names.has(name) && !isSecretName(name))) return true;
    if (!byField) return false;
    return sendsBody(method) || (given.length === 0 && !inUrl.has(name));
  });
  for (const n of renderedVariableNames({
    inputSchema: Object.fromEntries(fields),
  })) {
    names.add(n);
  }
  return names;
}

// What a call resolves names from: the model's arguments and the conversation's values.
export interface CallValues {
  input: Record<string, unknown>;
  context: Record<string, unknown>;
}

// The query keys a URL template writes out for certain. A name not known here is probed under two
// spellings, so the key it makes is in only one of the readings and takes nothing out.
function urlQueryKeys(
  urlTemplate: unknown,
  schema: Record<string, unknown>,
  call?: CallValues,
): Set<string> {
  if (typeof urlTemplate !== "string") return new Set();
  const keys = (unknown: string): string[] => {
    const filled = urlTemplate.replace(DOUBLE_BRACE, (_token, name: string) => {
      const value = knownValue(name, schema, call);
      return value === null ? unknown : encodeURIComponent(value);
    });
    try {
      return [...new URL(filled, "http://base.invalid").searchParams.keys()];
    } catch {
      return [];
    }
  };
  const other = new Set(keys("__unknown_b__"));
  return new Set(keys("__unknown_a__").filter((k) => other.has(k)));
}

// The text a name renders in the URL, in the order the runtime looks it up, or null when it is not
// known: the credential, a value minted later, or any value but a fixed one when there is no call.
function knownValue(
  name: string,
  schema: Record<string, unknown>,
  call?: CallValues,
): string | null {
  if (isSecretName(name) || isRuntimeName(name)) return null;
  if (call?.input[name] != null) return String(call.input[name]);
  const inContext = (n: string) =>
    !isSecretName(n) && call?.context[n] != null
      ? String(call.context[n])
      : null;
  const field = Object.hasOwn(schema, name) ? schema[name] : undefined;
  if (!isPlainObject(field) || field.source !== "fixed") return inContext(name);
  if (typeof field.value !== "string") return "";
  let known = true;
  const text = field.value.replace(DOUBLE_BRACE, (_token, n: string) => {
    const value = inContext(n);
    if (value === null) known = false;
    return value ?? "";
  });
  return known ? text : null;
}

// The rows of a kv body that reach it: of two with one key, the later writes over the earlier. A row
// that is only a field the model may leave out can write nothing, so it replaces no other.
function keptRows(
  rows: unknown[],
  schema: Record<string, unknown>,
  call?: CallValues,
): unknown[] {
  const written = new Set<string>();
  return rows
    .toReversed()
    .filter((row) => {
      if (!isPlainObject(row) || typeof row.key !== "string") return false;
      const key = row.key.trim();
      if (!key || written.has(key)) return false;
      const value = typeof row.value === "string" ? row.value : "";
      const lone = value.match(LONE_DOUBLE_BRACE)?.[1];
      if (lone === undefined || !leftOut(lone, schema, call)) written.add(key);
      return true;
    })
    .toReversed();
}

function isRuntimeName(name: string): boolean {
  return name === "conversation_ref" || isProactiveName(name);
}

// Whether the call comes without this field of the model, or could when there is no call to ask. An
// entry that is not an object is a field with no settings, as the runtime reads it. A name the runtime
// supplies is never one, whatever an older row declares.
function leftOut(
  name: string,
  schema: Record<string, unknown>,
  call?: CallValues,
): boolean {
  if (isRuntimeName(name)) return false;
  if (!Object.hasOwn(schema, name)) return false;
  const field = schema[name];
  if (isPlainObject(field) && field.source === "fixed") return false;
  if (call) return call.input[name] == null;
  return !isPlainObject(field) || !field.required;
}

function sendsBody(method: unknown): boolean {
  if (typeof method !== "string") return true;
  const m = method.toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH";
}

// The values of a stored map, which older rows may hold as an array.
function storedValues(map: unknown): unknown[] {
  return typeof map === "object" && map !== null ? Object.values(map) : [];
}

function stringified(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  try {
    return String(v);
  } catch {
    return undefined;
  }
}

function fieldNames(schema: unknown): string[] {
  return isPlainObject(schema) ? Object.keys(schema) : [];
}

// `__proto__` cannot be a parameter name, and is refused BEFORE a zod parse: `z.record` assigns, so
// the key hits the prototype setter and vanishes before `normalizeToolShapes` could warn. Only a JSON
// body can carry it, so this reads the RAW value a request parsed.
export function hasReservedFieldName(rawInputSchema: unknown): boolean {
  if (!isPlainObject(rawInputSchema)) return false;
  if (Object.hasOwn(rawInputSchema, "__proto__")) return true;
  // The other spelling of the same schema. A standard JSON Schema keeps the fields one level down,
  // under `properties`, and the compact map is what this repo stores — so the name has to be caught
  // in the form it ARRIVED in, or the two spellings of one request answer differently: refused at
  // the top level, converted underneath into a map without the field.
  if (!isJsonSchemaShape(rawInputSchema)) return false;
  const props = (rawInputSchema as { properties?: unknown }).properties;
  return isPlainObject(props) && Object.hasOwn(props, "__proto__");
}

// Normalizes the shapes present in `patch`; `current` supplies the rest of the row on a partial
// update and `extraNames` adds caller-known names. Single-brace {name} becomes {{name}} ONLY for a
// declared field, a context variable or "secret"; any other {token} stays literal (it may be raw
// JSON) and is reported in `warnings` as a probable typo.
export function normalizeToolShapes(
  patch: ToolShapePatch,
  current: ToolShapePatch = {},
  extraNames: Iterable<string> = [],
): NormalizedToolShapes {
  const warnings: string[] = [];
  const shapes: ToolShapePatch = {};

  const rawSchema =
    patch.inputSchema !== undefined ? patch.inputSchema : current.inputSchema;
  let effectiveSchema = rawSchema;
  if (isJsonSchemaShape(rawSchema)) {
    const conversionWarnings: string[] = [];
    effectiveSchema = compactFromJsonSchema(
      rawSchema as Record<string, unknown>,
      conversionWarnings,
    );
    if (patch.inputSchema !== undefined) {
      warnings.push(
        "input_schema was interpreted as standard JSON Schema and converted to the compact field map",
        ...conversionWarnings,
      );
    }
  }
  if (patch.inputSchema !== undefined) {
    // NOTE: `__proto__` is dropped HERE so that it is dropped VISIBLY: one layer down, the zod shape
    // loses it to the prototype setter (and zod's result drops it anyway), so the tool would
    // advertise no such parameter. `Object.hasOwn`, not `in`, since every object inherits it.
    if (
      isPlainObject(effectiveSchema) &&
      Object.hasOwn(effectiveSchema, "__proto__")
    ) {
      const kept: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(effectiveSchema)) {
        if (k !== "__proto__") kept[k] = v;
      }
      effectiveSchema = kept;
      warnings.push(
        "input_schema field `__proto__` was dropped: the name is reserved by JavaScript and cannot reach the model",
      );
    }
    shapes.inputSchema = effectiveSchema;
  }

  const names = new Set<string>([
    ...fieldNames(effectiveSchema),
    ...CONTEXT_VAR_NAMES,
    ...HTTP_TOOL_ONLY_VAR_NAMES,
    ...extraNames,
    "secret",
  ]);
  const unknown = new Set<string>();

  if (patch.urlTemplate !== undefined) {
    shapes.urlTemplate = rewriteSingleBraces(patch.urlTemplate, names);
    collectUnknownTokens(patch.urlTemplate, names, unknown);
  }

  for (const key of ["query", "headers"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (!isPlainObject(value)) {
      shapes[key] = value;
      continue;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") {
        setOwn(out, k, rewriteSingleBraces(v, names));
        collectUnknownTokens(v, names, unknown);
      } else {
        setOwn(out, k, v);
      }
    }
    shapes[key] = out;
  }

  if (patch.body !== undefined) {
    shapes.body = patch.body;
    if (isPlainObject(patch.body)) {
      const body = patch.body;
      if (body.mode === "raw" && typeof body.raw === "string") {
        shapes.body = {
          ...body,
          raw: rewriteSingleBraces(body.raw, names),
        };
        collectUnknownTokens(body.raw, names, unknown);
      } else if (body.mode === "kv" && Array.isArray(body.rows)) {
        shapes.body = {
          ...body,
          rows: body.rows.map((row) => {
            if (!isPlainObject(row) || typeof row.value !== "string")
              return row;
            collectUnknownTokens(row.value, names, unknown);
            return { ...row, value: rewriteSingleBraces(row.value, names) };
          }),
        };
      }
    }
  }

  // NOTE: legacy compact fields may carry source:"fixed" values that are templates too.
  if (shapes.inputSchema !== undefined && isPlainObject(shapes.inputSchema)) {
    const schema = shapes.inputSchema;
    let rewritten: Record<string, unknown> | null = null;
    for (const [name, spec] of Object.entries(schema)) {
      if (!isPlainObject(spec) || typeof spec.value !== "string") continue;
      collectUnknownTokens(spec.value, names, unknown);
      const next = rewriteSingleBraces(spec.value, names);
      if (next !== spec.value) {
        rewritten = rewritten ?? { ...schema };
        setOwn(rewritten, name, { ...spec, value: next });
      }
    }
    if (rewritten) shapes.inputSchema = rewritten;
  }

  if (unknown.size > 0) {
    warnings.push(
      `unrecognized single-brace placeholder(s): ${[...unknown]
        .map((n) => `{${n}}`)
        .join(
          ", ",
        )} — single-brace tokens are only interpolated when they match a declared input field, a context variable or "secret"; left as literal text`,
    );
  }

  return { shapes, warnings };
}

// Read-side convenience for consumers that only care about the input schema (e.g. the
// editor): returns the compact map, converting a JSON-Schema-shaped value when needed.
export function normalizeInputSchemaShape(
  raw: unknown,
): Record<string, unknown> {
  if (isJsonSchemaShape(raw)) {
    return compactFromJsonSchema(raw as Record<string, unknown>);
  }
  return isPlainObject(raw) ? raw : {};
}
