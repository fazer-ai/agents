// Predefined secret types (item 8). A vault entry can carry a `kind` from this catalog; the kind
// declares HOW the secret is injected into an outbound request so the operator does not hand-write
// the header (e.g. the Chatwoot `api-access-token` header, or `Authorization: Bearer …`). The catalog
// is CODE-FIRST (no DB enum): adding a type is one entry here. `generic` (or a null/unknown kind) is
// the legacy escape hatch — no auto-injection, the operator wires it manually via the `{{secret}}`
// header placeholder. Labels are i18n keys on the client (`vault.secretType.<id>`), so this file
// stays language-neutral.

import { CHATWOOT_AUTH_HEADER } from "@/modules/chatwoot/constants";
import {
  ASAAS_ORIGINS,
  asaasEnvFromKey,
} from "@/modules/integrations/toolpacks/asaas-env";

export type SecretInjection = "none" | "header" | "bearer" | "basic" | "query";

// Declarative connectivity test for a credential type (n8n parity: each type carries its own test).
// The runner (secret-test.ts) builds a GET to `base + path`, applying the SAME injection the real
// requests use (resolveSecretInjection), so the test exercises the actual auth path. Only service
// types (a fixed, known API) carry a test; generic mechanisms have no endpoint to probe.
export interface SecretTestSpec {
  // Fixed bases to try in order. The first 2xx wins; on an auth/transport failure the runner falls
  // through to the next (used by asaas: production then sandbox). Mutually exclusive with needsBase.
  bases?: string[];
  // Narrows `bases` from the secret itself, for a kind whose value names the one host it is valid
  // on (an Asaas key's prefix). Returning null keeps `bases`.
  basesForValue?: (value: string) => string[] | null;
  // When true the operator-supplied baseURL is the (only) base — for self-hosted/configurable APIs
  // (chatwoot, openai-compatible). The runner SSRF-guards it. No baseURL → result `missing_base_url`.
  needsBase?: boolean;
  // When true the entry's own base URL, if it has one, replaces `bases`: for a kind whose base URL is
  // optional and is where the real requests go (typesafe), probing the public host would test a
  // server the credential is not used against. No base URL on the entry falls back to `bases`.
  entryBaseFirst?: boolean;
  path: string;
  // Extra static headers the probe endpoint requires beyond the injected credential (e.g. the
  // anthropic-version header). Never carries the secret.
  extraHeaders?: Record<string, string>;
  // Scope-aware pass: some providers gate each endpoint behind a per-resource permission, so a
  // VALID-but-scoped key gets a 4xx whose body still proves the credential authenticated (e.g.
  // ElevenLabs "missing_permissions": the key is real, it just lacks the probe endpoint's scope).
  // When set, the runner reads the 4xx body and, if this predicate matches, treats the probe as a
  // pass — the test only needs to confirm the credential is real, not that it can read this exact
  // resource. Receives the status + (capped) body text; the body is matched, never logged.
  authConfirmedOn4xx?: (status: number, bodyText: string) => boolean;
}

