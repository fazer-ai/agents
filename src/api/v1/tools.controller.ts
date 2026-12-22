import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tRanged } from "@/api/lib/ranged";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import { HTTP_STATUS_RANGE, ROW_ID_RANGE } from "@/lib/number-range";
import type { TenantContext } from "@/lib/tenancy";
import { MODEL_RESPONSE_CHAR_RANGE } from "@/modules/tool-definitions/response-template";
import {
  createToolDefinition,
  deleteToolDefinition,
  getToolDefinition,
  listToolDefinitions,
  type ToolDefinitionCreate,
  type ToolDefinitionUpdate,
  toolReferences,
  updateToolDefinition,
} from "@/modules/tool-definitions/service";
import {
  runToolTest,
  type ToolTestInput,
} from "@/modules/tool-definitions/test-run";

// The error catalog this controller's routes answer with. `bun i18n:extract` materialises
// src/api/locales/*.json from these lines and prunes anything nothing references, and
// `ErrorTranslationKey` (src/lib/errors.ts) makes a key that is missing here a type error at the
// throw site rather than an English sentence on a pt-BR caller's screen.
// translate('errors.toolConversationRefIntegrationInvalid', 'The conversation reference has to be for a generic webhook integration of this workspace.')
// translate('errors.toolConversationRefFieldReserved', 'The field name conversation_ref is reserved for the conversation reference the agent creates. Give the field another name.')
// translate('errors.toolProactiveFieldReserved', 'A field name cannot start with proactive. because that prefix reads the data of a proactive message. Give the field another name.')
// translate('errors.toolProactiveTokenInvalid', '{{token}} names no field of a proactive message. Write the field name after proactive., with no braces in it.')
// translate('errors.toolTestProactiveMissing', 'This tool uses the data of a proactive message, and a test run has none. Fill in: {{fields}}.')
// translate('errors.toolConversationRefIntegrationRequired', 'This tool sends the conversation reference (conversation_ref), so it has to name the generic webhook integration the reference is for.')
// translate('errors.toolSecretFieldWithoutCredential', 'A secret.<field> placeholder reads one field of a multi-field credential, and this tool has no credential attached. Attach the multi-field credential, or remove the placeholder.')
// translate('errors.toolSecretFieldNeedsMultiField', 'A secret.<field> placeholder reads one field of a multi-field credential, and the credential attached to this tool is of the "{{kind}}" type, which has no fields. Use the secret placeholder alone, or attach a multi-field credential.')
// translate('errors.toolSecretWholeOnMultiField', 'The credential attached to this tool has several fields, so the secret placeholder alone has no single value to send. Name the field instead (secret.<field>).')
// translate('errors.toolDefinitionNotFound', 'Tool definition not found.')
// translate('errors.toolActedWhenPathRequired', 'Choose the path in the response that shows the call acted.')
// translate('errors.toolActedWhenEqualsNeedsPath', 'An expected value needs a path in the response to compare with.')
// translate('errors.toolActedWhenInvalid', 'The turn review condition is invalid: a path is dot-separated keys with numeric array indexes, e.g. data.items.0.id.')
// translate('errors.toolMaxResponseCharsOutOfRange', 'The response limit must be a whole number from {{min}} to {{max}} characters, or empty for the default.')
// translate('errors.toolNameTaken', 'That tool name is already in use.')
// translate('errors.toolNameReserved', 'That name belongs to a built-in tool; choose another.')
// translate('errors.toolNameTakenForAgent', 'For agent "{{agent}}", {{holder}} already answers to "{{name}}". A rename never takes a name another tool of the agent has. Pick another name.')
// translate('errors.toolHolderHttp', 'the HTTP tool "{{name}}"')
// translate('errors.toolHolderCode', 'the code tool "{{name}}"')
// translate('errors.toolHolderIntegration', 'an action of the integration "{{name}}"')
// translate('errors.toolHolderMcp', 'a tool of the MCP connection "{{name}}"')
// translate('errors.toolHolderDocument', 'the document template "{{name}}"')
// translate('errors.toolHolderBuiltIn', 'a built-in tool')
// translate('errors.urlTemplateNotAUrl', 'The request URL must be an http(s) URL, or a path starting with / when the credential carries a base URL')
// translate('errors.urlTemplateNotHttp', 'The request URL must use http or https; {{protocol}} is not sent by this tool')
// translate('errors.urlTemplateOriginInterpolated', 'The request URL may not put a placeholder in the scheme, host or port: the origin is fixed when the tool is written')
// translate('errors.urlTemplateBaseOriginInterpolated', 'The base URL of the credential attached to this tool puts a placeholder in the scheme, host or port, so the request origin would change on every call. Keep the placeholder in the base URL path, or write a full request URL.')
// translate('errors.urlTemplateRelativeWithoutBase', 'A request URL starting with / takes its host from the credential base URL, and no credential here supplies one')

