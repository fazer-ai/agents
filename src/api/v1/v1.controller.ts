import { Elysia, t } from "elysia";
import { createInvite } from "@/api/features/invitations/invitation.service";
import {
  binaryResponse,
  doc,
  errors,
  NO_TENANT_SELECTOR,
  successResponses,
  TENANT_IN_PATH,
} from "@/api/lib/openapi";
import {
  badQueryParam,
  parseQueryCount,
  parseQueryEnum,
  parseQueryId,
  parseQueryInstant,
  parseQueryText,
} from "@/api/lib/query-filters";
import { tRanged } from "@/api/lib/ranged";
import { confirmStepUp, STEP_UP_PASSWORD_DESCRIPTION } from "@/api/lib/step-up";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import {
  dashboardFilterQuery,
  GRAIN_NOTE,
  METRICS_TIMEOUT,
  parseDashboardFilter,
  WINDOW_TIMEOUT,
} from "@/api/v1/dashboard.controller";
import config from "@/config";
import { requireDbId } from "@/lib/db-id";
import { AppError, ForbiddenError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import { CHATWOOT_ID_RANGE } from "@/lib/number-range";
import type { TenantContext } from "@/lib/tenancy";
import { getDashboardCosts } from "@/modules/analytics/costs";
import { DRILL_OUTCOMES } from "@/modules/analytics/drilldown";
import {
  getInstanceMetrics,
  getKpis,
  getTimeseries,
} from "@/modules/analytics/service";
import {
  linkSearchFor,
  resolveChatwootConversation,
} from "@/modules/conversations/chatwoot-link";
import {
  getHandoverOptions,
  SEEN_HOLDER,
  type SeenHolder,
} from "@/modules/conversations/handover-options";
import { handOverByPerson } from "@/modules/conversations/handover-request";
import { reengageConversation } from "@/modules/conversations/reengage";
import {
  getConversationDetail,
  getConversationMedia,
  getConversationMessages,
  getConversationToolResult,
  handoffConversation,
  listConversationAgentOptions,
  listConversations,
  returnConversationToAgent,
  setConversationStatus,
} from "@/modules/conversations/service";
import { tryDecisionsAgent } from "@/modules/decisions/try";
import {
  createTenant,
  deleteTenant,
  updateTenant,
} from "./tenants.admin.service";
import { getTenant, listTenants, type TenantUpdate } from "./tenants.service";

// The error catalog this controller's routes answer with. `bun i18n:extract` materialises
// src/api/locales/*.json from these lines and prunes anything nothing references, and
// `ErrorTranslationKey` (src/lib/errors.ts) makes a key that is missing here a type error at the
// throw site rather than an English sentence on a pt-BR caller's screen.
// translate('errors.conversationNotFound', 'Conversation not found.')
// translate('errors.toolCallNotFound', 'Tool call not found in this conversation.')
// translate('errors.agentNotDecisionsObserver', 'Only an agent that observes with questions and rules can be tested on a conversation.')
// translate('errors.reengageNoAgent', 'No agent is bound to the inbox of this conversation.')
// translate('errors.returnNoResponder', 'No responder is bound to the inbox of this conversation.')
// translate('errors.agentStillOn', 'This agent is on, so its conversations are its own to answer.')
// translate('errors.returnAgentOff', 'The responder of this inbox is switched off.')
// translate('errors.returnAgentObserves', 'The responder of this inbox observes; it does not answer.')
// translate('errors.returnAgentNoBot', 'The responder of this inbox has no bot on this Chatwoot; reconnect the instance.')
// translate('errors.returnAgentNotAttached', 'The responder of this inbox is not attached in Chatwoot; reconnect the inbox.')
// translate('errors.returnAgentNotRunnable', 'The responder of this inbox cannot run; check its model credential.')
// translate('errors.returnAgentTestSilent', 'The responder of this inbox is in test mode and has not been activated on this conversation.')
// translate('errors.returnConversationMoved', 'This conversation moved to another inbox while it was being returned; try again.')
// translate('errors.returnResponderChanged', 'The responder of this inbox changed while the conversation was being returned; try again.')
// translate('errors.handoverNotTheResponder', 'Another agent took this conversation while it was being handed over. Try again.')
// translate('errors.handoverClosed', 'This conversation was closed. To hand it over all the same, choose again from the updated list.')
// translate('errors.handoverNotHeld', 'This conversation changed while it was being handed over. Try again.')
// translate('errors.handoverSameAgent', 'This agent already has the conversation.')
// translate('errors.handoverNoAgent', 'This agent does not exist.')
// translate('errors.handoverVoiceAgent', 'This agent answers calls, not messages.')
// translate('errors.handoverAgentOff', 'This agent is switched off.')
// translate('errors.handoverAgentObserves', 'This agent only observes. It does not answer.')
// translate('errors.handoverAgentNoBot', 'This agent has no bot on this Chatwoot account yet. Connect it to one of its inboxes once to create it.')
// translate('errors.handoverAgentBotUnreadable', 'The token of the Chatwoot bot of this agent cannot be read. Check the encryption key of the server.')
// translate('errors.handoverAgentNotChecked', 'Could not check whether this agent can take the conversation. The log of the server says why.')
// translate('errors.handoverAgentCannotRun', 'This agent cannot run. Check its model credential.')
// translate('errors.handoverAgentRedirects', 'This agent only sends the customers of this inbox to the web chat.')
// translate('errors.handoverAgentTestSilent', 'This agent is in test mode and was not activated in this conversation with /teste.')
// translate('errors.handoverAgentOutOfHours', 'This agent is outside its schedule.')
// translate('errors.handoverNoInboxAgent', 'No agent is bound to the inbox of this conversation, so it cannot be handed to one.')
// translate('errors.handoverAnotherBot', 'The bot of another system has this conversation.')
// translate('errors.handoverInProgress', 'This conversation is already being handed to an agent.')
// translate('errors.tenantConfirmMismatch', 'The name confirmation does not match.')

// requireAuth guarantees a user, and tenancyPlugin derives tenantContext from it, so
// a null context here is an impossible state — throw (handled by onError as 403) rather
// than return an error body, keeping each success response a single shape for the treaty.
function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  return ctx;
}