export interface SecretType {
  id: string;
  injection: SecretInjection;
  // For injection "header"/"query" on service-specific types: the fixed header/query-param name.
  // For generic mechanism types (needsParamName=true), the name comes from VaultEntry.paramName
  // (operator-supplied) instead; this field is absent.
  name?: string;
  // When true, the param name is operator-supplied (VaultEntry.paramName) rather than fixed in the
  // catalog. The service layer enforces that paramName is non-empty for these kinds.
  needsParamName?: boolean;
  // For types whose VALUE is a multi-field object (not a plain string), declares the fields.
  // The generic credential form renders each field as a separate input; masked=true → password input.
  // When absent, the value is expected to be a plain non-empty string.
  fields?: { key: string; masked?: boolean }[];
  // When true, the VALUE is an object whose field NAMES the operator chooses (`multi_field`): one
  // credential holding several secrets that a gateway-fronted API wants on the same request. Each
  // field is read by an HTTP tool as `{{secret.<field>}}`; there is no single value, so the kind
  // never auto-injects and never serves a field that reads a plain key. See validateVaultValue.
  operatorFields?: boolean;
  // The VALUE must NEVER travel in an outbound HTTP request: it is consumed somewhere else entirely
  // (mcp_env by the stdio loader, langfuse by observability). `injection: "none"` alone does NOT
  // mean this — `generic` carries it too, and there it means the opposite: no rule, so a caller may
  // apply its own default.
  neverOutbound?: boolean;
  // Logical service identity (drives the credential logo + the per-context "compatible types"
  // filter on the client). Absent for generic mechanisms.
  service?: string;
  // Optional connectivity test (test-on-save). Absent ⇒ the type is not testable.
  test?: SecretTestSpec;
  // How the operator fills a PENDING entry of this kind in the console, for an agent to relay next
  // to the fill link (`credential_create`). Only for kinds whose fill form differs from "paste the
  // value": without it the agent describes the fields one by one.
  fillHint?: string;
  // Whether this kind carries a persistent base URL (VaultEntry.baseUrl), and whether it can be
  // created without one. One declaration, not a supports/requires pair, so "required but not
  // supported" cannot be written. Absent means a non-empty baseUrl is REFUSED at the write: model,
  // vision, STT, TTS and MCP read it straight off the entry, so a value on a kind whose form never
  // shows it silently redirects where the credential is sent.
  baseUrl?: "required" | "optional";
  // When true, the VALUE is a server-managed JSON blob (created empty, populated by a connect flow
  // like OAuth DCR + consent). Exempt from validateVaultValue's field/string shape check — only
  // "must be an object" is enforced. The operator never types the secret value directly.
  managedBlob?: boolean;
  // The kind stores a client and obtains its own short-lived token with this grant (access-token.ts):
  // the entry carries the readable request settings in `VaultEntry.oauth`, and what it injects is the
  // token, in the header `paramName` names (Authorization when it names none).
  grant?: TokenGrant;
}

// The OAuth 2.0 grants a self-renewing kind can declare. Adding one is a request builder in
// access-token.ts and a catalog entry here.
export type TokenGrant = "client_credentials";

