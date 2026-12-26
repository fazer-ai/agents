import type { StructuredToolInterface } from "@langchain/core/tools";
import type { AgentToolSource, Prisma } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import type { ScopedDb } from "@/lib/tenancy";
import { readColumns } from "@/modules/data-tables/columns";
import { agentColumns } from "@/modules/data-tables/lookup";
import type { DocumentField } from "@/modules/documents/blocks";
import { parseTemplateContent } from "@/modules/documents/validate";
import { operatorToolRef } from "@/modules/guardrails/settings";
import type { IntegrationSelection } from "@/modules/integrations/toolpacks";
import { readMcpHeaders } from "@/modules/mcp-connections/headers";
import { handsOutAccessToken } from "@/modules/vault/secret-types";
import {
  dialableBaseUrl,
  formatVaultRef,
  readVaultRefId,
  resolveVaultEntryForTurn,
} from "@/modules/vault/service";
import { storedTokenPrefix } from "@/modules/vault/token-config";
import type { DataTableSelection } from "./data-tables";
import type { DocumentSelection } from "./documents";
import { buildHttpTool, type HttpToolDef, type HttpToolDeps } from "./http";
import type { McpSelection } from "./mcp";

// Per-agent tool assembly with fail-closed allowlists. The single source of truth is the
// agent_tool_selections table (one grant row per source). Native Chatwoot tools default to ALL
// when there is no NATIVE row or its allowlist is empty (they only act on the current
// conversation); HTTP/MCP/integration/RAG tools are fail-closed — a tool the agent was not granted
// is never exposed, and a new upstream tool is not auto-granted.

export interface RagConfig {
  tools: string[];
  knowledgeBaseIds: bigint[];
  // Name + description of the selected bases, surfaced in the search_knowledge tool description so the
  // agent knows WHAT it can look up (a single tool still searches across all of them at once). The id
  // backs the optional knowledge_base narrowing parameter (name -> id, names are not unique).
  knowledgeBases?: { id: bigint; name: string; description: string | null }[];
  // Optional grounding threshold (max cosine distance) sourced from agent.settings.grounding; the
  // RAG selection row has no column for it, so prepare.ts plumbs it in from the agent settings.
  maxDistance?: number;
}

export interface LoadedHttpToolDef {
  // The row: who owns the name (`toolNameOwners`), and what a rule's trigger state is keyed by.
  id: bigint;
  name: string;
  description: string | null;
  method: string;
  urlTemplate: string;
  allowedHosts: string[];
  headers: unknown;
  inputSchema: unknown;
  credentialRef: string | null;
  // The credential's predefined secret type, resolved from the vault entry. Drives
  // automatic auth injection (header/bearer/basic/query) so the operator need not hand-write the
  // header with {{secret}}. null/generic ⇒ no auto-injection (manual {{secret}} still works).
  credentialKind: string | null;
  // Header/query param name for `header`/`query` credential kinds (from VaultEntry.paramName).
  credentialParamName: string | null;
  credentialTokenPrefix: string | null;
  // baseUrl from the vault entry. Used when urlTemplate is relative (starts with /) so the
  // credential carries both the auth secret and the server address.
  credentialBaseUrl: string | null;
  // Optional "I'll look into that…" ack posted to the customer before this (slow) tool runs.
  ackEnabled: boolean;
  ackMessage: string | null;
  // Query-string params (Record<string,string> templates), applied for any method (ToolDefinition.query).
  query: unknown;
  // Request body shape: { mode: "kv", rows } | { mode: "raw", raw } | legacy { mode: "fields" }.
  body: unknown;
  // HTTP statuses this tool declares as results rather than integration failures. Required, unlike on
  // `HttpToolDef`: `loadToolSelections` enumerates columns in its Prisma `select`, and an optional
  // field lets a forgotten column read as `undefined` ("declare nothing") instead of failing to
  // compile.
  expectedStatuses: number[];
  // What this tool's response declares about an appointment, or null when it declares nothing.
  // Required for the same reason as `expectedStatuses`.
  appointment: unknown;
  // How its response says the call acted, for a turn review rule, or null.
  actedWhen?: unknown;
  // What this tool's response should look like by the time it reaches the model. Required for the
  // same reason as the two above.
  outputSchema: unknown;
  // The GENERIC instance this tool hands `{{conversation_ref}}` for, or null. Required for the same
  // reason: a forgotten column would read as "names no instance", and the tool would refuse every
  // call instead of failing to compile.
  conversationRefIntegrationId: bigint | null;
  // This tool's ceiling on what the model receives, or null for the default. Required for the same
  // reason as the fields above.
  maxResponseChars: number | null;
  // Whether a clip of this tool's response is written at `info` instead of paging. Required for the
  // same reason: a forgotten column would read as "alert", which is the default and fails silently.
  silenceTruncationAlert: boolean;
  // Whether nothing the tool is handed or answers is recorded. Required for the same
  // reason: a forgotten column would read as "record", and that one fails toward leaking.
  sensitive: boolean;
}

