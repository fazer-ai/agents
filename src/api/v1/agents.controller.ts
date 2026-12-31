import { Elysia, t } from "elysia";
import { currentLocale } from "@/api/lib/i18n";
import {
  binaryResponse,
  doc,
  errors,
  successResponses,
} from "@/api/lib/openapi";
import { parseQueryText } from "@/api/lib/query-filters";
import { confirmStepUp, STEP_UP_PASSWORD_DESCRIPTION } from "@/api/lib/step-up";
import { uploadedFile } from "@/api/lib/uploaded-file";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import config from "@/config";
import { requireDbId } from "@/lib/db-id";
import {
  AppError,
  ForbiddenError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import { readAgentConfigHealth } from "@/modules/agents/config-health-read";
import { readLimitsConfig } from "@/modules/agents/limits";
import type { AgentMode } from "@/modules/agents/mode";
import {
  AGENT_KINDS,
  AGENT_MODES,
  type AgentCreate,
  type AgentUpdate,
  cloneAgent,
  createAgent,
  deleteAgent,
  getAgent,
  getAgentToolSelections,
  listAgentsPaged,
  replaceAgentToolSelections,
  type ToolGrantInput,
  updateAgentAndGrants,
} from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { readAvailabilityConfig } from "@/modules/availability/away";
import { listOutOfOfficeInboxes } from "@/modules/chatwoot/management";
import {
  previewAgentStop,
  releaseStoppedAgent,
} from "@/modules/conversations/held-preview";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import { readAgentFullDetailUsage } from "@/modules/flowlog/full-detail";
import {
  GUARDRAIL_HEALTH_WINDOW_HOURS,
  guardrailHealthWindowStart,
  readGuardrailHealth,
} from "@/modules/guardrails/health";
import { readAgentGoogleIssues } from "@/modules/integrations/google-mcp/agent-health";
import { listProviderModels } from "@/modules/models/service";
import { getPlaygroundMedia } from "@/modules/playground/media";
import {
  estimateCallFloor,
  listPlaygroundTools,
  runPlaygroundAudioTurn,
  runPlaygroundExtract,
  runPlaygroundFileTurn,
  runPlaygroundFollowup,
  runPlaygroundTranscribe,
  runPlaygroundTurn,
} from "@/modules/playground/service";
import {
  deletePlaygroundSession,
  getPlaygroundSessionTurns,
  getPlaygroundSessionUsage,
  listPlaygroundSessions,
  startPlaygroundThread,
} from "@/modules/playground/sessions";
import { listTtsOptions } from "@/modules/tts/listing";
import { issuePlaygroundCallTicket } from "@/modules/voice-call/playground";
import { setUpAgentCalls } from "@/modules/voice-call/setup";

// translate('errors.agentConfirmMismatch', 'The agent name does not match')
// translate('errors.agentModifiedElsewhere', 'This agent was changed somewhere else. Reload it and try again.')
// translate('errors.agentObservesInboxes', 'This agent observes inboxes. Remove it as an observer first.')
// translate('errors.agentNotRunnable', 'This agent has no runnable model configured.')
// translate('errors.voiceAgentMonitoring', 'A calls agent cannot be in monitoring mode.')
// translate('errors.agentAnswersCalls', 'This agent answers the calls of an inbox. Take it off the inbox first.')
// translate('errors.audioTooLarge', 'Audio file is too large')
// translate('errors.baseUrlRequired', 'A base URL is required for this provider.')
// translate('errors.credentialRequired', 'A credential is required to list provider models.')
// translate('errors.credentialNotUsable', 'This credential did not provide an API key: it may be missing, empty, or of a type this provider cannot use.')
// translate('errors.emptyMessage', 'The message is empty.')
// translate('errors.fileTooLarge', 'File is too large')
// translate('errors.invalidAgentExport', 'This file is not a valid agent export.')
// translate('errors.invalidModelConfig', 'The model configuration must be an object.')
// translate('errors.invalidModelConfigDetail', 'The model configuration is not valid: {{reason}}')
// translate('errors.modelConfigModelRequired', 'model is required for this provider')
// translate('errors.modelConfigReasoningOpenaiOnly', 'reasoningEffort is only supported on the "openai" provider, not "{{provider}}"')
// translate('errors.modelConfigPromptCacheProviders', '{{field}} is only supported on the {{providers}} providers, not "{{provider}}"')
// translate('errors.modelConfigPromptCache1hAnthropicOnly', '{{field}} "1h" is only supported on the "anthropic" provider, not "{{provider}}": its usage does not say which writes were 1h, so they could not be priced')
// translate('errors.modelConfigConversationTtlAfterPrefix', 'promptCacheConversationTtl "{{conversationTtl}}" needs promptCacheTtl "{{prefixTtl}}": a longer cache TTL cannot follow a shorter one')
// translate('errors.modelConfigValidatorSaid', '{{path}}: the validator answered "{{detail}}"')
// translate('errors.promptConditionSyntax', '{{field}}, line {{line}}: a conditional block is malformed or not closed. To write {% as text, put a space between the two characters.')
// translate('errors.promptConditionTag', '{{field}}, line {{line}}: the tag {{name}} is not allowed. Conditional blocks take only if, elsif, else and unless, closed by endif or endunless.')
// translate('errors.promptConditionExpression', '{{field}}, line {{line}}: a condition cannot use filters (|), ranges or brackets. Compare a name with a value, as in contato.plano == "pro".')
// translate('errors.promptConditionVariable', '{{field}}, line {{line}}: {{name}} is not a name a condition can read. Use contato.<key>, conversa.<key>, hoje, agora, canal or dentro_do_horario.')
// translate('errors.promptConditionAttribute', '{{field}}, line {{line}}: {{name}} is not selected in Data in context. Select the attribute there, or remove it from the condition.')
// translate('errors.promptConditionUnavailable', '{{field}}, line {{line}}: {{name}} has no value in this text. A WhatsApp template only knows hoje and agora.')
// translate('errors.promptConditionLimit', '{{field}}: more than {{max}} conditional tags.')
// translate('errors.promptTooLong', 'System prompt is too long: {{len}} characters (limit {{max}}).')
// translate('errors.providerModelsFailed', '{{provider}} refused the list request (status {{status}}).')
// translate('errors.providerListUnexpectedResponse', '{{provider}} answered the list request in an unexpected format.')
// translate('errors.providerListUnreachable', 'Could not reach {{provider}} to list the options')
// translate('errors.sessionNotFound', 'Playground session not found.')
// translate('errors.playgroundTurnFailed', 'The turn failed on the server. The cause is in the server log, under the id of this turn.')
// translate('errors.serviceWindowKind', '{{where}}: not a proactive kind ({{kinds}}).')
// translate('errors.serviceWindowReminderOffset', '{{where}}: the key is a reminder offset in hours.')
// translate('errors.serviceWindowReminderChoice', '{{where}}: not a template choice ({ name, language, params, … }).')
// translate('errors.serviceWindowAppointmentVar', '{{where}}: {{placeholder}} is an appointment placeholder, and only appointment reminders have an appointment.')
// translate('errors.serviceWindowTemplateBlankBody', '{{where}}: body parameter {{index}} of template "{{name}}" is blank.')
// translate('errors.serviceWindowTemplateBlankHeader', '{{where}}: header parameter {{index}} of template "{{name}}" is blank.')
// translate('errors.serviceWindowReminderOffsetRepeated', '{{where}}: another key already names the reminder {{hours}} hours before.')
// translate('errors.serviceWindowTemplateNotFound', '{{where}}: template "{{name}}" is not an approved template of this agent\'s inbox.')
// translate('errors.serviceWindowTemplateLanguage', '{{where}}: template "{{name}}" has no "{{language}}" version (available: {{available}}).')
// translate('errors.serviceWindowTemplateBodyCount', '{{where}}: template "{{name}}" takes {{want}} body parameter(s), {{got}} configured.')
// translate('errors.serviceWindowTemplateHeaderCount', '{{where}}: template "{{name}}" takes {{want}} header parameter(s), {{got}} configured.')
// translate('errors.serviceWindowTemplateMediaHeader', '{{where}}: template "{{name}}" has a {{format}} header, which proactive sends do not fill.')
// translate('errors.serviceWindowTemplateButtonCount', '{{where}}: template "{{name}}" has {{want}} button(s), {{got}} configured.')
// translate('errors.serviceWindowTemplateButtonNeedsSuffix', '{{where}}: button {{index}} ("{{text}}") of template "{{name}}" needs the end of its URL.')
// translate('errors.serviceWindowTemplateButtonTakesNone', '{{where}}: button {{index}} ("{{text}}") of template "{{name}}" takes no parameter.')
// translate('errors.serviceWindowTemplateAuthentication', '{{where}}: template "{{name}}" is an authentication (one-time code) template, which proactive messages cannot use.')
// translate('errors.settingsTextTooLong', 'The text in {{field}} is too long: {{len}} characters (limit {{max}}).')
// translate('errors.invalidSignatureSwitch', '`signature.enabled` must be true or false, not {{got}}. Send the whole signature block to change it.')
// translate('errors.settingsBlocksDropped', 'This `settings` would delete what this agent has configured under {{blocks}}, because it replaces the whole object. Add what is missing, or pass `settingsMode: "replace"` to say it is complete.')
// translate('errors.invalidSignatureChoice', '`signature.{{field}}` must be one of {{allowed}}, not {{got}}. Send the whole signature block to change it.')
// translate('errors.invalidSettingsValue', '`{{field}}` expects {{expected}}, not {{got}}. The agent would ignore that value and use its default, so it is not stored.')
// translate('errors.settingsExpectedOneOf', 'one of {{values}}')
// translate('errors.settingsExpectedType', 'a value of type {{type}}')
// translate('errors.settingsExpectedWholeNumber', 'a whole number')
// translate('errors.settingsExpectedAtLeast', 'a number of at least {{min}}')
// translate('errors.settingsExpectedGreaterThan', 'a number greater than {{min}}')
// translate('errors.settingsExpectedAtMost', 'a number of at most {{max}}')
// translate('errors.settingsExpectedLessThan', 'a number less than {{max}}')
// translate('errors.settingsExpectedPattern', 'a value matching {{pattern}}')
// translate('errors.settingsExpectedValid', 'a valid value')
// translate('errors.settingsExpectedMaxChars', 'a text of at most {{max}} characters')
// translate('errors.settingsExpectedNotEmpty', 'a text that is not empty')
// translate('errors.settingsExpectedRegex', 'a regular expression that compiles')
// translate('errors.settingsExpectedHttpUrl', 'an http(s) URL')
// translate('errors.settingsExpectedTurnRuleTool', 'a product tool, or one of your HTTP tools that declares when it acted')
// translate('errors.unknownSettingsField', 'Unknown field `{{field}}`: it no longer exists, so it is not stored. Remove it from the request.')
// translate('errors.debugWindowTooLong', 'The log debug mode can be armed for at most {{hours}}h at a time.')
// translate('errors.invalidToolPrecondition', '`{{tool}}` has an invalid precondition: every condition is a customer choice or names an attribute scope and key, and a list holds 1 to 10 conditions.')
// translate('errors.decisionArgRequired', 'Rule {{rule}}: `{{tool}}` requires the argument `{{arg}}`. Give it a fixed value or a field to fill it from.')
// translate('errors.decisionArgUnknown', 'Rule {{rule}}: `{{tool}}` has no argument `{{arg}}`.')
// translate('errors.decisionArgType', 'Rule {{rule}}: the value of `{{arg}}` is not of the type `{{tool}}` takes for it.')
// translate('errors.decisionArgSourceType', 'Rule {{rule}}: the field that fills `{{arg}}` is not of the type `{{tool}}` takes for it.')
// translate('errors.decisionToolUnknown', 'Rule {{rule}}: there is no tool named `{{tool}}`.')
// translate('errors.contactFieldNotInContext', 'A contact field the agent may update must also be in its context: {{fields}}.')
// translate('errors.invalidContactAuthRule', 'The contact authorization rule is invalid: a list needs 1 to 500 entries, phones with 8 to 15 digits (country code included) and identifiers up to 200 characters; an attribute rule needs a scope and a key; a conversation type is group or individual; a label is not empty; all or any holds 1 to 10 of those, never another all or any; the effect, on the rule only, is serve or exclude.')
// translate('errors.retiredLabelSetting', '`settings.{{key}}` was retired: say which labels exist and which exclude each other in the `set_labels` usage guidance.')
// translate('errors.tooManyProtectedLabels', '`Labels off limits` takes at most {{max}} labels.')
// translate('errors.tooManyAllowedLabels', '`Labels it may add` takes at most {{max}} labels.')
// translate('errors.protectedResolveLabel', '`Labels on close` cannot hold a label `set_labels` keeps off limits: {{labels}}. Take it out of one of the two lists.')
// translate('errors.halfConfiguredFallback', 'The fallback provider is only half configured: {{missing}} is missing.')
// translate('errors.sttCredentialMissing', 'The transcription credential was not found.')
// translate('errors.sttFailed', 'Transcription failed: {{detail}}')
// translate('errors.sttNotConfigured', 'Speech-to-text is not configured for this workspace.')
// translate('errors.toolGrantDuplicate', 'This agent already has a {{source}} tool grant.')
// translate('errors.toolGrantIdInvalid', '{{field}} must be a numeric id.')
// translate('errors.toolGrantIdRequired', '{{field}} is required.')
// translate('errors.toolGrantToolNotInIntegration', 'The tool {{tool}} is not available for the {{integration}} integration.')
// translate('errors.toolGrantUnknownSource', 'Unknown tool source: {{source}}.')
// translate('errors.toolGrantUnknownTool', 'Unknown {{source}} tool: {{tool}}.')
// translate('errors.unknownProvider', 'Unknown {{capability}} provider: {{provider}}.')
// translate('errors.unsupportedAudioType', 'Unsupported audio type')
// translate('errors.visionCredentialMissing', 'Vision credential not found')
// translate('errors.visionFailed', 'Image/document extraction failed')
// translate('errors.visionNotConfigured', 'Image/document reading is not configured')
// translate('errors.spendCeilingReached', 'The playground token ceiling for this month has been reached. Raise it in Settings or wait for the next month.')
// translate('errors.clientSpendCeilingReached', 'The client channel spend ceiling for this month has been reached. Raise it in Settings or wait for the next month.')
// translate('errors.threadNotFound', 'Thread not found.')
// translate('errors.agentClientTurnRunning', 'A conversation of this agent in an embedded app is running right now. Try again in a moment.')
// translate('errors.clientContextTooLarge', 'The page context is too large: {{max}} characters at most.')
// translate('errors.clientTurnInProgress', 'Another request is still running on this conversation. Try again in a moment.')
// translate('errors.clientTurnClaimLost', 'This request lost the conversation to another one and was stopped. Send it again.')
// translate('errors.clientTurnAwaitingAnswers', 'This conversation is waiting for the answers to its tool calls. Send them first.')
// translate('errors.clientTurnNothingWaiting', 'No tool call is waiting for an answer in this conversation.')
// translate('errors.clientTurnUnknownCall', 'No pending tool call has the id {{id}}.')
// translate('errors.clientTurnUndeclaredTool', 'The pending call to {{tool}} is to a tool this request does not declare.')

// Agent config REST surface (one of the three transports; MCP prompt_get/set + UI project over
// the same service). Config management is TENANT_ADMIN; the scoped service is the hard boundary.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// Parses the optional optimistic-concurrency precondition from the request body. Exported for direct
// unit testing of the boundary contract: a missing/blank/UNPARSEABLE value yields `undefined`, which
// the service treats as "no precondition" (last-write-wins). That degrade-on-garbage is deliberate
// (the precondition is opt-in; REST/MCP omit it), but a client that serializes a malformed timestamp
// silently loses the overwrite protection, so the editor must always send a real ISO date.
export function parseExpectedUpdatedAt(
  s: string | undefined,
): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

// Splits the optimistic-concurrency precondition out of the PATCH body BEFORE it reaches the service.
// `agentUpdateSchema` is a strict zod object (rejects unknown keys), so forwarding the raw body with
// `expectedUpdatedAt` still on it fails with `unrecognized_keys`: the precondition must travel as an
// opt, never as a patch field. Exported so the split is unit-tested directly.
export function splitAgentUpdateBody(
  body: AgentUpdate & { expectedUpdatedAt?: string; settingsMode?: "replace" },
): {
  patch: AgentUpdate;
  expectedUpdatedAt: Date | undefined;
  settingsMode: "replace" | undefined;
} {
  // Both are about the WRITE, not the agent, so both come off the patch: the strict update
  // schema refuses an unrecognized key.
  const { expectedUpdatedAt, settingsMode, ...patch } = body;
  return {
    patch: patch as AgentUpdate,
    expectedUpdatedAt: parseExpectedUpdatedAt(expectedUpdatedAt),
    settingsMode,
  };
}

// Live, non-persisted playground override (the "edit live" popup): the unsaved prompt/model/settings
// draft. The secret never travels: modelConfig carries only a credentialRef, resolved server-side.
// Elysia normalizes `draft` against this schema, so a field missing HERE is silently stripped and
// the turn runs against the saved config. `PlaygroundDraft` derives from this object so the two
// cannot drift: a draft field declared in TypeScript alone does not travel over the wire.
export const playgroundDraftSchema = t.Object({
  systemPrompt: t.Optional(
    t.String({ maxLength: config.agent.promptMaxChars }),
  ),
  // The Availability picker's current value ("" = none). Semantic validation lives at the one place
  // that resolves it (prepare.ts: digits only, scoped read, anything else reads as no schedule).
  businessHoursId: t.Optional(t.String({ maxLength: 20 })),
  modelConfig: t.Optional(t.Record(t.String(), t.Unknown())),
  settings: t.Optional(t.Record(t.String(), t.Unknown())),
  // Playground tool-simulation: tool name → canned result (overrides any real/simulated execution).
  toolMocks: t.Optional(t.Record(t.String(), t.String({ maxLength: 10_000 }))),
  // Playground prompt-variable simulation: context-var name → value ({{nome_contato}} etc., which
  // resolve empty without a real conversation). Resolved server-side into the prompt interpolation.
  promptVars: t.Optional(t.Record(t.String(), t.String({ maxLength: 500 }))),
  // Playground time simulation: an offset-less wall-clock ("YYYY-MM-DDTHH:mm") that overrides the
  // current time for every {{hora_atual}}/{{data_atual}}/… variable, in the agent's timezone.
  promptNow: t.Optional(t.String({ maxLength: 40 })),
});

type PlaygroundDraft = typeof playgroundDraftSchema.static;

// The playground turn/follow-up request bodies, exported so the wire contract is TESTED rather than
// mirrored: a field that exists in TypeScript but not here is stripped by Elysia's normalize before
// the handler runs, and a test that copies the schema validates its own copy.
export const playgroundTurnBodySchema = t.Object({
  message: t.String({
    minLength: 1,
    maxLength: 10_000,
    description: "The user message to send to the agent.",
  }),
  threadId: t.Optional(
    t.String({
      description:
        "Playground thread id, shaped tenantId:playground:agentId:uuid. Honored only when it matches this tenant and agent; otherwise a fresh thread is started.",
    }),
  ),
  draft: t.Optional(playgroundDraftSchema),
  forceAudio: t.Optional(
    t.Boolean({
      description:
        "Force an audio (TTS) reply for this turn regardless of the saved mode.",
    }),
  ),
  guardrails: t.Optional(
    t.Boolean({
      description:
        "Run the agent's guardrails over this turn (default true). Off skips the screening model call entirely.",
    }),
  ),
});

export const playgroundFollowupBodySchema = t.Object({
  threadId: t.Optional(
    t.String({
      description:
        "Playground thread id, shaped tenantId:playground:agentId:uuid, on which to simulate the follow-up.",
    }),
  ),
  context: t.Optional(
    t.String({
      maxLength: 1000,
      description: "Optional extra context to pass to the follow-up turn.",
    }),
  ),
  draft: t.Optional(playgroundDraftSchema),
  guardrails: t.Optional(
    t.Boolean({
      description:
        "Run the agent's guardrails over the simulated follow-up (default true).",
    }),
  ),
});

// `draft` rides the multipart request as a JSON string. Elysia's multipart parser auto-parses any
// field whose value starts with `{`/`[` and is valid JSON (see adapter/web-standard formData), so a
// well-formed draft arrives already as an object; a malformed one stays a string. Accept both and
// degrade to "no override" on bad input (the turn then runs against the saved config).
function parseDraft(
  raw: string | PlaygroundDraft | undefined,
): PlaygroundDraft | undefined {
  if (!raw) return undefined;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as PlaygroundDraft;
  } catch {
    return undefined;
  }
}

