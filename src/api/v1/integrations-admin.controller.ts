import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import config from "@/config";
import { CONTENT_RETENTION_DAYS_RANGE } from "@/lib/content-retention";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  planCalendarSwitch,
  switchCalendarIntegration,
} from "@/modules/integrations/calendar-switch";
import { listCredentialCalendars } from "@/modules/integrations/google-calendar.service";
import { listCredentialCalendarsOverMcp } from "@/modules/integrations/google-calendar-mcp.service";
import {
  LEGACY_CALENDAR_TYPE,
  MCP_CALENDAR_TYPE,
} from "@/modules/integrations/google-calendar-paths";
import { listCredentialDriveFolders } from "@/modules/integrations/google-drive.service";
import {
  listCredentialSpreadsheets,
  listSpreadsheetTabs,
} from "@/modules/integrations/google-sheets.service";
import { integrationInboundUrl } from "@/modules/integrations/inbound-url";
import {
  createIntegrationInstance,
  deleteIntegrationInstance,
  getIntegrationInstance,
  listCatalog,
  listIntegrationInstances,
  rotateIntegrationRouteToken,
  updateIntegrationInstance,
} from "@/modules/integrations/service";
import { getToolpackToolViews } from "@/modules/integrations/toolpacks";
import {
  TEST_BODY_MAX_CHARS,
  TEST_RECEPTION_PER_MINUTE,
  testReception,
} from "@/modules/webhooks/inbound/test-reception";

const switchTarget = t.Union(
  [t.Literal(LEGACY_CALENDAR_TYPE), t.Literal(MCP_CALENDAR_TYPE)],
  {
    description:
      "The type to end on. An integration that is already of it is refused with 409, so a repeated request never switches back.",
  },
);