// Order is the UI display order. Keep `generic` first (the default); generic mechanisms, then the
// service-specific types (which carry a logo + a connectivity test).
export const SECRET_TYPES: SecretType[] = [
  { id: "generic", injection: "none", baseUrl: "optional" },
  // Several named secrets in one entry, each read by an HTTP tool as `{{secret.<field>}}` (an API
  // behind Cloudflare Access wants the edge's service token AND the API's own bearer on every call).
  {
    id: "multi_field",
    injection: "none",
    baseUrl: "optional",
    operatorFields: true,
    fillHint:
      'In the fill form, add one row per secret: the field name is how a tool reads it (`{{secret.<field name>}}`, letters, digits and "_" only) and the value is the secret itself. Every field needs a value.',
  },
  { id: "bearer_token", injection: "bearer", baseUrl: "optional" },
  // Generic header injection — the operator names the header in VaultEntry.paramName.
  {
    id: "header",
    injection: "header",
    needsParamName: true,
    baseUrl: "optional",
  },
  { id: "basic_auth", injection: "basic", baseUrl: "optional" },
  // OAuth 2.0 client credentials (RFC 6749 §4.4): the client is exchanged at `oauth.tokenUrl` for a
  // token that expires, and the runtime renews it.
  {
    id: "oauth_client_credentials",
    injection: "bearer",
    baseUrl: "optional",
    fields: [{ key: "clientId" }, { key: "clientSecret", masked: true }],
    grant: "client_credentials",
    fillHint:
      "The fill form opens with the token URL and the other readable settings already filled in. Paste the client ID and the client secret of the application, use the test button to confirm the token endpoint accepts them, and save.",
  },
  // Generic query injection — the operator names the query parameter in VaultEntry.paramName.
  {
    id: "query",
    injection: "query",
    needsParamName: true,
    baseUrl: "optional",
  },
  {
    id: "openai",
    injection: "bearer",
    service: "openai",
    test: { bases: ["https://api.openai.com"], path: "/v1/models" },
  },
  {
    id: "anthropic",
    injection: "header",
    name: "x-api-key",
    service: "anthropic",
    test: {
      bases: ["https://api.anthropic.com"],
      path: "/v1/models",
      extraHeaders: { "anthropic-version": "2023-06-01" },
    },
  },
  {
    id: "gemini",
    injection: "header",
    name: "x-goog-api-key",
    service: "gemini",
    test: {
      bases: ["https://generativelanguage.googleapis.com"],
      path: "/v1beta/models",
    },
  },
  {
    id: "deepseek",
    injection: "bearer",
    service: "deepseek",
    test: { bases: ["https://api.deepseek.com"], path: "/models" },
  },
  {
    id: "openrouter",
    injection: "bearer",
    service: "openrouter",
    test: { bases: ["https://openrouter.ai/api/v1"], path: "/models" },
  },
  {
    id: "openai_compatible",
    injection: "bearer",
    service: "openai_compatible",
    baseUrl: "required",
    // Base is the operator's API root (typically ending in /v1); the probe hits {base}/models.
    test: { needsBase: true, path: "/models" },
  },
  {
    // TypeSafe, the Jev classifier of the decisions engine (src/modules/decisions/providers.ts sends
    // the key as a bearer token). The base URL is optional because the engine takes a credential's
    // base URL in place of the public one. The probe lists the account's models, which is
    // authenticated and runs no classification (docs.typesafe.ai, `client.models.list()`).
    id: "typesafe",
    injection: "bearer",
    service: "typesafe",
    baseUrl: "optional",
    test: {
      bases: ["https://api.typesafe.ai/v1"],
      entryBaseFirst: true,
      path: "/models",
    },
  },
  {
    id: "elevenlabs",
    injection: "header",
    name: "xi-api-key",
    service: "elevenlabs",
    // /v1/user needs the `user_read` scope; a key restricted to TTS/STT 401s with
    // detail.status="missing_permissions" — valid key, wrong scope. No ElevenLabs endpoint is
    // scope-free, so we accept that body as a pass and only fail on a genuine auth error
    // (invalid_api_key / needs_authorization).
    test: {
      bases: ["https://api.elevenlabs.io"],
      path: "/v1/user",
      authConfirmedOn4xx: (status, body) =>
        status === 401 && body.includes('"missing_permissions"'),
    },
  },
  {
    id: "asaas",
    injection: "header",
    name: "access_token",
    service: "asaas",
    // A key is valid in exactly one environment. One whose prefix names it is probed there only;
    // an older key without the marker tries production then sandbox, and whichever 2xx-es wins.
    test: {
      bases: [ASAAS_ORIGINS.production, ASAAS_ORIGINS.sandbox],
      basesForValue: (value) => {
        const env = asaasEnvFromKey(value);
        return env ? [ASAAS_ORIGINS[env]] : null;
      },
      path: "/myAccount",
    },
  },
  {
    id: "resend",
    injection: "bearer",
    service: "resend",
    // /domains needs a full-access key; a sending-only key answers 401 with
    // `restricted_api_key` — valid key, restricted scope. That body is a pass (the key still
    // sends email); only a genuine auth error (invalid_api_key) fails the probe.
    test: {
      bases: ["https://api.resend.com"],
      path: "/domains",
      authConfirmedOn4xx: (status, body) =>
        status === 401 && body.includes("restricted_api_key"),
    },
  },
  {
    id: "chatwoot_api_token",
    injection: "header",
    // Reused from the Chatwoot client so an agent's HTTP tool / the connectivity test authenticate
    // with the SAME header; hyphenated to survive proxies that drop underscores (chatwoot/constants.ts).
    name: CHATWOOT_AUTH_HEADER,
    service: "chatwoot",
    baseUrl: "required",
    // Self-hosted: the operator's Chatwoot base. Probes the user-scoped profile endpoint.
    test: { needsBase: true, path: "/api/v1/profile" },
  },
  // Google OAuth 2.1 (Authorization Code + PKCE). The VALUE the operator supplies is the OAuth app
  // pair { clientId, clientSecret }; the consent flow (oauth-google.controller.ts) then MERGES the
  // tokens (accessToken/refreshToken/expiresAt/scopes/email) into the same blob via a path that does
  // NOT go through validateVaultValue. At consumption the runtime calls ensureFreshGoogleAccessToken
  // and injects the fresh access token as a bearer header. Multi-field ⇒ not testable.
  {
    id: "google_oauth",
    injection: "bearer",
    service: "google",
    fields: [{ key: "clientId" }, { key: "clientSecret", masked: true }],
  },
  // Generic OAuth 2.1 for external MCP servers (discovery RFC 8414/9728 + DCR RFC 7591 + PKCE +
  // refresh-token rotation). The operator supplies ONLY the MCP server URL (baseUrl); the client_id
  // is obtained via Dynamic Client Registration at Connect time and the tokens are merged by the
  // consent flow (oauth-mcp.controller.ts). The VALUE is a server-managed JSON blob created empty
  // (managedBlob ⇒ no `fields`, exempt from validateVaultValue). At consumption the runtime calls
  // ensureFreshMcpAccessToken and injects the fresh access token as a bearer header.
  {
    id: "mcp_oauth",
    injection: "bearer",
    service: "mcp",
    baseUrl: "required",
    managedBlob: true,
  },
  // Environment variable for a stdio MCP server (many stdio servers read their token from an env var,
  // e.g. API_TOKEN, rather than an HTTP header). The VALUE is the plain secret string; the env var
  // NAME is operator-supplied in VaultEntry.paramName (needsParamName). injection "none": NEVER injected
  // into an outbound HTTP request — the stdio loader (buildConnConfig) reads paramName+secret and
  // spawns the process with `env: { [paramName]: secret }`. No baseUrl, no connectivity test.
  {
    id: "mcp_env",
    injection: "none",
    neverOutbound: true,
    service: "mcp",
    needsParamName: true,
  },
  // Langfuse tracing keys. The VALUE is a JSON pair { publicKey, secretKey } (not a single string),
  // consumed directly by observability — never injected into an outbound request, hence "none".
  // Created/updated via the generic credential form (baseUrl holds the Langfuse host URL).
  {
    id: "langfuse",
    injection: "none",
    neverOutbound: true,
    service: "langfuse",
    baseUrl: "required",
    fields: [{ key: "publicKey" }, { key: "secretKey", masked: true }],
    fillHint:
      'In Langfuse, open the project and go to Settings → API Keys → Create new API keys. Langfuse shows a .env block with LANGFUSE_SECRET_KEY, LANGFUSE_PUBLIC_KEY and LANGFUSE_BASE_URL: copy the whole block and paste it into the "Langfuse .env" field of the fill form, which reads both keys and the base URL from it. There is no need to copy the keys one by one.',
  },
];