// Chatwoot's ids are Postgres `integer`s on both sides, so anything past that range names nothing and
// is refused as malformed rather than sent to a query that would fail on the bind.
const CHATWOOT_ID_MAX = 2_147_483_647;
function chatwootIdParam(s: string, param: string): number {
  const n = parseQueryCount(s, param) as number;
  if (n < 1 || n > CHATWOOT_ID_MAX) badQueryParam(param);
  return n;
}

// The `bot` of a Chatwoot conversation link: a SHA-256 in lowercase hex, as `hashRouteToken` writes it.
function botHashParam(s: string): string {
  if (!/^[0-9a-f]{64}$/.test(s)) badQueryParam("bot");
  return s;
}

// Builds the one-time accept link the operator copies/sends (there is no mailer).
function acceptUrl(token: string): string {
  return `${config.publicUrl.replace(/\/$/, "")}/accept-invite?token=${token}`;
}

// Versioned read API. The same surface serves the React UI and (future) fleet dashboard.
// Every response carries instance identity so a fleet can attribute events. Mounted under
// the /api group, so paths are /api/v1/*.
// The dashboard drill-down (src/modules/analytics/drilldown.ts): present when any of its four
// parameters is, with the outcome defaulting to every conversation of the view.
function parseDrillDown(query: {
  createdSince?: string;
  createdUntil?: string;
  inboxId?: string;
  outcome?: string;
}) {
  const createdSince = parseQueryInstant(query.createdSince, "createdSince");
  const createdUntil = parseQueryInstant(query.createdUntil, "createdUntil");
  const inboxId = parseQueryId(query.inboxId, "inboxId");
  const outcome = parseQueryEnum(query.outcome, "outcome", DRILL_OUTCOMES);
  if (
    createdSince === undefined &&
    createdUntil === undefined &&
    inboxId === undefined &&
    outcome === undefined
  )
    return undefined;
  return { createdSince, createdUntil, inboxId, outcome: outcome ?? "all" };
}