// The inbound URL to show next to a route token, from PUBLIC_URL (see inbound-url.ts).
function inboundUrlOf(routeToken: string | null): string | null {
  return routeToken
    ? integrationInboundUrl(config.publicUrl, routeToken)
    : null;
}

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// One key per fact, never one generic key per HTTP class: a registered key wins over
// `AppError.message` in `refusalBody`, so a generic one hides the specific sentence (the Drive 403's
// is the only one that names the OAuth scope to reconnect with).
// translate('errors.googleApiDisabled', 'The {{api}} API is turned off in the Google Cloud project of this credential\'s OAuth client. Enable it in that project and try again: {{url}}')
// translate('errors.googleCredentialNotConnected', 'This credential is not a connected Google account.')
// translate('errors.googleCredentialNotFound', 'The credential this integration needs was not found.')
// translate('errors.googleDriveScopeDenied', "Google Drive denied the request. Reconnect the credential granting the 'Drive (read-only)' or 'Drive (full access)' scope; 'Drive (app files)' cannot list existing folders.")
// translate('errors.googleSheetsListScopeDenied', "Google Drive denied the spreadsheet list. Reconnect the credential with the 'Drive (read-only)' scope, or paste the spreadsheet's URL instead.")
// translate('errors.googleSheetsScopeDenied', "Google Sheets denied the request. Reconnect the credential granting the 'Google Sheets' scope, with an account that can open this spreadsheet.")
// translate('errors.googleSpreadsheetIdInvalid', 'That is not a spreadsheet id. Paste the spreadsheet URL or the id between /d/ and /edit.')
// translate('errors.googleSpreadsheetNotFound', 'Spreadsheet not found, or the connected Google account cannot open it.')
// translate('errors.integrationHeaderNameUnusable', 'The "{{field}}" value is not a usable header name: use only letters, digits and !#$%&\'*+-.^_`|~ (no spaces or line breaks).')
// translate('errors.integrationHttpError', '{{provider}} returned HTTP {{status}}.')
// translate('errors.integrationInboundAuthRequired', 'This integration makes the agent message customers, so its webhook needs authentication: choose a static header or an HMAC signature.')
// translate('errors.integrationInstanceNotFound', 'Integration instance not found.')
// translate('errors.integrationInstructionsUnusable', 'The operator guidance ("{{field}}") must be text of at most 2000 characters, with no character that cannot be stored.')
// translate('errors.integrationFetchBackUnusable', 'The notification lookup cannot be used ("{{field}}"): {{problem}}.')
// translate('errors.integrationTestReceptionDisabled', 'The integration is disabled, so a real delivery would be refused: enable it, or test with the dry run.')
// translate('errors.integrationTestReceptionRateLimited', 'At most {{limit}} test receptions a minute. Wait a moment and try again.')
// translate('errors.integrationSignatureUnusable', 'The signature setting "{{field}}" cannot be used: {{problem}}.')
// translate('errors.integrationConfigOutOfRange', '"{{field}}" must be between {{min}} and {{max}}.')
// translate('errors.integrationSheetsConfigInvalid', '"{{field}}" must be the spreadsheet id or the numeric tab id, not a URL or a tab name. Pick the spreadsheet and the tab again in the integration settings.')
// translate('errors.integrationSheetsConfigMissing', '"{{field}}" is missing. Choose the spreadsheet and the tab in the integration settings.')
// translate('errors.integrationNoInboundWebhook', 'The {{integration}} integration has no inbound webhook.')
// translate('errors.agentHasLegacyCalendar', 'An agent uses one Google Calendar integration at a time. This one already uses "{{legacy}}" (legacy), so it cannot use "{{current}}" as well. Remove one of them from the agent, or open the legacy one and switch it to the new integration.')
// translate('errors.agentHasCurrentCalendar', 'An agent uses one Google Calendar integration at a time. This one already uses "{{current}}", so it cannot use "{{legacy}}" (legacy) as well. Remove one of them from the agent, or open the legacy one and switch it to the new integration.')
// translate('errors.agentTwoCalendarIntegrations', 'An agent uses one Google Calendar integration at a time. This one would have "{{legacy}}" (legacy) and "{{current}}". Remove one of them from the agent, or open the legacy one and switch it to the new integration.')
// translate('errors.integrationSwitchNotCalendar', 'Only a Google Calendar integration can be switched.')
// translate('errors.integrationSwitchNameTaken', 'There is already an integration named "{{name}}" of the other type. Rename one of them and try again.')
// translate('errors.integrationSwitchAgentConflict', 'These agents also use an integration of the other type: {{agents}}. Remove it from them and try again.')
// translate('errors.integrationSwitchNoCredential', 'Choose a connected Google account for "{{name}}" before switching.')
// translate('errors.integrationSwitchApproval', 'Google may still hold what the agent books, because the write permission was not given for: {{names}}. Give it on the Google credential, or confirm to switch anyway.')
// translate('errors.integrationSwitchAlready', '"{{name}}" was already switched. Close it and open it again to see how it is now.')
// translate('errors.integrationSwitchChanged', 'The integrations changed while you were reviewing the switch. Review it again.')
// translate('errors.googleSwitchReconnect', '"{{name}}" cannot switch yet: connect the Google account again on its credential.')
// translate('errors.googleSwitchAgentFlag', '"{{name}}" cannot switch yet: mark the OAuth client "Use this client for an AI-powered agent" in Google Cloud and wait a few minutes.')
// translate('errors.googleSwitchEnableService', '"{{name}}" cannot switch yet: enable the Google Calendar MCP API in the Google Cloud project of its OAuth client.')
// translate('errors.googleSwitchAdminPolicy', '"{{name}}" cannot switch yet: an administrator of the Google Workspace has to allow AI agents.')
// translate('errors.googleSwitchGrantCalendar', '"{{name}}" cannot switch yet: connect the Google account again and grant the Google Calendar permission.')
// translate('errors.googleSwitchRetry', 'Google did not answer the connection test of "{{name}}". Try again in a moment.')
// translate('errors.invalidCredentialRef', 'The credential reference is not valid.')

// Integration-instance management (per-tenant). TENANT_ADMIN. Separate from the PUBLIC inbound
// receptor controller (same /v1/integrations prefix, no path overlap: /catalog + /instances* here
// vs /inbound/:routeToken there) so the high-volume webhook path stays free of the session lookup.
// The opaque routeToken comes back on create and on the single-instance read (the editor shows the
// webhook URL); POST /instances/:id/route-token mints a new one and invalidates the old.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// translate('errors.contentRetentionDaysRange', 'The content retention must be a whole number of days from {{min}} to {{max}}.')
const contentRetentionDays = t.Optional(
  t.Union(
    [
      t.Integer({
        minimum: CONTENT_RETENTION_DAYS_RANGE.min,
        maximum: CONTENT_RETENTION_DAYS_RANGE.max,
      }),
      t.Null(),
    ],
    {
      description: `For how many days the content of what this integration received is kept (${CONTENT_RETENTION_DAYS_RANGE.min} to ${CONTENT_RETENTION_DAYS_RANGE.max}). Past it the payload and what a proactive message left behind are cleared, which cannot be undone; the event itself stays, so a replay still answers \`duplicate\`. Null, the default, keeps it for good.`,
    },
  ),
);