// An operator-authored code tool, as the turn builds it (tools/code.ts). Required fields for the
// same reason `LoadedHttpToolDef` keeps them required: the `select` below enumerates the columns.
export interface LoadedCodeToolDef {
  // The row, as `LoadedHttpToolDef.id`.
  id: bigint;
  name: string;
  description: string;
  inputSchema: unknown;
  code: string;
  silenceTruncationAlert: boolean;
  sensitive: boolean;
}

export interface AgentToolSelections {
  // undefined ⇒ all native tools (NO NATIVE row — the permissive default for legacy/new agents).
  // An explicit NATIVE row yields exactly its allowlist (an empty array ⇒ NO native tools), so the
  // editor can persist an explicit set, including "none". The tools only act on the current
  // conversation, which is why their default (absent row) is permissive.
  nativeToolsAllow?: string[];
  // undefined ⇒ no RAG (no RAG row, or an empty tool allowlist — fail-closed).
  ragConfig?: RagConfig;
  httpToolDefs: LoadedHttpToolDef[];
  codeToolDefs: LoadedCodeToolDef[];
  mcpSelections: McpSelection[];
  integrationSelections: IntegrationSelection[];
  // Fail-closed like HTTP/MCP/integration/RAG: a document template the agent was not granted is
  // never exposed, so no agent gains a tool that hands out priced paperwork on upgrade.
  documentSelections: DocumentSelection[];
  // Fail-closed like the rest. A table that is off, or shows the agent no column, is not here.
  dataTableSelections: DataTableSelection[];
}

// THE PRECEDENCE WHEN TWO TOOLS CLAIM ONE NAME: `namespacedToolName` gives the plain name to the
// first asker and `_2` to the next, so this order decides which tool the model sees under which name.
// It is anchored on the SOURCE's NAME, compared in code by UTF-16 code unit (`byContestedName`): row
// order and the grant `id` both follow the editor's click history (a re-save recreates the rows),
// the source's id differs across an export/import, and SQL `ORDER BY name` follows the database's
// collation. Only MCP connections and toolpack instances can contest a name; HTTP, code and document
// grants stay on the id (tests/graph/tool-grant-order.test.ts). Why: docs/graph.md, "Tool names".
const GRANT_ORDER: Prisma.AgentToolSelectionOrderByWithRelationInput[] = [
  { source: "asc" },
  { mcpServerConnectionId: "asc" },
  { integrationInstanceId: "asc" },
  { toolDefinitionId: "asc" },
  { codeToolDefinitionId: "asc" },
  { documentTemplateId: "asc" },
  { dataTableId: "asc" },
];

// The grant rows in assembly order: source first, then the source's NAME for the two sources that can
// contest one, compared by code unit. A TOTAL order, as `Array.prototype.sort` needs: the `?? ""`
// gives a grant whose relation row is missing a position instead of tying with every row it meets.
// The source key only keeps the blocks grouped; nothing reads `rows` as blocks yet.
function byContestedName(
  a: {
    source: AgentToolSource;
    mcpServerConnection: { name: string } | null;
    integrationInstance: { name: string } | null;
  },
  b: {
    source: AgentToolSource;
    mcpServerConnection: { name: string } | null;
    integrationInstance: { name: string } | null;
  },
): number {
  if (a.source !== b.source) return a.source < b.source ? -1 : 1;
  const an = a.mcpServerConnection?.name ?? a.integrationInstance?.name ?? "";
  const bn = b.mcpServerConnection?.name ?? b.integrationInstance?.name ?? "";
  return an < bn ? -1 : an > bn ? 1 : 0;
}