const BY_ID = new Map(SECRET_TYPES.map((s) => [s.id, s]));

export const SECRET_TYPE_IDS = SECRET_TYPES.map((s) => s.id);

export function isSecretTypeId(id: string): boolean {
  return BY_ID.has(id);
}

export function isTestableSecretType(id: string | null | undefined): boolean {
  return !!getSecretType(id)?.test;
}

export function getSecretType(
  id: string | null | undefined,
): SecretType | null {
  if (!id) return null;
  return BY_ID.get(id) ?? null;
}

export function secretTypeNeedsParamName(
  id: string | null | undefined,
): boolean {
  return !!getSecretType(id)?.needsParamName;
}

// The kinds that read `paramName`, in catalog order. Both halves of the applicability rule are
// derived from the same declaration, so a kind added to `SECRET_TYPES` lands on whichever side its
// own entry puts it, and the refusal below can NAME the alternatives instead of only saying no.
export const PARAM_NAME_KIND_IDS: string[] = SECRET_TYPES.filter(
  (s) => s.needsParamName || s.grant,
).map((s) => s.id);

// Whether a non-empty `paramName` on this kind must be REFUSED at the write boundary. Not the
// negation of `secretTypeNeedsParamName`: that answers false for a kind the catalog does not know,
// and refusing those would strand rows an older build wrote (the carve-out `secretTypeFits` makes).
// Only `resolveSecretInjection` reads the field, and only for a `needsParamName` kind; on any other
// it is discarded and the request goes out with no credential.
export function secretTypeRefusesParamName(
  id: string | null | undefined,
): boolean {
  const type = getSecretType(id);
  return type != null && !type.needsParamName && !type.grant;
}

