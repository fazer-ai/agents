import { openapi } from "@elysiajs/openapi";
import Elysia from "elysia";
import { FormatRegistry } from "elysia/type-system";
import { fullFormats } from "elysia/type-system/format";
import { adminController } from "@/api/features/admin/admin.controller";
import { authController } from "@/api/features/auth/auth.controller";
import { brandingController } from "@/api/features/branding/branding.controller";
import { healthController } from "@/api/features/health/health.controller";
import { i18nController } from "@/api/features/i18n/i18n.controller";
import { passkeysController } from "@/api/features/passkeys/passkeys.controller";
import { realtimeController } from "@/api/features/realtime/realtime.controller";
import { updatesController } from "@/api/features/updates/updates.controller";
import {
  normalizeOpenApiDocument,
  type OpenApiDoc,
} from "@/api/lib/openapi-document";
import { agentsController } from "@/api/v1/agents.controller";
import { alertChannelsController } from "@/api/v1/alert-channels.controller";
import { apiKeysController } from "@/api/v1/api-keys.controller";
import { auditController } from "@/api/v1/audit.controller";
import { businessHoursController } from "@/api/v1/business-hours.controller";
import { chatwootController } from "@/api/v1/chatwoot.controller";
import { chatwootAdminController } from "@/api/v1/chatwoot-admin.controller";
import { codeToolsController } from "@/api/v1/code-tools.controller";
import { dashboardController } from "@/api/v1/dashboard.controller";
import { documentApprovalsController } from "@/api/v1/document-approvals.controller";
import { documentTemplatesController } from "@/api/v1/document-templates.controller";
import { documentsController } from "@/api/v1/documents.controller";
import { experimentsController } from "@/api/v1/experiments.controller";
import { instanceHealthController } from "@/api/v1/instance-health.controller";
import { integrationsController } from "@/api/v1/integrations.controller";
import { integrationsAdminController } from "@/api/v1/integrations-admin.controller";
import { knowledgeController } from "@/api/v1/knowledge.controller";
import { logsController } from "@/api/v1/logs.controller";
import { mcpController } from "@/api/v1/mcp.controller";
import { mcpAdminController } from "@/api/v1/mcp-admin.controller";
import { mcpConnectionsController } from "@/api/v1/mcp-connections.controller";
import { mcpMeController } from "@/api/v1/mcp-me.controller";
import { mcpOAuthController } from "@/api/v1/mcp-oauth.controller";
import { n8nExportController } from "@/api/v1/n8n-export.controller";
import {
  oauthGoogleCallbackController,
  oauthGoogleVaultController,
} from "@/api/v1/oauth-google.controller";
import {
  oauthMcpCallbackController,
  oauthMcpVaultController,
} from "@/api/v1/oauth-mcp.controller";
import { occurrencesController } from "@/api/v1/occurrences.controller";
import { tenantSettingsController } from "@/api/v1/tenant-settings.controller";
import { toolsController } from "@/api/v1/tools.controller";
import { v1Controller } from "@/api/v1/v1.controller";
import { vaultController } from "@/api/v1/vault.controller";
import {
  voiceController,
  voicePlaygroundController,
} from "@/api/v1/voice.controller";
import { webhooksController } from "@/api/v1/webhooks.controller";
import config from "@/config";

// NOTE: @elysiajs/openapi replaces the "email" format on the TypeBox registry the whole app shares
// when it is imported, with a stricter check that refuses valid addresses such as `a%b@x.com` and
// accepts `a@x-.com`. Every `format: "email"` body (login, invites, tenant creation) is checked by
// Elysia's own pattern instead, so a docs plugin never decides who can log in.
FormatRegistry.Set("email", (value) => fullFormats.email.test(value));