// What a grant row carries for assembly, one relation per source.
const GRANT_SELECT = {
  source: true,
  enabledTools: true,
  knowledgeBaseIds: true,
  toolDefinition: {
    select: {
      id: true,
      name: true,
      description: true,
      method: true,
      urlTemplate: true,
      allowedHosts: true,
      headers: true,
      inputSchema: true,
      query: true,
      body: true,
      credentialRef: true,
      enabled: true,
      ackEnabled: true,
      ackMessage: true,
      expectedStatuses: true,
      appointment: true,
      actedWhen: true,
      outputSchema: true,
      conversationRefIntegrationId: true,
      maxResponseChars: true,
      silenceTruncationAlert: true,
      sensitive: true,
    },
  },
  mcpServerConnection: {
    select: {
      id: true,
      name: true,
      transport: true,
      url: true,
      command: true,
      credentialRef: true,
      headers: true,
      enabled: true,
    },
  },
  integrationInstance: {
    select: {
      id: true,
      name: true,
      catalogType: true,
      config: true,
      credentialRef: true,
      enabled: true,
    },
  },
  codeToolDefinition: {
    select: {
      id: true,
      name: true,
      description: true,
      inputSchema: true,
      code: true,
      enabled: true,
      silenceTruncationAlert: true,
      sensitive: true,
    },
  },
  documentTemplate: {
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      blocks: true,
      fields: true,
      // Selected only so the content check sees the whole template: the footer's tokens are
      // validated with the blocks' (see parseTemplateContent), and the tool itself renders
      // nothing — issuance loads the template again for that.
      style: true,
      enabled: true,
    },
  },
  dataTable: {
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      columns: true,
      enabled: true,
      sensitive: true,
    },
  },
} satisfies Prisma.AgentToolSelectionSelect;

type GrantRow = Prisma.AgentToolSelectionGetPayload<{
  select: typeof GRANT_SELECT;
}>;

// Loads every tool grant for an agent in one scoped read (DB only — no network; MCP connect/
// discover and the toolpack build happen later, outside the tx). Resolves each MCP connection's
// vault credential here (still a scoped DB read). A grant whose source is disabled
// (ToolDefinition/connection/instance enabled=false) is skipped.
export async function loadToolSelections(
  db: ScopedDb,
  agentId: bigint,
): Promise<AgentToolSelections> {
  const rows = await db.agentToolSelection.findMany({
    where: { agentId },
    orderBy: GRANT_ORDER,
    select: GRANT_SELECT,
  });
  return selectionsFromRows(db, rows);
}

// A grant as the editor holds it before saving: the ids of what it points at, not the rows.
export interface GrantRef {
  source: AgentToolSource;
  toolDefinitionId: bigint | null;
  mcpServerConnectionId: bigint | null;
  integrationInstanceId: bigint | null;
  documentTemplateId: bigint | null;
  codeToolDefinitionId: bigint | null;
  dataTableId: bigint | null;
  knowledgeBaseIds: bigint[];
  enabledTools: string[];
}

// The selections an unsaved grant set would load, for the call-floor estimate of the editor's draft.
// Each target is read through the scoped client, so an id from another tenant, or one that no longer
// exists, reads as a missing relation and its grant is skipped, the way a saved one would be.
export async function selectionsFromGrants(
  db: ScopedDb,
  grants: GrantRef[],
): Promise<AgentToolSelections> {
  const idsOf = (
    k: Exclude<keyof GrantRef, "source" | "knowledgeBaseIds" | "enabledTools">,
  ) => grants.map((g) => g[k]).filter((id): id is bigint => id != null);
  // One after another: these run on the scoped transaction's single connection.
  const http = await db.toolDefinition.findMany({
    where: { id: { in: idsOf("toolDefinitionId") } },
    select: GRANT_SELECT.toolDefinition.select,
  });
  const mcp = await db.mcpServerConnection.findMany({
    where: { id: { in: idsOf("mcpServerConnectionId") } },
    select: GRANT_SELECT.mcpServerConnection.select,
  });
  const integration = await db.integrationInstance.findMany({
    where: { id: { in: idsOf("integrationInstanceId") } },
    select: GRANT_SELECT.integrationInstance.select,
  });
  const code = await db.codeToolDefinition.findMany({
    where: { id: { in: idsOf("codeToolDefinitionId") } },
    select: GRANT_SELECT.codeToolDefinition.select,
  });
  const document = await db.documentTemplate.findMany({
    where: { id: { in: idsOf("documentTemplateId") } },
    select: GRANT_SELECT.documentTemplate.select,
  });
  const table = await db.dataTable.findMany({
    where: { id: { in: idsOf("dataTableId") } },
    select: GRANT_SELECT.dataTable.select,
  });
  const byId = <T extends { id: bigint }>(rows: T[]) =>
    new Map(rows.map((r) => [r.id, r]));
  const [h, m, i, c, d, t] = [
    byId(http),
    byId(mcp),
    byId(integration),
    byId(code),
    byId(document),
    byId(table),
  ];
  const pick = <T>(map: Map<bigint, T>, id: bigint | null): T | null =>
    id == null ? null : (map.get(id) ?? null);
  return selectionsFromRows(
    db,
    grants.map((g) => ({
      source: g.source,
      enabledTools: g.enabledTools,
      knowledgeBaseIds: g.knowledgeBaseIds,
      toolDefinition: pick(h, g.toolDefinitionId),
      mcpServerConnection: pick(m, g.mcpServerConnectionId),
      integrationInstance: pick(i, g.integrationInstanceId),
      codeToolDefinition: pick(c, g.codeToolDefinitionId),
      documentTemplate: pick(d, g.documentTemplateId),
      dataTable: pick(t, g.dataTableId),
    })),
  );
}