// Whether the kind puts the credential on the outbound request BY ITSELF. False for `generic` — the
// escape hatch whose whole contract is that the operator writes `{{secret}}` where the API wants it —
// and for a kind this build does not know, which is treated as `generic` everywhere else.
export function secretTypeAutoInjects(id: string | null | undefined): boolean {
  const type = getSecretType(id);
  return type != null && type.injection !== "none";
}

// The kinds that inject a credential without naming a service: bearer/header/basic/query. Derived
// rather than listed, and the two conditions are both load-bearing — a kind that injects but names a
// service (`openai`, `asaas`, …) is not an alternative for an arbitrary HTTP tool, it is a different
// API. This is what the unused-credential warning offers instead of only saying the credential is dead.
export const INJECTING_MECHANISM_KIND_IDS: string[] = SECRET_TYPES.filter(
  (s) => s.injection !== "none" && !s.service,
).map((s) => s.id);

export function secretTypeRequiresBaseUrl(
  id: string | null | undefined,
): boolean {
  return getSecretType(id)?.baseUrl === "required";
}

// Whether the kind has any use for a base URL at all. Required implies supported by construction —
// that is the whole reason the catalog declares one field and not two.
export function secretTypeSupportsBaseUrl(
  id: string | null | undefined,
): boolean {
  return getSecretType(id)?.baseUrl != null;
}

// The kinds that carry a base URL, in catalog order — the same shape `PARAM_NAME_KIND_IDS` has, and
// for the same reason: the refusal below can NAME the alternatives instead of only saying no.
export const BASE_URL_KIND_IDS: string[] = SECRET_TYPES.filter(
  (s) => s.baseUrl != null,
).map((s) => s.id);

// Whether a non-empty `baseUrl` on this kind must be REFUSED at the write boundary. Not the negation
// of `secretTypeSupportsBaseUrl`: an unknown kind answers false, like `secretTypeRefusesParamName`.
// The model path (`credentialBaseUrl ?? mc.baseURL`), vision, STT, TTS, HTTP tools and MCP read it
// without asking the kind, so a base URL a form never renders sends the provider key to that host.
// Only the embedding path asks (rag/documents.ts, `openai_compatible` only).
export function secretTypeRefusesBaseUrl(
  id: string | null | undefined,
): boolean {
  const type = getSecretType(id);
  return type != null && type.baseUrl == null;
}

// True for kinds whose VALUE is a server-managed JSON blob (created empty; see SecretType.managedBlob).
// Used by validateVaultValue to skip the field/string shape check for these kinds.
export function secretTypeIsManagedBlob(
  id: string | null | undefined,
): boolean {
  return !!getSecretType(id)?.managedBlob;
}

// OAuth credential kinds whose stored secret is a JSON object (not a plain string) carrying tokens
// that the runtime auto-refreshes before injecting as a bearer header — google_oauth and mcp_oauth.
// Callers in the tool-assembly + MCP-load path use this to (a) NOT read a string secret at load time
// and (b) resolve a fresh access token (refreshCredential) before connecting.
const MANAGED_OAUTH_KINDS = new Set<string>(["google_oauth", "mcp_oauth"]);

export function isManagedOAuthKind(kind: string | null | undefined): boolean {
  return kind != null && MANAGED_OAUTH_KINDS.has(kind);
}

// The grant a kind obtains its own token with, or null for every other kind.
export function secretTypeGrant(
  id: string | null | undefined,
): TokenGrant | null {
  return getSecretType(id)?.grant ?? null;
}