// Arbitrary text (a transcription / extraction) that might start with `{`/`[`, which Elysia's
// multipart parser would auto-parse into an object (see parseDraft). The client sends it JSON-encoded
// (always a quoted string, so it is never auto-parsed) and it is decoded back here. Malformed ⇒
// undefined (the turn then re-derives the value server-side instead of reusing it).
function decodeMultipartText(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const v = JSON.parse(raw);
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

// A boolean that rides multipart as a string. ABSENT stays absent: the default for this flag lives
// in the service (`screensThisTurn`), and coercing an omitted field to `true` here would put a
// second copy of it on the two endpoints that happen to use multipart, where a change to the real
// one would never reach. Only an explicit "false" is a decision.
export function decodeMultipartFlag(raw: unknown): boolean | undefined {
  return raw === undefined ? undefined : raw !== "false";
}

// The extract-only step reports one of three kinds; only these are honored as a precomputed value.
function decodeExtractKind(
  raw: unknown,
): "image" | "document" | "unsupported" | undefined {
  return raw === "image" || raw === "document" || raw === "unsupported"
    ? raw
    : undefined;
}

// One grant as the editor sends it, for the save and for the estimate of an unsaved set.
const ToolGrantBody = t.Object({
  source: t.Union(
    [
      t.Literal("NATIVE"),
      t.Literal("RAG"),
      t.Literal("HTTP"),
      t.Literal("MCP"),
      t.Literal("INTEGRATION"),
      t.Literal("DOCUMENT"),
      t.Literal("CODE"),
      t.Literal("DATA_TABLE"),
    ],
    {
      description:
        "Grant source: NATIVE (built-in tools), RAG (knowledge bases), HTTP (custom tool), MCP (MCP server connection), INTEGRATION (integration instance), DOCUMENT (document template), CODE (operator-authored code tool), or DATA_TABLE (data table the agent looks up).",
    },
  ),
  toolDefinitionId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Tool definition id (BigInt string) for NATIVE or HTTP grants, or null.",
    }),
  ),
  mcpServerConnectionId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "MCP server connection id (BigInt string) for MCP grants, or null.",
    }),
  ),
  integrationInstanceId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Integration instance id (BigInt string) for INTEGRATION grants, or null.",
    }),
  ),
  documentTemplateId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Document template id (BigInt string) for DOCUMENT grants, or null.",
    }),
  ),
  codeToolDefinitionId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description: "Code tool id (BigInt string) for CODE grants, or null.",
    }),
  ),
  dataTableId: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Data table id (BigInt string) for DATA_TABLE grants, or null.",
    }),
  ),
  knowledgeBaseIds: t.Optional(
    t.Array(t.String(), {
      description:
        "Knowledge-base ids (BigInt strings) for a RAG grant; the bases the agent may search.",
    }),
  ),
  enabledTools: t.Optional(
    t.Array(t.String(), {
      description:
        "Subset of tool names to enable within the source; omit to enable the source's full set.",
    }),
  ),
});