// The grants as assembly reads them. Shared by the agent's own grants and the tenant's catalog (what
// the agent COULD be granted), so a tool is shaped the same way whichever list it came from.
export async function selectionsFromRows(
  db: ScopedDb,
  rows: GrantRow[],
): Promise<AgentToolSelections> {
  const result: AgentToolSelections = {
    httpToolDefs: [],
    codeToolDefs: [],
    mcpSelections: [],
    integrationSelections: [],
    documentSelections: [],
    dataTableSelections: [],
  };

  for (const row of [...rows].sort(byContestedName)) {
    switch (row.source) {
      case "NATIVE":
        // Explicit row ⇒ exactly this set (empty ⇒ none, fail-closed). The absence of a row keeps
        // nativeToolsAllow undefined ⇒ all (handled by the default above).
        result.nativeToolsAllow = row.enabledTools;
        break;
      case "RAG":
        if (row.enabledTools.length > 0) {
          result.ragConfig = {
            tools: row.enabledTools,
            knowledgeBaseIds: row.knowledgeBaseIds,
          };
        }
        break;
      case "HTTP": {
        const td = row.toolDefinition;
        if (!td?.enabled) break;
        result.httpToolDefs.push({
          id: td.id,
          name: td.name,
          description: td.description,
          method: td.method,
          urlTemplate: td.urlTemplate,
          allowedHosts: td.allowedHosts,
          headers: td.headers,
          inputSchema: td.inputSchema,
          credentialRef: td.credentialRef,
          credentialKind: null, // resolved in a single batch after the loop
          credentialParamName: null, // resolved in a single batch after the loop
          credentialTokenPrefix: null, // resolved in a single batch after the loop
          credentialBaseUrl: null, // resolved in a single batch after the loop
          ackEnabled: td.ackEnabled,
          ackMessage: td.ackMessage,
          query: td.query,
          body: td.body,
          expectedStatuses: td.expectedStatuses,
          appointment: td.appointment,
          actedWhen: td.actedWhen,
          outputSchema: td.outputSchema,
          conversationRefIntegrationId: td.conversationRefIntegrationId,
          maxResponseChars: td.maxResponseChars,
          silenceTruncationAlert: td.silenceTruncationAlert,
          sensitive: td.sensitive,
        });
        break;
      }
      case "MCP": {
        const conn = row.mcpServerConnection;
        // NOTE: A grant with no tool picked offers nothing, so its credential is not read either.
        if (!conn?.enabled || row.enabledTools.length === 0) break;
        let secret: string | null = null;
        let credentialBaseUrl: string | null = null;
        let credentialKind: string | null = null;
        let credentialParamName: string | null = null;
        let credentialTokenPrefix: string | null = null;
        let credentialRevision: string | null = null;
        let credentialUnreadable = false;
        if (conn.credentialRef) {
          const resolved = await resolveVaultEntryForTurn(
            db,
            conn.credentialRef,
          );
          if (resolved.state === "undecryptable") {
            credentialUnreadable = true;
            logger.warn(
              "mcp: vault entry %s of connection %s could not be decrypted with the current ENCRYPTION_KEY, so its tools answer unavailable until its secret is entered again",
              conn.credentialRef,
              conn.name,
            );
          }
          const entry = resolved.state === "ok" ? resolved.entry : null;
          credentialKind = entry?.kind ?? null;
          credentialParamName = entry?.paramName ?? null;
          credentialTokenPrefix = entry?.tokenPrefix ?? null;
          credentialRevision = entry?.revision ?? null;
          credentialBaseUrl = entry?.baseUrl ?? null;
          // A kind that hands out an access token stores a JSON object, not a string; the token is
          // resolved outside the tx in loadMcpToolsForAgent. Other kinds carry a
          // plain string secret.
          secret =
            !handsOutAccessToken(credentialKind) &&
            typeof entry?.secret === "string"
              ? entry.secret
              : null;
        }
        result.mcpSelections.push({
          connId: conn.id,
          name: conn.name,
          transport: conn.transport,
          url: conn.url,
          command: conn.command,
          secret,
          credentialBaseUrl,
          credentialKind,
          credentialParamName,
          credentialTokenPrefix,
          credentialRevision,
          credentialRef: conn.credentialRef,
          headers: readMcpHeaders(conn.headers),
          enabledTools: row.enabledTools,
          ...(credentialUnreadable ? { credentialUnreadable } : {}),
        });
        break;
      }
      case "INTEGRATION": {
        const inst = row.integrationInstance;
        if (!inst?.enabled) break;
        result.integrationSelections.push({
          instanceId: inst.id,
          catalogType: inst.catalogType,
          config: (inst.config ?? {}) as Record<string, unknown>,
          credentialRef: inst.credentialRef,
          enabledTools: row.enabledTools,
        });
        break;
      }
      case "CODE": {
        const cd = row.codeToolDefinition;
        if (!cd?.enabled) break;
        result.codeToolDefs.push({
          id: cd.id,
          name: cd.name,
          description: cd.description,
          inputSchema: cd.inputSchema,
          code: cd.code,
          silenceTruncationAlert: cd.silenceTruncationAlert,
          sensitive: cd.sensitive,
        });
        break;
      }
      case "DOCUMENT": {
        const tpl = row.documentTemplate;
        if (!tpl?.enabled) break;
        // A template whose content no longer parses is SKIPPED rather than exposed with an empty
        // argument list: a tool that accepts nothing and renders a blank document is worse for the
        // customer than a tool the agent does not have.
        const content = parseTemplateContent(tpl.blocks, tpl.fields, tpl.style);
        if (!content.ok) break;
        result.documentSelections.push({
          templateId: tpl.id,
          name: tpl.name,
          slug: tpl.slug,
          description: tpl.description,
          fields: content.content.fields as DocumentField[],
        });
        break;
      }
      case "DATA_TABLE": {
        const table = row.dataTable;
        if (!table?.enabled) break;
        const columns = agentColumns(readColumns(table.columns));
        if (columns.length === 0) break;
        result.dataTableSelections.push({
          tableId: table.id,
          name: table.name,
          slug: table.slug,
          description: table.description,
          columns,
          sensitive: table.sensitive,
        });
        break;
      }
    }
  }

  // Name + description of the selected knowledge bases (one scoped read), surfaced in the
  // search_knowledge tool description so the agent knows what it can look up.
  if (result.ragConfig && result.ragConfig.knowledgeBaseIds.length > 0) {
    result.ragConfig.knowledgeBases = await db.knowledgeBase.findMany({
      where: { id: { in: result.ragConfig.knowledgeBaseIds } },
      select: { id: true, name: true, description: true },
      orderBy: { name: "asc" },
    });
  }

  // Resolve the predefined secret type (kind) of each HTTP tool's credential in one batch, so
  // the runtime can auto-inject the auth header/param without the operator wiring {{secret}}.
  const refs = [
    ...new Set(
      result.httpToolDefs
        .map((d) => d.credentialRef)
        .filter((r): r is string => !!r),
    ),
  ];
  if (refs.length > 0) {
    // Stored tool credentialRefs are `vault:<id>`; resolve each to its secret type by id and key
    // the map by the ref string so the lookup matches what is stored on the tool.
    const ids: bigint[] = [];
    for (const r of refs) {
      // malformed, or past what a bigint column holds → no kind (auto-injection off for it)
      const id = readVaultRefId(r);
      if (id !== null) ids.push(id);
    }
    const entries =
      ids.length > 0
        ? await db.vaultEntry.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              kind: true,
              paramName: true,
              baseUrl: true,
              oauth: true,
            },
          })
        : [];
    const metaByRef = new Map<
      string,
      {
        kind: string | null;
        paramName: string | null;
        baseUrl: string | null;
        tokenPrefix: string | null;
      }
    >();
    for (const e of entries) {
      metaByRef.set(formatVaultRef(e.id), {
        kind: e.kind,
        paramName: e.paramName,
        baseUrl: e.baseUrl,
        tokenPrefix: storedTokenPrefix(e.oauth),
      });
    }
    for (const d of result.httpToolDefs) {
      const meta = d.credentialRef
        ? (metaByRef.get(d.credentialRef) ?? null)
        : null;
      d.credentialKind = meta?.kind ?? null;
      d.credentialParamName = meta?.paramName ?? null;
      d.credentialTokenPrefix = meta?.tokenPrefix ?? null;
      d.credentialBaseUrl = meta
        ? dialableBaseUrl(meta.kind, meta.baseUrl)
        : null;
    }
  }
  return result;
}