// Whether what this kind sends is an access token resolved at use (`resolveInjectableCredentialEntry`),
// never the value read off the entry: after a person's consent, or obtained by the credential itself.
export function handsOutAccessToken(kind: string | null | undefined): boolean {
  return isManagedOAuthKind(kind) || secretTypeGrant(kind) !== null;
}

// What a field that names a credential DOES with it, and so what the entry must be able to give:
//   apiKey        the plain string the request carries (model and its overrides, STT, TTS, vision).
//   injectable    via `resolveInjectableCredentialEntry`, which mints a FRESH token for managed
//                 OAuth kinds (HTTP tools, MCP connections, the contact authorization gate).
//   embeddingKey  `resolveEmbeddingStatus` also accepts an undeclared `{ apiKey, baseURL }` form, so
//                 it follows the `apiKey` KIND rule but is exempt from the VALUE rule.
// `neverOutbound` fails for all: an mcp_env in an API-key field would send a stdio token out.
// TODO: declare that form in the catalog, which removes `embeddingKey` (it changes key storage).
export type CredentialUse = "apiKey" | "injectable" | "embeddingKey";

// Whether an entry of this KIND can supply what a field of this USE reads: the one question the
// write boundary, config-health and the runtime all ask, so they cannot answer it differently.
// An unknown or null kind is the legacy `generic` escape hatch (a plain string, no injection rule):
// refusing those would break working installs over a catalog entry we removed.
export function secretTypeFits(
  kind: string | null | undefined,
  use: CredentialUse,
): boolean {
  const type = getSecretType(kind);
  if (!type) return true;
  if (type.neverOutbound) return false;
  if (use === "injectable") {
    // Mirrors resolveInjectableCredentialEntry: a kind that hands out a token resolves to it,
    // everything else has to already be the string.
    return handsOutAccessToken(type.id) || yieldsPlainString(type);
  }
  // `apiKey` and `embeddingKey` are the same question about the KIND; they differ only in whether
  // the stored VALUE is also held to it (see `valueRuleApplies`). A Basic pair is a plain string
  // and still never a key: a provider SDK would send `user:password` as a bearer token.
  return yieldsPlainString(type) && type.injection !== "basic";
}

// Whether this use reads a PLAIN KEY out of the entry, as opposed to resolving it through the
// injectable path. Two of the three do, and the difference matters twice: it is the kind rule below,
// and it is which of the two refusal sentences the write boundary throws. Those two were derived
// separately once — `use === "apiKey"` — and the day a third use appeared it silently told an
// operator that their `google_oauth` embedding key "is never sent outbound", which is false about
// that kind and about that field.
export function readsPlainKey(use: CredentialUse): boolean {
  return use !== "injectable";
}

// Whether a field of this use holds its credential's stored VALUE to the kind's declared shape, as
// opposed to only holding its KIND to the field's needs. Exactly one use says no, and the comment on
// `CredentialUse` says why.
export function valueRuleApplies(use: CredentialUse): boolean {
  return use !== "embeddingKey";
}

// Can this entry serve this field: the whole question in one place, asked by the write boundary, the
// import warning and config-health, which must not drift apart. `facts` is what the vault answers
// about one entry beyond its existence (`readVaultRefFacts`, or `listVaultInfos` for the console),
// never the secret itself.
export function credentialServes(
  facts: { kind: string | null; valueFitsKind: boolean },
  use: CredentialUse,
): boolean {
  return (
    secretTypeFits(facts.kind, use) &&
    (!valueRuleApplies(use) || facts.valueFitsKind)
  );
}

// Whether the stored VALUE is the shape its own KIND declares; the row can disagree with the catalog
// (an entry older than its kind, a write outside `validateVaultValue`). Deliberately asymmetric: a
// string-valued kind is checked strictly; a multi-field or managed-blob kind only for being an object,
// since the OAuth consent flows MERGE tokens into `google_oauth` and `mcp_oauth` values, and an exact
// field list would report every connected account as malformed.
export function secretValueFitsKind(
  kind: string | null | undefined,
  value: unknown,
): boolean {
  const type = getSecretType(kind);
  if (type && !yieldsPlainString(type)) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  return typeof value === "string" && value.length > 0;
}

