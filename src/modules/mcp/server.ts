import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getAccountIdentity } from "@/api/features/auth/auth.service";
import { getGlobalBranding } from "@/api/features/branding/branding.service";
import config from "@/config";
import { CLIENT_AUDIENCES, type ClientAudience } from "@/graph/usage-sources";
import { AUDIT_SCOPES, isAuditScope } from "@/lib/audit/scope";
import { CONTENT_RETENTION_DAYS_RANGE } from "@/lib/content-retention";
import { AppError } from "@/lib/errors";
import {
  CHATWOOT_ID_RANGE,
  HTTP_STATUS_RANGE,
  intRange,
  numberRange,
  ROW_ID_RANGE,
  WEEKDAY_RANGE,
} from "@/lib/number-range";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import type { TenantContext } from "@/lib/tenancy";
import { ACTOR_TYPES } from "@/lib/tenancy/actor";
import { AGENT_MODES, type AgentMode } from "@/modules/agents/mode";
import { AGENT_KINDS, type AgentKind } from "@/modules/agents/service";
import {
  BEHAVIOR_PATCH_ARGS_SHAPE,
  type BehaviorPatchArgs,
  ranged,
} from "@/modules/agents/settings-schema";
import { exportAgent } from "@/modules/agents/transfer";
import { SEEN_HOLDER } from "@/modules/conversations/handover-options";
import { listConversations } from "@/modules/conversations/service";
import { COLUMN_TYPES } from "@/modules/data-tables/columns";
import {
  CSV_DATE_ORDERS,
  CSV_DECIMALS,
  CSV_DELIMITERS,
  type CsvDecimal,
  type CsvDelimiter,
} from "@/modules/data-tables/csv";
import { CSV_MODES } from "@/modules/data-tables/csv-plan";
import { DATA_TABLE_VERSION_RANGE } from "@/modules/data-tables/limits";
import { LOOKUP_OPS } from "@/modules/data-tables/lookup";
import { ROW_KEYS, type RowKeys } from "@/modules/data-tables/rows";
import { NEXT_NUMBER_RANGE } from "@/modules/documents/numbering";
import { APPROVAL_TTL_HOURS } from "@/modules/documents/templates";
import { EXPERIMENT_WEIGHT_RANGE } from "@/modules/experiments/service";
import { FLOW_LEVELS, SELECTABLE_STAGES } from "@/modules/flowlog/stages";
import { ALERT_CATEGORIES } from "@/modules/instance-health/categories";
import {
  type CalendarType,
  LEGACY_CALENDAR_TYPE,
  MCP_CALENDAR_TYPE,
} from "@/modules/integrations/google-calendar-paths";
import { mcpHeadersArg } from "@/modules/mcp-connections/headers";
import {
  runPlaygroundAudioTurn,
  runPlaygroundFileTurn,
  runPlaygroundTurn,
} from "@/modules/playground/service";
import {
  CHUNK_OVERLAP_RANGE,
  CHUNK_SIZE_RANGE,
  SYNC_INTERVAL_MINUTES,
} from "@/modules/rag/ranges";
import { LANGFUSE_SAMPLE_RATE_RANGE } from "@/modules/tenant-settings/service";
import { hasReservedFieldName } from "@/modules/tool-definitions/normalize";
import { MODEL_RESPONSE_CHAR_RANGE } from "@/modules/tool-definitions/response-template";
import { CLIENT_AUTH_METHODS } from "@/modules/vault/token-config";
import { OUTBOUND_DELIVERY_STATUSES } from "@/modules/webhooks/outbound/deliveries";
import {
  WEBHOOK_ATTEMPTS_RANGE,
  WEBHOOK_RETRY_WINDOW_MINUTES_RANGE,
} from "@/modules/webhooks/outbound/limits";
import {
  type DataTableImportArgs,
  type DataTableQueryArgs,
  type DataTableRowsListArgs,
  type DataTableWriteArgs,
  dataTableCreate,
  dataTableDelete,
  dataTableExport,
  dataTableGet,
  dataTableImport,
  dataTableList,
  dataTableQuery,
  dataTableRowsAdd,
  dataTableRowsDelete,
  dataTableRowsList,
  dataTableRowUpdate,
  dataTableUpdate,
} from "./data-tables";
import { hasScope, type VerifiedToken } from "./oauth/tokens";
import {
  type ProactiveWriteArgs,
  proactiveMessageCreate,
  proactiveMessageDelete,
  proactiveMessageDispatches,
  proactiveMessageInboxes,
  proactiveMessageList,
  proactiveMessageUpdate,
} from "./proactive-messages";
import {
  agentCallFloor,
  agentConfigHealth,
  agentGet,
  agentToolsGet,
  alertChannelList,
  alertStageList,
  apiKeyList,
  auditList,
  businessHoursList,
  codeToolGet,
  codeToolList,
  codeToolSchema,
  conversationGet,
  conversationHandoverOptions,
  conversationMessages,
  documentStarterList,
  documentTemplateGet,
  documentTemplateList,
  documentTemplateSchema,
  experimentGet,
  experimentList,
  experimentResultsGet,
  inboxList,
  instanceGet,
  instanceList,
  integrationCatalog,
  integrationList,
  issuedDocumentList,
  knowledgeApprovalsList,
  knowledgeDocumentGet,
  knowledgeDocumentsList,
  knowledgeList,
  knowledgeSearch,
  logsExport,
  logsQuery,
  mcpConnectionList,
  metricsGet,
  metricsTimeseries,
  proactiveBreakerGet,
  tenantSettingsGet,
  toolGet,
  toolList,
  vaultList,
  vaultReferencesGet,
  webhookDeliveryGet,
  webhookDeliveryList,
  webhookEventsList,
  webhookList,
} from "./read";
import {
  resolveEffectivePrincipal,
  tenantSelectorField,
} from "./tenant-target";
import { publishCompactToolSchemas } from "./tool-listing";
import {
  agentList,
  agentSettingsGet,
  agentSettingsSet,
  brandingAssetSet,
  brandingSet,
  type CredentialCreateArgs,
  credentialCreate,
  parseMcpId,
  promptSet,
  tenantUpdate,
  type WriteResult,
} from "./write";
import {
  agentClone,
  agentCreate,
  agentDelete,
  agentImport,
  agentToolsSet,
  agentUpdate,
  mcpConnectionCreate,
  mcpConnectionDelete,
  mcpConnectionDiscover,
  mcpConnectionUpdate,
  toolCreate,
  toolDelete,
  toolUpdate,
} from "./write-agents";
import {
  deploymentConnect,
  deploymentListAccounts,
  deploymentRotateToken,
  deploymentSetAccounts,
  deploymentUpdate,
  inboxBind,
  inboxBindVoice,
  inboxObserve,
  inboxReconcile,
  inboxReconnect,
  inboxRemove,
  inboxUnobserve,
  instanceDisconnect,
  instanceListAccounts,
  instanceSyncInboxes,
} from "./write-channels";
import {
  type CodeToolWriteArgs,
  codeToolCreate,
  codeToolDelete,
  codeToolUpdate,
} from "./write-code-tools";
import {
  conversationDecisionsTest,
  conversationHandoff,
  conversationHandover,
  conversationReengage,
  conversationReturn,
  conversationStatus,
} from "./write-conversations";
import {
  type DocumentTemplateWriteArgs,
  documentTemplateCreate,
  documentTemplateDelete,
  documentTemplateUpdate,
} from "./write-documents";
import { tenantCreate, tenantGet, tenantList } from "./write-fleet";
import {
  instanceAlertChannelCreate,
  instanceAlertChannelDelete,
  instanceAlertChannelList,
  instanceAlertChannelTest,
  instanceAlertChannelUpdate,
  instanceDatabaseGet,
  instanceHealthGet,
  instanceThresholdSet,
} from "./write-instance-health";

// Loose about sizes, which the service refuses with the number it got and the limit.
const dataTableRowKeysArg = z
  .enum(ROW_KEYS)
  .optional()
  .describe(
    "Cells keyed by column name (default) or id. By id, number and boolean columns take no text.",
  );
const dataTableColumnsArg = z.array(
  z.object({
    id: z
      .string()
      .nullable()
      .optional()
      .describe(
        "null: a new column, even under a stored one's name. Omitted: matched by name.",
      ),
    name: z.string(),
    type: z.enum(COLUMN_TYPES),
    required: z.boolean().optional(),
    description: z.string().nullable().optional(),
    options: z.array(z.string()).optional(),
    agentVisible: z
      .boolean()
      .optional()
      .describe("false: hidden from every agent."),
  }),
);

// `input_schema`, with the one field name that cannot survive being parsed. `z.record` rebuilds the
// map by assignment, so an own `__proto__` key hits the prototype setter and is GONE before any
// handler runs — the write would then succeed while the argument the caller declared is missing,
// and a body reading `input.__proto__` would find the prototype. The service refuses it by name
// (code-tools/service.ts); this is the same refusal at the transport, which is the only place that
// still holds the raw value.
export const inputSchemaArg = z.preprocess((value, ctx) => {
  // Both spellings, because the guard downstream knows both: the compact map with the key at the
  // root, and the standard JSON Schema with it under `properties` (namespace's caller,
  // tool-definitions/normalize.ts).
  if (hasReservedFieldName(value)) {
    ctx.addIssue({
      code: "custom",
      message:
        "input_schema field `__proto__` is reserved by JavaScript and cannot be a parameter name",
    });
    return z.NEVER;
  }
  return value;
}, z.record(z.string(), z.unknown()).optional());

import {
  APPROVAL_LINK_MODES,
  APPROVAL_LINK_TEMPLATE_MAX,
} from "@/modules/documents/approval-link";
import { MONITOR_NAME_MAX, MONITORS_MAX } from "@/modules/occurrences/monitors";
import { RUNS_LIMIT_RANGE } from "@/modules/occurrences/runs";
import {
  ABOVE_USUAL_RATIO_RANGE,
  BUSINESS_CONTEXT_MAX,
  CADENCE_MINUTES_RANGE,
  CONCENTRATION_SHARE_RANGE,
  CONSOLIDATION_MINUTES_RANGE,
  CRITICAL_SUBJECT_MAX,
  CRITICAL_SUBJECTS_MAX,
  FIELDS_MAX,
  FLAG_HOLD_MINUTES_RANGE,
  INBOXES_MAX,
  NEW_MIN_CONVERSATIONS_RANGE,
  NEW_WITHIN_MINUTES_RANGE,
  type OccurrenceField,
  type OccurrenceModel,
  occurrenceFieldSchema,
  occurrenceModelSchema,
  PREVIOUS_DAYS_RANGE,
  WINDOW_MINUTES_RANGE,
} from "@/modules/occurrences/settings";
import {
  FLAG_EPISODES_MAX,
  THEMES_LIMIT_RANGE,
} from "@/modules/occurrences/views";
import {
  PRICE_OVERRIDE_RATE_MAX,
  PRICE_OVERRIDES_MAX,
} from "@/modules/pricing/overrides";
import { FIXED_LIMIT_RANGE } from "@/modules/proactive-breaker/settings";
import {
  ACTION_RETRY_ATTEMPTS_MAX,
  ACTION_RETRY_ATTEMPTS_MIN,
  ACTION_RETRY_DEFAULT,
  ACTION_RETRY_WINDOW_SECONDS_MAX,
  ACTION_RETRY_WINDOW_SECONDS_MIN,
  ANSWER_WINDOW_HOURS_MAX,
  ANSWER_WINDOW_HOURS_MIN,
  PROACTIVE_OPTIONS_MAX,
} from "@/modules/proactive-messages/definition";
import {
  knowledgeApprove,
  knowledgeCreate,
  knowledgeDelete,
  knowledgeDocumentCreate,
  knowledgeDocumentDelete,
  knowledgeDocumentRetry,
  knowledgeDocumentUpdate,
  knowledgeEdit,
  knowledgeReindex,
  knowledgeReject,
  knowledgeRequeue,
  knowledgeSourceRemove,
  knowledgeSourceSet,
  knowledgeSourceSync,
  knowledgeUpdate,
} from "./write-knowledge";
import {
  occurrenceFlagEpisodesList,
  occurrenceMonitorCreate,
  occurrenceMonitorDelete,
  occurrenceMonitorsList,
  occurrenceMonitorUpdate,
  occurrenceRunsList,
  occurrencesGet,
  occurrencesSet,
  occurrenceThemesList,
} from "./write-occurrences";
import {
  apiKeyRevoke,
  businessHoursCreate,
  businessHoursDelete,
  businessHoursUpdate,
  experimentCreate,
  experimentDelete,
  experimentUpdate,
  langfuseConnect,
  type McpApprovalLink,
  type McpPriceOverride,
  proactiveBreakerResume,
  proactiveBreakerSet,
  tenantSettingsUpdate,
} from "./write-settings";
import {
  alertChannelCreate,
  alertChannelDelete,
  alertChannelTest,
  alertChannelUpdate,
  integrationCreate,
  integrationDelete,
  integrationSwitch,
  integrationUpdate,
  type WebhookHeaderArg,
  webhookCreate,
  webhookDelete,
  webhookDeliveryRequeue,
  webhookResume,
  webhookTest,
  webhookUpdate,
} from "./write-webhooks";

// The MCP server is the THIRD transport: it projects the same tenant-scoped services the REST API
// and UI use. A server is built PER REQUEST, bound to the verified principal — every tool is
// fenced to the principal's tenant (the {tenant} in any URI never overrides the token's tenant,
// anti-IDOR) and gated by the token's scopes. Write tools (mcp:write) additionally enforce a
// tenant target, a dry-run-by-default preview, and an audit row on apply (see ./write.ts).

// Maps a write tool's result to MCP content (errors become isError text, never a thrown 500).
function writeContent(r: WriteResult) {
  if (!r.ok) {
    return {
      content: [{ type: "text" as const, text: r.error }],
      isError: true,
    };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(r.data) }] };
}

function principalCtx(principal: VerifiedToken): TenantContext {
  return {
    tenantId: principal.tenantId,
    userId: principal.userId,
    role: principal.role,
  };
}

// Registers a PER-TENANT tool. A fleet-level SUPER_ADMIN token names the tenant per call (a
// required `tenant` selector); a tenant-scoped token does not see the field. The handler, every
// gate and every service below it get an effective principal with one tenantId
// (./tenant-target.ts), and a missing or unknown `tenant` is an isError result, never a 500. Fleet
// tools (whoami, branding_*, tenant_*) use server.registerTool. `targetless` is for a tool whose
// OWN arguments can name a tenant-less trail (`audit_list` with `scope=fleet|all`): the selector
// becomes optional in the schema (the SDK refuses a missing required one before our handler), and
// an accepted call skips tenant resolution.
function registerTenantTool(
  server: McpServer,
  principal: VerifiedToken,
  name: string,
  def: {
    description: string;
    inputSchema: z.ZodRawShape;
    targetless?: (args: Record<string, unknown>) => boolean;
    // Refuse an argument the shape does not name instead of dropping it (the SDK's object strips
    // them), for a tool whose REST twin refuses an unknown key.
    strict?: boolean;
  },
  handler: (
    // biome-ignore lint/suspicious/noExplicitAny: each call site narrows `args` to its own tool shape; `any` lets those narrower handler signatures bind without a per-tool generic.
    args: any,
    eff: VerifiedToken,
    // The MCP request's own: aborted when the client cancels the call or goes away.
    signal: AbortSignal,
  ) => CallToolResult | Promise<CallToolResult>,
): void {
  const shape =
    principal.role === "SUPER_ADMIN"
      ? {
          ...def.inputSchema,
          tenant: def.targetless
            ? tenantSelectorField.optional()
            : tenantSelectorField,
        }
      : def.inputSchema;
  // Typed as the shape so the handler's `extra` keeps its inference; the SDK takes either at runtime.
  const inputSchema = (
    def.strict ? z.strictObject(shape) : shape
  ) as z.ZodRawShape;
  server.registerTool(
    name,
    { description: def.description, inputSchema },
    async (args: Record<string, unknown>, extra) => {
      if (principal.role === "SUPER_ADMIN" && def.targetless?.(args)) {
        return handler(args, principal, extra.signal);
      }
      const resolved = await resolveEffectivePrincipal(principal, args);
      if (!resolved.ok) {
        return {
          content: [{ type: "text" as const, text: resolved.error }],
          isError: true,
        };
      }
      return handler(args, resolved.eff, extra.signal);
    },
  );
}

// The same ceiling the REST body declares for a price override rate (USD per million tokens).
const PRICE_RATE_RANGE = numberRange(0, PRICE_OVERRIDE_RATE_MAX);

// Matches the playground service's own audio/file upload caps so the MCP path rejects oversized
// media before any provider call.
const MAX_MCP_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// An occurrence monitor's id; the tools that take it optionally answer for the account's first.
const monitorIdArg = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .optional();

export interface McpPlaygroundAttachment {
  mime: string;
  data_base64?: string;
  url?: string;
  filename?: string;
}

