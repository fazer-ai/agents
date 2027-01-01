// Which REST route has a twin in the MCP, and why the rest do not. Every route under
// `src/api/v1/*.controller.ts` is named here, and `tests/modules/mcp-route-coverage.test.ts` fails
// on a route without an entry, an entry naming no route, or a `tool` the server does not register:
//   - `tool`: the MCP tool that does the same job (not always one-to-one; only existence checked).
//   - `none`: the route has no business in the MCP; shared reasons are the constants below.
//   - `gap`: it SHOULD have a tool and does not yet, written down so CI charges only the delta.
// Keys are `METHOD /prefix/path` exactly as the controller spells them, prefix included.

type Coverage = { tool: string } | { none: string } | { gap: string };

const BINARY =
  "a binary body (file upload, PDF, image, audio); the MCP transport carries JSON";
const CHATWOOT_LINK =
  "the landing of a link a person follows from Chatwoot's contact panel, answered in console ids for a page to navigate";
const CONV_AGENTS =
  "options for the console's agent filter to non-admin users; agent_list has them";
const EMBEDDING_BLOCK =
  "knowledge_reindex reports the same block on its preview";
const EXPORT =
  "a file download of data a tool already reads (audit_list, tool_get)";
const FLEET =
  "SUPER_ADMIN lifecycle kept to the console: irreversible or credential-minting, several with step-up confirmation";
const INBOUND =
  "an inbound delivery from an external system, authenticated by its route token";
const MCP_ACCESS =
  "administers MCP access itself (clients, tokens, grants); a token does not govern its own door";
const META =
  "the instance identity, already on every answer as `instance`; whoami covers the principal";
const SECRET =
  "sets or mints a secret value, which is entered or shown once in the console";
const PERSON_ANSWERS =
  "Google asks a person, and only a person signed in to the console answers: an agent or a key approving would defeat the question.";
const OAUTH =
  "a browser OAuth or consent step, driven by a redirect a person follows";
const PICKER = "options for a console picker, read live to fill a form field";
const PLAYGROUND =
  "playground session plumbing for the console chat; agent_playground is the MCP turn";
const TRANSPORT = "the MCP transport itself";
const CALL_AUDIO =
  "a call's audio over a WebSocket, in real time; the MCP transport carries JSON turns";