// Custom HTTP tool definitions (per-tenant). TENANT_ADMIN; the scoped service is the hard
// boundary. The deeper field validation lives in the service zod schema; the credential is a vault
// reference (never the secret itself).

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// Exported for the schema-drift guard in tests: every field the service create/update schema accepts
// must appear here, or Elysia's normalize silently strips it from the request body.
export const writeBody = t.Object({
  name: t.Optional(
    t.String({ description: "Tool name the agent sees when selecting tools." }),
  ),
  label: t.Optional(
    t.String({
      description:
        "Human-friendly display name; the identifier (name) is derived from it.",
    }),
  ),
  description: t.Optional(
    t.Union([t.String(), t.Null()], {
      description: "Tool description shown to the agent, or null to clear it.",
    }),
  ),
  method: t.Optional(
    t.Union(
      [
        t.Literal("GET"),
        t.Literal("POST"),
        t.Literal("PUT"),
        t.Literal("PATCH"),
        t.Literal("DELETE"),
      ],
      { description: "HTTP method used when the tool calls its endpoint." },
    ),
  ),
  urlTemplate: t.Optional(
    t.String({
      description:
        "Request URL template; {{param}}, {{context}} and {{secret}} placeholders are interpolated at call time. {{proactive.<field>}}, here and in the headers, the query and the body, is a field of the `data` your system sent with the latest proactive message of the conversation that the customer can still answer and that carries every field the tool uses. Without one the call is refused before the request. Single-brace {param} is accepted and normalized when it matches a declared input field or context variable.",
    }),
  ),
  allowedHosts: t.Optional(
    t.Array(t.String(), {
      description: "Hostnames the tool is permitted to call (SSRF allowlist).",
    }),
  ),
  headers: t.Optional(
    t.Record(t.String(), t.Unknown(), {
      description:
        "Static request headers; values may contain {{secret}} placeholders.",
    }),
  ),
  // `t.Unknown`, not `t.Record`: the record schema REBUILDS the map, so a field named
  // `__proto__` becomes the object's prototype on the way in, the service's refusal
  // (code-tools/service.ts) judges a schema the caller never sent, and the tool saves with the
  // declared argument missing. The shape is still described here and validated by the service's zod.
  inputSchema: t.Optional(
    t.Unknown({
      description:
        'Input fields the agent supplies, as a compact map: {"field": {"type": "string"|"integer"|"number"|"boolean"|"enum"|"array"|"object", "required"?, "description"?, "enumValues"?, "itemType"?}}. Standard JSON Schema ({"properties", "required"}) is accepted and converted to this shape on write.',
    }),
  ),
  outputSchema: t.Optional(
    t.Record(t.String(), t.Unknown(), {
      description:
        'How this tool\'s response should read by the time it reaches the model: {"mode": "template", "template": "**{{razao_social}}** — {{municipio}}\nStatus: {{situacao}}"}. A token is a dot-separated path into the response body, with a number for a list position (data.items.0.name); a path that does not resolve renders "(not returned)" and is reported on the tool stage. A list of unknown length renders through a block: {{#each items}}- {{name}}\n{{/each}} repeats its content per item, paths inside it are relative to the item, {{.}} is the item itself, blocks do not nest, and at most 50 items render, fewer when they would not fit the clip, with the rest counted. Rendered before the response is clipped, so a field past the clip is reachable. Omitted (or any other shape) hands the model the raw body, clipped, which is the old behaviour.',
    }),
  ),
  query: t.Optional(
    t.Record(t.String(), t.Unknown(), {
      description:
        "Query-string params (any method); values may contain {{param}}/{{context}}/{{secret}} placeholders.",
    }),
  ),
  // Deliberately a permissive Record, not a union of the three body modes: Elysia's `normalize`
  // STRIPS what a schema does not declare (see the riskTier case in tools-controller.test.ts), so a
  // body in an unsupported shape would come back 200 with `body: {}`, silently emptied. Passing it
  // through intact lets the service refuse it with a message that says what to write instead.
  body: t.Optional(
    t.Record(t.String(), t.Unknown(), {
      description:
        'Request body. `{"mode":"kv","rows":[{"key":…,"value":…}]}` assembles a flat JSON payload from the rows; `{"mode":"raw","raw":"…"}` sends the template as written, which is how a NESTED payload is built. In both, {{param}}, {{context}} and {{secret}} placeholders are interpolated at call time, and single-brace {param} is normalized when it matches a declared input field or context variable. `{}` (or absent) is the legacy fallback and does NOT mean an empty request: it assembles the payload from the declared input fields. For an empty JSON payload use `{"mode":"kv","rows":[]}`; for no body content at all, `{"mode":"raw","raw":""}`. Any other shape is refused: a plain JSON object reads like a template and is not one — it would be discarded and the request sent assembled from the declared input fields instead.',
    }),
  ),
  credentialRef: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Vault reference (`vault:<id>`, from GET /v1/vault) for the credential. Never the secret itself, and never an entry name; null for none.",
    }),
  ),
  enabled: t.Optional(
    t.Boolean({ description: "Whether the tool is available to agents." }),
  ),
  expectedStatuses: t.Optional(
    t.Array(tRanged(HTTP_STATUS_RANGE), {
      description:
        "HTTP statuses this tool treats as ordinary results instead of integration failures (e.g. [404] for a lookup where 'not found' is data). The model receives the same 'HTTP <status>' text either way; only the log level and the alert dispatch change. Empty (the default) keeps every non-2xx a failure. 2xx entries are dropped on save.",
    }),
  ),
  appointment: t.Optional(
    t.Union([t.Record(t.String(), t.Unknown()), t.Null()], {
      description:
        'What this tool\'s RESPONSE says about an appointment, so the platform can hold follow-ups while the booking stands and can remind ahead of it. Omit or null when the tool has nothing to do with appointments. Shape: {action:"book"|"cancel", idPath, startPath (book only), provider?, summaryPath?, reminderOffsetsHours?(hours before the start, e.g. [24,1]; at most 5, clamped to 1-8760h; absent arms no reminder), askConfirmationOnLast?}. A path is dot-separated keys, a numeric segment indexing an array: "data.items.0.id". The id has to be the same one the CANCEL tool answers with. `provider` names the booking system these ids belong to (lowercase slug, e.g. "feegow"): only needed when a tenant has MORE THAN ONE booking system, since an id is unique only within the system that issued it. The book and cancel tools of the same system must carry the SAME provider, or the cancel reaches no record. Reserved: "google_calendar".',
    }),
  ),
  actedWhen: t.Optional(
    t.Union(
      [
        t.Object(
          {
            path: t.Optional(t.String()),
            equals: t.Optional(t.String()),
          },
          { additionalProperties: false },
        ),
        t.Null(),
      ],
      {
        description:
          'How this tool\'s RESPONSE says the call acted, so a turn review rule may name it (guardrails.turnReview.rules[].unlessTools). {"path":"data.status","equals":"confirmed"}: a 2xx whose JSON body has that value at that path (compared as JSON text, so true reads "true"). Without `equals`, the path only has to be present and not null or empty. `path` is required unless the tool declares an `appointment`, whose id in a 2xx response is then enough (`{}`). A status declared in `expectedStatuses` never counts. null turns it off.',
      },
    ),
  ),
  conversationRefIntegrationId: t.Optional(
    t.Union([t.String(), tRanged(ROW_ID_RANGE), t.Null()], {
      description:
        "The GENERIC (generic webhook) integration instance this tool hands `{{conversation_ref}}` for: an opaque handle to the current conversation, stable per (instance, conversation), that the operator's own system later sends back to that instance's webhook as `conversation_ref` to make the agent speak into this conversation. Required when any template of the tool uses `{{conversation_ref}}`, refused otherwise; null clears it. A tool using the variable refuses to run where there is no conversation (the playground, the test endpoint).",
    }),
  ),
  ackEnabled: t.Optional(
    t.Boolean({
      description:
        "Whether the tool sends an acknowledgement message before executing.",
    }),
  ),
  maxResponseChars: t.Optional(
    t.Union([tRanged(MODEL_RESPONSE_CHAR_RANGE), t.Null()], {
      description:
        "How many characters of this tool's response the model receives: the raw body, or the rendered response template, is cut there with `…[truncated]`, and one value inside a template may take all but 2000 of it. Null or absent is the default, 4000.",
    }),
  ),
  silenceTruncationAlert: t.Optional(
    t.Boolean({
      description:
        "Whether a clip of this tool's response stops alerting. A clip is always written to the flow log as `response_clipped`; on, that line is `info` instead of `warn`, so no alert channel is paged for it. For a tool whose response is expected to be cut (a search that returns the first N results). Every other warning of the tool still alerts. Default false.",
    }),
  ),
  sensitive: t.Optional(
    t.Boolean({
      description:
        "Whether nothing this tool is handed or answers is recorded. On, the flow log keeps the call's line (name, status, duration, result size) and never its arguments or result, whatever the agent's `settings.observability.logToolValues` says, and the Langfuse spans that carry its call or its result are sent with their input and output redacted, whatever the tenant's `sendContent` says. The agent still receives the result. Default false.",
    }),
  ),
  ackMessage: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Acknowledgement message shown before the call, or null for the default.",
    }),
  ),
});