// Builds a File from an MCP playground attachment so it can flow through the SAME audio/file turn
// the UI uses. The model supplies bytes inline (`data_base64`, also accepts a full `data:` URL) or a
// remote `url` (anti-SSRF + https-only, no redirects). The explicit `mime` is honored verbatim
// (we construct the File directly, so unlike an uploaded one it does not pass through `uploadedFile`,
// which reads the type from the name). NEVER carries a secret — media only.
export async function mcpAttachmentToFile(
  att: McpPlaygroundAttachment,
): Promise<File> {
  let bytes: Uint8Array<ArrayBuffer>;
  if (att.data_base64) {
    // Tolerate a full data URL (`data:<mime>;base64,<payload>`) by keeping only the payload.
    const comma = att.data_base64.indexOf(",");
    const payload =
      att.data_base64.startsWith("data:") && comma !== -1
        ? att.data_base64.slice(comma + 1)
        : att.data_base64;
    const buf = Buffer.from(payload, "base64");
    if (buf.byteLength === 0) {
      throw new AppError(
        "attachment.data_base64 is empty or not valid base64",
        400,
      );
    }
    // Copy into a standalone ArrayBuffer-backed view (a BlobPart the File constructor accepts).
    bytes = new Uint8Array(buf.byteLength);
    bytes.set(buf);
  } else if (att.url) {
    const safe = await assertSafeOutboundUrl(att.url);
    const res = await fetch(safe, { redirect: "error" });
    if (!res.ok) {
      throw new AppError(
        `attachment.url fetch failed with status ${res.status}`,
        400,
      );
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  } else {
    throw new AppError("attachment requires either data_base64 or url", 400);
  }
  if (bytes.byteLength > MAX_MCP_ATTACHMENT_BYTES) {
    throw new AppError("attachment too large (max 25MB)", 413);
  }
  const name = att.filename?.trim() || defaultAttachmentName(att.mime);
  return new File([bytes], name, { type: att.mime });
}

// A sensible filename (extension drives nothing downstream — the explicit File `type` does — but a
// real name keeps the persisted-media replay and the audio-turn title readable).
function defaultAttachmentName(mime: string): string {
  if (mime.startsWith("audio/") || mime === "video/webm") return "voice-note";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "document.pdf";
  return "attachment";
}

export function isAudioMime(mime: string): boolean {
  return mime.startsWith("audio/") || mime === "video/webm";
}

// The per-turn options every playground branch passes on, mapped once. They were read inline in
// each of the three (text / audio / file), which is how the guardrail toggle reached one of them
// and not the others. Exported because the forwarding is the whole contract with the third
// transport, and there is no way to prove it end to end without a real provider call.
export function playgroundTurnOptions(args: {
  reply_with_audio?: boolean;
  guardrails?: boolean;
}): { forceAudio: boolean | undefined; guardrails: boolean | undefined } {
  return { forceAudio: args.reply_with_audio, guardrails: args.guardrails };
}

export function buildMcpServer(principal: VerifiedToken): McpServer {
  const server = new McpServer(
    {
      name: config.packageInfo.name,
      version: config.packageInfo.version,
    },
    {
      // Server-level scope hint (MCP `initialize` result). Clients SHOULD surface this to the model so
      // it understands what this server operates on before calling any tool (see docs/mcp.md).
      instructions:
        "This server administers a fazer.ai agents workspace (tenant): its AI " +
        "customer-service agents and their system prompts, behavior settings, granted tools and " +
        "knowledge bases; the Chatwoot channels (instances/inboxes) they answer on; live " +
        "conversations (read, hand off, re-engage); plus integrations, A/B experiments, " +
        "business hours, branding, vault credentials (referenced by name/id — secrets are never " +
        "returned), API keys, webhooks, alert channels, and audit/metrics/logs.\n\n" +
        "Access is scoped by the caller's granted scopes: mcp:read for reads, mcp:write for " +
        "changes, mcp:admin for tenant management. Write tools preview a diff and apply NOTHING " +
        "unless dry_run is false (omitting dry_run previews) — run once to preview, then again with " +
        "dry_run:false to commit. All ids are tenant-scoped. Call whoami first to see the " +
        "authenticated tenant, role and scopes.\n\n" +
        "Tenant targeting: an ordinary tenant token operates on its own tenant implicitly (no tenant " +
        "argument). A fleet-level SUPER_ADMIN token (whoami shows tenantId null) instead picks the " +
        "target per call: every per-tenant tool then takes a required `tenant` argument (a slug or id " +
        "— run tenant_list to discover them), so one session can drive many tenants. There is no need " +
        "to create a tenant to target one; do not call tenant_create unless provisioning a brand-new " +
        "workspace.",
    },
  );
  publishCompactToolSchemas(server);

  server.registerTool(
    "whoami",
    {
      description:
        "Return the authenticated principal: account, tenant, role, and scopes.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            account: await getAccountIdentity(principal.userId),
            tenantId: principal.tenantId?.toString() ?? null,
            role: principal.role,
            scopes: principal.scopes,
          }),
        },
      ],
    }),
  );

  if (hasScope(principal, "mcp:read")) {
    registerTenantTool(
      server,
      principal,
      "list_conversations",
      {
        description:
          "List recent conversations for the tenant (metadata only; no message bodies).",
        inputSchema: {
          status: z.enum(["open", "pending", "resolved", "snoozed"]).optional(),
          limit: z
            .number()
            .int()
            .optional()
            .describe("Max conversations to return (1-100, default 50)."),
          agent_id: z
            .string()
            .optional()
            .describe("Only inboxes this agent answers or observes."),
        },
      },
      async (
        args: { status?: string; limit?: number; agent_id?: string },
        eff,
      ) => {
        // Same parser as every other id: a padded or empty agent_id must not resolve to another row.
        let agentId: bigint | undefined;
        if (args.agent_id !== undefined) {
          const parsed = parseMcpId(args.agent_id, "agent_id");
          if (typeof parsed !== "bigint") {
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(parsed) },
              ],
              isError: true,
            };
          }
          agentId = parsed;
        }
        const list = await listConversations(principalCtx(eff), {
          status: args.status,
          limit: args.limit,
          agentId,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(list) }],
        };
      },
    );

    server.registerTool(
      "branding_get",
      {
        description:
          "Get the GLOBAL app identity/branding: brand name, color mode, brand color, per-theme tokens, and which logo/favicon variants exist.",
        inputSchema: {},
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(await getGlobalBranding()),
          },
        ],
      }),
    );

    registerTenantTool(
      server,
      principal,
      "agent_list",
      {
        description:
          "List the tenant's agents (id, name, enabled) so you can discover the agent_id the settings tools target.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await agentList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_settings_get",
      {
        description:
          "Get an agent's normalized BEHAVIOR config (debounce, stt, tts, split, serviceWindow, grounding, limits). credentialRef values are returned as vault entry names (never secrets); use vault:<id> when setting a credential whose name is shared by multiple types.",
        inputSchema: {
          agent_id: z.string(),
        },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await agentSettingsGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_config_health",
      {
        description:
          "Whether an agent's configuration is HEALTHY, by the checks the console's editor panel runs — a feature switched on with no credential, a credential referenced but never filled (credential_create leaves one that way), two settings that cancel out. Run it at the end of an onboarding: nothing computes these until something asks, and several are silent at runtime — guardrails with no key delivers every message unscreened while the switch reads \"on\". Per issue, `severity` is `blocking` (no answer, or an unscreened one), `degraded` (answers; a feature that is on does not run) or `advisory` (nothing is off). `healthy` = no blocking and no degraded. `unchecked` names live readings this call could not take. Returns `{ health: { agentId, agentName, healthy, counts, issues, unchecked } }`.",
        inputSchema: {
          agent_id: z.string(),
        },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await agentConfigHealth(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_call_floor",
      {
        description:
          'Estimated tokens every model call of an agent sends before the history, per part and per tool. Runs low: conversation-only context is not counted. A decisions-engine observer returns `{ engine: "decisions" }`.',
        inputSchema: {
          agent_id: z.string(),
        },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await agentCallFloor(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_playground",
      {
        description:
          "Chat with one of the tenant's agents in an isolated PLAYGROUND thread (no Chatwoot, no real customer). Runs the SAME model + system prompt + knowledge/HTTP/MCP/integration tools as production, MINUS the native conversation tools (handoff/resolve/…). Send a text `message`, OR an `attachment` (voice note / image / document) exactly like the console playground does: audio is transcribed (STT) and image/document content is extracted (vision) with the agent's configured providers, then the agent answers what it would in production (the response adds `transcription` for audio or `kind`+`extracted` for files). Returns { reply, threadId, trace, sources, … }: pass threadId back to continue the session with memory; `trace` is the sanitized execution trace (tool calls/args, results, errors — never secrets); `sources` are the KB passages the answer was grounded on. Set `reply_with_audio` to force a spoken (TTS) reply for this turn, and `guardrails: false` to skip the moderation pass (it runs by default, exactly as in the console). CAUTION: the agent's HTTP/integration tools still execute for real (a write tool will write), so treat this as a live test, not a pure simulation.",
        inputSchema: {
          agent_id: z.string(),
          message: z
            .string()
            .optional()
            .describe("The text message. Omit when sending an attachment."),
          thread_id: z.string().optional(),
          attachment: z
            .object({
              mime: z
                .string()
                .describe(
                  'Content type, e.g. "audio/ogg", "image/png", "application/pdf". Audio-like types (audio/* or video/webm) run the voice-note path (STT); everything else runs the image/document path (vision).',
                ),
              data_base64: z
                .string()
                .optional()
                .describe(
                  "The media bytes as base64 (a full data: URL is also accepted). Use this OR url.",
                ),
              url: z
                .string()
                .optional()
                .describe(
                  "A https URL to fetch the media from (anti-SSRF; no redirects). Use this OR data_base64.",
                ),
              filename: z.string().optional(),
            })
            .optional()
            .describe(
              "A voice note, image, or document to send instead of text — mirrors uploading a file in the console playground.",
            ),
          reply_with_audio: z
            .boolean()
            .optional()
            .describe(
              "Force an audio (TTS) reply for this turn regardless of the agent's saved reply mode.",
            ),
          guardrails: z
            .boolean()
            .optional()
            .describe(
              "Run the agent's guardrails over this turn (default true, matching the console). False skips the screening model call entirely, which is up to two paid calls on an output turn.",
            ),
        },
      },
      async (
        args: {
          agent_id: string;
          message?: string;
          thread_id?: string;
          attachment?: McpPlaygroundAttachment;
          reply_with_audio?: boolean;
          guardrails?: boolean;
        },
        eff,
      ) => {
        try {
          // The principal's OWN context, not an id rebuilt from it. A fleet token resolved
          // its `tenant` selector on the way in and keeps SUPER_ADMIN, so the scoped boundary
          // verifies the target again and a tenant deleted in between answers a refusal rather than
          // an empty playground.
          const ctx = principalCtx(eff);
          // Same parser as every other id: a padded or empty agent_id must not resolve to some
          // other agent's row.
          const parsedAgent = parseMcpId(args.agent_id, "agent_id");
          if (typeof parsedAgent !== "bigint") {
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(parsedAgent) },
              ],
              isError: true,
            };
          }
          const agentId = parsedAgent;
          const threadId = args.thread_id;
          const { forceAudio, guardrails } = playgroundTurnOptions(args);
          let res: unknown;
          if (args.attachment) {
            const file = await mcpAttachmentToFile(args.attachment);
            res = isAudioMime(file.type)
              ? await runPlaygroundAudioTurn({
                  ctx,
                  agentId,
                  file,
                  threadId,
                  forceAudio,
                  guardrails,
                })
              : await runPlaygroundFileTurn({
                  ctx,
                  agentId,
                  file,
                  threadId,
                  forceAudio,
                  guardrails,
                });
          } else if (args.message?.trim()) {
            res = await runPlaygroundTurn({
              ctx,
              agentId,
              message: args.message,
              threadId,
              forceAudio,
              guardrails,
            });
          } else {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Provide a non-empty message or an attachment.",
                },
              ],
              isError: true,
            };
          }
          return {
            content: [{ type: "text" as const, text: JSON.stringify(res) }],
          };
        } catch (e) {
          return {
            content: [
              {
                type: "text" as const,
                text: e instanceof Error ? e.message : String(e),
              },
            ],
            isError: true,
          };
        }
      },
    );

    registerTenantTool(
      server,
      principal,
      "agent_export",
      {
        description:
          "Export an agent's full configuration as a portable, secret-free JSON: system prompt, model config, behavior settings, and tool grants — all referencing credentials/tools/KBs BY NAME (never a secret value). Use it to share or back up a configuration; import is via REST/UI.",
        inputSchema: { agent_id: z.string() },
      },
      async (args: { agent_id: string }, eff) => {
        try {
          const parsedAgent = parseMcpId(args.agent_id, "agent_id");
          if (typeof parsedAgent !== "bigint") {
            return {
              content: [
                { type: "text" as const, text: JSON.stringify(parsedAgent) },
              ],
              isError: true,
            };
          }
          const data = await exportAgent(principalCtx(eff), parsedAgent);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(data) }],
          };
        } catch (e) {
          return {
            content: [
              {
                type: "text" as const,
                text: e instanceof Error ? e.message : String(e),
              },
            ],
            isError: true,
          };
        }
      },
    );

    // NOTE: ── expanded read coverage (mcp:read) ── Secret-bearing fields are redacted by each
    // service. Ref-bearing fields come back in one of two vocabularies, the SERVICE's choice:
    // settings reads give a vault entry NAME (`vaultNameByRef`), entity reads the stable
    // `vault:<id>`; a non-reference value reads as null (`readableVaultRef`). The descriptions
    // below say which vocabulary each tool speaks.

    registerTenantTool(
      server,
      principal,
      "agent_get",
      {
        description:
          "Get one agent's FULL configuration: name, enabled, systemPrompt, modelConfig, businessHoursId/followUpHoursId, transferWithSummary, and the normalized behavior settings bag.",
        inputSchema: { agent_id: z.string() },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await agentGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_tools_get",
      {
        description:
          "Get an agent's tool GRANTS (the selected set) plus the full tenant CATALOG of selectable tools (native, RAG knowledge bases, HTTP tool definitions, code tools, MCP connections, integration instances, document templates). Use this to discover ids before agent_tools_set.",
        inputSchema: { agent_id: z.string() },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await agentToolsGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tool_list",
      {
        description:
          "List the tenant's HTTP tool definitions (id, name, method, urlTemplate, enabled, credentialRef as a stable vault:<id> ref, null when the stored value is not a reference at all). No secrets.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await toolList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "tool_get",
      {
        description:
          "Get one HTTP tool definition in full (schemas, headers, body, allowedHosts, credentialRef as a stable vault:<id> ref, null when the stored value is not a reference at all). No secrets.",
        inputSchema: { tool_id: z.string() },
      },
      async (args: { tool_id: string }, eff) =>
        writeContent(await toolGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "code_tool_list",
      {
        description:
          "List the tenant's operator-authored code tools (id, name, label, description, inputSchema, enabled). The body is omitted; code_tool_get returns it.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await codeToolList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "code_tool_get",
      {
        description:
          "Get one code tool in full: the input schema and the body (the function the sandbox runs).",
        inputSchema: { code_tool_id: z.string() },
      },
      async (args: { code_tool_id: string }, eff) =>
        writeContent(await codeToolGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_list",
      {
        description:
          "List the tenant's data tables: rows the operator keeps (prices, fees, stock) for agents to look up exactly. Each with its columns and row count.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await dataTableList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_get",
      {
        description:
          "Get one data table: its columns with their ids, schemaVersion, row count, the agents granted it, and the ones whose prompt or settings name its tool.",
        inputSchema: { table_id: z.string() },
      },
      async (args: { table_id: string }, eff) =>
        writeContent(await dataTableGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_rows_list",
      {
        description:
          "One page of a data table's rows, each with its id and version. search finds text in any cell, whatever the case or accents; order_by is a column name.",
        inputSchema: {
          table_id: z.string(),
          limit: z.number().int().optional().describe("1 to 200, default 50."),
          offset: z.number().int().optional(),
          search: z.string().optional(),
          order_by: z.string().optional(),
          descending: z.boolean().optional(),
        },
      },
      async (args: DataTableRowsListArgs, eff) =>
        writeContent(await dataTableRowsList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_query",
      {
        description:
          "Run the lookup an agent granted this table would run, to check what it finds. It sees only the columns agents may see. To browse every column, use data_table_rows_list.",
        inputSchema: {
          table_id: z.string(),
          filters: z
            .array(
              z.object({
                column: z.string(),
                op: z.enum(LOOKUP_OPS),
                value: z.union([z.string(), z.number()]).nullish(),
              }),
            )
            .optional()
            .describe("All must match"),
          order_by: z.string().optional(),
          descending: z.boolean().optional(),
          limit: z.number().int().optional().describe("Default 10, max 50"),
          offset: z.number().int().optional(),
        },
      },
      async (args: DataTableQueryArgs, eff) =>
        writeContent(await dataTableQuery(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_export",
      {
        description:
          "Every row of a data table as CSV text, which data_table_import reads back unchanged. To look at rows, use data_table_rows_list.",
        inputSchema: {
          table_id: z.string(),
          delimiter: z.enum(CSV_DELIMITERS).optional(),
          decimal: z.enum(CSV_DECIMALS).optional(),
        },
      },
      async (
        args: {
          table_id: string;
          delimiter?: CsvDelimiter;
          decimal?: CsvDecimal;
        },
        eff,
      ) => writeContent(await dataTableExport(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "mcp_connection_list",
      {
        description:
          "List the tenant's outbound MCP server connections (id, name, transport, url/command, enabled, credentialRef as a stable vault:<id> ref, null when the stored value is not a reference at all). No secrets.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await mcpConnectionList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_list",
      {
        description:
          "List the tenant's integration instances (id, catalogType, name, enabled, config, credentialRef/inboundSecretRef as stable vault:<id> refs, null when the stored value is not a reference at all). No secrets, no route tokens.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await integrationList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_catalog",
      {
        description:
          "List the available integration CATALOG entries (catalogType, label, kind TOOLPACK/MCP/NATIVE, description, supportsInbound) the tenant can instantiate.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await integrationCatalog(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_list",
      {
        description:
          "List the tenant's knowledge bases (id, name, description, embeddingModel, chunkSize/chunkOverlap, stripContactFooters, documentCount).",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await knowledgeList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_search",
      {
        description:
          "Semantic search across the tenant's knowledge bases. Returns ranked chunks (content, source document, distance). knowledge_base_ids optionally restricts the search.",
        inputSchema: {
          query: z.string(),
          knowledge_base_ids: z
            .array(z.string())
            .optional()
            .describe(
              "Restrict the search to these knowledge base ids (from knowledge_list); omit to search every base.",
            ),
          limit: z
            .number()
            .int()
            .optional()
            .describe("Number of chunks to return (default 5)."),
        },
      },
      async (
        args: {
          query: string;
          knowledge_base_ids?: string[];
          limit?: number;
        },
        eff,
      ) => writeContent(await knowledgeSearch(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_documents_list",
      {
        description:
          "List the documents in one knowledge base, newest first (id, title, sourceType, status, chunkCount, contentChars, error). No text: knowledge_document_get has it.",
        inputSchema: {
          knowledge_base_id: z.string(),
          limit: z
            .number()
            .int()
            .optional()
            .describe("Page size (1-200); omit for the whole base."),
          cursor: z
            .string()
            .optional()
            .describe("nextCursor of the previous page."),
        },
      },
      async (
        args: { knowledge_base_id: string; limit?: number; cursor?: string },
        eff,
      ) => writeContent(await knowledgeDocumentsList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_document_get",
      {
        description:
          "Get one knowledge-base document with its full text (content), status and chunkCount.",
        inputSchema: { document_id: z.string() },
      },
      async (args: { document_id: string }, eff) =>
        writeContent(await knowledgeDocumentGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_approvals_list",
      {
        description:
          "List the tenant's knowledge-suggestion approvals (proposed title/content, rationale, source conversation/playground, reviewer comment). view 'pending' (default) awaits a person; 'discarded' is what the suggestion reviewer held back as a repeat.",
        inputSchema: { view: z.enum(["pending", "discarded"]).optional() },
      },
      async (args: { view?: "pending" | "discarded" }, eff) =>
        writeContent(await knowledgeApprovalsList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "instance_list",
      {
        description:
          "List the tenant's Chatwoot deployment (baseUrl, hasAdminToken) and its accounts (id, accountId, accountName, disconnectedAt). The admin token is NEVER returned.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await instanceList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "instance_get",
      {
        description:
          "Get one Chatwoot account (id, accountId, accountName, disconnectedAt). The shared admin token lives on the deployment and is NEVER returned.",
        inputSchema: { instance_id: z.string() },
      },
      async (args: { instance_id: string }, eff) =>
        writeContent(await instanceGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_list",
      {
        description:
          "List the tenant's Chatwoot inboxes (id, chatwootInstanceId, chatwootInboxId, name, channelType, agentId). agentId is the bound agent (null = unbound). This lists the LOCAL MIRROR, which can lag behind Chatwoot; if an inbox you expect is missing and you have mcp:write, call instance_sync_inboxes with instance_id=chatwootInstanceId and dry_run:false, then list again.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await inboxList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_list",
      {
        description:
          "List the tenant's outbound webhook subscriptions (id, url, events, enabled, secretRef as a vault NAME, maxAttempts, retryWindowMinutes, pausedUntil, contentRetentionDays). The signing secret itself is never returned.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await webhookList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_events_list",
      {
        description:
          "List the catalog of outbound event types a webhook subscription can subscribe to.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await webhookEventsList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_delivery_list",
      {
        description:
          "List outbound webhook DELIVERIES (id, subscriptionId, subscriptionEnabled, subscriptionPausedUntil, event, status, attempts, nextAttemptAt, deliveredAt, lastError), newest first. status=DEAD is the dead-letter view: what the worker gave up on. The payload is never returned. Keyset paginated via cursor; limit max 200. Requeue a dead one with webhook_delivery_requeue.",
        inputSchema: {
          // NOTE: derived from the module's vocabulary, never hand-listed — the enum on the model
          // also carries FAILED, which only the inbound side writes, and a hand copy is how a
          // filter ends up advertising a value that can never match.
          status: z.enum(OUTBOUND_DELIVERY_STATUSES).optional(),
          subscription_id: z.string().optional(),
          event: z.string().optional(),
          since: z
            .string()
            .optional()
            .describe("ISO date, lower bound on enqueue time."),
          until: z
            .string()
            .optional()
            .describe("ISO date, upper bound on enqueue time."),
          limit: z.number().int().optional(),
          cursor: z.string().optional(),
        },
      },
      async (
        args: {
          status?: string;
          subscription_id?: string;
          event?: string;
          since?: string;
          until?: string;
          limit?: number;
          cursor?: string;
        },
        eff,
      ) => writeContent(await webhookDeliveryList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_delivery_get",
      {
        description:
          "Get one outbound webhook delivery by id. Same fields as webhook_delivery_list; the payload is never returned.",
        inputSchema: { delivery_id: z.string() },
      },
      async (args: { delivery_id: string }, eff) =>
        writeContent(await webhookDeliveryGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_channel_list",
      {
        description:
          "List the tenant's flow-log alert channels (id, name, type, urlMasked, minLevel, stages, enabled, hasSecret, secretRef as a vault ref). The full URL/token is never returned (urlMasked only), and the signing secret itself never leaves the vault.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await alertChannelList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_stage_list",
      {
        description:
          "List the stage, level and event vocabularies an alert channel filters on.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await alertStageList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "business_hours_list",
      {
        description:
          "List the tenant's business-hours profiles (id, name, timezone, windows).",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await businessHoursList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "experiment_list",
      {
        description:
          "List the tenant's A/B prompt experiments (id, name, agentId, variants, enabled).",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await experimentList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "experiment_get",
      {
        description: "Get one A/B prompt experiment in full.",
        inputSchema: { experiment_id: z.string() },
      },
      async (args: { experiment_id: string }, eff) =>
        writeContent(await experimentGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "experiment_results",
      {
        description:
          "Get an experiment's results: per-variant assigned/converted counts and conversion rate, plus total assigned.",
        inputSchema: { experiment_id: z.string() },
      },
      async (args: { experiment_id: string }, eff) =>
        writeContent(await experimentResultsGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tenant_settings_get",
      {
        description:
          "Get the tenant's embedding (RAG) and Langfuse observability settings. credentialRef values are returned as vault entry NAMES, never secrets.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await tenantSettingsGet(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_breaker_get",
      {
        description:
          "Get the account-wide proactive breaker: mode, limit in force, the 24h count toward it, and whether it is tripped.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await proactiveBreakerGet(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrences_get",
      {
        description:
          "Get an occurrence monitor; without monitor_id, the account's first.",
        inputSchema: { monitor_id: monitorIdArg },
      },
      async (args: { monitor_id?: string }, eff) =>
        writeContent(await occurrencesGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_monitors_list",
      {
        description: "List the account's occurrence monitors.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await occurrenceMonitorsList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_runs_list",
      {
        description:
          "An occurrence monitor's rounds, newest first, and its cost.",
        inputSchema: {
          monitor_id: monitorIdArg,
          limit: ranged(RUNS_LIMIT_RANGE).optional(),
          before: z
            .string()
            .regex(/^[1-9][0-9]{0,18}$/)
            .optional(),
        },
      },
      async (
        args: { monitor_id?: string; limit?: number; before?: string },
        eff,
      ) => writeContent(await occurrenceRunsList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_themes_list",
      {
        description:
          "List an occurrence monitor's open themes, flagged first; with theme_id, that theme's conversations and sentences.",
        inputSchema: {
          monitor_id: monitorIdArg,
          theme_id: z.string().optional(),
          flagged: z.boolean().optional(),
          limit: ranged(THEMES_LIMIT_RANGE).optional(),
        },
      },
      async (
        args: {
          monitor_id?: string;
          theme_id?: string;
          flagged?: boolean;
          limit?: number;
        },
        eff,
      ) => writeContent(await occurrenceThemesList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_flag_episodes_list",
      {
        description: "List the flag episodes overlapping [since, until).",
        inputSchema: {
          monitor_id: monitorIdArg,
          since: z.string(),
          until: z.string(),
          limit: z.number().int().min(1).max(FLAG_EPISODES_MAX).optional(),
        },
      },
      async (
        args: {
          monitor_id?: string;
          since: string;
          until: string;
          limit?: number;
        },
        eff,
      ) => writeContent(await occurrenceFlagEpisodesList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "vault_list",
      {
        description:
          "List the tenant's vault entries by NAME, kind, baseUrl and paramName, plus the oauth settings and token state of a kind that obtains its own token. The secret VALUE and the token are never returned. Use these names as the credentialRef/secretRef for the write tools.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await vaultList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "vault_references",
      {
        description:
          "List which entities (tools, MCP connections, integrations, webhooks, agents, tenant settings) reference a vault entry — check before assuming a credential is unused.",
        inputSchema: { vault_id: z.string() },
      },
      async (args: { vault_id: string }, eff) =>
        writeContent(await vaultReferencesGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "api_key_list",
      {
        description:
          "List the tenant's API keys (id, displayName, keyPrefix, role, lastUsedAt, revokedAt). The token itself is never returned (prefix only).",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await apiKeyList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "audit_list",
      {
        description:
          "Audit log, newest first. before/after are sanitized at write time, never secrets. Keyset cursor; limit 100 (max 500). `scope`: tenant (default), fleet (rows keyed to no tenant) or all; fleet/all need SUPER_ADMIN. `latestAt` is that trail's newest row, past any filter.",
        inputSchema: {
          action: z.string().optional(),
          // NOTE: derived from the vocabulary and never hand-listed, for the reason `logs_query`
          // carries one line below: a copy drifts, and the server then refuses a value it had just
          // advertised.
          actor_type: z.enum(ACTOR_TYPES).optional(),
          actor_id: z.string().optional(),
          since: z.string().optional(),
          until: z.string().optional(),
          limit: z.number().int().optional(),
          cursor: z.string().optional(),
          // Derived, for the same reason `actor_type` above is: a hand-listed copy drifts, and the
          // server then refuses a value it had just advertised.
          scope: z.enum(AUDIT_SCOPES).optional(),
        },
        // The only tool on this list that can name its own trail. `fleet` and `all` read the rows
        // keyed to no tenant, so a fleet-level token reaches them WITHOUT selecting one -- which is
        // the shape a fleet-scoped API key has, and the only shape a deployment with no tenants at
        // all can offer. A value that is not a scope falls through to the ordinary path and is
        // rejected by `auditList`, which owns that message.
        targetless: (args) =>
          typeof args.scope === "string" &&
          isAuditScope(args.scope) &&
          args.scope !== "tenant",
      },
      async (
        args: {
          action?: string;
          actor_type?: string;
          actor_id?: string;
          since?: string;
          until?: string;
          limit?: number;
          cursor?: string;
          scope?: string;
        },
        eff,
      ) => writeContent(await auditList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "logs_query",
      {
        description:
          "Query the execution-flow logs (per-stage runtime telemetry, PII-free). Filters: since/until (ISO), level, stage, agent_id, conversation_id, turn_id, source, search (substring on errorMessage). Keyset paginated via cursor; limit max 200.",
        inputSchema: {
          since: z.string().optional(),
          until: z.string().optional(),
          level: z.enum(FLOW_LEVELS).optional(),
          // NOTE: derived from the vocabulary, never listed here: a hand copy had drifted to 8 of the
          // 11 stages while `logs_stages` (mcp/read.ts) advertised all 11, so a caller filtering by a
          // stage this very server had just told it about was refused.
          stage: z.enum(SELECTABLE_STAGES).optional(),
          agent_id: z.string().optional(),
          conversation_id: z.string().optional(),
          turn_id: z.string().optional(),
          source: z
            .enum(["inbox", "all", "playground", "client"])
            .optional()
            .describe("Defaults to inbox (real traffic) when omitted."),
          audience: z.enum(CLIENT_AUDIENCES).optional(),
          search: z.string().optional(),
          limit: z.number().int().optional(),
          cursor: z.string().optional(),
        },
      },
      async (
        args: {
          since?: string;
          until?: string;
          level?: string;
          stage?: string;
          agent_id?: string;
          conversation_id?: string;
          turn_id?: string;
          source?: string;
          audience?: ClientAudience;
          search?: string;
          limit?: number;
          cursor?: string;
        },
        eff,
      ) => writeContent(await logsQuery(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "logs_export",
      {
        description:
          "Export the (filtered) execution-flow logs as a downloadable CSV or JSON file, newest first. Same filters as logs_query (since/until ISO, level, stage, agent_id, conversation_id, turn_id, source, audience, search). Returns { format, filename, count, truncated, content } — `content` is the serialized file. Bounded by max_rows (default 1000, hard cap 10000); `truncated` is true when more rows matched than were returned.",
        inputSchema: {
          since: z.string().optional(),
          until: z.string().optional(),
          level: z.enum(FLOW_LEVELS).optional(),
          // NOTE: derived from the vocabulary, never listed here: a hand copy had drifted to 8 of the
          // 11 stages while `logs_stages` (mcp/read.ts) advertised all 11, so a caller filtering by a
          // stage this very server had just told it about was refused.
          stage: z.enum(SELECTABLE_STAGES).optional(),
          agent_id: z.string().optional(),
          conversation_id: z.string().optional(),
          turn_id: z.string().optional(),
          source: z
            .enum(["inbox", "all", "playground", "client"])
            .optional()
            .describe("Defaults to inbox (real traffic) when omitted."),
          audience: z.enum(CLIENT_AUDIENCES).optional(),
          search: z.string().optional(),
          format: z
            .enum(["csv", "json"])
            .optional()
            .describe("Export format; defaults to csv."),
          max_rows: z
            .number()
            .int()
            .optional()
            .describe("Max rows to export (default 1000, hard cap 10000)."),
        },
      },
      async (
        args: {
          since?: string;
          until?: string;
          level?: string;
          stage?: string;
          agent_id?: string;
          conversation_id?: string;
          turn_id?: string;
          source?: string;
          audience?: ClientAudience;
          search?: string;
          format?: string;
          max_rows?: number;
        },
        eff,
      ) => writeContent(await logsExport(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "metrics_get",
      {
        description:
          "Get the dashboard KPIs (conversation involvement/resolution/automation rates) plus consolidated LLM usage (tokens/calls by agent/inbox/model/source) and conversation counts by status. Optional since (ISO), source and audience. A long period may be refused as too slow; a shorter period answers sooner.",
        inputSchema: {
          since: z.string().optional(),
          source: z.enum(["inbox", "playground", "client"]).optional(),
          audience: z.enum(CLIENT_AUDIENCES).optional(),
        },
      },
      async (
        args: {
          since?: string;
          until?: string;
          tz?: string;
          source?: string;
          audience?: ClientAudience;
        },
        eff,
        signal,
      ) => writeContent(await metricsGet(eff, args, { signal })),
    );

    registerTenantTool(
      server,
      principal,
      "metrics_timeseries",
      {
        description:
          "LLM usage per local day, week (past 92 days) or month (past 730), per `grain`; tz is an IANA zone.",
        inputSchema: {
          since: z.string().optional(),
          until: z.string().optional(),
          tz: z.string().optional(),
          source: z.enum(["inbox", "playground", "client"]).optional(),
          audience: z.enum(CLIENT_AUDIENCES).optional(),
        },
      },
      async (
        args: {
          since?: string;
          until?: string;
          tz?: string;
          source?: string;
          audience?: ClientAudience;
        },
        eff,
      ) => writeContent(await metricsTimeseries(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_get",
      {
        description:
          "Get one conversation's metadata (status, assignee, inbox, contact, last error). No message bodies — use conversation_messages.",
        inputSchema: { conversation_id: z.string() },
      },
      async (args: { conversation_id: string }, eff) =>
        writeContent(await conversationGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_handover_options",
      {
        description:
          "The agents for conversation_handover, each with the reason it cannot take this conversation (null when it can), and what the chosen one does first.",
        inputSchema: { conversation_id: z.string() },
      },
      async (args: { conversation_id: string }, eff) =>
        writeContent(await conversationHandoverOptions(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_messages",
      {
        description:
          "Fetch a conversation's message thread from Chatwoot (content, type, sender, private flag, timestamps). Degrades gracefully (messagesUnavailable) if Chatwoot is unreachable.",
        inputSchema: { conversation_id: z.string() },
      },
      async (args: { conversation_id: string }, eff) =>
        writeContent(await conversationMessages(eff, args)),
    );

    // The document READS live here with every other *_list/*_get, not with the writes below: the
    // scope contract in docs/mcp.md is that mcp:read sees everything that only reads, and these
    // five went out inside the write block — invisible to a read-only token even though their own
    // implementations go through readGate.
    registerTenantTool(
      server,
      principal,
      "document_template_list",
      {
        description:
          "List the tenant's document templates (id, name, slug, the agent tool name it produces, declared fields, block count, numbering). The blocks themselves come from document_template_get.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await documentTemplateList(eff)),
    );

    registerTenantTool(
      server,
      principal,
      "document_template_get",
      {
        description:
          "Get one document template in full: its blocks, declared fields and style, exactly as document_template_update accepts them.",
        inputSchema: { document_template_id: z.string() },
      },
      async (args: { document_template_id: string }, eff) =>
        writeContent(await documentTemplateGet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "document_starters_list",
      {
        description:
          "Ready-made document templates (quote, proposal, receipt, blank) that document_template_create can start from with `starter`.",
        inputSchema: { locale: z.enum(["pt-BR", "en-US"]).optional() },
      },
      async (args: { locale?: "pt-BR" | "en-US" }, eff) =>
        writeContent(await documentStarterList(eff, args)),
    );

    // Proactive message reads, here with the other reads for the scope contract.
    registerTenantTool(
      server,
      principal,
      "proactive_message_list",
      {
        description:
          "List an agent's proactive messages: what an external system fires by key through a GENERIC integration's receptor, as a template or a text.",
        inputSchema: { agent_id: z.string() },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await proactiveMessageList(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_message_inboxes",
      {
        description:
          "An agent's inboxes for a proactive message: what each sends, to whom, the ban risk, its templates.",
        inputSchema: { agent_id: z.string() },
      },
      async (args: { agent_id: string }, eff) =>
        writeContent(await proactiveMessageInboxes(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_message_dispatches",
      {
        description:
          "A proactive message's recent dispatches, newest first, with status, the reason one stopped and the taps on its options with their outcome.",
        inputSchema: {
          proactive_message_id: z.string(),
          limit: z.number().int().min(1).max(100).optional(),
        },
      },
      async (args: { proactive_message_id: string; limit?: number }, eff) =>
        writeContent(await proactiveMessageDispatches(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "issued_document_list",
      {
        description:
          "Issued documents, newest first (id, title, number, template, status, thread, approval, revoked). `q` matches number or title; `before` an id pages back. PDFs: console only.",
        inputSchema: {
          template_id: z.string().optional(),
          thread_id: z.string().optional(),
          limit: z.number().int().optional(),
          before: z.string().optional(),
          q: z.string().optional(),
        },
      },
      async (
        args: {
          template_id?: string;
          thread_id?: string;
          limit?: number;
          before?: string;
          q?: string;
        },
        eff,
      ) => writeContent(await issuedDocumentList(eff, args)),
    );
  }

  // The two AUTHORING CONTRACTS, outside both blocks because they belong to both. Each is a
  // constant that a write tool's description names as the place its contract lives, and
  // `filterScopes` grants exactly the scopes a client asked for, so `mcp:write` without
  // `mcp:read` is a real token; registering these in the read block alone pointed that client at
  // a tool it could neither list nor call. They stay visible to a read-only token too, which is
  // what the `*_schema` sweep in tests/modules/mcp-tool-descriptions.test.ts asserts.
  if (hasScope(principal, "mcp:read") || hasScope(principal, "mcp:write")) {
    // NOTE: The authoring contract, served on demand like document_template_schema: only a caller
    // actually writing a body needs it.
    registerTenantTool(
      server,
      principal,
      "code_tool_schema",
      {
        description:
          "The authoring contract for a code tool body: every `context` key with its type and whether it can be ABSENT, what a return and a throw mean, and the sandbox limits. Generated from the modules that enforce them. Call it once before writing `code`.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(codeToolSchema(eff)),
    );

    // NOTE: the block vocabulary is served HERE, on demand, instead of being published in every
    // tools/list as the input schema of the two write tools. A document block is a six-variant
    // discriminated union, and JSON Schema publishes a union by inlining every variant — measured at
    // ~3.2k characters per tool, paid by every client on every session, for a contract only a caller
    // actually authoring a template needs. Nothing on the client side renders a form for a six-way
    // oneOf, so the cost buys nothing. The enforcement is not weakened: the service validates
    // strictly, and its refusal names the block and the rule.
    registerTenantTool(
      server,
      principal,
      "document_template_schema",
      {
        description:
          "The authoring contract for document templates: JSON Schema for every block type, for a declared field and for the style, plus the full {{token}} list. Generated from the validator itself, so it is exactly what document_template_create accepts. Call it once before authoring blocks.",
        inputSchema: {},
      },
      async (_args, eff) => writeContent(await documentTemplateSchema(eff)),
    );
  }

  if (hasScope(principal, "mcp:write")) {
    registerTenantTool(
      server,
      principal,
      "prompt_set",
      {
        description:
          "Set an agent's system prompt. Previews a diff and applies NOTHING unless dry_run is false.",
        inputSchema: {
          agent_id: z.string(),
          system_prompt: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          agent_id: string;
          system_prompt: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await promptSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_settings_set",
      {
        description:
          "Patch an agent's BEHAVIOR config. Each block is a PARTIAL patch MERGED into the existing settings (untouched keys preserved) and re-validated by the runtime readers, which CLAMP rather than refuse: a number outside its band is stored at the nearest end, and a value they cannot use at all is stored as the block's default. Previews a normalized diff and applies NOTHING unless dry_run is false \u2014 read the diff, it is where a clamp becomes visible. credentialRef accepts a vault entry NAME or a stable vault:<id> ref (use vault:<id> when several entries share a name). The fields, choices and ranges of every block are in this tool's SCHEMA; what each block does, and what it costs, is in docs/ (tts, stt, split, service-window, channel-redirect, graph, logs, chatwoot). REFUSED, as opposed to clamped: operator free text over its cap is refused, not trimmed, on the preview as well as the apply \u2014 handoff.instructions 1500, followUp step instructions 2000, availability.awayMessage 2000, vision.extractionPrompt 4000. Also refused: a contactFields.writable field outside contactFields.context (the stored one when omitted). Only text this write INTRODUCES or CHANGES, so re-sending a stored over-cap value untouched is not a refusal. SAVED BUT DEAD, as opposed to refused: a tts block that ends up carrying normalizeModel or normalizeCredentialRef with no normalizeProvider (even the agent's own value) is stored without complaint and the rewrite NEVER RUNS \u2014 a model id and a key belong to the vendor they were picked from, so name it. On memory.compaction that same mistake, or a provider other than the agent's with no credentialRef of its own, stops the SUMMARISER instead and the thread stays raw. Same shape: an availability.awayMessage carrying {proximo_atendimento}/{next_open} is WITHHELD ENTIRELY when the schedule never reopens, because there is no honest value to interpolate. (Appointment reminders live on the Calendar integration's config \u2014 see integration_update.)",
        inputSchema: {
          agent_id: z.string(),
          ...BEHAVIOR_PATCH_ARGS_SHAPE,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: BehaviorPatchArgs & { agent_id: string; dry_run?: boolean },
        eff,
      ) => writeContent(await agentSettingsSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tenant_update",
      {
        description:
          "Update the targeted tenant (name). Previews a diff and applies NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { name?: string; dry_run?: boolean }, eff) =>
        writeContent(await tenantUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "credential_create",
      {
        description:
          "Create a PENDING credential reference in the vault (a placeholder). This tool NEVER accepts a secret value: it returns a fillAt deeplink where the operator fills the secret in the console, plus, for some kinds, a fillHint to relay with it (how that kind's form is filled). Other write tools can reference the entry by NAME immediately, but it resolves as 'missing' at runtime until filled; the vault list and the agent editor flag the pending state. kind = a vault secret type id (default 'generic'); pass base_url/param_name when the kind requires them (these are not secrets). For an API that exchanges a client ID and secret for a token that expires, use kind 'oauth_client_credentials' with oauth.token_url: the operator fills only the client, and the token is renewed by itself. There param_name is the token's header (default Authorization), and oauth is readable, so never a secret. Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string(),
          kind: z.string().optional(),
          base_url: z.string().nullable().optional(),
          param_name: z.string().nullable().optional(),
          oauth: z
            .object({
              token_url: z.string(),
              scope: z.string().nullable().optional(),
              params: z.record(z.string(), z.unknown()).nullable().optional(),
              client_auth: z.enum(CLIENT_AUTH_METHODS).nullable().optional(),
              token_prefix: z
                .string()
                .nullable()
                .optional()
                .describe(
                  "Text before the token in its header. Omitted: Bearer in Authorization, nothing in any other header.",
                ),
            })
            .nullable()
            .optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: CredentialCreateArgs, eff) =>
        writeContent(await credentialCreate(eff, args)),
    );

    // ── agent-builder writes (mcp:write; dry-run by default + audit) ──

    registerTenantTool(
      server,
      principal,
      "agent_create",
      {
        description:
          'Create an agent. kind is fixed at creation: "text" (default) or "voice" (WhatsApp calls; bind with inbox_bind_voice). Previews the normalized input and creates NOTHING unless dry_run is false. model_config may carry a credentialRef as a vault entry NAME (resolved server-side; never a raw key). Use prompt_set for the system prompt and agent_settings_set for behavior.',
        inputSchema: {
          name: z.string(),
          system_prompt: z.string().optional(),
          enabled: z.boolean().optional(),
          mode: z.enum(AGENT_MODES).optional(),
          kind: z.enum(AGENT_KINDS).optional(),
          transfer_with_summary: z.boolean().optional(),
          model_config: z.record(z.string(), z.unknown()).optional(),
          business_hours_id: z.string().nullable().optional(),
          follow_up_hours_id: z.string().nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          system_prompt?: string;
          enabled?: boolean;
          mode?: AgentMode;
          kind?: AgentKind;
          transfer_with_summary?: boolean;
          model_config?: Record<string, unknown>;
          business_hours_id?: string | null;
          follow_up_hours_id?: string | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await agentCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_update",
      {
        description:
          "Update an agent's name/enabled/mode/transfer_with_summary/model_config/business_hours_id/follow_up_hours_id. mode is 'test' (silent until /teste or /test), 'production' (answers) or 'monitoring' (only reads). enabled:false hands its conversations to the team. Previews a diff and applies NOTHING unless dry_run is false. (System prompt → prompt_set; behavior → agent_settings_set.) model_config credentialRef accepts a vault NAME.",
        inputSchema: {
          agent_id: z.string(),
          name: z.string().optional(),
          enabled: z.boolean().optional(),
          mode: z.enum(AGENT_MODES).optional(),
          transfer_with_summary: z.boolean().optional(),
          model_config: z.record(z.string(), z.unknown()).optional(),
          business_hours_id: z.string().nullable().optional(),
          follow_up_hours_id: z.string().nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          agent_id: string;
          name?: string;
          enabled?: boolean;
          mode?: AgentMode;
          transfer_with_summary?: boolean;
          model_config?: Record<string, unknown>;
          business_hours_id?: string | null;
          follow_up_hours_id?: string | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await agentUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_clone",
      {
        description:
          "Clone an agent (full config copy, including tool grants). Previews source/new names and clones NOTHING unless dry_run is false. name overrides the new agent's name.",
        inputSchema: {
          agent_id: z.string(),
          name: z.string().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { agent_id: string; name?: string; dry_run?: boolean },
        eff,
      ) => writeContent(await agentClone(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_import",
      {
        description:
          "Import an agent from a portable export JSON (the shape agent_export produces). Previews what would be created and imports NOTHING unless dry_run is false. The agent is ALWAYS created disabled and in test mode; components are recreated/reused BY NAME. Any credential missing in the target tenant is created as a PENDING vault entry with its reference kept wired (flagged in the warnings for the operator to fill afterward); kinds that cannot be pending (managed OAuth, or kinds requiring a base URL / param name) are reported as not-found instead.",
        inputSchema: {
          export: z.record(z.string(), z.unknown()),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { export: Record<string, unknown>; dry_run?: boolean },
        eff,
      ) => writeContent(await agentImport(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_delete",
      {
        description:
          "Delete an agent. Its conversations go to the team. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          agent_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { agent_id: string; dry_run?: boolean }, eff) =>
        writeContent(await agentDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "agent_tools_set",
      {
        description:
          "REPLACE an agent's entire set of tool grants (it is not additive — pass the full desired set). Discover ids via agent_tools_get. Each grant has a source (NATIVE/RAG/HTTP/MCP/INTEGRATION/DOCUMENT/CODE/DATA_TABLE) and the matching id(s): toolDefinitionId (HTTP), mcpServerConnectionId (MCP), integrationInstanceId (INTEGRATION), documentTemplateId (DOCUMENT), codeToolDefinitionId (CODE, from code_tool_list), dataTableId (DATA_TABLE, from data_table_list), knowledgeBaseIds (RAG), enabledTools (names to enable within the source). For a RAG grant, omitting enabledTools defaults to search_knowledge (the knowledge base would otherwise be granted but unreachable). Previews current vs next and applies NOTHING unless dry_run is false.",
        inputSchema: {
          agent_id: z.string(),
          grants: z.array(
            z.object({
              source: z.enum([
                "NATIVE",
                "RAG",
                "HTTP",
                "MCP",
                "INTEGRATION",
                "DOCUMENT",
                "CODE",
                "DATA_TABLE",
              ]),
              toolDefinitionId: z.string().nullable().optional(),
              mcpServerConnectionId: z.string().nullable().optional(),
              integrationInstanceId: z.string().nullable().optional(),
              documentTemplateId: z.string().nullable().optional(),
              codeToolDefinitionId: z.string().nullable().optional(),
              dataTableId: z.string().nullable().optional(),
              knowledgeBaseIds: z.array(z.string()).optional(),
              enabledTools: z.array(z.string()).optional(),
            }),
          ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          agent_id: string;
          grants: Array<{
            source: string;
            toolDefinitionId?: string | null;
            mcpServerConnectionId?: string | null;
            integrationInstanceId?: string | null;
            documentTemplateId?: string | null;
            codeToolDefinitionId?: string | null;
            dataTableId?: string | null;
            knowledgeBaseIds?: string[];
            enabledTools?: string[];
          }>;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await agentToolsSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tool_create",
      {
        description:
          'Create an HTTP tool definition. Previews the normalized input and creates NOTHING unless dry_run is false. input_schema is a compact field map — {"field": {"type": "string"|"integer"|"number"|"boolean"|"enum"|"array"|"object", "required"?: true, "description"?: "...", "enumValues"?: [...], "itemType"?: "..."}} — standard JSON Schema ({"properties": ..., "required": [...]}) is also accepted and converted to that shape. Reference a field as {{field}} inside url_template, query values, headers and the body; {{secret}} injects the credential and context vars like {{conversation_id}}/{{contact_name}} also resolve, and {{proactive.<field>}} is the data of the latest proactive message still open to an answer. body is {"mode":"kv","rows":[{"key":…,"value":…}]} for a flat payload or {"mode":"raw","raw":"…"} for anything else — write a NESTED payload with raw; an object of your own keys is refused, because it is not a template and would be dropped (empty/absent keeps the legacy assembly from the declared fields). Single-brace {field} is normalized to {{field}} when it matches a declared field or context var; the dry-run preview reports conversions and unrecognized placeholders as warnings. credential_ref accepts a vault entry NAME (resolved server-side; never a raw secret). allowed_hosts is the SSRF allowlist.',
        inputSchema: {
          name: z.string(),
          label: z.string().optional(),
          url_template: z.string(),
          allowed_hosts: z.array(z.string()),
          method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
          description: z.string().nullable().optional(),
          headers: z.record(z.string(), z.unknown()).optional(),
          input_schema: inputSchemaArg,
          output_schema: z
            .record(z.string(), z.unknown())
            .optional()
            .describe(
              'How the response reaches the model: {"mode":"template","template":"**{{razao_social}}**\nStatus: {{situacao}}"}. A token is a dotted path into the response body, a number for a list position (data.items.0.name); one that does not resolve renders "(not returned)". A list: {{#each items}}- {{name}}\n{{/each}} repeats per item, paths inside are relative to the item and {{.}} is the item; 50 items at most, the rest counted. Rendered BEFORE the max_response_chars clip. Omitted, or any other shape: the raw body, clipped.',
            ),
          query: z.record(z.string(), z.unknown()).optional(),
          body: z.record(z.string(), z.unknown()).optional(),
          credential_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          expected_statuses: z
            .array(ranged(HTTP_STATUS_RANGE))
            .optional()
            .describe(
              "HTTP statuses this tool treats as ordinary results instead of integration failures (e.g. [404] where 'not found' is data). The model receives the same 'HTTP <status>' text either way; only the log level and the alert dispatch change. Empty keeps every non-2xx a failure.",
            ),
          ack_enabled: z.boolean().optional(),
          ack_message: z.string().nullable().optional(),
          max_response_chars: ranged(MODEL_RESPONSE_CHAR_RANGE)
            .nullable()
            .optional()
            .describe(
              "Characters of the response the model gets; null is the default, 4000.",
            ),
          silence_truncation_alert: z
            .boolean()
            .optional()
            .describe(
              "true: an expected cut of the response logs at info and stops alerting. Default false.",
            ),
          sensitive: z
            .boolean()
            .optional()
            .describe(
              "true: its arguments and result are never logged nor sent to Langfuse, whatever logToolValues and sendContent say. Default false.",
            ),
          conversation_ref_integration_id: z
            .union([z.string(), ranged(ROW_ID_RANGE)])
            .nullable()
            .optional()
            .describe(
              "GENERIC integration id this tool mints {{conversation_ref}} for (your system posts it back to that webhook). Required when a template uses it; null clears.",
            ),
          acted_when: z
            .object({
              path: z.string().optional(),
              equals: z.string().optional(),
            })
            .strict()
            .nullable()
            .optional()
            .describe(
              'When a 2xx counts as acted for turn review: {"path":"data.status","equals":"ok"}; no equals = path present. {} only with an appointment. null = off.',
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          label?: string;
          url_template: string;
          allowed_hosts: string[];
          method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
          description?: string | null;
          headers?: Record<string, unknown>;
          input_schema?: Record<string, unknown>;
          output_schema?: Record<string, unknown>;
          query?: Record<string, unknown>;
          body?: Record<string, unknown>;
          credential_ref?: string | null;
          enabled?: boolean;
          expected_statuses?: number[];
          ack_enabled?: boolean;
          ack_message?: string | null;
          max_response_chars?: number | null;
          silence_truncation_alert?: boolean;
          sensitive?: boolean;
          conversation_ref_integration_id?: string | number | null;
          acted_when?: { path?: string; equals?: string } | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await toolCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tool_update",
      {
        description:
          'Update an HTTP tool definition. Previews a diff and applies NOTHING unless dry_run is false. Same authoring contract as tool_create: input_schema is the compact field map (standard JSON Schema is accepted and converted), fields are referenced as {{field}} in url_template/query/headers/body, body is {"mode":"kv","rows":[…]} or {"mode":"raw","raw":"…"} (nested payloads go in raw), and single-brace {field} is normalized when it matches a declared field or context var — the dry-run diff shows the canonical form plus warnings. credential_ref accepts a vault entry NAME (null clears it).',
        inputSchema: {
          tool_id: z.string(),
          name: z.string().optional(),
          label: z.string().optional(),
          url_template: z.string().optional(),
          allowed_hosts: z.array(z.string()).optional(),
          method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
          description: z.string().nullable().optional(),
          headers: z.record(z.string(), z.unknown()).optional(),
          input_schema: inputSchemaArg,
          output_schema: z
            .record(z.string(), z.unknown())
            .optional()
            .describe(
              'How the response reaches the model: {"mode":"template","template":"**{{razao_social}}**\nStatus: {{situacao}}"}. A token is a dotted path into the response body, a number for a list position (data.items.0.name); one that does not resolve renders "(not returned)". A list: {{#each items}}- {{name}}\n{{/each}} repeats per item, paths inside are relative to the item and {{.}} is the item; 50 items at most, the rest counted. Rendered BEFORE the max_response_chars clip. Omitted, or any other shape: the raw body, clipped.',
            ),
          query: z.record(z.string(), z.unknown()).optional(),
          body: z.record(z.string(), z.unknown()).optional(),
          credential_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          expected_statuses: z
            .array(ranged(HTTP_STATUS_RANGE))
            .optional()
            .describe(
              "HTTP statuses this tool treats as ordinary results instead of integration failures (e.g. [404] where 'not found' is data). The model receives the same 'HTTP <status>' text either way; only the log level and the alert dispatch change. Empty keeps every non-2xx a failure.",
            ),
          ack_enabled: z.boolean().optional(),
          ack_message: z.string().nullable().optional(),
          max_response_chars: ranged(MODEL_RESPONSE_CHAR_RANGE)
            .nullable()
            .optional()
            .describe(
              "Characters of the response the model gets; null is the default, 4000.",
            ),
          silence_truncation_alert: z
            .boolean()
            .optional()
            .describe(
              "true: an expected cut of the response logs at info and stops alerting. Default false.",
            ),
          sensitive: z
            .boolean()
            .optional()
            .describe(
              "true: its arguments and result are never logged nor sent to Langfuse, whatever logToolValues and sendContent say. Default false.",
            ),
          conversation_ref_integration_id: z
            .union([z.string(), ranged(ROW_ID_RANGE)])
            .nullable()
            .optional()
            .describe(
              "GENERIC integration id this tool mints {{conversation_ref}} for (your system posts it back to that webhook). Required when a template uses it; null clears.",
            ),
          acted_when: z
            .object({
              path: z.string().optional(),
              equals: z.string().optional(),
            })
            .strict()
            .nullable()
            .optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          tool_id: string;
          name?: string;
          label?: string;
          url_template?: string;
          allowed_hosts?: string[];
          method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
          description?: string | null;
          headers?: Record<string, unknown>;
          input_schema?: Record<string, unknown>;
          output_schema?: Record<string, unknown>;
          query?: Record<string, unknown>;
          body?: Record<string, unknown>;
          credential_ref?: string | null;
          enabled?: boolean;
          expected_statuses?: number[];
          ack_enabled?: boolean;
          ack_message?: string | null;
          max_response_chars?: number | null;
          silence_truncation_alert?: boolean;
          sensitive?: boolean;
          conversation_ref_integration_id?: string | number | null;
          acted_when?: { path?: string; equals?: string } | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await toolUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tool_delete",
      {
        description:
          "Delete an HTTP tool definition. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: { tool_id: z.string(), dry_run: z.boolean().optional() },
      },
      async (args: { tool_id: string; dry_run?: boolean }, eff) =>
        writeContent(await toolDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "code_tool_create",
      {
        description:
          'Create a code tool: a JavaScript function the operator writes, which an agent calls with typed arguments and whose return value it reads. Previews the normalized input plus the body\'s static warnings and creates NOTHING unless dry_run is false. code is the body of `function (input, context) { … }` and answers with `return` (the value reaches the agent as JSON). input is the arguments declared in input_schema, the compact field map tool_create takes (standard JSON Schema is accepted and converted). Call code_tool_schema for what `context` carries, what is available inside the body, the limits, and which of them mark the call failed. Code that does not parse is SAVED and reported in `warnings`; it fails at call time. name shares one namespace with HTTP tools and the built-in tools. Grant it with agent_tools_set: source "CODE", codeToolDefinitionId.',
        inputSchema: {
          name: z.string(),
          label: z.string().optional(),
          description: z.string(),
          input_schema: inputSchemaArg,
          code: z.string(),
          enabled: z.boolean().optional(),
          silence_truncation_alert: z
            .boolean()
            .optional()
            .describe(
              "true: an expected cut of the result logs at info and stops alerting. Default false.",
            ),
          sensitive: z
            .boolean()
            .optional()
            .describe(
              "true: its arguments and result are never logged nor sent to Langfuse, whatever logToolValues and sendContent say. Default false.",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: CodeToolWriteArgs & { dry_run?: boolean }, eff) =>
        writeContent(await codeToolCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "code_tool_update",
      {
        description:
          "Update a code tool. Previews a diff and applies NOTHING unless dry_run is false. Same authoring contract as code_tool_create: code is the body of `function (input, context) { … }`, input_schema is the compact field map (standard JSON Schema is accepted and converted, and the diff shows the canonical form). A new body that does not parse is SAVED and reported in `warnings`; it fails at call time.",
        inputSchema: {
          code_tool_id: z.string(),
          name: z.string().optional(),
          label: z.string().optional(),
          description: z.string().optional(),
          input_schema: inputSchemaArg,
          code: z.string().optional(),
          enabled: z.boolean().optional(),
          silence_truncation_alert: z
            .boolean()
            .optional()
            .describe(
              "true: an expected cut of the result logs at info and stops alerting. Default false.",
            ),
          sensitive: z
            .boolean()
            .optional()
            .describe(
              "true: its arguments and result are never logged nor sent to Langfuse, whatever logToolValues and sendContent say. Default false.",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: CodeToolWriteArgs & { code_tool_id: string; dry_run?: boolean },
        eff,
      ) => writeContent(await codeToolUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "code_tool_delete",
      {
        description:
          "Delete a code tool. Previews the target and deletes NOTHING unless dry_run is false; an agent that had it granted loses the grant.",
        inputSchema: {
          code_tool_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { code_tool_id: string; dry_run?: boolean }, eff) =>
        writeContent(await codeToolDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_create",
      {
        description:
          "Create an empty data table, then fill it with data_table_rows_add. Previews and creates NOTHING unless dry_run is false. Column types: text, number, boolean, date (YYYY-MM-DD), option (one of options). slug names the agent's tool, is derived from name when omitted and never changes.",
        inputSchema: {
          name: z.string(),
          slug: z.string().optional(),
          description: z
            .string()
            .nullable()
            .optional()
            .describe("What it holds and when to look it up, for the agent."),
          columns: dataTableColumnsArg,
          enabled: z.boolean().optional(),
          sensitive: z
            .boolean()
            .optional()
            .describe("true: what agents look up here is never logged."),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: DataTableWriteArgs, eff) =>
        writeContent(await dataTableCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_update",
      {
        description:
          "Update a data table. Previews and applies NOTHING unless dry_run is false. columns is the whole list and needs schema_version, both from data_table_get: keep a column's id to rename it, leave the column out to remove it. Removing filled cells is refused without confirm_data_loss.",
        inputSchema: {
          table_id: z.string(),
          name: z.string().optional(),
          description: z.string().nullable().optional(),
          columns: dataTableColumnsArg.optional(),
          schema_version: z
            .number()
            .int()
            .min(DATA_TABLE_VERSION_RANGE.min)
            .max(DATA_TABLE_VERSION_RANGE.max)
            .optional(),
          confirm_data_loss: z.boolean().optional(),
          revision: z
            .number()
            .int()
            .min(DATA_TABLE_VERSION_RANGE.min)
            .max(DATA_TABLE_VERSION_RANGE.max)
            .optional()
            .describe(
              "Required with confirm_data_loss: the one its refusal gives.",
            ),
          enabled: z.boolean().optional(),
          sensitive: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: DataTableWriteArgs & {
          table_id: string;
          schema_version?: number;
          confirm_data_loss?: boolean;
          revision?: number;
        },
        eff,
      ) => writeContent(await dataTableUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_delete",
      {
        description:
          "Delete a data table and all its rows. Refused while an agent is granted it whose id is not in confirm_in_use. Previews and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          table_id: z.string(),
          confirm_in_use: z.array(z.string()).optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          table_id: string;
          confirm_in_use?: string[];
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await dataTableDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_rows_add",
      {
        description:
          "Add 1 to 200 rows to a data table, all or none. Previews and adds NOTHING unless dry_run is false. Each row maps columns to values.",
        inputSchema: {
          table_id: z.string(),
          rows: z.array(z.record(z.string(), z.unknown())),
          keys: dataTableRowKeysArg,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          table_id: string;
          rows: Record<string, unknown>[];
          keys?: RowKeys;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await dataTableRowsAdd(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_row_update",
      {
        description:
          "Change cells of one row; columns left out keep theirs and null clears one. Previews and applies NOTHING unless dry_run is false. version comes from data_table_rows_list and is refused if the row changed since.",
        inputSchema: {
          table_id: z.string(),
          row_id: z.string(),
          version: z
            .number()
            .int()
            .min(DATA_TABLE_VERSION_RANGE.min)
            .max(DATA_TABLE_VERSION_RANGE.max),
          values: z.record(z.string(), z.unknown()),
          keys: dataTableRowKeysArg,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          table_id: string;
          row_id: string;
          version: number;
          values: Record<string, unknown>;
          keys?: RowKeys;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await dataTableRowUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_rows_delete",
      {
        description:
          "Delete 1 to 200 rows of a data table by id, all or none. Previews and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          table_id: z.string(),
          row_ids: z.array(z.string()),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { table_id: string; row_ids: string[]; dry_run?: boolean },
        eff,
      ) => writeContent(await dataTableRowsDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "data_table_import",
      {
        description:
          "Import CSV text into a data table, all of it or none. Previews and imports NOTHING unless dry_run is false; the preview says how each header and value was read. mode: append, replace (needs the preview's revision) or update (key_column finds the row, no match adds one). Numbers or dates the file leaves open need decimal or dates.",
        inputSchema: {
          table_id: z.string(),
          csv: z.string(),
          mode: z.enum(CSV_MODES),
          key_column: z.string().optional(),
          delimiter: z.enum(CSV_DELIMITERS).optional(),
          decimal: z.enum(CSV_DECIMALS).optional(),
          dates: z.enum(CSV_DATE_ORDERS).optional(),
          mapping: z
            .array(
              z.object({ header: z.string(), column: z.string().nullable() }),
            )
            .optional()
            .describe("For headers not named like the column; null ignores."),
          revision: z
            .number()
            .int()
            .min(DATA_TABLE_VERSION_RANGE.min)
            .max(DATA_TABLE_VERSION_RANGE.max)
            .optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: DataTableImportArgs, eff) =>
        writeContent(await dataTableImport(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "document_template_create",
      {
        description:
          'Create a document template (quote, proposal, receipt, service order) that an agent can issue and attach to a reply. Previews by RENDERING the document and creates NOTHING unless dry_run is false. Call document_template_schema first for the exact shape of blocks/fields/style; a property outside it is REFUSED by name, never ignored — this description carries only what that cannot tell you. Pass `starter` ("quote"|"proposal"|"receipt"|"blank", see document_starters_list) to begin from a ready-made template and override what you need; that is the cheapest way in. `blocks` lays the document out (header, text, fields, lineItems, totals, divider); `fields` declares what the AGENT fills at issue time, and becomes the argument list of the tool that agent gets. Rules that REFUSE the call: a field name may not start with company_, empresa_, doc_ or documento_ (those already resolve to the letterhead or to the document itself); a lineItems or totals block may only point at a field of type lineItems; and any {{token}} naming neither a declared field nor a reserved name is refused, because it would render as a blank space in a document the customer keeps. totals computes its own arithmetic from the line items — never ask a model for a sum, and never declare a field to hold one. Text blocks take **bold**, *italic* and "- " bullets and nothing else; anything richer renders as its own source. The letterhead (name, tax id, address, logo) comes from the tenant company profile, not from here.',
        inputSchema: {
          name: z.string().optional(),
          slug: z.string().optional(),
          description: z.string().nullable().optional(),
          blocks: z.array(z.record(z.string(), z.unknown())).optional(),
          fields: z.array(z.record(z.string(), z.unknown())).optional(),
          style: z.record(z.string(), z.unknown()).optional(),
          number_prefix: z.string().nullable().optional(),
          next_number: ranged(NEXT_NUMBER_RANGE).optional(),
          enabled: z.boolean().optional(),
          requires_approval: z
            .boolean()
            .optional()
            .describe(
              "A person approves each document issued from this template before the customer gets it. Off by default.",
            ),
          approval_ttl_hours: ranged(
            intRange(APPROVAL_TTL_HOURS.min, APPROVAL_TTL_HOURS.max),
          )
            .optional()
            .describe(
              "How long an approval request waits, in whole hours. Defaults to 24.",
            ),
          starter: z.string().optional(),
          locale: z.enum(["pt-BR", "en-US"]).optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: DocumentTemplateWriteArgs, eff) =>
        writeContent(await documentTemplateCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "document_template_update",
      {
        description:
          "Patch a document template; omitted fields keep their value. blocks/fields/style take the shapes document_template_schema publishes, and sending either blocks or fields re-validates BOTH — half the rules are about how the two refer to each other. Previews by rendering the result and changes NOTHING unless dry_run is false.",
        inputSchema: {
          document_template_id: z.string(),
          name: z.string().optional(),
          slug: z.string().optional(),
          description: z.string().nullable().optional(),
          blocks: z.array(z.record(z.string(), z.unknown())).optional(),
          fields: z.array(z.record(z.string(), z.unknown())).optional(),
          style: z.record(z.string(), z.unknown()).optional(),
          number_prefix: z.string().nullable().optional(),
          next_number: ranged(NEXT_NUMBER_RANGE).optional(),
          enabled: z.boolean().optional(),
          requires_approval: z
            .boolean()
            .optional()
            .describe(
              "A person approves each document issued from this template before the customer gets it. Off by default.",
            ),
          approval_ttl_hours: ranged(
            intRange(APPROVAL_TTL_HOURS.min, APPROVAL_TTL_HOURS.max),
          )
            .optional()
            .describe(
              "How long an approval request waits, in whole hours. Defaults to 24.",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: DocumentTemplateWriteArgs & { document_template_id: string },
        eff,
      ) => writeContent(await documentTemplateUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "document_template_delete",
      {
        description:
          "Delete a document template. Previews the target and deletes NOTHING unless dry_run is false. Documents already issued from it keep their own frozen copy and stay readable.",
        inputSchema: {
          document_template_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { document_template_id: string; dry_run?: boolean }, eff) =>
        writeContent(await documentTemplateDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "mcp_connection_create",
      {
        description:
          "Create an outbound MCP server connection. Previews the input and creates NOTHING unless dry_run is false. transport is streamableHttp/sse (needs url) or stdio (needs command). credential_ref accepts a vault entry NAME (resolved server-side).",
        inputSchema: {
          name: z.string(),
          transport: z.enum(["streamableHttp", "sse", "stdio"]),
          url: z.string().nullable().optional(),
          command: z.string().nullable().optional(),
          credential_ref: z.string().nullable().optional(),
          headers: mcpHeadersArg
            .optional()
            .describe(
              "Sent on tools/call only, not on discovery. Name -> text with HTTP tool context placeholders ({{contact_id}}, ...), empty when unknown, non-ASCII %-encoded. Refused on stdio and for the credential's header.",
            ),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          transport: "streamableHttp" | "sse" | "stdio";
          url?: string | null;
          command?: string | null;
          credential_ref?: string | null;
          headers?: Record<string, unknown>;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await mcpConnectionCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "mcp_connection_update",
      {
        description:
          "Update an outbound MCP server connection. Previews a diff and applies NOTHING unless dry_run is false. credential_ref accepts a vault entry NAME (null clears it).",
        inputSchema: {
          connection_id: z.string(),
          name: z.string().optional(),
          transport: z.enum(["streamableHttp", "sse", "stdio"]).optional(),
          url: z.string().nullable().optional(),
          command: z.string().nullable().optional(),
          credential_ref: z.string().nullable().optional(),
          headers: mcpHeadersArg
            .optional()
            .describe(
              "Replaces the whole map; rules as in mcp_connection_create.",
            ),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          connection_id: string;
          name?: string;
          transport?: "streamableHttp" | "sse" | "stdio";
          url?: string | null;
          command?: string | null;
          credential_ref?: string | null;
          headers?: Record<string, unknown>;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await mcpConnectionUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "mcp_connection_delete",
      {
        description:
          "Delete an outbound MCP server connection. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          connection_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { connection_id: string; dry_run?: boolean }, eff) =>
        writeContent(await mcpConnectionDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "mcp_connection_discover",
      {
        description:
          "Connect to a remote MCP server (using the connection's stored credential, resolved server-side) and list the tool names it exposes. Read-only; runs immediately.",
        inputSchema: { connection_id: z.string() },
      },
      async (args: { connection_id: string }, eff) =>
        writeContent(await mcpConnectionDiscover(eff, args)),
    );

    // ── inbox binding + sync (mcp:write; dry-run by default + audit). Chatwoot SERVER + ACCOUNT
    // management (connect / token / probe / assign / disconnect) lives in the mcp:admin block below:
    // the shared-token probe would otherwise let a tenant admin enumerate other tenants' accounts on
    // a shared server. ──

    registerTenantTool(
      server,
      principal,
      "instance_sync_inboxes",
      {
        description:
          "Reconcile the local inbox mirror with the Chatwoot account (creates/updates Inbox rows). Calls Chatwoot. Previews a note and syncs NOTHING unless dry_run is false.",
        inputSchema: {
          instance_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { instance_id: string; dry_run?: boolean }, eff) =>
        writeContent(await instanceSyncInboxes(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_bind",
      {
        description:
          "Bind an inbox to an agent (agent_id) or unbind it (agent_id null). Binding provisions/connects the agent's bot on Chatwoot. Conversations in progress move too; the preview counts them. Previews current vs new; replacing a bot we do not own needs replace_foreign_bot. Applies NOTHING unless dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          agent_id: z.string().nullable().optional(),
          replace_foreign_bot: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          inbox_id: string;
          agent_id?: string | null;
          replace_foreign_bot?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await inboxBind(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_bind_voice",
      {
        description:
          "Bind a voice agent to an inbox's WhatsApp calls, or unbind it (agent_id null); the text agent stays. Calls ring only while the agent is enabled and in production. Previews; applies NOTHING unless dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          agent_id: z.string().nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          inbox_id: string;
          agent_id?: string | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await inboxBindVoice(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_observe",
      {
        description:
          "Attach a MONITORING agent to an inbox as an observer: it receives every event and never answers, and the inbox keeps starting conversations open for whoever answers it. Provisions the agent's bot and attaches it on Chatwoot (needs the fazer.ai Chatwoot with agent bot observers). Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          agent_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { inbox_id: string; agent_id: string; dry_run?: boolean },
        eff,
      ) => writeContent(await inboxObserve(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_unobserve",
      {
        description:
          "Detach an agent as an observer of an inbox (calls Chatwoot). Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          agent_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { inbox_id: string; agent_id: string; dry_run?: boolean },
        eff,
      ) => writeContent(await inboxUnobserve(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_remove",
      {
        description:
          "Remove the LOCAL mirror of an inbox that was deleted in Chatwoot. Refused while the inbox still exists there. Previews whether Chatwoot says it is gone and applies NOTHING unless dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { inbox_id: string; dry_run?: boolean }, eff) =>
        writeContent(await inboxRemove(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_reconnect",
      {
        description:
          "Re-provision an inbox's bot on Chatwoot (heals a bot removed out of band). Calls Chatwoot. Previews a note and acts ONLY when dry_run is false.",
        inputSchema: {
          inbox_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { inbox_id: string; dry_run?: boolean }, eff) =>
        writeContent(await inboxReconnect(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "inbox_reconcile",
      {
        description:
          "Report which bound inboxes have a live bot in Chatwoot and which do not, ONLY when dry_run is false. Calls Chatwoot; changes nothing. Repair one with inbox_reconnect.",
        inputSchema: { dry_run: z.boolean().optional() },
      },
      async (args: { dry_run?: boolean }, eff) =>
        writeContent(await inboxReconcile(eff, args)),
    );

    // ── outbound webhooks + alert channels + integrations (mcp:write; EXTERNAL destinations) ──

    // The extra headers of webhook_create / webhook_update, one shape for both.
    const webhookHeadersArg = z
      .array(
        z
          .object({
            name: z.string(),
            value: z.string().nullable().optional(),
            secret_ref: z.string().nullable().optional(),
          })
          .strict(),
      )
      .optional();

    const contentRetentionArg = z
      .number()
      .int()
      .min(CONTENT_RETENTION_DAYS_RANGE.min)
      .max(CONTENT_RETENTION_DAYS_RANGE.max)
      .nullable()
      .optional();

    const webhookRetryArgs = {
      max_attempts: z
        .number()
        .int()
        .min(WEBHOOK_ATTEMPTS_RANGE.min)
        .max(WEBHOOK_ATTEMPTS_RANGE.max)
        .optional(),
      retry_window_minutes: z
        .number()
        .int()
        .min(WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.min)
        .max(WEBHOOK_RETRY_WINDOW_MINUTES_RANGE.max)
        .optional(),
      content_retention_days: contentRetentionArg,
    };

    registerTenantTool(
      server,
      principal,
      "webhook_create",
      {
        description:
          "Register an outbound webhook subscription to an EXTERNAL url for the given events (see webhook_events_list). secret_ref is a vault entry NAME holding the HMAC signing secret (resolved server-side). headers: sent on every delivery, each { name, value } or { name, secret_ref } (vault NAME, value never returned). Retries end at max_attempts (default 8) or retry_window_minutes from the first attempt (default 60). Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          url: z.string(),
          events: z.array(z.string()),
          secret_ref: z.string().nullable().optional(),
          headers: webhookHeadersArg,
          enabled: z.boolean().optional(),
          ...webhookRetryArgs,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          url: string;
          events: string[];
          secret_ref?: string | null;
          headers?: WebhookHeaderArg[];
          enabled?: boolean;
          max_attempts?: number;
          retry_window_minutes?: number;
          content_retention_days?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await webhookCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_update",
      {
        description:
          "Update an outbound webhook subscription. secret_ref is a vault entry NAME (null clears it). headers replaces the whole list ([] clears it). A new url, secret_ref or headers also ends a pause (webhook_resume). content_retention_days clears finished payloads that old, for good. Previews a diff and applies NOTHING unless dry_run is false.",
        inputSchema: {
          webhook_id: z.string(),
          url: z.string().optional(),
          events: z.array(z.string()).optional(),
          secret_ref: z.string().nullable().optional(),
          headers: webhookHeadersArg,
          enabled: z.boolean().optional(),
          ...webhookRetryArgs,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          webhook_id: string;
          url?: string;
          events?: string[];
          secret_ref?: string | null;
          headers?: WebhookHeaderArg[];
          enabled?: boolean;
          max_attempts?: number;
          retry_window_minutes?: number;
          content_retention_days?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await webhookUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_delete",
      {
        description:
          "Delete an outbound webhook subscription. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          webhook_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { webhook_id: string; dry_run?: boolean }, eff) =>
        writeContent(await webhookDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_resume",
      {
        description:
          "End the pause (pausedUntil) a webhook subscription enters when its receiver keeps answering 401 or 403: the waiting deliveries go out. Previews and changes NOTHING unless dry_run is false.",
        inputSchema: {
          webhook_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { webhook_id: string; dry_run?: boolean }, eff) =>
        writeContent(await webhookResume(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_delivery_requeue",
      {
        description:
          "Put a DEAD outbound webhook delivery back in the worker queue: status returns to PENDING and attempts resets to 0, so the full retry ladder runs again. Also ends a pause of the subscription. Only DEAD is accepted — any other status is refused, naming it, or contentClearedAt. Previews the row and changes NOTHING unless dry_run is false.",
        inputSchema: {
          delivery_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { delivery_id: string; dry_run?: boolean }, eff) =>
        writeContent(await webhookDeliveryRequeue(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "webhook_test",
      {
        description:
          "Send a signed test event to a webhook's EXTERNAL destination and return the delivery status (ok/status/signed). Sends a real request; runs immediately.",
        inputSchema: { webhook_id: z.string() },
      },
      async (args: { webhook_id: string }, eff) =>
        writeContent(await webhookTest(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_channel_create",
      {
        description:
          "Create a flow-log alert channel (discord or generic webhook). Destination: url (the full token-bearing URL, write-only: never returned or audited, shown masked) or url_ref (a vault entry NAME holding it), exactly one. secret_ref optionally holds an HMAC signing secret (vault NAME). min_level is info/warn/error; stages restrict which flow stages alert; exclude_agent_ids never alert here (still logged). Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string(),
          type: z.enum(["discord", "webhook"]),
          url: z.string().optional(),
          url_ref: z.string().optional(),
          min_level: z.enum(["info", "warn", "error"]).optional(),
          stages: z.array(z.string()).optional(),
          exclude_events: z.array(z.string()).max(100).optional(),
          exclude_agent_ids: z.array(z.string()).max(200).optional(),
          secret_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          type: "discord" | "webhook";
          url?: string;
          url_ref?: string;
          min_level?: "info" | "warn" | "error";
          stages?: string[];
          exclude_events?: string[];
          exclude_agent_ids?: string[];
          secret_ref?: string | null;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await alertChannelCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_channel_update",
      {
        description:
          "Update a flow-log alert channel. url (write-only, shown masked) or url_ref (vault NAME), not both, rotates the destination. secret_ref is a vault NAME (null clears it). Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          channel_id: z.string(),
          name: z.string().optional(),
          type: z.enum(["discord", "webhook"]).optional(),
          url: z.string().optional(),
          url_ref: z.string().optional(),
          min_level: z.enum(["info", "warn", "error"]).optional(),
          stages: z.array(z.string()).optional(),
          exclude_events: z.array(z.string()).max(100).optional(),
          exclude_agent_ids: z.array(z.string()).max(200).optional(),
          secret_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          channel_id: string;
          name?: string;
          type?: "discord" | "webhook";
          url?: string;
          url_ref?: string;
          min_level?: "info" | "warn" | "error";
          stages?: string[];
          exclude_events?: string[];
          exclude_agent_ids?: string[];
          secret_ref?: string | null;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await alertChannelUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_channel_delete",
      {
        description:
          "Delete a flow-log alert channel. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          channel_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { channel_id: string; dry_run?: boolean }, eff) =>
        writeContent(await alertChannelDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "alert_channel_test",
      {
        description:
          "Post a sample alert to an alert channel's EXTERNAL destination and return the outcome (ok/status/error/signed/enabled/durationMs). Works on a DISABLED channel, reporting that it is. Sends a real request; runs immediately; records nothing.",
        inputSchema: { channel_id: z.string() },
      },
      async (args: { channel_id: string }, eff) =>
        writeContent(await alertChannelTest(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_create",
      {
        description:
          "Instantiate an integration from integration_catalog (its GENERIC entry also takes payment gateways). credential_ref/inbound_secret_ref are vault entry NAMES, resolved server-side. The inbound route token is not returned: the response gives a console URL to reveal it. Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          catalog_type: z.string(),
          name: z.string(),
          config: z.record(z.string(), z.unknown()).optional(),
          credential_ref: z.string().nullable().optional(),
          inbound_auth_strategy: z
            .enum(["NONE", "STATIC_HEADER", "HMAC_SHA256"])
            .optional(),
          inbound_secret_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          content_retention_days: contentRetentionArg,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          catalog_type: string;
          name: string;
          config?: Record<string, unknown>;
          credential_ref?: string | null;
          inbound_auth_strategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
          inbound_secret_ref?: string | null;
          enabled?: boolean;
          content_retention_days?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await integrationCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_update",
      {
        description:
          'Update an integration instance (name, enabled, config, credentials, inbound auth). credential_ref/inbound_secret_ref are vault entry NAMES (null clears). content_retention_days clears received content that old, for good. Previews a diff and applies NOTHING unless dry_run is false. The `config` shape depends on catalogType. GOOGLE_CALENDAR_MCP and GOOGLE_CALENDAR (legacy): {calendarIds(allowlist of calendar ids the agent may operate on; empty ⇒ the tools refuse until one is picked), blockingCalendarIds(calendars only RESPECTED by availability, never operated on, e.g. holidays/closures; EVERY event on them blocks slots; max 10, availability refuses beyond that), calendarLabels(id→name), timeZone(IANA), businessHoursId(the BusinessHours profile bounding bookable slots; empty ⇒ no time-of-day limit), slotDurationMinutes, slotGranularityMinutes, createMeetLink(default true: calendar_create_event asks Google for a Meet room and returns its meetLink; set false when the calendar is a pure busy-block), inviteCustomer("contact"|"agent"; absent ⇒ off), appointmentReminders:{enabled,offsetsHours(array of hours-before-start, e.g. [24,1]),askConfirmationOnLast}}. GOOGLE_DRIVE: {folderId, folderName}. GOOGLE_SHEETS: {spreadsheetId, sheetId(numeric tab gid)}.',
        inputSchema: {
          integration_id: z.string(),
          name: z.string().optional(),
          config: z.record(z.string(), z.unknown()).optional(),
          credential_ref: z.string().nullable().optional(),
          inbound_auth_strategy: z
            .enum(["NONE", "STATIC_HEADER", "HMAC_SHA256"])
            .optional(),
          inbound_secret_ref: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          content_retention_days: contentRetentionArg,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          integration_id: string;
          name?: string;
          config?: Record<string, unknown>;
          credential_ref?: string | null;
          inbound_auth_strategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
          inbound_secret_ref?: string | null;
          enabled?: boolean;
          content_retention_days?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await integrationUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_switch",
      {
        description:
          "Switch a Google Calendar integration to the other type, `to`, with every one of its type that shares an agent. Towards GOOGLE_CALENDAR_MCP the connection test has to pass. When missingApproval is not empty, applying needs confirm_missing_permission. Towards GOOGLE_CALENDAR, MCP bookings moved go to the team. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          integration_id: z.string(),
          to: z.enum([LEGACY_CALENDAR_TYPE, MCP_CALENDAR_TYPE]),
          confirm_missing_permission: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          integration_id: string;
          to: CalendarType;
          confirm_missing_permission?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await integrationSwitch(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "integration_delete",
      {
        description:
          "Delete an integration instance. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          integration_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { integration_id: string; dry_run?: boolean }, eff) =>
        writeContent(await integrationDelete(eff, args)),
    );

    // ── knowledge bases + documents + approvals (mcp:write; dry-run by default + audit) ──

    registerTenantTool(
      server,
      principal,
      "knowledge_create",
      {
        description:
          "Create a knowledge base. embedding_model defaults to the tenant's configured model. Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string(),
          description: z.string().optional(),
          embedding_model: z.string().optional(),
          strip_contact_footers: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          description?: string;
          embedding_model?: string;
          strip_contact_footers?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_update",
      {
        description:
          "Update a knowledge base (name, description, chunk_size, chunk_overlap, strip_contact_footers). Previews a diff and applies NOTHING unless dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          name: z.string().optional(),
          description: z.string().nullable().optional(),
          chunk_size: ranged(CHUNK_SIZE_RANGE).optional(),
          chunk_overlap: ranged(CHUNK_OVERLAP_RANGE).optional(),
          strip_contact_footers: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          knowledge_base_id: string;
          name?: string;
          description?: string | null;
          chunk_size?: number;
          chunk_overlap?: number;
          strip_contact_footers?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_delete",
      {
        description:
          "Delete a knowledge base (and its documents/chunks by cascade). Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { knowledge_base_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_document_create",
      {
        description:
          "Ingest a TEXT document into a knowledge base (binary upload stays UI-only). The document is queued for async embedding (lands PENDING). Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          title: z.string(),
          text: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          knowledge_base_id: string;
          title: string;
          text: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeDocumentCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_document_delete",
      {
        description:
          "Delete a knowledge-base document (and its chunks). Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          document_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { document_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeDocumentDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_document_update",
      {
        description:
          "Edit a document's title and/or text in place, keeping its id; a changed text or title is re-embedded. Previews and changes NOTHING unless dry_run is false.",
        inputSchema: {
          document_id: z.string(),
          title: z.string().optional(),
          text: z.string().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          document_id: string;
          title?: string;
          text?: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeDocumentUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_document_retry",
      {
        description:
          "Re-queue a FAILED document for embedding. Previews and acts ONLY when dry_run is false.",
        inputSchema: {
          document_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { document_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeDocumentRetry(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_reindex",
      {
        description:
          "Bulk-index a knowledge base: re-queue every not-yet-indexed (UNINDEXED) document in one call — the 'index all' after an agent import. Set include_failed to also recover FAILED docs, include_indexed to re-embed READY ones (a base indexed before titles entered the vectors). If the tenant's embedding credential is unconfigured or its secret is not filled yet, nothing is queued and the result is `blocked` (with a fillAt deeplink for a pending credential) — fix that first, then re-run. Previews (counts + any block) and acts ONLY when dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          include_failed: z.boolean().optional(),
          include_indexed: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          knowledge_base_id: string;
          include_failed?: boolean;
          include_indexed?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeReindex(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_source_set",
      {
        description:
          'Mirror a Chatwoot help center portal into a knowledge base (kind "chatwoot_portal"): each published article becomes a document keyed by its article id, kept in sync. Documents without an external id are never touched. Replaces an existing source. Changes nothing unless dry_run is false.',
        inputSchema: {
          knowledge_base_id: z.string(),
          kind: z.string(),
          base_url: z.string(),
          slug: z.string(),
          locale: z.string(),
          exclude_ids: z.array(ranged(CHATWOOT_ID_RANGE)).optional(),
          interval_minutes: ranged(SYNC_INTERVAL_MINUTES).optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          knowledge_base_id: string;
          kind: string;
          base_url: string;
          slug: string;
          locale: string;
          exclude_ids?: number[];
          interval_minutes?: number;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeSourceSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_source_sync",
      {
        description:
          "Sync a knowledge base against its portal now. Asynchronous: the outcome shows on the base's source state. Acts only when dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { knowledge_base_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeSourceSync(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_source_remove",
      {
        description:
          "Stop syncing a knowledge base from its portal. The synced documents stay, and a source set again readopts them. Changes nothing unless dry_run is false.",
        inputSchema: {
          knowledge_base_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { knowledge_base_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeSourceRemove(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_approve",
      {
        description:
          "Approve a pending knowledge suggestion: creates a document and queues embedding, or replaces the document the reviewer named unless as_new is true. Previews the item and acts ONLY when dry_run is false.",
        inputSchema: {
          approval_id: z.string(),
          as_new: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { approval_id: string; as_new?: boolean; dry_run?: boolean },
        eff,
      ) => writeContent(await knowledgeApprove(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_reject",
      {
        description:
          "Reject a pending knowledge suggestion, with an optional reason the reviewer of later suggestions reads. Previews the item and acts ONLY when dry_run is false.",
        inputSchema: {
          approval_id: z.string(),
          reason: z.string().max(1000).optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { approval_id: string; reason?: string; dry_run?: boolean },
        eff,
      ) => writeContent(await knowledgeReject(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_requeue",
      {
        description:
          "Send a suggestion the reviewer discarded to the pending list. Previews the item and acts ONLY when dry_run is false.",
        inputSchema: {
          approval_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { approval_id: string; dry_run?: boolean }, eff) =>
        writeContent(await knowledgeRequeue(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "knowledge_edit",
      {
        description:
          "Edit a pending knowledge suggestion (title, content, rationale) before approving. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          approval_id: z.string(),
          title: z.string().optional(),
          content: z.string().optional(),
          rationale: z.string().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          approval_id: string;
          title?: string;
          content?: string;
          rationale?: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await knowledgeEdit(eff, args)),
    );

    // ── experiments + business hours + tenant settings + API keys (mcp:write) ──

    registerTenantTool(
      server,
      principal,
      "experiment_create",
      {
        description:
          "Create an A/B prompt experiment. variants is an array of { key, weight?, system_prompt? }. agent_id is required: a variant resolves for one agent. Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string(),
          agent_id: z.string(),
          variants: z.array(
            z.object({
              key: z.string(),
              weight: ranged(EXPERIMENT_WEIGHT_RANGE).optional(),
              system_prompt: z.string().optional(),
            }),
          ),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          agent_id?: string | null;
          variants: Array<{
            key: string;
            weight?: number;
            system_prompt?: string;
          }>;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await experimentCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "experiment_update",
      {
        description:
          "Update an A/B prompt experiment (name, agent_id, variants, enabled). Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          experiment_id: z.string(),
          name: z.string().optional(),
          agent_id: z.string().optional(),
          variants: z
            .array(
              z.object({
                key: z.string(),
                weight: ranged(EXPERIMENT_WEIGHT_RANGE).optional(),
                system_prompt: z.string().optional(),
              }),
            )
            .optional(),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          experiment_id: string;
          name?: string;
          agent_id?: string | null;
          variants?: Array<{
            key: string;
            weight?: number;
            system_prompt?: string;
          }>;
          enabled?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await experimentUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "experiment_delete",
      {
        description:
          "Delete an A/B prompt experiment. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          experiment_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { experiment_id: string; dry_run?: boolean }, eff) =>
        writeContent(await experimentDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "business_hours_create",
      {
        description:
          "Create a business-hours profile. windows is an array of { day (0-6), start (HH:mm), end (HH:mm) }. exceptions is an array of date overrides that REPLACE the weekly grid on the dates they match: { date (YYYY-MM-DD), dateEnd (optional, inclusive span end), recurring (optional, matches the same month-day every year), label, ranges (array of { start, end }; empty = closed all day) }. Previews and creates NOTHING unless dry_run is false.",
        inputSchema: {
          name: z.string(),
          timezone: z.string().optional(),
          windows: z
            .array(
              z.object({
                day: ranged(WEEKDAY_RANGE),
                start: z.string(),
                end: z.string(),
              }),
            )
            .optional(),
          exceptions: z
            .array(
              z.object({
                date: z.string(),
                dateEnd: z.string().optional(),
                recurring: z.boolean().optional(),
                label: z.string().optional(),
                ranges: z.array(
                  z.object({ start: z.string(), end: z.string() }),
                ),
              }),
            )
            .optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          name: string;
          timezone?: string;
          windows?: Array<{ day: number; start: string; end: string }>;
          exceptions?: Array<{
            date: string;
            dateEnd?: string;
            recurring?: boolean;
            label?: string;
            ranges: Array<{ start: string; end: string }>;
          }>;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await businessHoursCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "business_hours_update",
      {
        description:
          "Update a business-hours profile (name, timezone, windows, exceptions). exceptions is an array of date overrides that REPLACE the weekly grid on the dates they match: { date (YYYY-MM-DD), dateEnd (optional, inclusive span end), recurring (optional, matches the same month-day every year), label, ranges (array of { start, end }; empty = closed all day) }. Previews a diff and applies NOTHING unless dry_run is false.",
        inputSchema: {
          business_hours_id: z.string(),
          name: z.string().optional(),
          timezone: z.string().optional(),
          windows: z
            .array(
              z.object({
                day: ranged(WEEKDAY_RANGE),
                start: z.string(),
                end: z.string(),
              }),
            )
            .optional(),
          exceptions: z
            .array(
              z.object({
                date: z.string(),
                dateEnd: z.string().optional(),
                recurring: z.boolean().optional(),
                label: z.string().optional(),
                ranges: z.array(
                  z.object({ start: z.string(), end: z.string() }),
                ),
              }),
            )
            .optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          business_hours_id: string;
          name?: string;
          timezone?: string;
          windows?: Array<{ day: number; start: string; end: string }>;
          exceptions?: Array<{
            date: string;
            dateEnd?: string;
            recurring?: boolean;
            label?: string;
            ranges: Array<{ start: string; end: string }>;
          }>;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await businessHoursUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "business_hours_delete",
      {
        description:
          "Delete a business-hours profile. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          business_hours_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { business_hours_id: string; dry_run?: boolean }, eff) =>
        writeContent(await businessHoursDelete(eff, args)),
    );

    const proactiveTemplateArg = z.object({
      name: z.string(),
      language: z.string(),
      category: z.string(),
      body_fields: z.array(z.string()).optional(),
      header_fields: z.array(z.string()).optional(),
      button_fields: z.array(z.string()).optional(),
    });
    const proactiveOptionArg = z.object({
      index: z
        .number()
        .int()
        .min(0)
        .max(PROACTIVE_OPTIONS_MAX - 1),
      text: z.string(),
      behavior: z.enum(["agent", "action"]).optional(),
      action: z
        .object({
          tool_kind: z.enum(["http", "code"]),
          tool_id: z.string(),
          args: z.record(z.string(), z.unknown()).optional(),
          handoff_team_id: ranged(CHATWOOT_ID_RANGE).nullable().optional(),
          labels: z.array(z.string()).optional(),
          resolve: z.boolean().optional(),
          retry: z
            .object({
              enabled: z.boolean().optional(),
              attempts: z
                .number()
                .int()
                .min(ACTION_RETRY_ATTEMPTS_MIN)
                .max(ACTION_RETRY_ATTEMPTS_MAX)
                .optional(),
              window_seconds: z
                .number()
                .int()
                .min(ACTION_RETRY_WINDOW_SECONDS_MIN)
                .max(ACTION_RETRY_WINDOW_SECONDS_MAX)
                .optional(),
            })
            .optional()
            .describe(
              `Silent retry when it may pass, same Idempotency-Key per tap: the route must be idempotent. Default on, ${ACTION_RETRY_DEFAULT.attempts} calls, ${ACTION_RETRY_DEFAULT.windowSeconds} s, or as stored.`,
            ),
          on_failure: z
            .object({
              labels: z.array(z.string()).optional(),
              handoff_team_id: ranged(CHATWOOT_ID_RANGE).nullable().optional(),
            })
            .optional()
            .describe(
              "After the last failure: labels, team (not while a person holds it). Default none, or as stored.",
            ),
          reply_success: z.string(),
          reply_failure: z.string(),
          reply_field: z.string().nullable().optional(),
        })
        .optional()
        .describe(
          "For behavior action: runs once per dispatch, args may use {{data.<field>}}, then handoff, labels, resolve. The customer gets reply_failure on error, else the reply_field path of the answer or reply_success.",
        ),
    });
    const proactiveWriteArgs = {
      key: z.string().optional(),
      name: z.string().optional(),
      inbox_id: z.string().optional(),
      description: z.string().optional(),
      template: proactiveTemplateArg.optional(),
      text: z.string().optional(),
      options: z.array(proactiveOptionArg).optional(),
      answer_window_hours: z
        .number()
        .int()
        .min(ANSWER_WINDOW_HOURS_MIN)
        .max(ANSWER_WINDOW_HOURS_MAX)
        .optional(),
      dry_run: z.boolean().optional(),
    };

    registerTenantTool(
      server,
      principal,
      "proactive_message_create",
      {
        description:
          "Register a proactive message on an agent. key (unique in the workspace) is what the external system sends as `message`. inbox_id decides template or text (with {{data.<field>}}). template: an approved one, body_fields/header_fields map each variable, in order, to a dispatch data field, button_fields one per button (the field ending a dynamic URL, else empty). options: one per quick-reply button, behavior `agent` (default) or `action` (a fixed tool run, no model). Creates NOTHING unless dry_run is false.",
        inputSchema: { agent_id: z.string(), ...proactiveWriteArgs },
      },
      async (
        args: ProactiveWriteArgs & { agent_id: string; dry_run?: boolean },
        eff,
      ) => writeContent(await proactiveMessageCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_message_update",
      {
        description:
          "Change a proactive message. Fields left out keep their value. Applies NOTHING unless dry_run is false.",
        inputSchema: {
          proactive_message_id: z.string(),
          ...proactiveWriteArgs,
        },
      },
      async (
        args: ProactiveWriteArgs & {
          proactive_message_id: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await proactiveMessageUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_message_delete",
      {
        description:
          "Delete a proactive message definition. Its dispatches stay. Previews the target and deletes NOTHING unless dry_run is false.",
        inputSchema: {
          proactive_message_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { proactive_message_id: string; dry_run?: boolean }, eff) =>
        writeContent(await proactiveMessageDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "tenant_settings_update",
      {
        description:
          "Update the tenant's embedding and/or Langfuse settings. credential_ref values are vault entry NAMES (resolved server-side; null clears). debug attaches the full tool schemas to every trace (heavy; tool names are always sent). sample_rate is the share of turns traced, each whole or not at all; null follows LANGFUSE_SAMPLE_RATE. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          embedding: z
            .object({ credential_ref: z.string().nullable().optional() })
            .optional(),
          langfuse: z
            .object({
              enabled: z.boolean().optional(),
              credential_ref: z.string().nullable().optional(),
              send_content: z.boolean().optional(),
              debug: z.boolean().optional(),
              sample_rate: ranged(LANGFUSE_SAMPLE_RATE_RANGE)
                .nullable()
                .optional(),
            })
            .optional(),
          price_overrides: z
            .array(
              z.object({
                provider: z.string(),
                model: z.string(),
                input: ranged(PRICE_RATE_RANGE),
                output: ranged(PRICE_RATE_RANGE),
                cached_input: ranged(PRICE_RATE_RANGE).optional(),
                cache_write: ranged(PRICE_RATE_RANGE).optional(),
              }),
            )
            .max(PRICE_OVERRIDES_MAX)
            .optional()
            .describe("USD per 1M tokens; replaces the saved list"),
          approval_link: z
            .object({
              mode: z.enum(APPROVAL_LINK_MODES),
              url_template: z
                .string()
                .max(APPROVAL_LINK_TEMPLATE_MAX)
                .optional(),
            })
            .optional()
            .describe(
              "Link in approval notes: console (default), custom (url_template, http(s) with {id}; empty = console; absent keeps the saved one) or none",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          embedding?: { credential_ref?: string | null };
          langfuse?: {
            enabled?: boolean;
            credential_ref?: string | null;
            send_content?: boolean;
            debug?: boolean;
            sample_rate?: number | null;
          };
          price_overrides?: McpPriceOverride[];
          approval_link?: McpApprovalLink;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await tenantSettingsUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_breaker_set",
      {
        description:
          "Set the account-wide proactive breaker: mode auto, fixed (needs limit, per 24h) or off. Does not reopen a tripped breaker. Previews unless dry_run is false.",
        inputSchema: {
          mode: z.enum(["auto", "fixed", "off"]).optional(),
          limit: ranged(FIXED_LIMIT_RANGE).nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          mode?: "auto" | "fixed" | "off";
          limit?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await proactiveBreakerSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "proactive_breaker_resume",
      {
        description:
          "Resume proactive messages after the breaker tripped; the count restarts from zero. Previews unless dry_run is false.",
        inputSchema: { dry_run: z.boolean().optional() },
      },
      async (args: { dry_run?: boolean }, eff) =>
        writeContent(await proactiveBreakerResume(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrences_set",
      {
        description:
          "Set an occurrence monitor (without monitor_id, the first, created if none); fields and inboxIds replace their lists. Switching on needs inboxIds, model and reasonField; without referenceField the concentration flag is off. Previews unless dry_run is false.",
        strict: true,
        inputSchema: {
          monitor_id: monitorIdArg,
          enabled: z.boolean().optional(),
          inboxIds: z.array(z.string()).max(INBOXES_MAX).optional(),
          fields: z.array(occurrenceFieldSchema).max(FIELDS_MAX).optional(),
          reasonField: z.string().nullable().optional(),
          referenceField: z.string().nullable().optional(),
          cadenceMinutes: ranged(CADENCE_MINUTES_RANGE).optional(),
          consolidationMinutes: ranged(CONSOLIDATION_MINUTES_RANGE).optional(),
          newMinConversations: ranged(NEW_MIN_CONVERSATIONS_RANGE).optional(),
          windowMinutes: ranged(WINDOW_MINUTES_RANGE).optional(),
          previousDays: ranged(PREVIOUS_DAYS_RANGE).optional(),
          aboveUsualRatio: ranged(ABOVE_USUAL_RATIO_RANGE).optional(),
          concentrationShare: ranged(CONCENTRATION_SHARE_RANGE).optional(),
          flagHoldMinutes: ranged(FLAG_HOLD_MINUTES_RANGE).optional(),
          newWithinMinutes: ranged(NEW_WITHIN_MINUTES_RANGE).optional(),
          model: occurrenceModelSchema.nullable().optional(),
          businessContext: z.string().max(BUSINESS_CONTEXT_MAX).optional(),
          criticalSubjects: z
            .array(z.string().max(CRITICAL_SUBJECT_MAX))
            .max(CRITICAL_SUBJECTS_MAX)
            .optional(),
          recoverMedia: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          monitor_id?: string;
          enabled?: boolean;
          inboxIds?: string[];
          fields?: OccurrenceField[];
          reasonField?: string | null;
          referenceField?: string | null;
          cadenceMinutes?: number;
          consolidationMinutes?: number;
          newMinConversations?: number;
          windowMinutes?: number;
          previousDays?: number;
          aboveUsualRatio?: number;
          concentrationShare?: number;
          flagHoldMinutes?: number;
          newWithinMinutes?: number;
          model?: OccurrenceModel | null;
          businessContext?: string;
          criticalSubjects?: string[];
          recoverMedia?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await occurrencesSet(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_monitor_create",
      {
        description: `Create an occurrence monitor, off; duplicate_of copies that one's configuration, with no inboxes. At most ${MONITORS_MAX}. Previews unless dry_run is false.`,
        inputSchema: {
          name: z.string().max(MONITOR_NAME_MAX).optional(),
          duplicate_of: monitorIdArg,
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { name?: string; duplicate_of?: string; dry_run?: boolean },
        eff,
      ) => writeContent(await occurrenceMonitorCreate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_monitor_update",
      {
        description:
          "Rename an occurrence monitor. Previews unless dry_run is false.",
        inputSchema: {
          monitor_id: z.string(),
          name: z.string().max(MONITOR_NAME_MAX),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: { monitor_id: string; name: string; dry_run?: boolean },
        eff,
      ) => writeContent(await occurrenceMonitorUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "occurrence_monitor_delete",
      {
        description:
          "Delete an occurrence monitor and what it read; the preview counts it. Previews unless dry_run is false.",
        inputSchema: {
          monitor_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { monitor_id: string; dry_run?: boolean }, eff) =>
        writeContent(await occurrenceMonitorDelete(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "langfuse_connect",
      {
        description:
          "Provision-and-wire Langfuse tracing in one step: stores the project API key pair (public_key + secret_key — the RAW keys the agent generated and seeded into Langfuse via LANGFUSE_INIT, an infra secret the caller holds) as a FILLED kind:langfuse vault credential and enables tracing on the tenant. Idempotent (a re-connect updates the stored keys). The keys are used in-band and kept out of the audit. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          public_key: z.string(),
          secret_key: z.string(),
          base_url: z.string(),
          name: z.string().optional(),
          enabled: z.boolean().optional(),
          send_content: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          public_key: string;
          secret_key: string;
          base_url: string;
          name?: string;
          enabled?: boolean;
          send_content?: boolean;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await langfuseConnect(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "api_key_revoke",
      {
        description:
          "Revoke a tenant API key immediately (it stops authenticating). Previews and acts ONLY when dry_run is false. Creating keys stays in the console (the plaintext token cannot cross the model).",
        inputSchema: {
          api_key_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { api_key_id: string; dry_run?: boolean }, eff) =>
        writeContent(await apiKeyRevoke(eff, args)),
    );

    // ── conversation control (mcp:write; EXTERNAL effect — sends real messages / changes state) ──

    registerTenantTool(
      server,
      principal,
      "conversation_handoff",
      {
        description:
          "Hand a conversation off to a human (optionally assignee_id; status → open, bot stops). Calls Chatwoot. Previews and acts ONLY when dry_run is false.",
        inputSchema: {
          conversation_id: z.string(),
          assignee_id: ranged(CHATWOOT_ID_RANGE).nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          conversation_id: string;
          assignee_id?: number | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await conversationHandoff(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_return",
      {
        description:
          "Hand a conversation to its inbox's bot (status → pending). Calls Chatwoot. Previews and acts ONLY when dry_run is false.",
        inputSchema: {
          conversation_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { conversation_id: string; dry_run?: boolean }, eff) =>
        writeContent(await conversationReturn(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_handover",
      {
        description:
          "Hand a conversation to another agent (not a person), which answers it from now on; the inbox's own agent gives it back. Pick from conversation_handover_options. Previews and acts ONLY when dry_run is false.",
        inputSchema: {
          conversation_id: z.string(),
          agent_id: z.string(),
          holder: z
            .string()
            .regex(SEEN_HOLDER)
            .optional()
            .describe(
              "From the options or the preview: whoever took it since then keeps it.",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          conversation_id: string;
          agent_id: string;
          holder?: string;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await conversationHandover(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_status",
      {
        description:
          "Set a conversation's status (open/pending/resolved) in Chatwoot. Previews current → new and acts ONLY when dry_run is false.",
        inputSchema: {
          conversation_id: z.string(),
          status: z.enum(["open", "pending", "resolved"]),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          conversation_id: string;
          status: "open" | "pending" | "resolved";
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await conversationStatus(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_decisions_test",
      {
        description:
          "Dry-run a decisions observer's saved questions and rules on this conversation: answers and the rules that would fire. One paid classification, billed as the playground.",
        inputSchema: {
          conversation_id: z.string(),
          agent_id: z.string(),
        },
      },
      async (args: { conversation_id: string; agent_id: string }, eff) =>
        writeContent(await conversationDecisionsTest(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "conversation_reengage",
      {
        description:
          "Run the agent on the conversation's unanswered tail; it may SEND a proactive message to the customer. Calls the model + Chatwoot; not reversible. Previews and acts ONLY when dry_run is false.",
        inputSchema: {
          conversation_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { conversation_id: string; dry_run?: boolean }, eff) =>
        writeContent(await conversationReengage(eff, args)),
    );
  }

  // mcp:admin gates fleet/global writes (not per-agent config). Only SUPER_ADMIN tokens ever hold it
  // (scopesForRole), so this is the privileged tier above ordinary mcp:write.
  if (hasScope(principal, "mcp:admin")) {
    server.registerTool(
      "branding_set",
      {
        description:
          "Set the GLOBAL app identity (SUPER_ADMIN token only). Previews a diff and applies NOTHING unless dry_run is false. brand_name is the white-label display name (title + auth footer; null = default). color_mode SIMPLE uses brand_color (a #rrggbb hex); ADVANCED uses the tokens_light/tokens_dark maps. site_url (absolute http(s) URL) and support_email replace the sidebar-footer defaults (null/empty = back to the default); hide_github_link is a boolean — true hides the fazer.ai product links (the footer GitHub and documentation entries and the docs.fazer.ai guide links on the console screens), false restores them. Assets are uploaded via branding_asset_set (or cropped in the UI at /admin/branding).",
        inputSchema: {
          brand_name: z.string().nullable().optional(),
          color_mode: z.enum(["SIMPLE", "ADVANCED"]).optional(),
          brand_color: z.string().nullable().optional(),
          tokens_light: z.record(z.string(), z.unknown()).optional(),
          tokens_dark: z.record(z.string(), z.unknown()).optional(),
          site_url: z.string().nullable().optional(),
          support_email: z.string().nullable().optional(),
          hide_github_link: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: {
        brand_name?: string | null;
        color_mode?: "SIMPLE" | "ADVANCED";
        brand_color?: string | null;
        tokens_light?: Record<string, unknown>;
        tokens_dark?: Record<string, unknown>;
        site_url?: string | null;
        support_email?: string | null;
        hide_github_link?: boolean;
        dry_run?: boolean;
      }) => writeContent(await brandingSet(principal, args)),
    );

    server.registerTool(
      "branding_asset_set",
      {
        description:
          'Upload a GLOBAL branding asset — a logo, favicon or mark image (SUPER_ADMIN token only). kind is "logo", "favicon" or "mark" (collapsed-sidebar icon); variant is "dark" or "light" (one variant is enough — the app falls back to the other per theme). content_base64 is the raw image bytes, base64-encoded (a data: URL prefix is tolerated); mime is one of image/png, image/jpeg, image/webp, image/svg+xml, image/x-icon. Per-kind size caps apply (logo 1 MB, favicon and mark 512 KB). Previews metadata and writes NOTHING unless dry_run is false. Cropping/preview is in the UI at /admin/branding.',
        inputSchema: {
          kind: z.enum(["logo", "favicon", "mark"]),
          variant: z.enum(["dark", "light"]),
          content_base64: z.string(),
          mime: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: {
        kind: "logo" | "favicon" | "mark";
        variant: "dark" | "light";
        content_base64: string;
        mime: string;
        dry_run?: boolean;
      }) => writeContent(await brandingAssetSet(principal, args)),
    );

    // ── Chatwoot SERVER + ACCOUNT management (mcp:admin; super-admin only). A server can back many
    // tenants, so its admin-token account probe would leak other clients' accounts to a tenant admin
    // — these stay admin-gated. The super-admin targets a tenant via the token's tenant. ──

    registerTenantTool(
      server,
      principal,
      "deployment_connect",
      {
        description:
          "Register a tenant's Chatwoot deployment from a base URL + admin token (entered once; one deployment per tenant). admin_token is the RAW Chatwoot admin token (the caller already holds it, from provisioning or the user); it is used in-band and kept out of the audit. Validates the credentials by probing /profile and returns the reachable accounts. Previews and connects NOTHING unless dry_run is false.",
        inputSchema: {
          base_url: z.string(),
          admin_token: z.string(),
          webhook_base_url: z
            .string()
            .nullable()
            .optional()
            .describe(
              "The base this Chatwoot calls the agents on (each bot's webhook). Omit or null for PUBLIC_URL; the agents' private address when the Chatwoot reaches them on a private network.",
            ),
          public_url: z
            .string()
            .nullable()
            .optional()
            .describe(
              "The address people open this Chatwoot on, for the links in the console and case notes. Omit or null for base_url.",
            ),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          base_url: string;
          admin_token: string;
          webhook_base_url?: string | null;
          public_url?: string | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await deploymentConnect(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "deployment_update",
      {
        description:
          "Edit the Chatwoot connection. base_url moves it to a new address of the same Chatwoot (a domain change): verified with the token (admin_token when sent, else the saved one) to be the same user with every connected account under its id, refused otherwise with nothing written; Agent Bots keep their webhook. admin_token replaces the shared token. And the two optional addresses: webhook_base_url (the base this Chatwoot calls the agents on; null for PUBLIC_URL) and public_url (the address people open this Chatwoot on, for links; null for base_url). A new webhook base moves the deployment's live bots onto it. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          base_url: z.string().optional(),
          admin_token: z.string().optional(),
          webhook_base_url: z.string().nullable().optional(),
          public_url: z.string().nullable().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (
        args: {
          base_url?: string;
          admin_token?: string;
          webhook_base_url?: string | null;
          public_url?: string | null;
          dry_run?: boolean;
        },
        eff,
      ) => writeContent(await deploymentUpdate(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "deployment_rotate_token",
      {
        description:
          "Rotate the deployment's shared admin token. admin_token is the NEW token, raw (used in-band, kept out of the audit). Affects every account under the deployment. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          admin_token: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { admin_token: string; dry_run?: boolean }, eff) =>
        writeContent(await deploymentRotateToken(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "deployment_list_accounts",
      {
        description:
          "List the accounts the deployment's STORED token can reach (no token re-entry). Read-only. SUPER_ADMIN only: on a shared server this is the whole roster.",
        inputSchema: {
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { dry_run?: boolean }, eff) =>
        writeContent(await deploymentListAccounts(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "deployment_set_accounts",
      {
        description:
          "Set which accounts are connected to THIS tenant, as a diff: newly-selected accounts are connected (and their inboxes synced), de-selected active ones are soft-disconnected (history kept). An account already owned by another tenant is rejected. Calls Chatwoot. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          account_ids: z.array(z.number().int()),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { account_ids: number[]; dry_run?: boolean }, eff) =>
        writeContent(await deploymentSetAccounts(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "instance_disconnect",
      {
        description:
          "Soft-disconnect ONE account: unbind its inboxes' agents and stop handling its traffic, keeping the conversation/analytics rows for history. Re-select it in deployment_set_accounts to reconnect. Previews and applies NOTHING unless dry_run is false.",
        inputSchema: {
          instance_id: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { instance_id: string; dry_run?: boolean }, eff) =>
        writeContent(await instanceDisconnect(eff, args)),
    );

    registerTenantTool(
      server,
      principal,
      "instance_list_accounts",
      {
        description:
          "Probe a Chatwoot base URL for the accounts a token can see (discover accounts before deployment_connect). Stateless: admin_token is the raw token, used for the probe and never persisted.",
        inputSchema: {
          base_url: z.string(),
          admin_token: z.string(),
        },
      },
      async (args: { base_url: string; admin_token: string }, eff) =>
        writeContent(await instanceListAccounts(eff, args)),
    );

    // ── fleet: the instance's own load and its alert channels (SUPER_ADMIN only) ──

    server.registerTool(
      "instance_health_get",
      {
        description:
          "Read the instance's own load: every signal (scheduler queue age per lane, model permit waiters, debounce lane, ingress lag, event-loop delay, pending Chatwoot deliveries, pool waiters, lock timeouts, how long the follow-up sweep furthest behind has gone without completing a pass, and per job kind deleted on completion its completions and failures per minute and how long its due jobs have gone without a completion) with its last value, the last hour sampled every 5 s, its threshold (\"above X for Y seconds\") and whether it is firing, plus each signal's default. `schedulerThroughput` reads each of those kinds as idle, draining or stuck; `followUpSweeps` lists every tenant's follow-up sweep with the time since its last completed pass and whether that is above the `followup_sweep_stalled_ms` threshold. In memory: a restart starts the history empty. SUPER_ADMIN only.",
        inputSchema: {},
      },
      async () => writeContent(await instanceHealthGet(principal)),
    );

    server.registerTool(
      "instance_database_get",
      {
        description:
          "Read the instance's database figures, the same as the console's Admin → Database screen: the two statement signals (statement_timeouts_per_min, statement_mean_budget_pct) with value, threshold and state (ok, firing, stale, muted, no_data); `driftFloor`, the statements statement_mean_budget_pct did not count over the last hour for having fewer than `minCalls` calls though their mean share is larger than its value (each with calls, mean and share), so the value is not read as covering them; pg_stat_statements deltas over a window (top statements by total and by mean time, with calls, rows, the mean as a share of DB_TX_TIMEOUT_MS and a mean-time series; or, when the extension is missing, how to enable it), the statements that hit their statement_timeout with the work that ran them, the tenant scope and budget, and the EXPLAIN plan captured under that scope, the size of the database's tables and their growth, per table size, growth, tuples, dead-row ratio, whether autovacuum is overdue and vacuum times, never-scanned indexes, and the tables read most by sequential scan. Statement texts come normalized ($N for values). Read-only: nothing here runs SQL you pass. SUPER_ADMIN only.",
        inputSchema: {
          window: z
            .enum(["1h", "24h", "7d"])
            .optional()
            .describe("The window the statement figures cover. Default 1h."),
        },
      },
      async (args: { window?: "1h" | "24h" | "7d" }) =>
        writeContent(await instanceDatabaseGet(principal, args)),
    );

    server.registerTool(
      "instance_alert_channel_list",
      {
        description:
          "List the instance's alert channels (not a tenant's): url masked, secret never shown; a channel with urlMasked null has no URL yet (set it with instance_alert_channel_update or in the console). SUPER_ADMIN only.",
        inputSchema: {},
      },
      async () => writeContent(await instanceAlertChannelList(principal)),
    );

    server.registerTool(
      "instance_alert_channel_create",
      {
        description: `Create an instance alert channel (Discord or webhook). What it alerts on: categories (${ALERT_CATEGORIES.join(", ")}) and/or single signal keys; a signal is sent when its category or its key is listed. With neither, it starts with every category but job_rates (the per-kind rates, which are for reading, not paging); with only signals, exactly those; with both empty, every signal. url (destination) and secret (optional HMAC signing secret) are write-only: never returned or audited, the URL shown masked. With url it is created enabled unless enabled is false; without, disabled, and fillAt is a console link to set the URL. Previews and creates NOTHING unless dry_run is false. SUPER_ADMIN only.`,
        inputSchema: {
          name: z.string(),
          type: z.enum(["discord", "webhook"]),
          categories: z.array(z.string()).optional(),
          signals: z.array(z.string()).optional(),
          url: z.string().optional(),
          secret: z.string().optional(),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: {
        name: string;
        type: "discord" | "webhook";
        categories?: string[];
        signals?: string[];
        url?: string;
        secret?: string;
        enabled?: boolean;
        dry_run?: boolean;
      }) => writeContent(await instanceAlertChannelCreate(principal, args)),
    );

    server.registerTool(
      "instance_alert_channel_update",
      {
        description: `Rename, enable/disable, change what it alerts on (categories: ${ALERT_CATEGORIES.join(", ")}; signals: single signal keys outside them; the selection is replaced as a whole, so passing only one clears the other, and both empty means every signal), or set url and secret (null clears it; both write-only, shown masked) of an instance alert channel. Previews and applies NOTHING unless dry_run is false. SUPER_ADMIN only.`,
        inputSchema: {
          id: z.string(),
          name: z.string().optional(),
          categories: z.array(z.string()).optional(),
          signals: z.array(z.string()).optional(),
          url: z.string().optional(),
          secret: z.string().nullable().optional(),
          enabled: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: {
        id: string;
        name?: string;
        categories?: string[];
        signals?: string[];
        url?: string;
        secret?: string | null;
        enabled?: boolean;
        dry_run?: boolean;
      }) => writeContent(await instanceAlertChannelUpdate(principal, args)),
    );

    server.registerTool(
      "instance_alert_channel_delete",
      {
        description:
          "Delete an instance alert channel. Previews and deletes NOTHING unless dry_run is false. SUPER_ADMIN only.",
        inputSchema: { id: z.string(), dry_run: z.boolean().optional() },
      },
      async (args: { id: string; dry_run?: boolean }) =>
        writeContent(await instanceAlertChannelDelete(principal, args)),
    );

    server.registerTool(
      "instance_alert_channel_test",
      {
        description:
          "Post a sample alert to an instance alert channel through the same send a real alert takes, and return the outcome. Writes no delivery. SUPER_ADMIN only.",
        inputSchema: { id: z.string() },
      },
      async (args: { id: string }) =>
        writeContent(await instanceAlertChannelTest(principal, args)),
    );

    server.registerTool(
      "instance_threshold_set",
      {
        description:
          "Set one instance signal's threshold (in the signal's unit) and duration_seconds (how long above before it alerts; 0 = first sample), or enabled=false to never alert on it; reset=true returns it to the default. Previews and applies NOTHING unless dry_run is false. SUPER_ADMIN only.",
        inputSchema: {
          signal: z.string(),
          threshold: z.number().min(0).optional(),
          duration_seconds: z.number().int().min(0).max(3600).optional(),
          enabled: z.boolean().optional(),
          reset: z.boolean().optional(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: {
        signal: string;
        threshold?: number;
        duration_seconds?: number;
        enabled?: boolean;
        reset?: boolean;
        dry_run?: boolean;
      }) => writeContent(await instanceThresholdSet(principal, args)),
    );

    // ── fleet: tenants across the whole instance (cross-tenant; SUPER_ADMIN only) ──

    server.registerTool(
      "tenant_list",
      {
        description:
          "List ALL tenants in the instance (id, name, slug, demoMode). Fleet-wide; SUPER_ADMIN only.",
        inputSchema: {},
      },
      async () => writeContent(await tenantList(principal)),
    );

    server.registerTool(
      "tenant_get",
      {
        description:
          "Get any tenant by id (cross-tenant). Fleet-wide; SUPER_ADMIN only.",
        inputSchema: { tenant_id: z.string() },
      },
      async (args: { tenant_id: string }) =>
        writeContent(await tenantGet(principal, args)),
    );

    server.registerTool(
      "tenant_create",
      {
        description:
          "Provision a NEW tenant (name + slug). slug is the stable URL/DNS-safe identifier. Previews and creates NOTHING unless dry_run is false. Fleet-wide; SUPER_ADMIN only.",
        inputSchema: {
          name: z.string(),
          slug: z.string(),
          dry_run: z.boolean().optional(),
        },
      },
      async (args: { name: string; slug: string; dry_run?: boolean }) =>
        writeContent(await tenantCreate(principal, args)),
    );
  }

  return server;
}

// Stateless JSON-RPC over the Web-standard streamable-HTTP transport: one server per request,
// connect, hand off the Request, return the Web Response (passthrough by Elysia).
export async function handleMcpRequest(
  req: Request,
  principal: VerifiedToken,
): Promise<Response> {
  const server = buildMcpServer(principal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}