// The two declarations that say the stored VALUE is not a string: a declared field list (the value
// is a multi-field object) and a server-managed blob. Kept as one predicate so a third declaration
// of the same idea has one place to be added.
function yieldsPlainString(type: SecretType): boolean {
  return !type.fields && !type.managedBlob && !type.operatorFields;
}

// Whether the kind's VALUE is an object with operator-chosen field names (`multi_field`), read by an
// HTTP tool one field at a time as `{{secret.<field>}}`.
export function secretTypeHasOperatorFields(
  id: string | null | undefined,
): boolean {
  return getSecretType(id)?.operatorFields === true;
}

// The most fields one `multi_field` credential holds. A bound, not a design: a gateway plus an API
// needs three, and the form renders one row per field.
export const MAX_OPERATOR_FIELDS = 20;
// The shortest value a `multi_field` field holds: responses are scrubbed of each value by its
// literal spelling, which is only safe for a value no ordinary text spells by accident.
export const MIN_OPERATOR_FIELD_CHARS = 8;

export function getSecretTypeFields(
  id: string | null | undefined,
): { key: string; masked?: boolean }[] | null {
  return getSecretType(id)?.fields ?? null;
}

// Concrete request mutation for a credential's kind + resolved secret. Returns null when the kind has
// no auto-injection (generic / unknown / empty secret) — the caller then falls back to the manual
// `{{secret}}` header placeholder. Header injections (header/bearer/basic) add a header; `query` adds
// a URL query parameter.
//
// For injection "header"/"query" on types with needsParamName=true, `paramName` (from the stored
// VaultEntry) is used as the effective name. When paramName is absent/empty for these types, returns
// null (auto-injection disabled — the operator has not configured a param name).
export type ResolvedInjection =
  | { target: "header"; name: string; value: string }
  | { target: "query"; name: string; value: string };

// A kind that must NEVER travel in an outbound HTTP request. `resolveSecretInjection` returns null
// for these AND for a kind with no injection rule at all, and a caller that falls back to a Bearer
// on null would send exactly these secrets to somebody else's endpoint. The two nulls mean opposite
// things: no rule is "use your default", never-outbound is "there is a rule and it says no". The
// catalogue says which, because deriving it from `injection: "none"` swept in `generic`, whose whole
// purpose IS that default — and reading the two as one silenced every contact of an operator using
// a generic credential.
export function isNonInjectableSecret(
  kind: string | null | undefined,
): boolean {
  return getSecretType(kind)?.neverOutbound === true;
}

// A kind with a `grant` sends its token in the header `paramName` names. `tokenPrefix` is what the
// entry's settings write before it: null means the convention, `Bearer` in Authorization and nothing
// in any other header.
export function resolveSecretInjection(
  kind: string | null | undefined,
  secret: string,
  paramName?: string | null,
  tokenPrefix?: string | null,
): ResolvedInjection | null {
  if (!secret) return null;
  const type = getSecretType(kind);
  if (!type) return null;
  if (type.grant) {
    const name = paramName || "Authorization";
    const prefix =
      tokenPrefix ?? (name.toLowerCase() === "authorization" ? "Bearer" : "");
    return {
      target: "header",
      name,
      value: prefix ? `${prefix} ${secret}` : secret,
    };
  }
  switch (type.injection) {
    case "bearer":
      return {
        target: "header",
        name: "Authorization",
        value: `Bearer ${secret}`,
      };
    case "basic":
      return {
        target: "header",
        name: "Authorization",
        value: `Basic ${secret}`,
      };
    case "header": {
      const effectiveName = type.name ?? paramName;
      return effectiveName
        ? { target: "header", name: effectiveName, value: secret }
        : null;
    }
    case "query": {
      const effectiveName = type.name ?? paramName;
      return effectiveName
        ? { target: "query", name: effectiveName, value: secret }
        : null;
    }
    default:
      return null;
  }
}