// The CREATE route's own body. `writeBody` describes a PATCH, where every field is optional; a POST
// borrowing it lets a request missing a required field through the transport, and the service's
// `ZodError` (src/app.ts has no branch for it) answers 500 about a field the caller owns. Composed
// from `writeBody`, so the descriptions and the field list stay in one place. WHICH fields are
// required is not written twice: tests/api/v1/write-body-required.test.ts derives that set from the
// service's create schema and fails if the two drift.
const CREATE_REQUIRED = [
  "name",
  "label",
  "urlTemplate",
  "allowedHosts",
] as const;
const createBody = t.Composite([
  t.Omit(writeBody, CREATE_REQUIRED),
  t.Required(t.Pick(writeBody, CREATE_REQUIRED)),
]);

export const toolsController = new Elysia({
  prefix: "/v1/tools",
  tags: ["Resources"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      tools: await listToolDefinitions(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List tools",
        "List all custom HTTP tool definitions for the current tenant.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      tool: await getToolDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get tool",
        "Fetch a single custom HTTP tool definition by id.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: t.String({
          description: "Tool definition id (BigInt as a string).",
        }),
      }),
    },
  )
  .get(
    "/:id/references",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      references: await toolReferences(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List tool references",
        "Returns which agents have granted this tool, so the UI can warn before deletion.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: t.String({
          description: "Tool definition id (BigInt as a string).",
        }),
      }),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      tool: await createToolDefinition(
        ctxOrThrow(tenantContext),
        body as ToolDefinitionCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create tool",
        "Create a custom HTTP tool definition for the current tenant.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      body: createBody,
    },
  )
  // Run the definition on screen, unsaved, against the real API: the loop that makes a response
  // template writable. It goes out through the same `buildHttpTool` a turn uses, so
  // every guard is the same code; see `modules/tool-definitions/test-run.ts` for why that matters
  // and for what is deliberately NOT wired (no appointment registration, no customer ack).
  .post(
    "/test",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      result: await runToolTest(
        ctxOrThrow(tenantContext),
        body as unknown as ToolTestInput,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Test a tool definition",
        "Issues one real request for the supplied, unsaved HTTP tool definition and returns the provider's raw response next to the exact text the model would receive. The allowlist, SSRF guard, redirect refusal and timeout of a saved tool apply, the request headers are never echoed back and no appointment is registered.",
      ),
      // 502 and 504 are ROUTINE here, not exceptional: this endpoint's whole job is to call a
      // third-party API the operator has just typed the address of, so a name that does not resolve
      // and a provider that does not answer are among its ordinary outcomes. A contract that
      // described only 4xx would have generated clients treating them as protocol violations.
      response: errors(
        [400, "The definition is refused."],
        401,
        403,
        404,
        422,
        [
          502,
          "The provider could not be reached, or its response broke off after it answered, in which case the request may have had effects.",
        ],
        [
          504,
          "The provider did not finish its response within the runtime's timeout, which covers the whole response, so a request that changes state may have been applied. Check before retrying it.",
        ],
      ),
      body: t.Object({
        definition: t.Object({
          name: t.Optional(t.String()),
          method: t.Optional(t.String()),
          urlTemplate: t.String({
            description:
              "Absolute URL template, or a path when the credential carries a base URL.",
          }),
          allowedHosts: t.Optional(t.Array(t.String())),
          headers: t.Optional(t.Record(t.String(), t.Unknown())),
          // Same reason as writeBody's: a record schema rebuilds the map.
          inputSchema: t.Optional(t.Unknown()),
          query: t.Optional(t.Record(t.String(), t.Unknown())),
          body: t.Optional(t.Record(t.String(), t.Unknown())),
          credentialRef: t.Optional(t.Union([t.String(), t.Null()])),
          expectedStatuses: t.Optional(t.Array(tRanged(HTTP_STATUS_RANGE))),
          outputSchema: t.Optional(t.Record(t.String(), t.Unknown())),
          maxResponseChars: t.Optional(
            t.Union([tRanged(MODEL_RESPONSE_CHAR_RANGE), t.Null()]),
          ),
        }),
        args: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "Values for the AI-filled fields, as the model would have supplied them.",
          }),
        ),
        context: t.Optional(
          t.Record(t.String(), t.String(), {
            description:
              "Values for the conversation/contact placeholders. A tool that uses `proactive.<field>` needs a value for each, under that name. Names outside the runtime's own list are ignored.",
          }),
        ),
      }),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      tool: await updateToolDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as ToolDefinitionUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update tool",
        "Update fields of a custom HTTP tool definition.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({
        id: t.String({
          description: "Tool definition id (BigInt as a string).",
        }),
      }),
      body: writeBody,
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params }) => {
      await deleteToolDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Delete tool", "Delete a custom HTTP tool definition."),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: t.String({
          description: "Tool definition id (BigInt as a string).",
        }),
      }),
    },
  );