// DEV docs (Scalar): x-tenant-id, the SUPER_ADMIN tenant selector, lives in no route schema, so it is
// injected into every authenticated operation of the dev spec, prefilled with "1", to show in
// "Try it". The default is not a grant: auth still decides whether the header is honored.
// `required: true` is DISPLAY-ONLY (Scalar sends required params by default and skips optional
// ones); it never reaches a route's runtime validation schema.
const TENANT_HEADER_PARAM = {
  name: "x-tenant-id",
  in: "header",
  required: true,
  description:
    "SUPER_ADMIN tenant selector (tenant id as a string). Picks the target tenant for this request; ignored for non-super-admin principals, who are pinned to their own tenant. Not truly required — prefilled and marked required here only so Scalar sends it by default.",
  schema: { type: "string", default: "1" },
  example: "1",
} as const;

const OPENAPI_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

type SpecOperation = {
  security?: unknown[];
  parameters?: Array<{ name?: string; in?: string }>;
};

// Add TENANT_HEADER_PARAM to every authenticated operation of a generated OpenAPI document. Public
// operations opt out of auth with `security: []` (the global default is the bearer/cookie pair), so
// they are skipped. Idempotent: the openapi plugin caches the document by reference, so later
// requests re-run this over an already-injected object; the name+in check makes those a no-op.
function injectTenantHeaderParam(spec: unknown): void {
  const paths = (
    spec as { paths?: Record<string, Record<string, SpecOperation>> } | null
  )?.paths;
  if (!paths) return;
  for (const item of Object.values(paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!OPENAPI_METHODS.has(method) || !op || typeof op !== "object") {
        continue;
      }
      if (Array.isArray(op.security) && op.security.length === 0) continue;
      op.parameters ??= [];
      const already = op.parameters.some(
        (p) => p?.name === "x-tenant-id" && p?.in === "header",
      );
      if (!already) op.parameters.push({ ...TENANT_HEADER_PARAM });
    }
  }
}

