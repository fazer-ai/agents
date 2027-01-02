import { withAbortSignal } from "@/api/lib/i18n";
import basePrisma from "@/api/lib/prisma";
import metricsPrisma from "@/api/lib/prisma-metrics";
import {
  CODE_TOOL_CONTEXT_MAX_CHARS,
  CODE_TOOL_INPUT_MAX_CHARS,
  SANDBOX_CODE_MAX_CHARS,
  SANDBOX_MEMORY_BYTES,
  SANDBOX_STACK_BYTES,
  SANDBOX_TIMEOUT_MS,
} from "@/graph/tools/code-sandbox-limits";
import type { ClientAudience } from "@/graph/usage-sources";
import { AUDIT_SCOPES, isAuditScope } from "@/lib/audit/scope";
import { checkCodeToolSyntax } from "@/lib/code-tool-syntax";
import {
  CODE_TOOL_CONTEXT_VARS,
  CODE_TOOL_GLOBALS,
} from "@/lib/code-tool-vocabulary";
import { AppError } from "@/lib/errors";
import { ACTOR_TYPES, type ActorType } from "@/lib/tenancy/actor";
import { readAgentConfigHealth } from "@/modules/agents/config-health-read";
import { getAgent, getAgentToolSelections } from "@/modules/agents/service";
import type { MetricsFilter } from "@/modules/analytics/service";
import {
  getInstanceMetrics,
  getKpis,
  getTimeseries,
} from "@/modules/analytics/service";
import { listApiKeys } from "@/modules/api-keys/service";
import { listAudit, parseAuditCursor } from "@/modules/audit/service";
import { listBusinessHours } from "@/modules/business-hours/service";
import {
  getChatwootDeployment,
  getChatwootInstance,
  listInboxes,
} from "@/modules/chatwoot/management";
import { getCodeTool, listCodeTools } from "@/modules/code-tools/service";
import { getHandoverOptions } from "@/modules/conversations/handover-options";
import {
  getConversationDetail,
  getConversationMessages,
} from "@/modules/conversations/service";
import { documentAuthoringSchema } from "@/modules/documents/blocks";
import { pageIssuedDocuments } from "@/modules/documents/issue";
import { documentStarters } from "@/modules/documents/starters";
import {
  getDocumentTemplate,
  listDocumentTemplates,
} from "@/modules/documents/templates";
import {
  COMPANY_TOKEN_ALIASES,
  DOCUMENT_TOKEN_ALIASES,
  RESERVED_TOKEN_PREFIXES,
} from "@/modules/documents/tokens";
import {
  experimentResults,
  getExperiment,
  listExperiments,
} from "@/modules/experiments/service";
import { listAlertChannels } from "@/modules/flowlog/channels";
import { ALERT_EVENTS } from "@/modules/flowlog/events";
import { exportExecutionLogs } from "@/modules/flowlog/export";
import { listExecutionLogs } from "@/modules/flowlog/read";
import { parseIsoInstant } from "@/modules/flowlog/settings";
import { FLOW_LEVELS, SELECTABLE_STAGES } from "@/modules/flowlog/stages";
import {
  listCatalog,
  listIntegrationInstances,
} from "@/modules/integrations/service";
import { listMcpConnections } from "@/modules/mcp-connections/service";
import { estimateCallFloor } from "@/modules/playground/service";
import { getProactiveBreakerStatus } from "@/modules/proactive-breaker/service";
import { getDocument, listDocuments } from "@/modules/rag/documents";
import {
  listApprovals,
  listKnowledgeBases,
  searchKnowledge,
} from "@/modules/rag/service";
import { getTenantSettings } from "@/modules/tenant-settings/service";
import { MODEL_RESPONSE_CHAR_LIMIT } from "@/modules/tool-definitions/response-template";
import {
  getToolDefinition,
  listToolDefinitions,
} from "@/modules/tool-definitions/service";
import {
  listVaultEntryInfos,
  vaultNameByRef,
  vaultReferences,
} from "@/modules/vault/service";
import {
  getWebhookDelivery,
  listWebhookDeliveries,
} from "@/modules/webhooks/outbound/deliveries";
import {
  OUTBOUND_EVENTS,
  outboundEventGroups,
} from "@/modules/webhooks/outbound/events";
import { listWebhookSubscriptions } from "@/modules/webhooks/outbound/subscriptions";
import type { VerifiedToken } from "./oauth/tokens";
import {
  authoringGate,
  err,
  ok,
  parseMcpId,
  readGate,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP READ tools, gated by the same fence as write reads (mcp:read scope + a tenant target). Each
// projects a tenant-scoped service and serializes bigints to strings. Secret-bearing fields are
// never returned (Chatwoot adminToken → hasAdminToken, alert URL → urlMasked, API key → prefix). A
// ref-bearing field comes back in one of TWO vocabularies: the settings reads translate to a vault
// entry NAME (`vaultNameByRef`), the entity reads return the DTO's stable `vault:<id>`. Services
// redact through `readableVaultRef`: a non-reference reads as null, while a dangling ref stays
// visible (the guard proves the value is a reference, not that it resolves).

const sid = (v: bigint): string => v.toString();
const sidn = (v: bigint | null): string | null =>
  v === null ? null : String(v);

// Parse a bigint id arg, mapping a bad value to a uniform error.

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

// ── agents ──

export async function agentGet(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.agent_id, "agent_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ agent: await getAgent(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// "Is this agent's configuration healthy?": the same warnings the console's editor panel computes,
// for the caller that never opens it, such as an onboarding driven entirely through these tools.
export async function agentConfigHealth(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.agent_id, "agent_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ health: await readAgentConfigHealth(ctx, id, { base }) });
  } catch (e) {
    return failOf(e);
  }
}

export async function agentCallFloor(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.agent_id, "agent_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ floor: await estimateCallFloor({ ctx, agentId: id, base }) });
  } catch (e) {
    return failOf(e);
  }
}