export interface HttpToolBuildDeps {
  resolveCredential: (ref: string) => Promise<string | null>;
  renewCredential?: HttpToolDeps["renewCredential"];
  // A `multi_field` credential's fields, for `{{secret.<field>}}`. See HttpToolDeps.
  resolveCredentialFields?: HttpToolDeps["resolveCredentialFields"];
  allowHttp?: boolean;
  // Posts a per-tool "I'll look into that…" ack to the customer before a slow tool runs. Wired only
  // on a real conversation (the playground/nudge build omits it) — see prepare.ts buildToolset.
  // An explicit `false` says the run was called off after the ack, and the tool does not run.
  emitAck?: (message: string) => Promise<boolean | undefined>;
  // Conversation/contact context for {{placeholder}} interpolation in fixed fields, headers, URL and
  // the raw body (e.g. {{conversation_id}}, {{contact_name}}). Never a secret.
  context?: Record<string, string>;
  // Passed straight through to every tool built here, for definitions that declare their response
  // describes an appointment; `timezone` is the zone an offset-less start is read in. Named one by
  // one rather than spread from HttpToolDeps, so a new runtime dep does not silently widen what this
  // layer forwards.
  timezone?: HttpToolDeps["timezone"];
  // A turn that cannot wait the default (a call, whose engine stops waiting at its own deadline).
  timeoutMs?: HttpToolDeps["timeoutMs"];
  appointmentBooked?: HttpToolDeps["appointmentBooked"];
  cancelAppointment?: HttpToolDeps["cancelAppointment"];
  onSideEffectError?: HttpToolDeps["onSideEffectError"];
  // Mints this conversation's `{{conversation_ref}}` for a GENERIC instance.
  conversationRef?: HttpToolDeps["conversationRef"];
  // Reads `{{proactive.<field>}}` for this conversation.
  proactiveData?: HttpToolDeps["proactiveData"];
  // Threaded like the fence: the tool reports a refusal that sent nothing (effect-free.ts).
  onNoEffect?: HttpToolDeps["onNoEffect"];
  // The caller's whole-turn deadline, forwarded so a handler that outlived the budget does not send
  // its request. See HttpToolDeps.expiresOn.
  expiresOn?: HttpToolDeps["expiresOn"];
  // The caller's withdrawal fence, forwarded for the same reason and asked in the same place. See
  // HttpToolDeps.stillWanted: a deadline says there is no time left, this says nobody is waiting.
  stillWanted?: HttpToolDeps["stillWanted"];
}