export const ROUTE_COVERAGE: Record<string, Coverage> = {
  "GET /v1/agents/": { tool: "agent_list" },
  "GET /v1/agents/:id": { tool: "agent_get" },
  "GET /v1/agents/:id/guardrails/health": {
    gap: "guardrails health of one agent",
  },
  "GET /v1/agents/:id/config-health": { tool: "agent_config_health" },
  "GET /v1/agents/:id/google-health": { tool: "agent_config_health" },
  "GET /v1/agents/:id/call-floor": { tool: "agent_call_floor" },
  "GET /v1/agents/:id/full-detail-usage": {
    gap: "what one agent's kept full turn detail is using; the setting itself is on agent_settings_get",
  },
  "POST /v1/agents/:id/call-floor": {
    none: "measures the console editor's unsaved tool set; an MCP client has no draft, it saves the grants and reads agent_call_floor",
  },
  "GET /v1/agents/:id/inboxes/out-of-office": {
    gap: "Chatwoot out-of-office replies on the agent's inboxes",
  },
  "POST /v1/agents/": { tool: "agent_create" },
  "GET /v1/agents/:id/held-conversations": { tool: "agent_update" },
  "POST /v1/agents/:id/held-conversations/release": { tool: "agent_update" },
  "PATCH /v1/agents/:id": { tool: "agent_update" },
  "DELETE /v1/agents/:id": { tool: "agent_delete" },
  "POST /v1/agents/:id/clone": { tool: "agent_clone" },
  "GET /v1/agents/:id/export": { tool: "agent_export" },
  "POST /v1/agents/import": { tool: "agent_import" },
  "GET /v1/agents/:id/tool-selections": { tool: "agent_tools_get" },
  "POST /v1/agents/:id/playground": { tool: "agent_playground" },
  "POST /v1/agents/:id/playground/call": { none: CALL_AUDIO },
  "POST /v1/agents/:id/calls/check": {
    gap: "whether a voice agent's calls are set up on ElevenLabs, and why not",
  },
  "WS /v1/voice/stream/:routeToken": { none: CALL_AUDIO },
  "WS /v1/voice/playground/:ticket": { none: CALL_AUDIO },
  "GET /v1/agents/:id/playground/tools": { none: PLAYGROUND },
  "POST /v1/agents/:id/playground/followup": { none: PLAYGROUND },
  "POST /v1/agents/:id/playground/audio/transcribe": { none: BINARY },
  "POST /v1/agents/:id/playground/audio": { none: BINARY },
  "POST /v1/agents/:id/playground/file/extract": { none: BINARY },
  "POST /v1/agents/:id/playground/file": { none: BINARY },
  "GET /v1/agents/:id/playground/media/:mediaId": { none: BINARY },
  "GET /v1/agents/:id/playground/sessions": { none: PLAYGROUND },
  "GET /v1/agents/:id/playground/sessions/:threadId": { none: PLAYGROUND },
  "GET /v1/agents/:id/playground/sessions/:threadId/usage": {
    none: PLAYGROUND,
  },
  "POST /v1/agents/:id/playground/threads": { none: PLAYGROUND },
  "DELETE /v1/agents/:id/playground/sessions/:threadId": { none: PLAYGROUND },
  "POST /v1/agents/models/list": { none: PICKER },
  "POST /v1/agents/tts/list": { none: PICKER },
  "PUT /v1/agents/:id/tool-selections": { tool: "agent_tools_set" },
  "GET /v1/alert-channels/stages": { tool: "alert_stage_list" },
  "GET /v1/alert-channels/": { tool: "alert_channel_list" },
  "POST /v1/alert-channels/": { tool: "alert_channel_create" },
  "PATCH /v1/alert-channels/:id": { tool: "alert_channel_update" },
  "DELETE /v1/alert-channels/:id": { tool: "alert_channel_delete" },
  "POST /v1/alert-channels/:id/test": { tool: "alert_channel_test" },
  "GET /v1/api-keys/": { tool: "api_key_list" },
  "POST /v1/api-keys/": { none: SECRET },
  "DELETE /v1/api-keys/:id": { tool: "api_key_revoke" },
  "GET /v1/api-keys/fleet": { none: FLEET },
  "POST /v1/api-keys/fleet": { none: FLEET },
  "DELETE /v1/api-keys/fleet/:id": { none: FLEET },
  "GET /v1/audit/": { tool: "audit_list" },
  "GET /v1/audit/export": { none: EXPORT },
  "GET /v1/business-hours/": { tool: "business_hours_list" },
  "GET /v1/business-hours/:id": { gap: "one business-hours profile by id" },
  "POST /v1/business-hours/": { tool: "business_hours_create" },
  "PATCH /v1/business-hours/:id": { tool: "business_hours_update" },
  "DELETE /v1/business-hours/:id": { tool: "business_hours_delete" },
  "GET /v1/proactive-messages/": { tool: "proactive_message_list" },
  "GET /v1/proactive-messages/in-use": { tool: "proactive_message_list" },
  "GET /v1/proactive-messages/inboxes": { tool: "proactive_message_inboxes" },
  "GET /v1/proactive-messages/:id": {
    gap: "one proactive message by id (proactive_message_list returns every field)",
  },
  "POST /v1/proactive-messages/": { tool: "proactive_message_create" },
  "PATCH /v1/proactive-messages/:id": { tool: "proactive_message_update" },
  "DELETE /v1/proactive-messages/:id": { tool: "proactive_message_delete" },
  "GET /v1/proactive-messages/:id/dispatches": {
    tool: "proactive_message_dispatches",
  },
  "GET /v1/chatwoot/deployment": { tool: "instance_list" },
  "POST /v1/chatwoot/deployment": { tool: "deployment_connect" },
  "PATCH /v1/chatwoot/deployment": { tool: "deployment_update" },
  "DELETE /v1/chatwoot/deployment": { none: FLEET },
  "GET /v1/chatwoot/deployment/accounts": { tool: "deployment_list_accounts" },
  "PUT /v1/chatwoot/deployment/accounts": { tool: "deployment_set_accounts" },
  "DELETE /v1/chatwoot/instances/:id": { tool: "instance_disconnect" },
  "POST /v1/chatwoot/instances/:id/reconnect": {
    gap: "reconnect a soft-disconnected account, the inverse of instance_disconnect",
  },
  "POST /v1/chatwoot/instances/:id/remove": { none: FLEET },
  "POST /v1/chatwoot/instances/:id/sync-inboxes": {
    tool: "instance_sync_inboxes",
  },
  "GET /v1/chatwoot/inboxes": { tool: "inbox_list" },
  "GET /v1/chatwoot/inboxes/bot-status": { tool: "inbox_reconcile" },
  "GET /v1/chatwoot/inboxes/:id/widget-health": {
    gap: "widget health of one inbox",
  },
  "GET /v1/chatwoot/agents-teams/:agentId": { none: PICKER },
  "GET /v1/chatwoot/service-window-templates/:agentId": { none: PICKER },
  "GET /v1/chatwoot/labels/:agentId": { none: PICKER },
  "GET /v1/chatwoot/custom-attributes/:agentId": { none: PICKER },
  "GET /v1/chatwoot/inboxes/:id/held-conversations": { tool: "inbox_bind" },
  "PATCH /v1/chatwoot/inboxes/:id": { tool: "inbox_bind" },
  "PUT /v1/chatwoot/inboxes/:id/voice-agent": { tool: "inbox_bind_voice" },
  "POST /v1/chatwoot/inboxes/:id/observers": { tool: "inbox_observe" },
  "DELETE /v1/chatwoot/inboxes/:id/observers/:agentId": {
    tool: "inbox_unobserve",
  },
  "DELETE /v1/chatwoot/inboxes/:id": { tool: "inbox_remove" },
  "POST /v1/chatwoot/inboxes/:id/reconnect": { tool: "inbox_reconnect" },
  "POST /v1/chatwoot/webhook/:routeToken": { none: INBOUND },
  "GET /v1/code-tools/": { tool: "code_tool_list" },
  "GET /v1/code-tools/:id": { tool: "code_tool_get" },
  "GET /v1/code-tools/:id/references": {
    gap: "which agents use this code tool",
  },
  "POST /v1/code-tools/": { tool: "code_tool_create" },
  "POST /v1/code-tools/test": { gap: "run a code tool against a sample input" },
  "PATCH /v1/code-tools/:id": { tool: "code_tool_update" },
  "DELETE /v1/code-tools/:id": { tool: "code_tool_delete" },
  "GET /v1/data-tables/": { tool: "data_table_list" },
  "GET /v1/data-tables/:id": { tool: "data_table_get" },
  "GET /v1/data-tables/:id/references": { tool: "data_table_get" },
  "POST /v1/data-tables/:id/query": { tool: "data_table_query" },
  "POST /v1/data-tables/": { tool: "data_table_create" },
  "PATCH /v1/data-tables/:id": { tool: "data_table_update" },
  "DELETE /v1/data-tables/:id": { tool: "data_table_delete" },
  "GET /v1/data-tables/:id/rows": { tool: "data_table_rows_list" },
  "POST /v1/data-tables/:id/rows": { tool: "data_table_rows_add" },
  "PATCH /v1/data-tables/:id/rows/:rowId": { tool: "data_table_row_update" },
  "DELETE /v1/data-tables/:id/rows/:rowId": { tool: "data_table_rows_delete" },
  "POST /v1/data-tables/:id/import/preview": { tool: "data_table_import" },
  "POST /v1/data-tables/:id/import": { tool: "data_table_import" },
  "GET /v1/data-tables/:id/export": { tool: "data_table_export" },
  "POST /v1/data-tables/:id/rows/delete": { tool: "data_table_rows_delete" },
  "GET /v1/document-templates/": { tool: "document_template_list" },
  "GET /v1/document-templates/starters": { tool: "document_starters_list" },
  "POST /v1/document-templates/": { tool: "document_template_create" },
  "POST /v1/document-templates/preview": { none: BINARY },
  "GET /v1/document-templates/:id": { tool: "document_template_get" },
  "GET /v1/document-templates/:id/next-number": {
    gap: "where a template's numbering would continue under another prefix",
  },
  "GET /v1/document-templates/:id/references": {
    gap: "which agents use this document template",
  },
  "PATCH /v1/document-templates/:id": { tool: "document_template_update" },
  "DELETE /v1/document-templates/:id": { tool: "document_template_delete" },
  "GET /v1/document-approvals/": { gap: "list document approval requests" },
  "GET /v1/document-approvals/:id": { gap: "read a document approval request" },
  "GET /v1/document-approvals/pending": {
    gap: "list the document approvals waiting on the team",
  },
  "GET /v1/document-approvals/decided": {
    gap: "list the document approvals already decided",
  },
  "GET /v1/document-approvals/:id/preview": { none: BINARY },
  "POST /v1/document-approvals/:id/approve": {
    gap: "approve a document approval request",
  },
  "POST /v1/document-approvals/:id/reject": {
    gap: "reject a document approval request",
  },
  "GET /v1/document-approvals/:id/context": {
    gap: "read a document approval request's customer and messages",
  },
  "POST /v1/document-approvals/:id/request-again": {
    gap: "request an expired document approval again",
  },
  "GET /v1/documents/": { tool: "issued_document_list" },
  "POST /v1/documents/": { gap: "issue a document outside a conversation" },
  "POST /v1/documents/:id/revoke": { gap: "revoke an issued document" },
  "GET /v1/documents/:id/pdf": { none: BINARY },
  "GET /v1/experiments/": { tool: "experiment_list" },
  "GET /v1/experiments/:id": { tool: "experiment_get" },
  "GET /v1/experiments/:id/results": { tool: "experiment_results" },
  "POST /v1/experiments/": { tool: "experiment_create" },
  "PATCH /v1/experiments/:id": { tool: "experiment_update" },
  "DELETE /v1/experiments/:id": { tool: "experiment_delete" },
  "GET /v1/integrations/catalog": { tool: "integration_catalog" },
  "GET /v1/integrations/google/calendars": { none: PICKER },
  "GET /v1/integrations/google/drive-folders": { none: PICKER },
  "GET /v1/integrations/google/spreadsheets": { none: PICKER },
  "GET /v1/integrations/google/spreadsheet-tabs": { none: PICKER },
  "GET /v1/integrations/instances": { tool: "integration_list" },
  "GET /v1/integrations/instances/:id": {
    gap: "one integration instance by id",
  },
  "POST /v1/integrations/instances": { tool: "integration_create" },
  "PATCH /v1/integrations/instances/:id": { tool: "integration_update" },
  "GET /v1/integrations/instances/:id/switch": { tool: "integration_switch" },
  "POST /v1/integrations/instances/:id/switch": { tool: "integration_switch" },
  "POST /v1/integrations/instances/:id/route-token": { none: SECRET },
  "POST /v1/integrations/instances/:id/test-reception": {
    gap: "test an inbound notification against a saved integration, stage by stage",
  },
  "DELETE /v1/integrations/instances/:id": { tool: "integration_delete" },
  "POST /v1/integrations/inbound/:routeToken": { none: INBOUND },
  "GET /v1/knowledge/bases": { tool: "knowledge_list" },
  "POST /v1/knowledge/bases": { tool: "knowledge_create" },
  "GET /v1/knowledge/bases/:id": { gap: "one knowledge base by id" },
  "PATCH /v1/knowledge/bases/:id": { tool: "knowledge_update" },
  "DELETE /v1/knowledge/bases/:id": { tool: "knowledge_delete" },
  "PUT /v1/knowledge/bases/:id/source": { tool: "knowledge_source_set" },
  "DELETE /v1/knowledge/bases/:id/source": { tool: "knowledge_source_remove" },
  "POST /v1/knowledge/bases/:id/source/sync": {
    tool: "knowledge_source_sync",
  },
  "GET /v1/knowledge/embedding-block": { none: EMBEDDING_BLOCK },
  "GET /v1/knowledge/bases/:id/documents": { tool: "knowledge_documents_list" },
  "POST /v1/knowledge/bases/:id/documents": {
    tool: "knowledge_document_create",
  },
  "POST /v1/knowledge/bases/:id/documents/upload": { none: BINARY },
  "GET /v1/knowledge/documents/:id": { tool: "knowledge_document_get" },
  "PATCH /v1/knowledge/documents/:id": { tool: "knowledge_document_update" },
  "DELETE /v1/knowledge/documents/:id": { tool: "knowledge_document_delete" },
  "POST /v1/knowledge/documents/:id/retry": {
    tool: "knowledge_document_retry",
  },
  "POST /v1/knowledge/bases/:id/reindex": { tool: "knowledge_reindex" },
  "POST /v1/knowledge/search": { tool: "knowledge_search" },
  "POST /v1/knowledge/suggestions": {
    gap: "propose a knowledge entry for approval",
  },
  "GET /v1/knowledge/approvals": { tool: "knowledge_approvals_list" },
  "PATCH /v1/knowledge/approvals/:id": { tool: "knowledge_edit" },
  "POST /v1/knowledge/approvals/:id/approve": { tool: "knowledge_approve" },
  "POST /v1/knowledge/approvals/:id/reject": { tool: "knowledge_reject" },
  "GET /v1/knowledge/approvals/discarded": { tool: "knowledge_approvals_list" },
  "POST /v1/knowledge/approvals/:id/requeue": { tool: "knowledge_requeue" },
  "GET /v1/logs/": { tool: "logs_query" },
  "GET /v1/logs/export": { tool: "logs_export" },
  "GET /v1/mcp/admin/connection": { none: MCP_ACCESS },
  "GET /v1/mcp/admin/clients": { none: MCP_ACCESS },
  "POST /v1/mcp/admin/clients": { none: MCP_ACCESS },
  "PATCH /v1/mcp/admin/clients/:clientId": { none: MCP_ACCESS },
  "DELETE /v1/mcp/admin/clients/:clientId": { none: MCP_ACCESS },
  "GET /v1/mcp/admin/tokens": { none: MCP_ACCESS },
  "DELETE /v1/mcp/admin/tokens/:jti": { none: MCP_ACCESS },
  "GET /v1/mcp/admin/approvals": { none: MCP_ACCESS },
  "DELETE /v1/mcp/admin/approvals/:id": { none: MCP_ACCESS },
  "GET /v1/mcp-connections/": { tool: "mcp_connection_list" },
  "GET /v1/mcp-connections/:id": { gap: "one MCP connection by id" },
  "GET /v1/mcp-connections/:id/references": {
    gap: "which agents use this MCP connection",
  },
  "POST /v1/mcp-connections/": { tool: "mcp_connection_create" },
  "PATCH /v1/mcp-connections/:id": { tool: "mcp_connection_update" },
  "DELETE /v1/mcp-connections/:id": { tool: "mcp_connection_delete" },
  "POST /v1/mcp-connections/:id/discover": { tool: "mcp_connection_discover" },
  "GET /v1/mcp/me/connections": { none: MCP_ACCESS },
  "DELETE /v1/mcp/me/connections/:clientId": { none: MCP_ACCESS },
  "GET /v1/mcp/me/info": { tool: "whoami" },
  "POST /v1/mcp/oauth/register": { none: OAUTH },
  "GET /v1/mcp/oauth/authorize": { none: OAUTH },
  "GET /v1/mcp/oauth/consent/:req": { none: OAUTH },
  "POST /v1/mcp/oauth/consent/:req": { none: OAUTH },
  "POST /v1/mcp/oauth/token": { none: OAUTH },
  "POST /v1/mcp/": { none: TRANSPORT },
  "GET /v1/mcp/": { none: TRANSPORT },
  "DELETE /v1/mcp/": { none: TRANSPORT },
  "GET /v1/n8n-export/tools/:id": { none: EXPORT },
  "POST /v1/vault/:id/oauth/google/authorize": { none: OAUTH },
  "GET /v1/vault/:id/oauth/google/status": { none: OAUTH },
  "POST /v1/vault/:id/oauth/google/disconnect": { none: OAUTH },
  "GET /v1/vault/:id/oauth/google/approval": { none: PERSON_ANSWERS },
  "POST /v1/vault/:id/oauth/google/approval/request": { none: PERSON_ANSWERS },
  "POST /v1/vault/:id/oauth/google/approval/answer": { none: PERSON_ANSWERS },
  "POST /v1/vault/:id/oauth/google/approval/changes": { none: PERSON_ANSWERS },
  "POST /v1/vault/:id/oauth/google/test": {
    gap: "the connection test of a Google credential",
  },
  "GET /v1/vault/:id/oauth/google/usage": {
    gap: "the per-day count of calls to Google's MCP servers for one credential",
  },
  "GET /v1/oauth/google/callback": { none: OAUTH },
  "POST /v1/vault/:id/oauth/mcp/authorize": { none: OAUTH },
  "GET /v1/vault/:id/oauth/mcp/status": { none: OAUTH },
  "POST /v1/vault/:id/oauth/mcp/disconnect": { none: OAUTH },
  "GET /v1/oauth/mcp/callback": { none: OAUTH },
  "GET /v1/tenant-settings/": { tool: "tenant_settings_get" },
  "PUT /v1/tenant-settings/embedding": { tool: "tenant_settings_update" },
  "PUT /v1/tenant-settings/langfuse": { tool: "tenant_settings_update" },
  "GET /v1/tenant-settings/spend-ceiling/usage": { gap: "spend-ceiling usage" },
  "PUT /v1/tenant-settings/spend-ceiling": { gap: "set the spend ceiling" },
  "PUT /v1/tenant-settings/price-overrides": { tool: "tenant_settings_update" },
  "GET /v1/tenant-settings/proactive-breaker": {
    tool: "proactive_breaker_get",
  },
  "PUT /v1/tenant-settings/proactive-breaker": {
    tool: "proactive_breaker_set",
  },
  "POST /v1/tenant-settings/proactive-breaker/resume": {
    tool: "proactive_breaker_resume",
  },
  "GET /v1/occurrences/config": { tool: "occurrences_get" },
  "PUT /v1/occurrences/config": { tool: "occurrences_set" },
  "GET /v1/occurrences/runs": { tool: "occurrence_runs_list" },
  "GET /v1/occurrences/cost": { tool: "occurrence_runs_list" },
  "GET /v1/occurrences/themes": { tool: "occurrence_themes_list" },
  "GET /v1/occurrences/themes/:id": { tool: "occurrence_themes_list" },
  "GET /v1/occurrences/monitors": { tool: "occurrence_monitors_list" },
  "POST /v1/occurrences/monitors": { tool: "occurrence_monitor_create" },
  "GET /v1/occurrences/monitors/:id": { tool: "occurrences_get" },
  "PATCH /v1/occurrences/monitors/:id": { tool: "occurrence_monitor_update" },
  "DELETE /v1/occurrences/monitors/:id": { tool: "occurrence_monitor_delete" },
  "POST /v1/occurrences/monitors/:id/duplicate": {
    tool: "occurrence_monitor_create",
  },
  "GET /v1/occurrences/monitors/:id/config": { tool: "occurrences_get" },
  "PUT /v1/occurrences/monitors/:id/config": { tool: "occurrences_set" },
  "GET /v1/occurrences/monitors/:id/runs": { tool: "occurrence_runs_list" },
  "GET /v1/occurrences/monitors/:id/cost": { tool: "occurrence_runs_list" },
  "GET /v1/occurrences/monitors/:id/themes": { tool: "occurrence_themes_list" },
  "GET /v1/occurrences/monitors/:id/flag-episodes": {
    tool: "occurrence_flag_episodes_list",
  },
  "GET /v1/occurrences/monitors/:id/themes/:themeId": {
    tool: "occurrence_themes_list",
  },
  "POST /v1/tenant-settings/langfuse/test": {
    gap: "probe the Langfuse credential",
  },
  "PUT /v1/tenant-settings/company": { gap: "set the company profile" },
  "PUT /v1/tenant-settings/approval-link": { tool: "tenant_settings_update" },
  "POST /v1/tenant-settings/company/logo": { none: BINARY },
  "DELETE /v1/tenant-settings/company/logo": { none: BINARY },
  "GET /v1/tenant-settings/company/logo": { none: BINARY },
  "GET /v1/tools/": { tool: "tool_list" },
  "GET /v1/tools/:id": { tool: "tool_get" },
  "GET /v1/tools/:id/references": { gap: "which agents use this HTTP tool" },
  "POST /v1/tools/": { tool: "tool_create" },
  "POST /v1/tools/test": { gap: "run an HTTP tool against a sample input" },
  "PATCH /v1/tools/:id": { tool: "tool_update" },
  "DELETE /v1/tools/:id": { tool: "tool_delete" },
  "GET /v1/meta": { none: META },
  "GET /v1/instance-health/": { tool: "instance_health_get" },
  "GET /v1/instance-health/channels": { tool: "instance_alert_channel_list" },
  "GET /v1/instance-health/database": { tool: "instance_database_get" },
  // Without the url and secret, filled in the console from the answer's fillAt link.
  "POST /v1/instance-health/channels": {
    tool: "instance_alert_channel_create",
  },
  "PATCH /v1/instance-health/channels/:id": {
    tool: "instance_alert_channel_update",
  },
  "DELETE /v1/instance-health/channels/:id": {
    tool: "instance_alert_channel_delete",
  },
  "POST /v1/instance-health/channels/:id/test": {
    tool: "instance_alert_channel_test",
  },
  "GET /v1/instance-health/thresholds": { tool: "instance_health_get" },
  "PUT /v1/instance-health/thresholds/:signal": {
    tool: "instance_threshold_set",
  },
  "DELETE /v1/instance-health/thresholds/:signal": {
    tool: "instance_threshold_set",
  },
  "GET /v1/tenants": { tool: "tenant_list" },
  "GET /v1/tenants/:id": { tool: "tenant_get" },
  "PATCH /v1/tenants/:id": { tool: "tenant_update" },
  "DELETE /v1/tenants/:id": { none: FLEET },
  "POST /v1/tenants": { tool: "tenant_create" },
  "GET /v1/conversations": { tool: "list_conversations" },
  "GET /v1/conversations/agents": { none: CONV_AGENTS },
  "GET /v1/conversations/chatwoot-link": { none: CHATWOOT_LINK },
  "GET /v1/conversations/:id": { tool: "conversation_get" },
  "GET /v1/conversations/:id/messages": { tool: "conversation_messages" },
  "GET /v1/conversations/:id/tool-results/:lineId": {
    gap: "one tool call's kept whole result, for the conversation page's toggle; conversation_get says whether it is kept and its length",
  },
  "GET /v1/conversations/:id/media": { none: BINARY },
  "POST /v1/conversations/:id/handoff": { tool: "conversation_handoff" },
  "POST /v1/conversations/:id/return": { tool: "conversation_return" },
  "GET /v1/conversations/:id/handover-options": {
    tool: "conversation_handover_options",
  },
  "POST /v1/conversations/:id/handover": { tool: "conversation_handover" },
  "POST /v1/conversations/:id/reengage": { tool: "conversation_reengage" },
  "POST /v1/conversations/:id/decisions-test": {
    tool: "conversation_decisions_test",
  },
  "POST /v1/conversations/:id/status": { tool: "conversation_status" },
  "GET /v1/metrics": { tool: "metrics_get" },
  "GET /v1/metrics/kpis": { tool: "metrics_get" },
  "GET /v1/metrics/timeseries": { tool: "metrics_timeseries" },
  "GET /v1/metrics/costs": { gap: "LLM cost breakdown" },
  "GET /v1/metrics/outcomes": { gap: "the funnel as a daily trend" },
  "GET /v1/metrics/breakdown": {
    gap: "usage by agent, inbox, model or call type",
  },
  "GET /v1/metrics/handoffs": { gap: "handoff causes over time" },
  "GET /v1/metrics/labels": { gap: "outcome by conversation label" },
  "GET /v1/metrics/health": { gap: "model latency and logged problems" },
  "GET /v1/metrics/follow-ups": { gap: "follow-up activity" },
  "GET /v1/metrics/knowledge": { gap: "knowledge suggestion activity" },
  "GET /v1/metrics/filter-options": {
    gap: "the dashboard filter's agent and inbox options",
  },
  "GET /v1/vault/": { tool: "vault_list" },
  "POST /v1/vault/": { tool: "credential_create" },
  "PUT /v1/vault/:id": { none: SECRET },
  "GET /v1/vault/:id/references": { tool: "vault_references" },
  "POST /v1/vault/test": { gap: "probe a credential before saving it" },
  "POST /v1/vault/:id/test": { gap: "probe a saved credential" },
  "DELETE /v1/vault/:id": { gap: "delete a credential" },
  "GET /v1/webhooks/events": { tool: "webhook_events_list" },
  "GET /v1/webhooks/subscriptions": { tool: "webhook_list" },
  "POST /v1/webhooks/subscriptions": { tool: "webhook_create" },
  "PATCH /v1/webhooks/subscriptions/:id": { tool: "webhook_update" },
  "DELETE /v1/webhooks/subscriptions/:id": { tool: "webhook_delete" },
  "POST /v1/webhooks/subscriptions/:id/test": { tool: "webhook_test" },
  "POST /v1/webhooks/subscriptions/:id/resume": { tool: "webhook_resume" },
  "GET /v1/webhooks/deliveries": { tool: "webhook_delivery_list" },
  "GET /v1/webhooks/deliveries/:id": { tool: "webhook_delivery_get" },
  "POST /v1/webhooks/deliveries/:id/requeue": {
    tool: "webhook_delivery_requeue",
  },
};