export async function agentToolsGet(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.agent_id, "agent_id");
  if (typeof id !== "bigint") return id;
  try {
    const view = await getAgentToolSelections(ctx, id, base);
    return ok({ grants: view.grants, catalog: view.catalog });
  } catch (e) {
    return failOf(e);
  }
}

// ── tool definitions (HTTP tools) ──

export async function toolList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ tools: await listToolDefinitions(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function toolGet(
  principal: VerifiedToken,
  args: { tool_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.tool_id, "tool_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ tool: await getToolDefinition(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── code tools (operator-authored) ──

export async function codeToolList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    // The body is not in the list at all — `listCodeTools` does not read the column, for the reason
    // the document list does not read its blocks: it is the bulk of the row (20k characters at
    // most, each) and nobody browsing the list reads it. code_tool_get returns the whole thing.
    return ok({ tools: await listCodeTools(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function codeToolGet(
  principal: VerifiedToken,
  args: { code_tool_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.code_tool_id, "code_tool_id");
  if (typeof id !== "bigint") return id;
  try {
    const tool = await getCodeTool(ctx, id, base);
    // The static check on the STORED body, and this is the only place it is offered after the save.
    // An invalid body is saved on purpose and answered with a warning once, at the write; a caller
    // reading the tool later would otherwise have to run the agent to discover the tool is
    // known-broken. It is also what the update preview promises: a patch that leaves the body alone
    // reports `[]` and defers to this (write-code-tools.ts). Always present, `[]` when the body
    // parses, so "no warnings" and "not checked" are not the same answer.
    return ok({ tool, warnings: await checkCodeToolSyntax(tool.code) });
  } catch (e) {
    return failOf(e);
  }
}

// The authoring contract for a code tool body, served on demand rather than inlined into
// `code_tool_create`'s description (like `document_template_schema`), since only a caller WRITING
// a body needs it. It answers what a body cannot discover by trying (which `context` keys exist and
// may be absent, the sandbox GLOBALS, the limits), all derived from the enforcing modules. The
// limits bite at different moments: some fail the call, `inputMaxChars` returns a correctable
// result, `codeMaxChars` refuses the write, and `resultMaxChars` clips the returned value.
// `authoringGate`, not `readGate`: a token with `mcp:write` alone is sent here by
// `code_tool_create`.
export function codeToolSchema(principal: VerifiedToken): WriteResult {
  const ctx = authoringGate(principal);
  if ("ok" in ctx) return ctx;
  return ok({
    signature: "function (input, context) { ... }",
    input:
      "The arguments the agent sent, validated against the tool's inputSchema before the body runs. Only the fields you declared are present.",
    context: CODE_TOOL_CONTEXT_VARS.map((v) => ({
      name: v.name,
      type: v.type,
      always: v.always,
      description: v.description,
    })),
    result:
      "Whatever the body returns is rendered for the agent, JSON where JSON can say it. Returning nothing answers `undefined`. A returned promise is an ERROR: the sandbox has no event loop, so `async`, `await` and a returned promise are not supported. resultMaxChars bounds the returned VALUE, not the whole line: over it the value is cut at that many characters and `…[truncated]` is appended, and the console.log block is then given whatever budget the main line leaves and cut with `…[output truncated]` of its own. If that leaves under 40 characters the output block is dropped ENTIRELY, which is the one case nothing marks. Return the summary the agent needs rather than the whole payload.",
    failure:
      "A throw, a syntax error, or hitting timeoutMs, memoryBytes or stackBytes is the OPERATOR's failure, not the agent's: the call is marked failed, the agent answers without the tool, and the flow log keeps the reason. The conversation's attributes exceeding contextMaxChars fails the same way, and is the tenant's data rather than the body. Only a returned value is a normal result.",
    argumentsTooLarge:
      "inputMaxChars is not a failure. Arguments over it never reach the body: the call comes back as an ordinary result telling the agent to call again with less, the way a schema refusal does, and nothing is marked failed.",
    authoringRefusal:
      "codeMaxChars is not a call limit at all. A body longer than it is REFUSED by code_tool_create and code_tool_update, so nothing is saved and no call is ever marked failed for it.",
    available: {
      globals: CODE_TOOL_GLOBALS.map((g) => ({
        name: g.name,
        kind: g.kind,
        ...(g.description ? { description: g.description } : {}),
      })),
      absent:
        "No network, no fetch, no imports, no require, no async, no timers: the sandbox has no event loop and no host bindings.",
    },
    limits: {
      timeoutMs: SANDBOX_TIMEOUT_MS,
      memoryBytes: SANDBOX_MEMORY_BYTES,
      stackBytes: SANDBOX_STACK_BYTES,
      codeMaxChars: SANDBOX_CODE_MAX_CHARS,
      inputMaxChars: CODE_TOOL_INPUT_MAX_CHARS,
      contextMaxChars: CODE_TOOL_CONTEXT_MAX_CHARS,
      resultMaxChars: MODEL_RESPONSE_CHAR_LIMIT,
    },
  });
}

// ── document templates ──

export async function documentTemplateList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const templates = await listDocumentTemplates(ctx, base);
    // Blocks are dropped from the LIST: they are the bulk of a template and nobody browsing the list
    // reads them. document_template_get returns the whole thing.
    return ok({
      templates: templates.map((t) => ({
        id: t.id,
        name: t.name,
        slug: t.slug,
        toolName: t.toolName,
        description: t.description,
        blocks: t.blocks.length,
        fields: t.fields.map(
          (f) => `${f.name}:${f.type}${f.required ? "*" : ""}`,
        ),
        numberPrefix: t.numberPrefix,
        lastNumber: t.lastNumber,
        nextNumber: t.nextNumber,
        enabled: t.enabled,
        requiresApproval: t.requiresApproval,
        approvalTtlHours: t.approvalTtlHours,
      })),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function documentTemplateGet(
  principal: VerifiedToken,
  args: { document_template_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.document_template_id, "document_template_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ template: await getDocumentTemplate(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// The block/field/style shapes, as JSON Schema generated from the validator itself, plus the token
// names. Served on demand because publishing it in every tools/list would cost thousands of
// characters per session for a contract only a caller authoring a template needs.
export async function documentTemplateSchema(
  principal: VerifiedToken,
): Promise<WriteResult> {
  const ctx = authoringGate(principal);
  if ("ok" in ctx) return ctx;
  return ok({
    ...documentAuthoringSchema(),
    tokens: {
      company: Object.entries(COMPANY_TOKEN_ALIASES).map(
        ([canonical, alias]) => `{{${canonical}}} / {{${alias}}}`,
      ),
      document: Object.entries(DOCUMENT_TOKEN_ALIASES).map(
        ([canonical, alias]) => `{{${canonical}}} / {{${alias}}}`,
      ),
      fields:
        "Any declared field by its own name, e.g. {{validade}}. A token naming neither a declared field nor a reserved name is refused.",
      reservedPrefixes: [...RESERVED_TOKEN_PREFIXES],
    },
  });
}

export async function documentStarterList(
  principal: VerifiedToken,
  args: { locale?: string } = {},
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const starters = documentStarters(
    args.locale === "en-US" ? "en-US" : "pt-BR",
  );
  return ok({
    starters: starters.map((s) => ({
      key: s.key,
      name: s.name,
      description: s.summary,
      blocks: s.blocks.length,
      fields: s.fields.map(
        (f) => `${f.name}:${f.type}${f.required ? "*" : ""}`,
      ),
    })),
  });
}

export async function issuedDocumentList(
  principal: VerifiedToken,
  args: {
    template_id?: string;
    thread_id?: string;
    limit?: number;
    before?: string;
    q?: string;
  } = {},
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  let before: bigint | undefined;
  if (args.before !== undefined) {
    const parsed = parseMcpId(args.before, "before");
    if (typeof parsed !== "bigint") return parsed;
    before = parsed;
  }
  let templateId: bigint | undefined;
  // `!== undefined`, not truthiness: an explicitly empty template_id is a malformed NARROWING
  // filter, and treating it as absent answers the tenant's whole recent list — the widest possible
  // answer to the narrowest possible question. Parsed and refused instead.
  if (args.template_id !== undefined) {
    const parsed = parseMcpId(args.template_id, "template_id");
    if (typeof parsed !== "bigint") return parsed;
    templateId = parsed;
  }
  try {
    return ok({
      ...(await pageIssuedDocuments(
        ctx,
        {
          templateId,
          threadId: args.thread_id,
          limit: args.limit,
          before,
          query: args.q,
        },
        base,
      )),
    });
  } catch (e) {
    return failOf(e);
  }
}

// ── MCP connections ──

export async function mcpConnectionList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ connections: await listMcpConnections(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── integrations ──

export async function integrationList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ integrations: await listIntegrationInstances(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function integrationCatalog(
  principal: VerifiedToken,
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  return ok({ catalog: listCatalog() });
}

// ── knowledge (RAG) ──

export async function knowledgeList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const bases = await listKnowledgeBases(ctx, base);
    return ok({
      knowledgeBases: bases.map((b) => ({ ...b, id: sid(b.id) })),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function knowledgeSearch(
  principal: VerifiedToken,
  args: { query: string; knowledge_base_ids?: string[]; limit?: number },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  let kbIds: bigint[] | undefined;
  if (args.knowledge_base_ids?.length) {
    try {
      // Through the same parser as every other id: `BigInt(" 7 ")` is 7n, so a padded entry here
      // silently narrows to a knowledge base the caller did not name.
      kbIds = args.knowledge_base_ids.map((raw) => {
        const parsed = parseMcpId(raw, "knowledge_base_ids");
        if (typeof parsed !== "bigint") throw new Error("invalid");
        return parsed;
      });
    } catch {
      return err("invalid knowledge_base_ids");
    }
  }
  try {
    const hits = await searchKnowledge({
      ctx,
      query: args.query,
      knowledgeBaseIds: kbIds,
      limit: args.limit,
      base,
    });
    return ok({
      hits: hits.map((h) => ({
        ...h,
        id: sid(h.id),
        knowledgeBaseId: sid(h.knowledgeBaseId),
        documentId: sid(h.documentId),
      })),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function knowledgeDocumentsList(
  principal: VerifiedToken,
  args: { knowledge_base_id: string; limit?: number; cursor?: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const kbId = parseMcpId(args.knowledge_base_id, "knowledge_base_id");
  if (typeof kbId !== "bigint") return kbId;
  try {
    const page = await listDocuments(ctx, kbId, base, {
      limit: args.limit,
      cursor: args.cursor,
    });
    return ok({
      documents: page.documents.map((d) => ({ ...d, id: sid(d.id) })),
      nextCursor: page.nextCursor,
    });
  } catch (e) {
    return failOf(e);
  }
}

// One document WITH its text. The list carries metadata and `contentChars` only, and
// `knowledge_search` returns chunks cut by relevance, so this is the only way to read a whole
// document.
export async function knowledgeDocumentGet(
  principal: VerifiedToken,
  args: { document_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.document_id, "document_id");
  if (typeof id !== "bigint") return id;
  try {
    const doc = await getDocument(ctx, id, base);
    return ok({
      document: {
        ...doc,
        id: sid(doc.id),
        knowledgeBaseId: sid(doc.knowledgeBaseId),
      },
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function knowledgeApprovalsList(
  principal: VerifiedToken,
  args: { view?: "pending" | "discarded" } = {},
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({
      approvals: await listApprovals(ctx, args.view ?? "pending", base),
    });
  } catch (e) {
    return failOf(e);
  }
}

// ── Chatwoot instances + inboxes ──

export async function instanceList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok(await getChatwootDeployment(ctx, base));
  } catch (e) {
    return failOf(e);
  }
}

export async function instanceGet(
  principal: VerifiedToken,
  args: { instance_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.instance_id, "instance_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ instance: await getChatwootInstance(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function inboxList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ inboxes: await listInboxes(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── outbound webhooks ──

export async function webhookList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ webhooks: await listWebhookSubscriptions(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function webhookEventsList(
  principal: VerifiedToken,
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  return ok({ events: [...OUTBOUND_EVENTS], families: outboundEventGroups() });
}

// ── outbound webhook deliveries ──
// The ledger the worker writes as it delivers. Read-only here; the requeue is a write tool
// (`webhook_delivery_requeue`). The payload never crosses this surface — see `deliveries.ts`.

export interface WebhookDeliveryListArgs {
  status?: string;
  subscription_id?: string;
  event?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
}

export async function webhookDeliveryList(
  principal: VerifiedToken,
  args: WebhookDeliveryListArgs = {},
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  // `!== undefined` on every filter, so an argument the caller SENT as empty is refused by the
  // service instead of being dropped here and widening the page. The truthiness spelling is what
  // makes `status: ""` mean "every status".
  const opts: Parameters<typeof listWebhookDeliveries>[1] = {};
  if (args.status !== undefined) opts.status = args.status;
  if (args.event !== undefined) opts.event = args.event;
  // The same parse the REST filter uses, for the same reason: `new Date` normalises February 30
  // into March 2 and resolves a non-ISO string against the server's timezone, and a filter that
  // silently means something else is worse than one that is refused.
  for (const key of ["since", "until"] as const) {
    const raw = args[key];
    if (raw === undefined) continue;
    const d = parseIsoInstant(raw);
    if (d === null) return err(`invalid ${key}`);
    opts[key] = d;
  }
  if (args.limit !== undefined) opts.limit = args.limit;
  if (args.subscription_id !== undefined) {
    const v = parseMcpId(args.subscription_id, "subscription_id");
    if (typeof v !== "bigint") return v;
    opts.subscriptionId = v;
  }
  if (args.cursor !== undefined) {
    const v = parseMcpId(args.cursor, "cursor");
    if (typeof v !== "bigint") return v;
    opts.cursor = v;
  }
  try {
    const res = await listWebhookDeliveries(ctx, opts, base);
    return ok({ items: res.items, nextCursor: res.nextCursor });
  } catch (e) {
    return failOf(e);
  }
}

export async function webhookDeliveryGet(
  principal: VerifiedToken,
  args: { delivery_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.delivery_id, "delivery_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ delivery: await getWebhookDelivery(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── alert channels ──

export async function alertChannelList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ channels: await listAlertChannels(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function alertStageList(
  principal: VerifiedToken,
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  return ok({
    stages: [...SELECTABLE_STAGES],
    levels: [...FLOW_LEVELS],
    events: [...ALERT_EVENTS],
  });
}

// ── business hours ──

export async function businessHoursList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ businessHours: await listBusinessHours(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── experiments ──

export async function experimentList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const rows = await listExperiments(ctx, base);
    return ok({
      experiments: rows.map((r) => ({
        ...r,
        id: sid(r.id),
        agentId: sidn(r.agentId),
      })),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function experimentGet(
  principal: VerifiedToken,
  args: { experiment_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.experiment_id, "experiment_id");
  if (typeof id !== "bigint") return id;
  try {
    const r = await getExperiment(ctx, id, base);
    return ok({
      experiment: { ...r, id: sid(r.id), agentId: sidn(r.agentId) },
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function experimentResultsGet(
  principal: VerifiedToken,
  args: { experiment_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.experiment_id, "experiment_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ results: await experimentResults(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── tenant settings (embedding / langfuse) ──

// The account-wide proactive breaker, as the console card and REST read it.
export async function proactiveBreakerGet(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ proactiveBreaker: await getProactiveBreakerStatus(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function tenantSettingsGet(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const settings = await getTenantSettings(ctx, base);
    // Project stored vault:<id> refs back to entry NAMES (the MCP contract speaks names).
    const embeddingRef = settings.embedding.credentialRef
      ? await vaultNameByRef(ctx, settings.embedding.credentialRef, base)
      : null;
    const langfuseRef = settings.langfuse.credentialRef
      ? await vaultNameByRef(ctx, settings.langfuse.credentialRef, base)
      : null;
    return ok({
      settings: {
        embedding: { ...settings.embedding, credentialRef: embeddingRef },
        langfuse: { ...settings.langfuse, credentialRef: langfuseRef },
        // NOTE: The tenant's own model prices, USD per million tokens.
        priceOverrides: settings.priceOverrides,
        approvalLink: settings.approvalLink,
      },
    });
  } catch (e) {
    return failOf(e);
  }
}

// ── vault (names/kinds/usage only — never secret values) ──

export async function vaultList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ entries: await listVaultEntryInfos(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function vaultReferencesGet(
  principal: VerifiedToken,
  args: { vault_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.vault_id, "vault_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ references: await vaultReferences(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── API keys (prefix + metadata only — never the token) ──

export async function apiKeyList(
  principal: VerifiedToken,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok({ apiKeys: await listApiKeys(ctx, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── audit log ──

export interface AuditQueryArgs {
  action?: string;
  actor_type?: string;
  actor_id?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
  scope?: string;
  // The selector `registerTenantTool` adds for a fleet-level token. Declared here only so this tool
  // can refuse it against a fleet scope instead of letting the wrapper resolve a tenant the read
  // will never use.
  tenant?: unknown;
}

export async function auditList(
  principal: VerifiedToken,
  args: AuditQueryArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const opts: Parameters<typeof listAudit>[1] = {};
  // NOTE: The same three trails the console offers: rows keyed to no tenant are unreachable from a
  // tenant read, so asking the tenant trail about a fleet row gets an empty answer that reads as
  // "no". `listAudit` refuses the wider two to anyone but a SUPER_ADMIN. Read BEFORE the gate,
  // because a tenant target is required by the SCOPE, not by the tool (as `ctxOrThrow` does on the
  // REST side).
  if (args.scope !== undefined) {
    if (typeof args.scope !== "string" || !isAuditScope(args.scope)) {
      return err(`scope must be one of: ${AUDIT_SCOPES.join(", ")}`);
    }
    opts.scope = args.scope;
  }
  const scope = opts.scope ?? "tenant";
  // A target NAMED alongside a trail that has no place for one is a contradiction, and the two
  // readings are far apart: `tenant: "acme"` with `scope: "all"` almost certainly meant acme's rows
  // plus the fleet's, while `all` answers with EVERY tenant's. Dropping the argument would hand back
  // that much wider trail as if it were what was asked for.
  if (
    scope !== "tenant" &&
    typeof args.tenant === "string" &&
    args.tenant.trim()
  ) {
    return err(
      `scope=${scope} reads a trail that belongs to no tenant, so it cannot also target one: drop \`tenant\`, or ask for scope=tenant.`,
    );
  }
  const ctx = readGate(principal, { requireTenant: scope === "tenant" });
  if ("ok" in ctx) return ctx;
  // NOTE: PRESENCE is `!== undefined`, never truthiness, and it is the same rule the REST filters
  // answer to. `""` is what a caller sends for a field it meant to fill and did not, and reading it
  // as "no filter" answers a narrowed request with the WHOLE trail — which on a trail reads as "and
  // nothing else happened". An empty cursor is worse still: it silently restarts the walk.
  if (args.action !== undefined) {
    if (args.action === "") return err("action must not be empty");
    opts.action = args.action;
  }
  // NOTE: `parseIsoInstant`, never `new Date`: that one normalises February 30 into March 2 without
  // saying so, and reads a non-ISO string in the SERVER's timezone. Either way the tool answers with
  // rows from an interval the caller did not ask for, while the REST endpoint refuses the same value.
  for (const [key, raw] of [
    ["since", args.since],
    ["until", args.until],
  ] as const) {
    if (raw === undefined) continue;
    const d = parseIsoInstant(raw);
    if (d === null) {
      return err(`${key} must be an ISO 8601 instant with an offset`);
    }
    opts[key] = d;
  }
  if (args.limit !== undefined) opts.limit = args.limit;
  if (args.actor_type !== undefined) {
    if (!(ACTOR_TYPES as readonly string[]).includes(args.actor_type)) {
      return err(`actor_type must be one of: ${ACTOR_TYPES.join(", ")}`);
    }
    opts.actorType = args.actor_type as ActorType;
  }
  if (args.actor_id !== undefined) {
    const v = parseMcpId(args.actor_id, "actor_id");
    if (typeof v !== "bigint") return v;
    opts.actorId = v;
  }
  if (args.cursor !== undefined) {
    // The cursor is TWO COLUMNS, so not `parseMcpId`; a bare id is refused like any other
    // malformed cursor.
    const c = parseAuditCursor(args.cursor);
    if (c === null) {
      return err(
        "cursor must be the `nextCursor` from a previous audit_list response, passed back verbatim.",
      );
    }
    opts.cursor = c;
  }
  try {
    const res = await listAudit(ctx, opts, base);
    return ok({
      entries: res.entries,
      nextCursor: res.nextCursor,
      latestAt: res.latestAt,
    });
  } catch (e) {
    return failOf(e);
  }
}

// ── execution-flow logs ──

export interface LogsQueryArgs {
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
}

export async function logsQuery(
  principal: VerifiedToken,
  args: LogsQueryArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const opts: Parameters<typeof listExecutionLogs>[1] = {};
  if (args.since) opts.since = new Date(args.since);
  if (args.until) opts.until = new Date(args.until);
  if (args.level) opts.level = args.level;
  if (args.stage) opts.stage = args.stage;
  if (args.turn_id) opts.turnId = args.turn_id;
  if (args.source) opts.source = args.source;
  if (args.audience) opts.audience = args.audience;
  if (args.search) opts.search = args.search;
  if (args.limit !== undefined) opts.limit = args.limit;
  if (args.agent_id) {
    const v = parseMcpId(args.agent_id, "agent_id");
    if (typeof v !== "bigint") return v;
    opts.agentId = v;
  }
  if (args.conversation_id) {
    const v = parseMcpId(args.conversation_id, "conversation_id");
    if (typeof v !== "bigint") return v;
    opts.conversationId = v;
  }
  if (args.cursor) {
    const v = parseMcpId(args.cursor, "cursor");
    if (typeof v !== "bigint") return v;
    opts.cursor = v;
  }
  try {
    const res = await listExecutionLogs(ctx, opts, base);
    return ok({ items: res.items, nextCursor: res.nextCursor });
  } catch (e) {
    return failOf(e);
  }
}

export interface LogsExportArgs {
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
}

// An MCP tool result is one blob handed to the model, so default to a smaller slice than the REST/UI
// hard cap — a routine export shouldn't return a multi-MB dump. The caller can raise `max_rows` up to
// the hard cap (the module clamps it).
const MCP_LOG_EXPORT_DEFAULT_ROWS = 1000;

export async function logsExport(
  principal: VerifiedToken,
  args: LogsExportArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const opts: Parameters<typeof exportExecutionLogs>[1] = {
    format: args.format === "json" ? "json" : "csv",
    maxRows: args.max_rows ?? MCP_LOG_EXPORT_DEFAULT_ROWS,
  };
  if (args.since) opts.since = new Date(args.since);
  if (args.until) opts.until = new Date(args.until);
  if (args.level) opts.level = args.level;
  if (args.stage) opts.stage = args.stage;
  if (args.turn_id) opts.turnId = args.turn_id;
  if (args.source) opts.source = args.source;
  if (args.audience) opts.audience = args.audience;
  if (args.search) opts.search = args.search;
  if (args.agent_id) {
    const v = parseMcpId(args.agent_id, "agent_id");
    if (typeof v !== "bigint") return v;
    opts.agentId = v;
  }
  if (args.conversation_id) {
    const v = parseMcpId(args.conversation_id, "conversation_id");
    if (typeof v !== "bigint") return v;
    opts.conversationId = v;
  }
  try {
    const res = await exportExecutionLogs(ctx, opts, base);
    return ok({
      format: res.format,
      filename: res.filename,
      count: res.count,
      truncated: res.truncated,
      content: res.content,
    });
  } catch (e) {
    return failOf(e);
  }
}

// ── dashboard metrics ──

type MetricsArgs = {
  since?: string;
  until?: string;
  tz?: string;
  source?: string;
  audience?: ClientAudience;
};

// The REST routes' filter. An unknown zone is refused by the read itself, as this tool's error.
function metricsFilter(args: MetricsArgs): MetricsFilter {
  const filter: MetricsFilter = {};
  if (args.since) filter.since = new Date(args.since);
  if (args.until) filter.until = new Date(args.until);
  if (args.tz !== undefined) filter.tz = args.tz;
  if (args.source) filter.source = args.source as MetricsFilter["source"];
  if (args.audience) filter.audience = args.audience;
  return filter;
}

export async function metricsGet(
  principal: VerifiedToken,
  args: MetricsArgs,
  deps: WriteDeps & { signal?: AbortSignal } = {},
): Promise<WriteResult> {
  const base = deps.base ?? metricsPrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const filter = metricsFilter(args);
    // A cancelled call starts no read that has not started yet.
    const [kpis, usage] = await withAbortSignal(deps.signal, () =>
      Promise.all([
        getKpis(ctx, filter, base),
        getInstanceMetrics(ctx, filter, base),
      ]),
    );
    return ok({ kpis, usage });
  } catch (e) {
    return failOf(e);
  }
}

export async function metricsTimeseries(
  principal: VerifiedToken,
  args: MetricsArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? metricsPrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const filter = metricsFilter(args);
    return ok({ ...(await getTimeseries(ctx, filter, base)) });
  } catch (e) {
    return failOf(e);
  }
}

// ── conversations (detail + messages) ──

export async function conversationGet(
  principal: VerifiedToken,
  args: { conversation_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ conversation: await getConversationDetail(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

export async function conversationHandoverOptions(
  principal: VerifiedToken,
  args: { conversation_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({
      options: await getHandoverOptions(
        ctx,
        id,
        { makeClient: deps.makeClient },
        base,
      ),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function conversationMessages(
  principal: VerifiedToken,
  args: { conversation_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.conversation_id, "conversation_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ ...(await getConversationMessages(ctx, id, {}, base)) });
  } catch (e) {
    return failOf(e);
  }
}
