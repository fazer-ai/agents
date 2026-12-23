import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import { MCP_HEADERS_FIELD_DESCRIPTION } from "@/modules/mcp-connections/headers";
import {
  createMcpConnection,
  deleteMcpConnection,
  discoverMcpTools,
  getMcpConnection,
  listMcpConnections,
  type McpConnectionCreate,
  type McpConnectionUpdate,
  mcpReferences,
  updateMcpConnection,
} from "@/modules/mcp-connections/service";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.mcpCommandInvalid', 'The stdio command contains unsupported characters.')
// translate('errors.mcpCommandRequired', 'The stdio transport requires a command.')
// translate('errors.mcpConnectionNotFound', 'MCP connection not found.')
// translate('errors.mcpDiscoveryAuth', 'The MCP server refused the credential (HTTP {{status}}). Check the credential on this connection.')
// translate('errors.mcpDiscoveryFailed', 'The MCP server could not be listed. Its answer is in the server log.')
// translate('errors.mcpDiscoveryHttp', 'The MCP server answered with an error (HTTP {{status}}).')
// translate('errors.mcpDiscoveryTimeout', 'The MCP server did not answer within {{seconds}} seconds.')
// translate('errors.mcpDiscoveryUnreachable', 'Could not reach the MCP server. Check the URL and that the server is running.')
// translate('errors.mcpHeadersInvalid', 'Invalid headers: {{reason}}.')
// translate('errors.mcpHeadersStdio', 'headers apply to network transports only; a stdio server is a local process')
// translate('errors.mcpHeadersTooMany', 'at most {{max}} headers')
// translate('errors.mcpHeaderBadName', '"{{name}}" is not a valid header name')
// translate('errors.mcpHeaderNotText', 'header "{{name}}" must be text')
// translate('errors.mcpHeaderDuplicate', 'header "{{name}}" is declared twice')
// translate('errors.mcpHeaderTransport', 'header "{{name}}" is set by the MCP transport')
// translate('errors.mcpHeaderCredential', 'header "{{name}}" carries the connection\'s credential')
// translate('errors.mcpHeaderTooLong', 'header "{{name}}" is longer than {{max}} characters')
// translate('errors.mcpHeaderUnsafeCharacter', 'header "{{name}}" has a character a header cannot carry (printable ASCII only; a conversation value is encoded for you)')
// translate('errors.mcpHeaderUnknownVariable', 'header "{{name}}" uses {{token}}, which is not a conversation variable ({{variables}})')
// translate('errors.mcpLauncherInvalid', 'The stdio command must start with a supported launcher ({{launchers}}).')
// translate('errors.mcpNameTaken', 'That MCP connection name is already in use.')
// translate('errors.mcpStdioDisabled', 'The stdio transport is disabled on this server.')
// translate('errors.mcpUrlRequired', 'The http/sse transport requires a URL.')

// Consumed MCP server connections (per-tenant). TENANT_ADMIN. Mounted at /v1/mcp-connections, NOT
// /v1/mcp (that prefix is the MCP transport this app EXPOSES). `discover` connects to the server to
// list its tool names for the per-agent allowlist UI.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

const idParams = t.Object({
  id: t.String({
    description: "MCP connection id (BigInt serialized as a decimal string).",
  }),
});

const writeBody = t.Object({
  name: t.Optional(
    t.String({ description: "Display name for the MCP server connection." }),
  ),
  transport: t.Optional(
    t.Union(
      [t.Literal("streamableHttp"), t.Literal("sse"), t.Literal("stdio")],
      {
        description:
          "Transport used to reach the MCP server: streamableHttp, sse or stdio.",
      },
    ),
  ),
  url: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Server URL for the streamableHttp and sse transports; null for stdio.",
    }),
  ),
  command: t.Optional(
    t.Union([t.String(), t.Null()], {
      description: "Launch command for the stdio transport; null otherwise.",
    }),
  ),
  credentialRef: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Vault reference (`vault:<id>`, from GET /v1/vault) for the credential used to authenticate to the server; never an entry name, null if none.",
    }),
  ),
  headers: t.Optional(
    // NOTE: t.Record drops a `__proto__` key before the service could refuse it, so the map is
    // passed through unparsed and validated by the service.
    t.Unknown({
      patternProperties: { "^(.*)$": { type: "string" } },
      description: MCP_HEADERS_FIELD_DESCRIPTION,
    }),
  ),
  enabled: t.Optional(
    t.Boolean({ description: "Whether the connection is active." }),
  ),
});

// The CREATE route's own body. Borrowing the PATCH `writeBody` (every field optional) would let a
// POST missing a required field reach the service's zod, whose `ZodError` src/app.ts answers as a
// 500. Composed from `writeBody` so a field added there cannot be missing here, and
// tests/api/v1/write-body-required.test.ts checks the required set against the service's schema.
const CREATE_REQUIRED = ["name", "transport"] as const;
const createBody = t.Composite([
  t.Omit(writeBody, CREATE_REQUIRED),
  t.Required(t.Pick(writeBody, CREATE_REQUIRED)),
]);

export const mcpConnectionsController = new Elysia({
  prefix: "/v1/mcp-connections",
  tags: ["MCP"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      connections: await listMcpConnections(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List MCP connections",
        "Returns the tenant's consumed MCP server connections.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      connection: await getMcpConnection(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get MCP connection",
        "Returns a single consumed MCP server connection by id.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404),
    },
  )
  .get(
    "/:id/references",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      references: await mcpReferences(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List MCP connection references",
        "Returns which agents have granted this MCP connection, so the UI can warn before deletion.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      connection: await createMcpConnection(
        ctxOrThrow(tenantContext),
        body as McpConnectionCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create MCP connection",
        "Registers a new consumed MCP server connection for the tenant.",
      ),
      body: createBody,
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      connection: await updateMcpConnection(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as McpConnectionUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update MCP connection",
        "Updates a consumed MCP server connection of the tenant.",
      ),
      params: idParams,
      body: writeBody,
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params }) => {
      await deleteMcpConnection(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete MCP connection",
        "Removes a consumed MCP server connection from the tenant.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/:id/discover",
    async ({ tenantContext, params }) => {
      const discovered = await discoverMcpTools(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return {
        instance: instanceIdentity,
        tools: discovered.tools,
        instructions: discovered.instructions,
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Discover MCP tools",
        "Connects to the MCP server behind the connection and lists the tools and instructions it exposes.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404, 502),
    },
  );