// Builds StructuredTools from loaded ToolDefinition rows. Network (the actual HTTP call) happens
// only when the model invokes a tool — never here.
export function buildHttpTools(
  defs: LoadedHttpToolDef[],
  deps: HttpToolBuildDeps,
): StructuredToolInterface[] {
  return defs.map((d) => {
    const def: HttpToolDef = {
      name: d.name,
      description: d.description,
      method: d.method,
      urlTemplate: d.urlTemplate,
      allowedHosts: d.allowedHosts,
      headers: (d.headers ?? {}) as Record<string, string>,
      inputSchema: d.inputSchema,
      credentialRef: d.credentialRef,
      credentialKind: d.credentialKind,
      credentialParamName: d.credentialParamName,
      credentialTokenPrefix: d.credentialTokenPrefix,
      credentialBaseUrl: d.credentialBaseUrl,
      ackMessage: d.ackEnabled ? d.ackMessage : null,
      query: d.query,
      body: d.body,
      expectedStatuses: d.expectedStatuses,
      appointment: d.appointment,
      actedWhen: d.actedWhen,
      actedRef: operatorToolRef(d.id),
      outputSchema: d.outputSchema,
      conversationRefIntegrationId: d.conversationRefIntegrationId,
      maxResponseChars: d.maxResponseChars,
      silenceTruncationAlert: d.silenceTruncationAlert,
      sensitive: d.sensitive,
    };
    return buildHttpTool(def, deps);
  });
}