const api = new Elysia()
  // Off, the client channel answers like a missing route, ahead of auth and the body (see the gate).
  // DEV-only: post-process the OpenAPI document served at /docs/json to prefill x-tenant-id (see
  // injectTenantHeaderParam) and publish it normalized, as openapi.json commits it. Registered before the openapi plugin so this global hook also wraps the
  // plugin's own spec route; a no-op outside dev or off the spec path.
  .onAfterHandle({ as: "global" }, ({ path, response }) => {
    if (config.env === "production" || !path.endsWith("/docs/json")) return;
    injectTenantHeaderParam(response);
    // the published document, the same one openapi.json commits (src/api/lib/openapi-document.ts)
    return normalizeOpenApiDocument(response as OpenApiDoc);
  })
  // API docs (Scalar), DEV ONLY (enabled:false in prod skips the routes + spec entirely). Mounted
  // on the API instance so the OpenAPI spec is generated ONLY from the API route schemas (enums,
  // descriptions, tags), never the SPA/static/catch-all routes. Served at /api/docs (+ /api/docs/json).
  .use(
    openapi({
      enabled: config.env !== "production",
      path: "/docs",
      // Scalar "Send" prefills the bearer scheme (the primary programmatic auth) instead of the
      // session cookie, which the browser already holds and which can't be pasted anyway.
      scalar: {
        authentication: { preferredSecurityScheme: "bearerToken" },
      },
      documentation: {
        info: {
          title: `${config.packageInfo.name} API`,
          version: config.packageInfo.version,
          description:
            "REST surface for the fazer.ai agents operator console. Dev-only documentation, auto-generated from the route schemas.",
        },
        // The whole API instance is mounted under /api (app.ts `.group("/api", …)`), so every path
        // in this spec is relative to /api. Without this `servers` entry Scalar would send "Try it"
        // requests to the origin root (e.g. /v1/agents), which falls through to the SPA catch-all and
        // returns index.html (text/html) instead of the API. publicUrl is the canonical app URL.
        servers: [
          { url: `${config.publicUrl}/api`, description: "This server" },
        ],
        // Auth schemes. Most endpoints accept EITHER the session cookie (browser console) OR a bearer
        // token (API/MCP). The global `security` lists both as alternatives; public endpoints
        // (`/auth/*`, `/health`, `/i18n/locales`, the inbound receptors) override with `security: []`.
        components: {
          securitySchemes: {
            sessionCookie: {
              type: "apiKey",
              in: "cookie",
              name: "fazerai_auth_token",
              description:
                "Session JWT set by /api/auth/login (HttpOnly cookie).",
            },
            bearerToken: {
              type: "http",
              scheme: "bearer",
              bearerFormat: "JWT",
              description:
                "Bearer token for the API / MCP transport: an MCP OAuth access token, or an API key (`fazerai_…`) created at /api-keys — per-tenant, or fleet-scoped (SUPER_ADMIN; selects a tenant per request with `X-Tenant-Id`).",
            },
          },
        },
        security: [{ bearerToken: [] }, { sessionCookie: [] }],
        // Every controller assigns a matching instance-level `tags` (or per-route
        // `detail.tags` for the mixed v1 controller). Keep this list in sync: a tag declared
        // here with no operations shows as an empty group; an operation with no tag shows loose.
        tags: [
          {
            name: "Auth",
            description: "Authentication, account linking & first-run setup.",
          },
          { name: "Tenants", description: "Tenant provisioning & metadata." },
          {
            name: "Conversations",
            description: "Live conversations: read, reply, handoff, status.",
          },
          {
            name: "Dashboard",
            description: "KPIs, time series & cost metrics.",
          },
          { name: "Agents", description: "Agent config, tools, playground." },
          {
            name: "Resources",
            description:
              "Tools, knowledge bases, document templates, schedules, vault credentials, experiments.",
          },
          {
            name: "Channels",
            description: "Chatwoot instances, inboxes & the webhook receiver.",
          },
          {
            name: "Integrations",
            description: "Integration catalog, inbound receptor & n8n export.",
          },
          {
            name: "MCP",
            description: "MCP server, client connections & OAuth 2.1.",
          },
          {
            name: "Webhooks",
            description: "Outbound webhook subscriptions & event catalog.",
          },
          {
            name: "API keys",
            description:
              "Per-tenant Bearer API keys for the REST v1 API & MCP transport.",
          },
          { name: "Audit", description: "Audit log." },
          {
            name: "Instance health",
            description:
              "The instance's own load (pools, queues, ingress lag, event loop) and its alert channels. SUPER_ADMIN only.",
          },
          {
            name: "Logs",
            description: "Execution-flow logs & external alert channels.",
          },
          { name: "Admin", description: "User & tenant administration." },
          {
            name: "Settings",
            description: "Tenant settings, branding & Google OAuth.",
          },
          { name: "System", description: "Health, i18n & realtime." },
        ],
      },
    }),
  )
  .use(authController)
  .use(passkeysController)
  .use(healthController)
  .use(i18nController)
  .use(updatesController)
  .use(adminController)
  .use(realtimeController)
  .use(brandingController)
  .use(v1Controller)
  .use(agentsController)
  .use(toolsController)
  .use(codeToolsController)
  .use(mcpConnectionsController)
  .use(businessHoursController)
  .use(occurrencesController)
  .use(experimentsController)
  .use(vaultController)
  .use(oauthGoogleVaultController)
  .use(oauthGoogleCallbackController)
  .use(oauthMcpVaultController)
  .use(oauthMcpCallbackController)
  .use(tenantSettingsController)
  .use(webhooksController)
  .use(apiKeysController)
  .use(auditController)
  .use(dashboardController)
  .use(logsController)
  .use(alertChannelsController)
  .use(instanceHealthController)
  .use(integrationsController)
  .use(integrationsAdminController)
  .use(knowledgeController)
  .use(n8nExportController)
  .use(documentTemplatesController)
  .use(documentsController)
  .use(documentApprovalsController)
  .use(mcpOAuthController)
  .use(mcpController)
  .use(mcpMeController)
  .use(mcpAdminController)
  .use(chatwootController)
  .use(voiceController)
  .use(voicePlaygroundController)
  .use(chatwootAdminController);

export default api;