export const v1Controller = new Elysia({ prefix: "/v1" })
  .use(tenancyPlugin)
  .get("/meta", () => ({ instance: instanceIdentity }), {
    requireAuth: true,
    detail: {
      ...doc(
        "Instance metadata",
        "Returns the identity of the instance serving this request.",
      ),
      tags: ["Tenants"],
      ...NO_TENANT_SELECTOR,
    },
    response: errors(401),
  })
  .get(
    "/tenants",
    async ({ tenantContext }) => {
      const tenants = await listTenants(ctxOrThrow(tenantContext));
      return { instance: instanceIdentity, tenants };
    },
    {
      requireAuth: true,
      detail: {
        ...doc(
          "List tenants",
          "Returns the tenants visible to the caller within the current tenant context.",
        ),
        tags: ["Tenants"],
      },
      response: errors(401),
    },
  )
  .get(
    "/tenants/:id",
    async ({ tenantContext, params }) => {
      const tenant = await getTenant(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, tenant };
    },
    {
      params: t.Object({
        id: t.String({
          description: "Tenant id (BigInt serialized as a decimal string).",
        }),
      }),
      requireAuth: true,
      detail: {
        ...doc("Get tenant", "Returns a single tenant by id."),
        ...TENANT_IN_PATH,
        tags: ["Tenants"],
      },
      response: errors(400, 401, 404),
    },
  )
  .patch(
    "/tenants/:id",
    async ({ tenantContext, params, body }) => {
      const tenant = await updateTenant(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as TenantUpdate,
      );
      return { instance: instanceIdentity, tenant };
    },
    {
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Tenant id (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        name: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 200,
            description: "New tenant display name (1 to 200 characters).",
          }),
        ),
      }),
      detail: {
        ...doc("Update tenant", "Updates a tenant's mutable fields by id."),
        ...TENANT_IN_PATH,
        tags: ["Tenants"],
      },
      response: errors(400, 401, 403, 404, 422),
    },
  )
  // Permanently delete a tenant and ALL its data (cascade). HARD-gated: SUPER_ADMIN, re-typed tenant
  // name AND the step-up (`confirmStepUp`: a session's password; a Bearer key answers by itself).
  // Irreversible.
  .delete(
    "/tenants/:id",
    async ({ tenantContext, params, body, request, server }) => {
      const ctx = ctxOrThrow(tenantContext);
      // The tenant's accounts and logs are emptied in batches that outlast the server's idle timeout,
      // and nothing is sent until they end; without lifting it the console shows a failure while the
      // delete goes on.
      server?.timeout(request, 0);
      const b = body as { confirmName: string; password?: string };
      const id = requireDbId(params.id);
      const tenant = await getTenant(ctx, id);
      if (b.confirmName.trim() !== tenant.name) {
        throw new AppError(
          "name confirmation does not match",
          400,
          "errors.tenantConfirmMismatch",
        );
      }
      await confirmStepUp(ctx, b.password);
      await deleteTenant(ctx, id);
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "SUPER_ADMIN",
      params: t.Object({
        id: t.String({
          description: "Tenant id (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        confirmName: t.String({
          description: "The tenant name, re-typed to confirm.",
        }),
        password: t.Optional(
          t.String({ minLength: 1, description: STEP_UP_PASSWORD_DESCRIPTION }),
        ),
      }),
      detail: {
        ...doc(
          "Delete tenant",
          "Permanently delete a tenant and all its data (cascade). SUPER_ADMIN only; requires re-typing the tenant name and, for a session, the current password (a Bearer API key needs no password).",
        ),
        tags: ["Tenants"],
        ...NO_TENANT_SELECTOR,
      },
      response: errors(400, 401, 403, 404, 422),
    },
  )
  // SUPER_ADMIN provisions a tenant; with adminEmail it also issues the first TENANT_ADMIN invite
  // (the new-tenant + first-user journey in one call), returning the one-time accept link.
  .post(
    "/tenants",
    async ({ tenantContext, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      const tenant = await createTenant(ctx, {
        name: body.name,
        slug: body.slug,
      });
      let invite:
        | { email: string; role: string; acceptUrl: string; expiresAt: Date }
        | undefined;
      if (body.adminEmail) {
        const created = await createInvite(ctx, {
          // biome-ignore lint/plugin/no-bigint-cast: the id of the tenant row this handler just created.
          tenantId: BigInt(tenant.id),
          email: body.adminEmail,
          role: "TENANT_ADMIN",
        });
        invite = {
          email: created.email,
          role: created.role,
          acceptUrl: acceptUrl(created.token),
          expiresAt: created.expiresAt,
        };
      }
      return { instance: instanceIdentity, tenant, invite };
    },
    {
      requireRole: "SUPER_ADMIN",
      body: t.Object({
        name: t.String({
          minLength: 1,
          maxLength: 200,
          description: "Tenant display name (1 to 200 characters).",
        }),
        slug: t.String({
          minLength: 1,
          maxLength: 100,
          description:
            "Stable URL/DNS-safe identifier; must be unique across the fleet.",
        }),
        adminEmail: t.Optional(
          t.String({
            format: "email",
            maxLength: 254,
            description:
              "Optional email for the first TENANT_ADMIN invite, issued in the same call.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "Create tenant",
          "Provisions a new tenant and, when adminEmail is given, issues the first TENANT_ADMIN invite and returns its accept link.",
        ),
        tags: ["Tenants"],
        ...NO_TENANT_SELECTOR,
      },
      response: errors(400, 401, 403, 409, 422),
    },
  )
  .get(
    "/conversations",
    async ({ tenantContext, query }) => {
      const page = await listConversations(ctxOrThrow(tenantContext), {
        status: query.status,
        limit: parseQueryCount(query.limit, "limit"),
        cursor: parseQueryId(query.cursor, "cursor"),
        q: parseQueryText(query.q, "q"),
        agentId: parseQueryId(query.agentId, "agentId"),
        drillDown: parseDrillDown(query),
      });
      return {
        instance: instanceIdentity,
        conversations: page.items,
        nextCursor: page.nextCursor,
      };
    },
    {
      query: t.Object({
        status: t.Optional(
          t.String({
            description:
              "Optional Chatwoot conversation status filter (e.g. open, pending, resolved).",
          }),
        ),
        limit: t.Optional(
          t.String({
            description:
              "Page size: an integer, 1 or more (default 50). A page holds at most 100 conversations, so a larger value is served as 100.",
          }),
        ),
        cursor: t.Optional(
          t.String({
            description:
              "Keyset cursor: the id of the last item from the previous page; returns the next page.",
          }),
        ),
        q: t.Optional(
          t.String({
            description:
              "Optional free-text search matched against the contact name or the Chatwoot conversation id.",
          }),
        ),
        agentId: t.Optional(
          t.String({
            description:
              "Optional agent id: only conversations on inboxes that agent answers or observes (an observer attachment still pending counts). With any dashboard parameter below, the dashboard's agent filter instead: bound to the agent, or the agent ran on it.",
          }),
        ),
        createdSince: t.Optional(
          t.String({
            description:
              "Dashboard drill-down: conversations created at or after this ISO instant.",
          }),
        ),
        createdUntil: t.Optional(
          t.String({
            description:
              "Dashboard drill-down: conversations created before this ISO instant.",
          }),
        ),
        inboxId: t.Optional(
          t.String({
            description: "Dashboard drill-down: only this inbox.",
          }),
        ),
        outcome: t.Optional(
          t.String({
            description:
              "Dashboard drill-down: all | involved | resolved_by_agent | handoff, as the dashboard funnel counts them.",
          }),
        ),
      }),
      requireAuth: true,
      detail: {
        ...doc(
          "List conversations",
          "Returns a page of the tenant's conversations (newest first), optionally filtered by status and free-text search; use nextCursor to page.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404),
    },
  )
  // Searches only the tenants the caller can open (`linkSearchFor`); nothing outside them is read.
  .get(
    "/conversations/chatwoot-link",
    async ({ tenantContext, getAuthUser, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const ref = {
        accountId: chatwootIdParam(query.accountId, "accountId"),
        conversationId: chatwootIdParam(query.conversationId, "conversationId"),
        ...(query.inboxId !== undefined
          ? { inboxId: chatwootIdParam(query.inboxId, "inboxId") }
          : {}),
        ...(query.bot !== undefined
          ? { botHash: botHashParam(query.bot) }
          : {}),
      };
      return {
        instance: instanceIdentity,
        matches: await resolveChatwootConversation(
          linkSearchFor(ctx, await getAuthUser()),
          ref,
        ),
      };
    },
    {
      query: t.Object({
        accountId: t.String({
          description: "The Chatwoot account id the conversation belongs to.",
        }),
        conversationId: t.String({
          description:
            "The conversation number Chatwoot shows in its own URL (its display id), not this platform's id.",
        }),
        inboxId: t.Optional(
          t.String({
            description:
              "The Chatwoot inbox id, to tell apart two connected Chatwoot servers that reuse an account id.",
          }),
        ),
        bot: t.Optional(
          t.String({
            description:
              "SHA-256 (hex) of the route token in the outgoing URL of the Agent Bot the link came through. Names the Chatwoot server the conversation belongs to, which account and inbox ids alone do not.",
          }),
        ),
      }),
      requireAuth: true,
      detail: {
        ...doc(
          "Find a Chatwoot conversation",
          "Resolves a Chatwoot conversation (account, display id, optional inbox) to this platform's conversation id and its tenant, among the tenants the caller can open. Empty when none of them has it; more than one entry only when the account id is ambiguous and no inbox was given.",
        ),
        tags: ["Conversations"],
        ...NO_TENANT_SELECTOR,
      },
      response: errors(400, 401, 404, 422),
    },
  )
  // Same gate as the list above, on purpose: whoever can read the conversations can see what the
  // agent filter offers, without the admin-only agent configuration.
  .get(
    "/conversations/agents",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      agents: await listConversationAgentOptions(ctxOrThrow(tenantContext)),
    }),
    {
      requireAuth: true,
      detail: {
        ...doc(
          "List agents to filter conversations by",
          "Returns the tenant's agents as id and name only, readable by anyone who can list conversations; pass an id as agentId on the conversation list.",
        ),
        tags: ["Conversations"],
      },
      response: errors(401, 404),
    },
  )
  .get(
    "/conversations/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      conversation: await getConversationDetail(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string), not the Chatwoot display id.",
        }),
      }),
      detail: {
        ...doc(
          "Get conversation",
          "Returns the conversation metadata shell by primary key, without the live message thread.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404),
    },
  )
  // One tool call's kept whole result, apart from the conversation above so its refresh stays small.
  .get(
    "/conversations/:id/tool-results/:lineId",
    async ({ tenantContext, params }) =>
      getConversationToolResult(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.lineId),
      ),
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
        lineId: t.String({
          description:
            "The tool entry's `id` on the conversation's `trail[]` (its log line).",
        }),
      }),
      detail: {
        ...doc(
          "Get a tool call's kept whole result",
          "Returns the whole result the model received for one tool call of the conversation, when its agent keeps full turn detail (`settings.observability.fullDetailRetentionDays`) and it has not expired: `status` is `kept`, `gone` or `not_kept`, `text` the result, `cut` whether the kept text stopped at its 500,000-character ceiling.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404),
    },
  )
  // Separate from the metadata above so the slow live thread fetch only blocks the messages area.
  .get(
    "/conversations/:id/messages",
    async ({ tenantContext, params, query }) => {
      const before = parseQueryCount(query.before, "before");
      return {
        instance: instanceIdentity,
        ...(await getConversationMessages(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          {},
          undefined,
          before,
        )),
      };
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      query: t.Object({
        before: t.Optional(
          t.String({
            description:
              "Page backwards: return messages older than this Chatwoot message id (the console's 'load older' on scroll-up). Omit for the most recent page.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "Get conversation messages",
          "Fetches the live message thread from Chatwoot; degrades to an empty thread flagged unavailable when the instance is unreachable. Use ?before=<message_id> to page backwards.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404),
    },
  )
  // Streams an attachment (voice note / image / file) through our origin so it plays/renders under a
  // strict CSP and carries the SUPER_ADMIN tenant selector. The bytes live on the tenant's Chatwoot;
  // the url is origin-locked to that instance (getConversationMedia) so this is never an open proxy.
  .get(
    "/conversations/:id/media",
    async ({ tenantContext, params, query, set }) => {
      const blob = await getConversationMedia(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        query.url,
      );
      if (!blob) {
        set.status = 404;
        return { error: "Not Found" };
      }
      return new Response(blob.bytes, {
        headers: {
          "content-type": blob.contentType,
          "cache-control": "private, max-age=3600",
        },
      });
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      query: t.Object({
        url: t.String({
          description:
            "The attachment data_url to proxy; must be on the conversation's Chatwoot instance origin.",
        }),
      }),
      detail: {
        ...doc(
          "Stream conversation media",
          "Proxies a conversation attachment (voice note, image, or file) from the tenant's Chatwoot through our origin for CSP-clean in-app playback.",
        ),
        ...successResponses({
          200: binaryResponse(
            "The attachment's bytes, in the content type Chatwoot serves it with.",
            ["*/*"],
          ),
        }),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404, 422),
    },
  )
  .post(
    "/conversations/:id/handoff",
    async ({ tenantContext, params, body }) => {
      await handoffConversation(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body.assigneeId ?? null,
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        assigneeId: t.Optional(
          tRanged(CHATWOOT_ID_RANGE, {
            description:
              "Chatwoot agent id to assign; omit to hand off without assigning a specific human.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "Hand off conversation",
          "Optionally assigns a human agent and sets the conversation open so the bot stops handling it.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404, 422),
    },
  )
  .post(
    "/conversations/:id/return",
    async ({ tenantContext, params }) => {
      const outcome = await returnConversationToAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      // The call succeeded either way — the conversation is pending and the mirror is correct. The
      // outcome says whether the unassign happened, because "taken-over" means a human claimed it
      // mid-request and still holds it, and a bare success would read as the agent having it back.
      return { instance: instanceIdentity, success: true, outcome };
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      detail: {
        ...doc(
          "Return conversation to agent",
          "Reassigns the conversation back to the bot so it resumes handling.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404, 409),
    },
  )
  .get(
    "/conversations/:id/handover-options",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      options: await getHandoverOptions(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      detail: {
        ...doc(
          "List the agents a conversation can be handed to",
          "Every agent of the workspace, each with the reason it cannot take the conversation now (null when it can), why none can (`blocked`), and what the chosen one does first: answers now, waits for the customer's next message, or follows a reply already going out. Reads the conversation from Chatwoot.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404),
    },
  )
  .post(
    "/conversations/:id/handover",
    async ({ tenantContext, params, body }) => {
      const { outcome, answersNow } = await handOverByPerson(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(body.agentId),
        {},
        undefined,
        body.holder as SeenHolder | undefined,
      );
      // The request was taken either way, and the outcome says who has the conversation: the agent, a
      // person who took it meanwhile, or not known yet because Chatwoot did not answer.
      return { instance: instanceIdentity, success: true, outcome, answersNow };
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        agentId: t.String({
          description:
            "Primary key of the agent to answer the conversation from now on. The inbox's own agent gives it back.",
        }),
        holder: t.Optional(
          t.String({
            pattern: SEEN_HOLDER.source,
            description:
              "The `holder` of the handover options the agent was chosen from. With it, a person who took the conversation since then keeps it (`taken-over`). A resolved conversation is refused without it, and so is one resolved since then.",
          }),
        ),
      }),
      detail: {
        ...doc(
          "Hand a conversation to another agent",
          "Another agent answers this conversation from now on, at once when the customer has a message waiting (`answersNow`). `outcome` is `handed-over`, `taken-over` when somebody took the conversation meanwhile and keeps it, or `in-progress` when Chatwoot did not answer and it is finished in the background. Refused with the reason when the agent cannot answer there now.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404, 409, 422),
    },
  )
  .post(
    "/conversations/:id/reengage",
    async ({ tenantContext, params }) => {
      const { outcome } = await reengageConversation(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, outcome };
    },
    {
      // RANK, not just a session, unlike `/handoff`, `/return` and `/status` (the attendant's
      // screen in docs/ui.md): this route speaks to the CUSTOMER, firing a proactive turn on the
      // tenant's model budget. `requireRole`, never `!== "AGENT"`: it is hierarchical, so SUPER_ADMIN
      // and the fleet key still pass (docs/tenancy.md). It runs in `beforeHandle`, before the handler
      // resolves the id: checked later, the refusal would tell "exists" from "does not" and become an
      // enumeration oracle for whoever cannot act.
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      detail: {
        ...doc(
          "Reengage conversation",
          "Triggers a proactive follow-up turn on the conversation and reports the outcome. Requires TENANT_ADMIN or above.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 403, 404),
    },
  )
  // An agent that observes with questions and rules, run once on this conversation without acting:
  // its saved block, the evidence a tick reads, one paid classification billed as the playground.
  .post(
    "/conversations/:id/decisions-test",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      tick: await tryDecisionsAgent(
        ctxOrThrow(tenantContext),
        requireDbId(body.agentId),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        agentId: t.String({
          description:
            "A monitoring agent on the decisions engine (switched off or not attached to the inbox is fine), as a decimal string.",
        }),
      }),
      detail: {
        ...doc(
          "Test a decisions agent on a conversation",
          "Runs the agent's saved questions and rules on this conversation as a tick would, with one paid classification call. It returns the answers, the rules that would fire (`outcome: decided`), those held back and near misses, or why it did not run (`outcome: failed` or `skipped`). No rule action runs, and the conversation and trigger state stay untouched.",
        ),
        tags: ["Conversations"],
      },
      response: errors(
        400,
        401,
        [403, "The caller is below TENANT_ADMIN."],
        404,
        422,
        [
          429,
          "The playground's spend ceiling is reached, so the classification call is not made, or the caller's global rate limit is spent.",
        ],
      ),
    },
  )
  .post(
    "/conversations/:id/status",
    async ({ tenantContext, params, body }) => {
      await setConversationStatus(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body.status,
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireAuth: true,
      params: t.Object({
        id: t.String({
          description:
            "Conversation primary key (BigInt serialized as a decimal string).",
        }),
      }),
      body: t.Object({
        status: t.Union(
          [t.Literal("open"), t.Literal("pending"), t.Literal("resolved")],
          {
            description:
              "Target Chatwoot conversation status: open, pending, or resolved.",
          },
        ),
      }),
      detail: {
        ...doc(
          "Set conversation status",
          "Sets the conversation status to open, pending, or resolved.",
        ),
        tags: ["Conversations"],
      },
      response: errors(400, 401, 404, 422),
    },
  )
  .get(
    "/metrics",
    async ({ tenantContext, query }) => {
      const metrics = await getInstanceMetrics(
        ctxOrThrow(tenantContext),
        parseDashboardFilter(query),
      );
      return { instance: instanceIdentity, metrics };
    },
    {
      query: t.Object(dashboardFilterQuery),
      requireAuth: true,
      detail: {
        ...doc(
          "Instance metrics",
          "Returns aggregate instance metrics since an optional start time, scoped by usage source.",
        ),
        tags: ["Dashboard"],
      },
      response: errors(400, 401, 404, 422),
    },
  )
  .get(
    "/metrics/kpis",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const filter = parseDashboardFilter(query);
      const kpis = await getKpis(ctx, filter);
      return { instance: instanceIdentity, kpis };
    },
    {
      query: t.Object(dashboardFilterQuery),
      requireAuth: true,
      detail: {
        ...doc("Dashboard KPIs", "Returns the headline dashboard KPIs."),
        tags: ["Dashboard"],
      },
      response: errors(400, 401, 404, 422, METRICS_TIMEOUT),
    },
  )
  .get(
    "/metrics/timeseries",
    async ({ tenantContext, query }) => {
      const series = await getTimeseries(
        ctxOrThrow(tenantContext),
        parseDashboardFilter(query),
      );
      return { instance: instanceIdentity, ...series };
    },
    {
      query: t.Object(dashboardFilterQuery),
      requireAuth: true,
      detail: {
        ...doc(
          "Metrics timeseries",
          `Returns the LLM usage as a series, scoped by usage source. ${GRAIN_NOTE}`,
        ),
        tags: ["Dashboard"],
      },
      response: errors(400, 401, 404, 422, METRICS_TIMEOUT),
    },
  )
  .get(
    "/metrics/costs",
    async ({ tenantContext, query }) => {
      const ctx = ctxOrThrow(tenantContext);
      const filter = parseDashboardFilter(query);
      const costs = await getDashboardCosts(ctx, filter);
      return { instance: instanceIdentity, costs };
    },
    {
      query: t.Object(dashboardFilterQuery),
      requireAuth: true,
      detail: {
        ...doc(
          "Cost metrics",
          `Returns the tenant's LLM cost: total, series, per model, unpriced calls and the Langfuse link when configured. ${GRAIN_NOTE}`,
        ),
        tags: ["Dashboard"],
      },
      response: errors(400, 401, 404, 422, WINDOW_TIMEOUT),
    },
  );