// translate('errors.agentImportTimedOut', 'The import ran out of time and nothing was imported. The file may be too large, or another change to the tables of this account was still running. Try again in a moment. If it repeats, export the agent without the rows of its tables.')
// translate('errors.agentExportTableRows', 'The tables of this agent hold {{rows}} rows and {{bytes}} bytes, and a file carries up to {{maxRows}} rows and {{maxBytes}} bytes. Export without the rows and take them in CSV.')
export const agentsController = new Elysia({
  prefix: "/v1/agents",
  tags: ["Agents"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext, query }) => {
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? 20;
      const { agents, total } = await listAgentsPaged(
        ctxOrThrow(tenantContext),
        {
          q: parseQueryText(query.q, "q"),
          orderBy: query.orderBy,
          order: query.order,
          enabled: query.enabled,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        },
      );
      return { instance: instanceIdentity, agents, total, page, pageSize };
    },
    {
      detail: doc(
        "List agents",
        "Returns a paginated list of agents for the tenant.",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      query: t.Object({
        q: t.Optional(
          t.String({
            description:
              "Free-text search filter matched against the agent name.",
          }),
        ),
        orderBy: t.Optional(
          t.Union(
            [t.Literal("name"), t.Literal("createdAt"), t.Literal("updatedAt")],
            {
              description:
                "Sort field. Defaults to the service ordering when omitted.",
            },
          ),
        ),
        order: t.Optional(
          t.Union([t.Literal("asc"), t.Literal("desc")], {
            description: "Sort direction, ascending or descending.",
          }),
        ),
        enabled: t.Optional(
          t.Boolean({
            description: "Filter by enabled state. Omit to include both.",
          }),
        ),
        page: t.Optional(
          t.Numeric({
            minimum: 1,
            description: "1-based page number. Defaults to 1.",
          }),
        ),
        pageSize: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: 100,
            description: "Items per page, 1 to 100. Defaults to 20.",
          }),
        ),
      }),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => {
      const agent = await getAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return {
        instance: instanceIdentity,
        agent,
        effective: {
          limits: readLimitsConfig(agent.settings),
          availability: {
            outOfHoursAction: readAvailabilityConfig(agent.settings)
              .outOfHoursAction,
          },
        },
      };
    },
    {
      detail: doc(
        "Get agent",
        "Returns one agent, with `agent.settings` as stored, which a PATCH sends back. `effective`, read-only, is what the runtime enforces, an absent or `null` field read as its default: `limits` (`maxToolCalls` 10, `maxHistoryTokens` none, `retrySilence` true, `allowJsonReply` false, `maxTurnsPerHour` 60, `maxProactivePerDay` 10) and `availability.outOfHoursAction` (`answer_at_opening`). A `0` on the last two limits means no limit.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // Whether this agent's guardrail screen is actually running, from what it recorded. The editor's
  // configuration-warning panel needs it because configuration cannot answer the question: analysis
  // is fail-open, so a screen that can never run reads as one that ran and approved everywhere else.
  .get(
    "/:id/guardrails/health",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      windowHours: GUARDRAIL_HEALTH_WINDOW_HOURS,
      ...(await readGuardrailHealth(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        guardrailHealthWindowStart(),
      )),
    }),
    {
      detail: doc(
        "Get guardrail health",
        "Counts the guardrail analyses that could not run for this agent in the recent window, with the most recent one and its error. A check counted here judged nothing, but the other direction may still have screened the turn, and a split output analysis can carry an error from one half and a violation from the other.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // The Google Calendar integrations of this agent whose credential Google refused on its latest
  // calls, for the editor's warning panel: a missing AI agent flag or a Workspace policy shows up
  // only as Google's answer to a call, never in the configuration.
  .get(
    "/:id/google-health",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      issues: await readAgentGoogleIssues(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      detail: doc(
        "Get Google credential health",
        "Lists this agent's Google Calendar integrations whose credential Google refused on its latest calls in seven days, with the cause: token_refused, service_disabled, admin_blocked, access_denied, agent_policy (held for a person's approval) or approval_refused (held after it was approved). approval_expiring and approval_expired go by the approval's estimated end, in expiresAt.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // "Is this agent's configuration healthy?", for a caller that is not the console: the same checks
  // the editor's warning panel runs, over the SAVED row, so an agent configured entirely over this
  // API or MCP (which never renders that panel) still gets them computed.
  .get(
    "/:id/config-health",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await readAgentConfigHealth(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        { locale: currentLocale() },
      )),
    }),
    {
      detail: doc(
        "Get agent configuration health",
        "The configuration warnings the agent editor shows, for the saved agent. Shape: `{ agentId, agentName, healthy, counts, issues[], unchecked[] }`. Each issue has a `severity` (`blocking`, `degraded` or `advisory`) and the console's sentence, `healthy` means no blocking or degraded issue, and a clean answer counts only with an empty `unchecked` (live readings not taken).",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // What the agent's kept full turn detail costs: the editor shows it beside the
  // setting, since a retention meant to stay on is read by what it uses, not by a warning.
  .get(
    "/:id/full-detail-usage",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await readAgentFullDetailUsage(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      )),
    }),
    {
      detail: doc(
        "Get the agent's full-detail usage",
        "What this agent keeps of its turns' full detail, and the disk it uses. `retentionDays` is the setting (null = off), `effectiveDays` the days a new line is kept (capped by `FLOWLOG_RETENTION_DAYS`), `lines` the lines whose full text is kept and `bytes` the compressed size of their distinct texts, a text shared with another agent counted for both.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // What every model call of the agent sends before the history: the editor shows it next to the
  // history ceiling, so an operator sizing that ceiling sees the part of the call it does not govern.
  .get(
    "/:id/call-floor",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      floor: await estimateCallFloor({
        ctx: ctxOrThrow(tenantContext),
        agentId: requireDbId(params.id),
      }),
    }),
    {
      detail: doc(
        "Estimate the agent's call floor",
        'An estimate, in tokens, of what every model call of the saved agent sends before any history: `{ engine: "llm", instructions, instructionsAdded, instructionsAddedBy, tools[], total }`, tools largest first, each with `name`, `category` and `estimatedTokens`. It is a floor, since a conversation adds more. An agent on the decisions engine answers `{ engine: "decisions" }`.',
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  .post(
    "/:id/call-floor",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      floor: await estimateCallFloor({
        ctx: ctxOrThrow(tenantContext),
        agentId: requireDbId(params.id),
        grants: (body as { grants: ToolGrantInput[] }).grants,
        settings: (body as { settings?: Record<string, unknown> }).settings,
        mode: (body as { mode?: AgentMode }).mode,
      }),
    }),
    {
      detail: doc(
        "Estimate the call floor of an unsaved tool set",
        "The same estimate as `GET /v1/agents/{id}/call-floor`, with the given grants and settings in place of the saved ones, so an editor can show what saving them would send. Nothing is written. The grants are validated as `PUT /v1/agents/{id}/tool-selections` does, and one pointing at something the tenant lacks counts as absent.",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        grants: t.Array(ToolGrantBody, {
          description:
            "The whole grant set to measure, in the shape the tool-selections replace takes.",
        }),
        settings: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "The agent's settings to measure with, in place of the saved ones (the shape `PATCH /v1/agents/{id}` takes). Tools read them: the handoff instructions, the writable contact fields. Omit to use the saved settings.",
          }),
        ),
        mode: t.Optional(
          t.Union(
            [
              t.Literal("test"),
              t.Literal("production"),
              t.Literal("monitoring"),
            ],
            {
              description:
                "The agent's mode to measure with, in place of the saved one: an observer (`monitoring`) is offered what an observation is, and one on the decisions engine (`settings.monitoring.engine`) gets no numbers.",
            },
          ),
        ),
      }),
    },
  )
  .post(
    "/:id/calls/check",
    async ({ tenantContext, params }) => {
      const result = await setUpAgentCalls(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        { checkAccess: true },
      );
      return {
        instance: instanceIdentity,
        ...(result.ok
          ? {
              ok: true as const,
              providerAgentId: result.setup.providerAgentId,
            }
          : {
              ok: false as const,
              problem: result.problem,
              detail: result.detail ?? null,
            }),
      };
    },
    {
      detail: doc(
        "Check and sync the agent's calls",
        "Checks the key of the voice provider `settings.calls.provider` names, and creates or updates the provider agent that carries this agent's WhatsApp calls, writing its id to `settings.calls.providerAgentId`. It answers `{ ok: true, providerAgentId }` or `{ ok: false, problem, detail }`, with `problem` one of `disabled`, `no_credential`, `credential_unusable`, `invalid_key`, `missing_permission`, `unreachable` or `sync_failed`.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  .post(
    "/:id/playground/call",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      const agentId = requireDbId(params.id);
      const result = await setUpAgentCalls(ctx, agentId);
      return {
        instance: instanceIdentity,
        ...(result.ok
          ? {
              ok: true as const,
              ticket: issuePlaygroundCallTicket(ctx, agentId),
            }
          : {
              ok: false as const,
              problem: result.problem,
              detail: result.detail ?? null,
            }),
      };
    },
    {
      detail: doc(
        "Start a playground call",
        "Over the SAVED agent's calls settings: answers `{ ok: true, ticket }`, a ticket valid for one minute to open the call's media stream at `/api/v1/voice/playground/{ticket}`, or `{ ok: false, problem, detail }` with the same problems as the calls check. The call runs the playground's toolset (conversation tools simulated) and leaves nothing in Chatwoot.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // Which of this agent's bound inboxes ALREADY answer out of hours from Chatwoot's side. The editor's
  // warning panel needs it for the same reason it needs guardrail health: the answer is not in this
  // product's configuration at all, and the collision it warns about is invisible from either console.
  .get(
    "/:id/inboxes/out-of-office",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      inboxes: await listOutOfOfficeInboxes(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      detail: doc(
        "List inboxes that answer out of hours",
        "The agent's bound inboxes whose Chatwoot out-of-office reply is configured (working hours on and a message set), read live from Chatwoot, whose weekly schedule cannot express this product's dated closures. An inbox on an unreachable Chatwoot account is left out, so an empty list means nothing was found, not that there is nothing to find.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      agent: await createAgent(ctxOrThrow(tenantContext), body as AgentCreate),
    }),
    {
      detail: doc("Create agent", "Creates a new agent for the tenant."),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        name: t.String({
          minLength: 1,
          maxLength: 200,
          description: "Display name of the agent.",
        }),
        systemPrompt: t.Optional(
          t.String({
            // NOTE: no maxLength here: the service enforces the (env-configurable) cap and
            // raises the localized error; a TypeBox cap would 422 first with a raw message.
            description: `System prompt template, may contain {{variable}} placeholders (up to ${config.agent.promptMaxChars} characters).`,
          }),
        ),
        enabled: t.Optional(
          t.Boolean({
            description:
              "Whether the agent is active and may handle conversations.",
          }),
        ),
        // NOTE: derived from the mode set, not spelled out: a hand-written copy here would drift
        // from the others, and a change to the set would need one edit per copy.
        mode: t.Optional(
          t.Union(
            AGENT_MODES.map((m) => t.Literal(m)),
            {
              description:
                "Operating mode: 'test' stays silent in a conversation until the customer sends /teste or /test; 'production' answers normally; 'monitoring' receives and remembers every message and never answers.",
            },
          ),
        ),
        kind: t.Optional(
          t.Union(
            // NOTE: spelled out rather than mapped from AGENT_KINDS: a mapped union reaches the
            // typed client as `undefined`, and the console sends this key.
            [t.Literal(AGENT_KINDS[0]), t.Literal(AGENT_KINDS[1])],
            {
              description:
                "What the agent answers, fixed once created: 'text' (messages, the default) or 'voice' (WhatsApp calls, on an ElevenLabs agent configured in `settings.calls`, bound to an inbox with PUT /v1/chatwoot/inboxes/{id}/voice-agent). A voice agent cannot be in monitoring mode.",
            },
          ),
        ),
        transferWithSummary: t.Optional(
          t.Boolean({
            description:
              "When true, a handoff to a human includes an auto-generated summary.",
          }),
        ),
        modelConfig: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "Model settings (provider, model, credentialRef, temperature, reasoningEffort, etc.). `credentialRef` is a vault reference (`vault:<id>`, from GET /v1/vault): never the secret itself, and never an entry name.",
          }),
        ),
        settings: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "Behavior settings bag (debounce, stt, tts, split, serviceWindow, and similar). Every `credentialRef` in it is a vault reference (`vault:<id>`, from GET /v1/vault): never the secret itself, and never an entry name.",
          }),
        ),
        businessHoursId: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Business-hours schedule id (BigInt string), or null for none.",
          }),
        ),
        followUpHoursId: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Follow-up schedule id (BigInt string), or null for none.",
          }),
        ),
      }),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => {
      const { grants, ...rest } = body as AgentUpdate & {
        expectedUpdatedAt?: string;
        settingsMode?: "replace";
        grants?: ToolGrantInput[];
      };
      const { patch, expectedUpdatedAt, settingsMode } =
        splitAgentUpdateBody(rest);
      const { agent, toolSelection } = await updateAgentAndGrants(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        patch,
        grants ?? null,
        undefined,
        { expectedUpdatedAt, settingsMode },
      );
      return {
        instance: instanceIdentity,
        agent,
        ...(toolSelection ? { toolSelection } : {}),
      };
    },
    {
      detail: doc(
        "Update agent",
        "Partially updates an existing agent. With `grants`, the agent's whole tool grant set is replaced in the same transaction: either every part of the write is applied or none is.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        name: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 200,
            description: "Display name of the agent.",
          }),
        ),
        systemPrompt: t.Optional(
          t.String({
            // NOTE: no maxLength here: the service enforces the (env-configurable) cap and
            // raises the localized error; a TypeBox cap would 422 first with a raw message.
            description: `System prompt template, may contain {{variable}} placeholders (up to ${config.agent.promptMaxChars} characters).`,
          }),
        ),
        enabled: t.Optional(
          t.Boolean({
            description:
              "Whether the agent is active and may handle conversations. Switching it off opens the conversations its bot was holding for the team, in the background (GET /v1/agents/{id}/held-conversations says how many), and while it is off a customer's message opens the conversation without a reply. Switching it on takes none of them back.",
          }),
        ),
        // NOTE: derived from the mode set, not spelled out: a hand-written copy here would drift
        // from the others, and a change to the set would need one edit per copy.
        mode: t.Optional(
          t.Union(
            AGENT_MODES.map((m) => t.Literal(m)),
            {
              description:
                "Operating mode: 'test' stays silent in a conversation until the customer sends /teste or /test; 'production' answers normally; 'monitoring' receives and remembers every message and never answers.",
            },
          ),
        ),
        transferWithSummary: t.Optional(
          t.Boolean({
            description:
              "When true, a handoff to a human includes an auto-generated summary.",
          }),
        ),
        modelConfig: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "Model settings (provider, model, credentialRef, temperature, reasoningEffort, etc.). `credentialRef` is a vault reference (`vault:<id>`, from GET /v1/vault): never the secret itself, and never an entry name.",
          }),
        ),
        settings: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description:
              "Behavior settings bag (debounce, stt, tts, split, serviceWindow, and similar). Every `credentialRef` in it is a vault reference (`vault:<id>`, from GET /v1/vault): never the secret itself, and never an entry name.",
          }),
        ),
        businessHoursId: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Business-hours schedule id (BigInt string), or null for none.",
          }),
        ),
        followUpHoursId: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Follow-up schedule id (BigInt string), or null for none.",
          }),
        ),
        expectedUpdatedAt: t.Optional(
          t.String({
            description:
              "Optimistic-concurrency precondition: the agent's updatedAt the client loaded (ISO). When it no longer matches, the update is rejected with 409 instead of overwriting a change made elsewhere. Omit for last-write-wins.",
          }),
        ),
        grants: t.Optional(
          t.Array(ToolGrantBody, {
            description:
              "The agent's WHOLE tool grant set, in the shape PUT /v1/agents/{id}/tool-selections takes (replace-the-set semantics), written in the same transaction as the other fields. The answer then carries `toolSelection`, the set as written with its catalog.",
          }),
        ),
        settingsMode: t.Optional(
          t.Literal("replace", {
            description:
              "Says the `settings` bag is complete. The bag REPLACES the stored one, so every block it omits is deleted: without this field, a write that would drop blocks the agent has configured is refused with 400, naming them. To change one block, send the stored bag (GET /v1/agents/{id} answers it) with that block changed.",
          }),
        ),
      }),
    },
  )
  .get(
    "/:id/held-conversations",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      held: await previewAgentStop(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        undefined,
        { deleting: query.deleting === "true" },
      ),
    }),
    {
      query: t.Object({
        deleting: t.Optional(
          t.Union([t.Literal("true"), t.Literal("false")], {
            description:
              "`true` counts for deleting the agent, which also opens for the team the conversations of its inboxes that were handed to another agent.",
          }),
        ),
      }),
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Preview stopping an agent",
        "How many conversations its bot is holding, which switching the agent off or deleting it opens for the team. Changes nothing.",
      ),
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/:id/held-conversations/release",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      held: await releaseStoppedAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Release a stopped agent's conversations",
        "Opens for the team the conversations an agent that is already off is still holding, in the background, and answers how many (`held` is null when they could not be counted). Switching an agent off does this by itself.",
      ),
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      response: errors(400, 401, 403, 404, [409, "The agent is on."]),
    },
  )
  // Deleting an agent destroys its brain (prompt, grants, behavior) and detaches its inboxes, HARD
  // gated like the Chatwoot teardown: the operator re-types the agent's name AND confirms with their
  // password (step-up). The bundled components (tools/KB/integrations) are tenant-level and survive.
  .delete(
    "/:id",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as { confirmName: string; password?: string };
      const agent = await getAgent(ctx, requireDbId(params.id));
      if (b.confirmName.trim() !== agent.name) {
        throw new AppError(
          "name confirmation does not match",
          400,
          "errors.agentConfirmMismatch",
        );
      }
      await confirmStepUp(ctx, b.password);
      await deleteAgent(ctx, requireDbId(params.id));
      return { instance: instanceIdentity, success: true };
    },
    {
      detail: doc(
        "Delete agent",
        "Deletes an agent by id. The conversations its bot was holding are opened for the team, in the background. Requires re-typing the agent name and the current password (step-up).",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        confirmName: t.String({
          description: "The agent's name, re-typed to confirm.",
        }),
        password: t.Optional(
          t.String({ minLength: 1, description: STEP_UP_PASSWORD_DESCRIPTION }),
        ),
      }),
    },
  )
  .post(
    "/:id/clone",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      agent: await cloneAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        (body as { name?: string }).name,
      ),
    }),
    {
      detail: doc("Clone agent", "Creates a copy of an existing agent."),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Source agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        name: t.Optional(
          t.String({
            maxLength: 200,
            description:
              "Name for the clone. Defaults to a derived name when omitted.",
          }),
        ),
      }),
    },
  )
  // Export an agent's full config as a portable, secret-free JSON (references by name).
  .get(
    "/:id/export",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      export: await exportAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        undefined,
        {
          // `?components=true` bundles the full HTTP-tool / MCP / integration defs + KB metadata so
          // the agent imports self-sufficiently (still secret-free; credentials by name only).
          includeComponents: query.components === "true",
          // `?documents=true` additionally bundles the KB documents' source text (re-indexed at the
          // destination). Data-bearing; only meaningful alongside components.
          includeDocuments: query.documents === "true",
          includeTableRows: query.tableRows === "true",
        },
      ),
    }),
    {
      detail: doc(
        "Export agent config",
        "Exports the agent's full configuration as a portable, secret-free JSON.",
      ),
      response: errors(400, 401, 403, 404, 409),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      query: t.Object({
        components: t.Optional(
          t.String({
            description:
              "When 'true', include full component definitions (HTTP tools, MCP servers, integrations, data table columns, KB metadata).",
          }),
        ),
        documents: t.Optional(
          t.String({
            description:
              "When 'true' (with components), also bundle the source text of every knowledge-base document so it can be re-indexed at the destination. The file becomes data-bearing.",
          }),
        ),
        tableRows: t.Optional(
          t.String({
            description: `When 'true' (with components), also bundle every row of the data tables the agent looks up, in every column. The file becomes data-bearing. Refused (409) past ${DATA_TABLE_LIMITS.bundleRows} rows across the tables.`,
          }),
        ),
      }),
    },
  )
  // Import an exported config: recreates the agent DISABLED, resolving references by name; missing
  // references come back as warnings (the agent is incomplete, never broken).
  .post(
    "/import",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      ...(await importAgent(
        ctxOrThrow(tenantContext),
        (body as { export: unknown }).export,
      )),
    }),
    {
      detail: doc(
        "Import agent config",
        "Recreates an agent (disabled) from an exported config, resolving references by name.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        export: t.Unknown({
          description: "The previously exported agent-config JSON object.",
        }),
      }),
    },
  )
  .get(
    "/:id/tool-selections",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await getAgentToolSelections(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      )),
    }),
    {
      detail: doc(
        "Get tool selections",
        "Returns the agent's current tool grants across all sources.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // Playground: chat with the agent directly (no Chatwoot). Tenant-scoped; the thread is fenced to
  // this tenant+agent inside the service so a forged threadId can't read another conversation.
  .post(
    "/:id/playground",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        message: string;
        threadId?: string;
        draft?: PlaygroundDraft;
        forceAudio?: boolean;
        guardrails?: boolean;
      };
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundTurn({
          ctx,
          agentId: requireDbId(params.id),
          message: b.message,
          threadId: b.threadId,
          overrides: b.draft,
          forceAudio: b.forceAudio,
          guardrails: b.guardrails,
        })),
      };
    },
    {
      detail: doc(
        "Run playground turn",
        "Runs one chat turn against the agent in the playground, with no Chatwoot side effects.",
      ),
      response: errors(400, 401, 403, 404, 422, 429, 500, 502),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: playgroundTurnBodySchema,
    },
  )
  // Lists the agent's tools (name/description/category + which are auto-simulated) so the
  // playground can render the simulate-a-return UI without the operator typing tool names by hand.
  .get(
    "/:id/playground/tools",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      return {
        instance: instanceIdentity,
        tools: await listPlaygroundTools({
          ctx,
          agentId: requireDbId(params.id),
        }),
      };
    },
    {
      detail: doc(
        "List playground tools",
        "Returns the agent's tools (name, description, category, auto-simulated flag) for the simulate-a-return UI.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // Playground follow-up: simulate the proactive nudge the scheduler would fire after inactivity,
  // on the current playground thread, without waiting for the delay (no Chatwoot post).
  .post(
    "/:id/playground/followup",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        threadId?: string;
        context?: string;
        draft?: PlaygroundDraft;
        guardrails?: boolean;
      };
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundFollowup({
          ctx,
          agentId: requireDbId(params.id),
          threadId: b.threadId,
          context: b.context,
          overrides: b.draft,
          guardrails: b.guardrails,
        })),
      };
    },
    {
      detail: doc(
        "Run playground follow-up",
        "Simulates the proactive follow-up nudge on the current playground thread, with no Chatwoot post.",
      ),
      response: errors(400, 401, 403, 404, 422, 429, 500, 502),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: playgroundFollowupBodySchema,
    },
  )
  // Playground voice note, step 1/2: transcribe ONLY, so the console can show the transcription
  // immediately (before the slower agent turn). Multipart; returns just the transcription. The
  // draft's STT config wins, so an unsaved credential is testable.
  .post(
    "/:id/playground/audio/transcribe",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as { file: File; draft?: string | PlaygroundDraft };
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundTranscribe({
          ctx,
          agentId: requireDbId(params.id),
          file: uploadedFile(b.file),
          overrides: parseDraft(b.draft),
        })),
      };
    },
    {
      detail: doc(
        "Transcribe playground audio",
        "Transcribes an uploaded voice note only (step 1 of 2), returning the transcription.",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        file: t.File({
          description: "The audio file (voice note) to transcribe.",
        }),
        draft: t.Optional(
          t.Union([t.String(), playgroundDraftSchema], {
            description:
              "Live, unsaved config override as a JSON string or object; its STT config wins so an unsaved credential is testable.",
          }),
        ),
      }),
    },
  )
  // Playground voice note, step 2/2: run a turn on the rendered <mensagem-de-audio>. Multipart;
  // returns the transcription + the reply. When `transcription` is supplied (from step 1) STT is
  // skipped here, so the reply isn't delayed by a second transcription.
  .post(
    "/:id/playground/audio",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        file: File;
        threadId?: string;
        draft?: string | PlaygroundDraft;
        forceAudio?: string;
        guardrails?: string;
        transcription?: string;
      };
      const overrides = parseDraft(b.draft);
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundAudioTurn({
          ctx,
          agentId: requireDbId(params.id),
          file: uploadedFile(b.file),
          threadId: b.threadId,
          overrides,
          forceAudio: b.forceAudio === "true",
          guardrails: decodeMultipartFlag(b.guardrails),
          transcription: decodeMultipartText(b.transcription),
        })),
      };
    },
    {
      detail: doc(
        "Run playground audio turn",
        "Runs a turn on an uploaded voice note (step 2 of 2), returning the transcription and the reply.",
      ),
      response: errors(400, 401, 403, 404, 422, 429, 500, 502),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        file: t.File({
          description: "The audio file (voice note) to process.",
        }),
        threadId: t.Optional(
          t.String({
            description:
              "Playground thread id, shaped tenantId:playground:agentId:uuid, to continue.",
          }),
        ),
        draft: t.Optional(
          t.Union([t.String(), playgroundDraftSchema], {
            description:
              "Live, unsaved config override as a JSON string or object.",
          }),
        ),
        forceAudio: t.Optional(
          t.String({
            description: 'Force an audio reply when the string equals "true".',
          }),
        ),
        guardrails: t.Optional(
          t.String({
            description:
              'Skip the guardrail screening when the string equals "false" (default: screened).',
          }),
        ),
        transcription: t.Optional(
          t.String({
            description:
              "JSON-encoded precomputed transcription from step 1; when present, STT is skipped here.",
          }),
        ),
      }),
    },
  )
  // Playground image/document, step 1/2: extract ONLY, so the console can show the extracted content
  // immediately (before the slower agent turn). Multipart; returns the kind + content. The draft's
  // vision config wins, so an unsaved credential is testable.
  .post(
    "/:id/playground/file/extract",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        file: File;
        threadId?: string;
        draft?: string | PlaygroundDraft;
      };
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundExtract({
          ctx,
          agentId: requireDbId(params.id),
          file: uploadedFile(b.file),
          threadId: b.threadId,
          overrides: parseDraft(b.draft),
        })),
      };
    },
    {
      detail: doc(
        "Extract playground file",
        "Extracts content from an uploaded image or document only (step 1 of 2), returning the kind and content.",
      ),
      response: errors(400, 401, 403, 404, 422, 429, 500, 502),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        file: t.File({
          description: "The image or document file to extract from.",
        }),
        threadId: t.Optional(
          t.String({
            description:
              "Playground thread id, shaped tenantId:playground:agentId:uuid, the file is being sent into. Absent or foreign, a fresh one is minted and returned.",
          }),
        ),
        draft: t.Optional(
          t.Union([t.String(), playgroundDraftSchema], {
            description:
              "Live, unsaved config override as a JSON string or object; its vision config wins so an unsaved credential is testable.",
          }),
        ),
      }),
    },
  )
  // Playground image/document, step 2/2: run a turn on the rendered marker. Multipart; returns the
  // extraction kind + content + the reply. When `kind`+`extracted` are supplied (from step 1) the
  // vision call is skipped here, so the reply isn't delayed by a second extraction.
  .post(
    "/:id/playground/file",
    async ({ tenantContext, params, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        file: File;
        threadId?: string;
        draft?: string | PlaygroundDraft;
        forceAudio?: string;
        guardrails?: string;
        kind?: string;
        extracted?: string;
        turnId?: string;
      };
      const overrides = parseDraft(b.draft);
      return {
        instance: instanceIdentity,
        ...(await runPlaygroundFileTurn({
          ctx,
          agentId: requireDbId(params.id),
          file: uploadedFile(b.file),
          threadId: b.threadId,
          overrides,
          forceAudio: b.forceAudio === "true",
          guardrails: decodeMultipartFlag(b.guardrails),
          kind: decodeExtractKind(b.kind),
          extracted: decodeMultipartText(b.extracted),
          turnId: b.turnId,
        })),
      };
    },
    {
      detail: doc(
        "Run playground file turn",
        "Runs a turn on an uploaded image or document (step 2 of 2), returning the extraction and the reply.",
      ),
      response: errors(400, 401, 403, 404, 422, 429, 500, 502),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        file: t.File({ description: "The image or document file to process." }),
        threadId: t.Optional(
          t.String({
            description:
              "Playground thread id, shaped tenantId:playground:agentId:uuid, to continue.",
          }),
        ),
        draft: t.Optional(
          t.Union([t.String(), playgroundDraftSchema], {
            description:
              "Live, unsaved config override as a JSON string or object.",
          }),
        ),
        forceAudio: t.Optional(
          t.String({
            description: 'Force an audio reply when the string equals "true".',
          }),
        ),
        guardrails: t.Optional(
          t.String({
            description:
              'Skip the guardrail screening when the string equals "false" (default: screened).',
          }),
        ),
        kind: t.Optional(
          t.String({
            description:
              'Precomputed extraction kind from step 1: "image", "document", or "unsupported". When present with extracted, the vision call is skipped.',
          }),
        ),
        extracted: t.Optional(
          t.String({
            description:
              "JSON-encoded precomputed extracted content from step 1; when present, vision extraction is skipped here.",
          }),
        ),
        turnId: t.Optional(
          t.String({
            description:
              "The turnId step 1 returned, so the read and this turn are one turn in the usage ledger. Ignored unless it names a read on this thread that no turn has used yet.",
          }),
        ),
      }),
    },
  )
  // Playground media: stream a persisted blob (recorded audio / TTS reply / uploaded file) for
  // in-app playback. Tenant-scoped; returns the raw bytes with their content-type.
  .get(
    "/:id/playground/media/:mediaId",
    async ({ tenantContext, params, set }) => {
      const ctx = ctxOrThrow(tenantContext);
      // Refused (400), not answered 404: a media id that is not an id is a malformed request,
      // and a 404 would tell the caller their id was fine and the row was gone.
      const blob = await getPlaygroundMedia(
        ctx,
        requireDbId(params.mediaId, "mediaId"),
      );
      if (!blob) {
        set.status = 404;
        return { error: "Not Found" };
      }
      return new Response(blob.bytes, {
        headers: {
          "content-type": blob.mime,
          "cache-control": "private, max-age=3600",
        },
      });
    },
    {
      detail: {
        ...doc(
          "Stream playground media",
          "Streams a persisted playground blob (recorded audio, TTS reply, or uploaded file) for in-app playback.",
        ),
        ...successResponses({
          200: binaryResponse(
            "The blob's bytes, in the type it was stored with.",
            ["*/*"],
          ),
        }),
      },
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
        mediaId: t.String({
          description: "Stored media id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // Playground session history (server-side; the transcript is reconstructed from the checkpointer).
  .get(
    "/:id/playground/sessions",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      return {
        instance: instanceIdentity,
        sessions: await listPlaygroundSessions(ctx, requireDbId(params.id)),
      };
    },
    {
      detail: doc(
        "List playground sessions",
        "Returns the agent's playground sessions, reconstructed from the checkpointer.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  .get(
    "/:id/playground/sessions/:threadId",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      return {
        instance: instanceIdentity,
        turns: await getPlaygroundSessionTurns(
          ctx,
          requireDbId(params.id),
          params.threadId,
        ),
        usage: await getPlaygroundSessionUsage(
          ctx,
          requireDbId(params.id),
          params.threadId,
        ),
      };
    },
    {
      detail: doc(
        "Get playground session turns",
        "Returns the reconstructed turns of a single playground session.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
        threadId: t.String({
          description:
            "Playground thread id, shaped tenantId:playground:agentId:uuid.",
        }),
      }),
    },
  )
  // A fresh playground thread for a session about to start, so its first call is billed to a thread
  // the console already holds. Only an id: nothing is written until a turn runs on it.
  .post(
    "/:id/playground/threads",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      return {
        instance: instanceIdentity,
        threadId: await startPlaygroundThread(ctx, requireDbId(params.id)),
      };
    },
    {
      detail: doc(
        "Start playground thread",
        "Returns a fresh playground thread id for a session about to start. Nothing is stored until a turn runs on it.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
    },
  )
  // The session's total alone, for a console that has to re-read it: a turn that failed after a
  // billed call leaves that call in the ledger and nothing in the reply.
  .get(
    "/:id/playground/sessions/:threadId/usage",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      return {
        instance: instanceIdentity,
        usage: await getPlaygroundSessionUsage(
          ctx,
          requireDbId(params.id),
          params.threadId,
        ),
      };
    },
    {
      detail: doc(
        "Get playground session usage",
        "Returns what a playground session has spent so far, summed from the usage ledger.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
        threadId: t.String({
          description:
            "Playground thread id, shaped tenantId:playground:agentId:uuid.",
        }),
      }),
    },
  )
  .delete(
    "/:id/playground/sessions/:threadId",
    async ({ tenantContext, params }) => {
      const ctx = ctxOrThrow(tenantContext);
      await deletePlaygroundSession(
        ctx,
        requireDbId(params.id),
        params.threadId,
      );
      return { instance: instanceIdentity, ok: true };
    },
    {
      detail: doc(
        "Delete playground session",
        "Deletes a single playground session and its checkpointed history.",
      ),
      response: errors(400, 401, 403, 404),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
        threadId: t.String({
          description:
            "Playground thread id, shaped tenantId:playground:agentId:uuid.",
        }),
      }),
    },
  )
  // POST to avoid leaking credentialRef/baseURL in server access logs (no query params).
  .post(
    "/models/list",
    async ({ tenantContext, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        provider: string;
        credentialRef?: string;
        baseURL?: string;
        capability?: "chat" | "transcription" | "vision";
      };
      return {
        instance: instanceIdentity,
        models: await listProviderModels(ctx, {
          provider: b.provider,
          credentialRef: b.credentialRef,
          baseURL: b.baseURL,
          capability: b.capability,
        }),
      };
    },
    {
      detail: doc(
        "List provider models",
        "Lists the available models for a model provider, using a vault credential reference.",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        provider: t.String({
          minLength: 1,
          description:
            "Model provider key (openai, anthropic, google, deepseek, openrouter, openai-compatible, and similar).",
        }),
        credentialRef: t.Optional(
          t.String({
            description:
              "Vault entry reference for the provider API key; the secret is resolved server-side.",
          }),
        ),
        baseURL: t.Optional(
          t.String({
            description:
              "Override base URL, required for the openai-compatible provider.",
          }),
        ),
        capability: t.Optional(
          t.Union(
            [
              t.Literal("chat"),
              t.Literal("transcription"),
              t.Literal("vision"),
            ],
            {
              description:
                "Filter models by capability. Defaults to chat-capable models.",
            },
          ),
        ),
      }),
    },
  )
  .post(
    "/tts/list",
    async ({ tenantContext, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        provider: string;
        kind: "voices" | "models";
        credentialRef?: string;
        baseURL?: string;
      };
      return {
        instance: instanceIdentity,
        items: await listTtsOptions(ctx, {
          provider: b.provider,
          kind: b.kind,
          credentialRef: b.credentialRef,
          baseURL: b.baseURL,
        }),
      };
    },
    {
      detail: doc(
        "List TTS voices/models",
        "Lists the voices or models for a text-to-speech provider. OpenAI returns a curated set; ElevenLabs is fetched live with the vault credential.",
      ),
      response: errors(400, 401, 403, 404, 422),
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        provider: t.String({
          minLength: 1,
          description: "TTS provider key (openai, elevenlabs).",
        }),
        kind: t.Union([t.Literal("voices"), t.Literal("models")], {
          description: "Which list to return: the provider's voices or models.",
        }),
        credentialRef: t.Optional(
          t.String({
            description:
              "Vault entry reference for the provider API key (required for ElevenLabs).",
          }),
        ),
        baseURL: t.Optional(
          t.String({ description: "Optional override base URL." }),
        ),
      }),
    },
  )
  .put(
    "/:id/tool-selections",
    async ({ tenantContext, params, body }) => {
      const b = body as {
        grants: ToolGrantInput[];
        expectedUpdatedAt?: string;
      };
      return {
        instance: instanceIdentity,
        ...(await replaceAgentToolSelections(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          b.grants,
          undefined,
          { expectedUpdatedAt: parseExpectedUpdatedAt(b.expectedUpdatedAt) },
        )),
      };
    },
    {
      detail: doc(
        "Replace tool selections",
        "Replaces the agent's entire set of tool grants (replace-the-set semantics).",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Agent id, a BigInt encoded as a decimal string.",
        }),
      }),
      body: t.Object({
        grants: t.Array(ToolGrantBody),
        expectedUpdatedAt: t.Optional(
          t.String({
            description:
              "Optimistic-concurrency precondition: the agent's updatedAt the client loaded (ISO). Replacing the set bumps the agent's updatedAt; a stale precondition is rejected with 409. Omit for last-write-wins.",
          }),
        ),
      }),
    },
  );