const authStrategy = t.Union(
  [t.Literal("NONE"), t.Literal("STATIC_HEADER"), t.Literal("HMAC_SHA256")],
  {
    description:
      "Inbound webhook auth: NONE, STATIC_HEADER (shared token header), or HMAC_SHA256 (signed body).",
  },
);

export const integrationsAdminController = new Elysia({
  prefix: "/v1/integrations",
  tags: ["Integrations"],
})
  .use(tenancyPlugin)
  .get(
    "/catalog",
    ({ tenantContext }) => {
      ctxOrThrow(tenantContext);
      // Enrich each entry with its toolpack's tools (name + arg specs) so the per-toolpack
      // modal can list what the integration exposes, with args, without a second request.
      const catalog = listCatalog().map((e) => ({
        ...e,
        tools: getToolpackToolViews(e.catalogType),
      }));
      return { instance: instanceIdentity, catalog };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List integration catalog",
        "Returns the available integration catalog entries the tenant can instantiate.",
      ),
      response: errors(401, 403),
    },
  )
  .get(
    "/google/calendars",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const calendars =
        query.catalogType === MCP_CALENDAR_TYPE
          ? await listCredentialCalendarsOverMcp(ctx, query.credentialRef)
          : await listCredentialCalendars(ctx, query.credentialRef);
      return { instance: instanceIdentity, calendars };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List Google calendars for a credential",
        "Lists the calendars a connected google_oauth credential can access, so the operator can pick which agendas the Calendar integration may operate on. Read-only against Google.",
      ),
      query: t.Object({
        credentialRef: t.String({
          description:
            "Vault reference (vault:<id>) of a connected google_oauth credential.",
        }),
        catalogType: t.Optional(
          t.Union(
            [t.Literal(LEGACY_CALENDAR_TYPE), t.Literal(MCP_CALENDAR_TYPE)],
            {
              description:
                "The integration the list is for: GOOGLE_CALENDAR (the default) reads it from the Calendar API, GOOGLE_CALENDAR_MCP from Google's Calendar MCP server.",
            },
          ),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/google/drive-folders",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const folders = await listCredentialDriveFolders(
        ctx,
        query.credentialRef,
      );
      return { instance: instanceIdentity, folders };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List Google Drive folders for a credential",
        "Lists the folders a connected google_oauth credential can access, so the operator can pick which folder the Drive integration scopes file search to. Read-only against Google.",
      ),
      query: t.Object({
        credentialRef: t.String({
          description:
            "Vault reference (vault:<id>) of a connected google_oauth credential.",
        }),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/google/spreadsheets",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const spreadsheets = await listCredentialSpreadsheets(
        ctx,
        query.credentialRef,
        query.search,
      );
      return { instance: instanceIdentity, spreadsheets };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List Google spreadsheets for a credential",
        "Lists the spreadsheets a connected google_oauth credential can see through Drive (needs a Drive read scope), most recently modified first, up to 200, optionally only those whose name matches `search`, so the operator can pick the one the Sheets integration works on. Read-only against Google.",
      ),
      query: t.Object({
        credentialRef: t.String({
          description:
            "Vault reference (vault:<id>) of a connected google_oauth credential.",
        }),
        search: t.Optional(
          t.String({
            maxLength: 200,
            description:
              "Text to look for in the spreadsheet names. Google matches it from the start of each word.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/google/spreadsheet-tabs",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const { title, tabs } = await listSpreadsheetTabs(
        ctx,
        query.credentialRef,
        query.spreadsheetId,
      );
      return { instance: instanceIdentity, title, tabs };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List a spreadsheet's tabs for a credential",
        "Lists the tabs of one spreadsheet, each with its numeric sheetId and the column names in its header row, so the operator can pick the tab the Sheets integration works on. Read-only against Google.",
      ),
      query: t.Object({
        credentialRef: t.String({
          description:
            "Vault reference (vault:<id>) of a connected google_oauth credential.",
        }),
        spreadsheetId: t.String({
          description:
            "The spreadsheet id (the part of its URL between /d/ and /edit).",
        }),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/instances",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      instances: await listIntegrationInstances(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List integration instances",
        "Returns the tenant's configured integration instances. The routeToken is omitted here; read a single instance to get it.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .get(
    "/instances/:id",
    async ({ tenantContext, params, set }) => {
      // NOTE: no-store: this is the ONE read that returns the decrypted routeToken, and nothing
      // global sets the header. Keeps the webhook URL out of the browser's disk cache.
      set.headers["cache-control"] = "no-store";
      const integration = await getIntegrationInstance(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return {
        instance: instanceIdentity,
        integration: {
          ...integration,
          inboundUrl: inboundUrlOf(integration.routeToken),
        },
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get integration instance",
        "Fetches a single integration instance by id, including its inbound routeToken and inboundUrl, the full webhook URL built from PUBLIC_URL (both null when the entry has no inbound surface, or when the instance predates token storage — rotate to mint a readable one).",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/instances",
    async ({ tenantContext, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const b = body as {
        catalogType: string;
        name: string;
        config?: Record<string, unknown>;
        credentialRef?: string | null;
        inboundAuthStrategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
        inboundSecretRef?: string | null;
        enabled?: boolean;
        contentRetentionDays?: number | null;
      };
      const created = await createIntegrationInstance(ctx, b);
      return {
        instance: instanceIdentity,
        id: String(created.id),
        // NOTE: pasted into the upstream provider; also readable later via GET /instances/:id.
        routeToken: created.routeToken,
        inboundUrl: inboundUrlOf(created.routeToken),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create integration instance",
        "Creates an integration instance and returns its id plus the opaque routeToken and inboundUrl, the full inbound webhook URL built from PUBLIC_URL. The token stays readable afterwards via GET /instances/:id.",
      ),
      body: t.Object({
        catalogType: t.String({
          description: "Catalog entry type to instantiate, from GET /catalog.",
        }),
        name: t.String({
          minLength: 1,
          maxLength: 200,
          description: "Display label for the instance (1 to 200 characters).",
        }),
        config: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description: "Provider-specific configuration map.",
          }),
        ),
        credentialRef: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Vault reference (`vault:<id>`, from GET /v1/vault) for the outbound credential. Never the secret itself, and never an entry name; null for none.",
          }),
        ),
        inboundAuthStrategy: t.Optional(authStrategy),
        inboundSecretRef: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Vault reference (`vault:<id>`, from GET /v1/vault) for the inbound auth secret. Never the secret itself, and never an entry name; null for none.",
          }),
        ),
        enabled: t.Optional(
          t.Boolean({
            description: "Whether the integration instance is active.",
          }),
        ),
        contentRetentionDays,
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .patch(
    "/instances/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      integration: await updateIntegrationInstance(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as {
          name?: string;
          enabled?: boolean;
          config?: Record<string, unknown>;
          credentialRef?: string | null;
          inboundAuthStrategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
          inboundSecretRef?: string | null;
          contentRetentionDays?: number | null;
        },
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update integration instance",
        "Updates fields of an integration instance by id. The routeToken is not returned here; read the instance or rotate it.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      body: t.Object({
        name: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 200,
            description: "New display label (1 to 200 characters).",
          }),
        ),
        enabled: t.Optional(
          t.Boolean({
            description: "Whether the integration instance is active.",
          }),
        ),
        contentRetentionDays,
        config: t.Optional(
          t.Record(t.String(), t.Unknown(), {
            description: "New provider-specific configuration map.",
          }),
        ),
        credentialRef: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "New vault reference (`vault:<id>`) for the outbound credential, or null to clear it.",
          }),
        ),
        inboundAuthStrategy: t.Optional(authStrategy),
        inboundSecretRef: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "New vault reference (`vault:<id>`) for the inbound auth secret, or null to clear it.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/instances/:id/switch",
    async ({ tenantContext, params, query, request, server }) => {
      // The connection test and the read of every calendar can outlast the server's idle timeout.
      server?.timeout(request, 0);
      return {
        instance: instanceIdentity,
        plan: await planCalendarSwitch(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          query.to,
        ),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Preview a Google Calendar integration switch",
        "What switching this Google Calendar integration to the other one (GOOGLE_CALENDAR to GOOGLE_CALENDAR_MCP, or back) would do, or the refusal it would answer with, changing nothing. Integrations of the same type that share an agent go together. Towards GOOGLE_CALENDAR_MCP it runs the Google connection test.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      query: t.Object({ to: switchTarget }),
      response: errors(400, 401, 403, 404, 409, 422),
    },
  )
  .post(
    "/instances/:id/switch",
    async ({ tenantContext, params, body, request, server }) => {
      server?.timeout(request, 0);
      return {
        instance: instanceIdentity,
        plan: await switchCalendarIntegration(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          { to: body.to, confirmed: body.confirmed === true },
        ),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Switch a Google Calendar integration",
        "Turns this Google Calendar integration into the other one, and every integration of the same type that shares an agent with it. Ids, configuration and the tools granted to agents stay. Towards GOOGLE_CALENDAR_MCP the Google connection test has to pass, and a missing write permission has to be confirmed.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      body: t.Object({
        to: switchTarget,
        confirmed: t.Optional(
          t.Boolean({
            description:
              "Goes on although the Google write permission is missing on some of the integrations. The preview lists them.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 409, 422),
    },
  )
  // Rotation is a POST because it MUTATES: the old URL stops resolving the moment it commits.
  // It exists for the two cases the stored token cannot cover: an instance whose token is stored as
  // a hash only, and a URL that leaked.
  .post(
    "/instances/:id/route-token",
    async ({ tenantContext, params }) => {
      const { routeToken } = await rotateIntegrationRouteToken(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return {
        instance: instanceIdentity,
        routeToken,
        inboundUrl: integrationInboundUrl(config.publicUrl, routeToken),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Rotate inbound route token",
        "Mints a new inbound webhook token for the instance and returns it with inboundUrl, the full webhook URL built from PUBLIC_URL. The previous URL stops working immediately, so the provider's dashboard must be updated.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // A POST because the non-dry run writes like a real delivery; the dry run (the default) writes
  // nothing, the provider lookup included only as the read it is.
  .post(
    "/instances/:id/test-reception",
    async ({ tenantContext, params, body, request, server }) => {
      // A real test runs the lookup and the agent turn inline, which can outlast the server's idle
      // timeout (the webhook route's dispatch allows minutes); the operator waits for its stages.
      server?.timeout(request, 0);
      return {
        instance: instanceIdentity,
        ...(await testReception(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          body,
        )),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Test inbound reception",
        "Runs a pasted sample notification through this instance's inbound path and returns each stage: the signature check, the mapping, the lookup tool when the instance has one, the correlation and what would be recorded. The secret is never returned.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      body: t.Object({
        body: t.String({
          maxLength: TEST_BODY_MAX_CHARS,
          description:
            "The notification's raw body, exactly as the provider sends it.",
        }),
        headers: t.Optional(
          t.Record(
            t.String({ maxLength: 128 }),
            t.String({ maxLength: 8192 }),
            {
              maxProperties: 50,
              description: "Request headers, by name.",
            },
          ),
        ),
        query: t.Optional(
          t.String({
            maxLength: 8192,
            description:
              "The webhook URL's query string, e.g. data.id=123&type=payment.",
          }),
        ),
        dryRun: t.Optional(
          t.Boolean({
            description:
              "Default true: nothing is written. False delivers the event as a real notification would.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 409, 422, [
        429,
        `More than ${TEST_RECEPTION_PER_MINUTE} tests a minute in the workspace, or the caller's global rate limit is spent.`,
      ]),
    },
  )
  .delete(
    "/instances/:id",
    async ({ tenantContext, params }) => {
      await deleteIntegrationInstance(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete integration instance",
        "Removes an integration instance by id.",
      ),
      params: t.Object({
        id: t.String({
          description:
            "Integration instance id (BigInt serialized as a string).",
        }),
      }),
      response: errors(400, 401, 403, 404),
    },
  );
