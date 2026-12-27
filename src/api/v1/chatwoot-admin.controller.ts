import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tRanged } from "@/api/lib/ranged";
import { confirmStepUp, STEP_UP_PASSWORD_DESCRIPTION } from "@/api/lib/step-up";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { optionalDbId, requireDbId } from "@/lib/db-id";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import { CHATWOOT_ID_RANGE } from "@/lib/number-range";
import type { TenantContext } from "@/lib/tenancy";
import {
  bindInbox,
  connectChatwootDeployment,
  disconnectChatwootDeployment,
  getChatwootDeployment,
  getChatwootInstance,
  getWidgetInboxHealth,
  listAgentsAndTeams,
  listDeploymentAccounts,
  listInboxCustomAttributes,
  listInboxes,
  listInboxLabels,
  listServiceWindowTemplates,
  observeInbox,
  reconcileInboxBots,
  reconnectChatwootInstance,
  reconnectInbox,
  removeChatwootInstance,
  removeInbox,
  setConnectedAccounts,
  softDisconnectChatwootInstance,
  syncInboxes,
  unobserveInbox,
  updateChatwootDeployment,
} from "@/modules/chatwoot/management";
import { previewInboxChange } from "@/modules/conversations/held-preview";
import { bindInboxVoiceAgent } from "@/modules/voice-call/inboxes";

// The error catalog this controller's routes answer with. `bun i18n:extract` materialises
// src/api/locales/*.json from these lines and prunes anything nothing references, and
// `ErrorTranslationKey` (src/lib/errors.ts) makes a key that is missing here a type error at the
// throw site rather than an English sentence on a pt-BR caller's screen.
// translate('errors.chatwootAccountDisconnected', 'This account is disconnected. Reconnect it before assigning an agent.')
// translate('errors.chatwootAccountTaken', 'This Chatwoot account is already connected to another tenant; one account belongs to a single tenant.')
// NOTE: the bind and the rebind refuse differently, and so do the two confirmations: one key per
// pair would not tell the operator which of the two fields they got wrong.
// translate('errors.chatwootBindFailed', 'The bot could not be synced with Chatwoot.')
// translate('errors.chatwootDeploymentNothingToChange', 'Nothing to change: send a new base URL, admin token, webhookBaseUrl or publicUrl.')
// translate('errors.chatwootDifferentInstallation', 'This URL points to another Chatwoot; to switch instances, create a new connection.')
// translate('errors.chatwootDeploymentChanged', 'The connection changed while the new address was being checked; try again.')
// translate('errors.inboxGoneRemote', 'This inbox no longer exists in Chatwoot. Remove its mirror.')
// translate('errors.inboxHasForeignAgentBot', 'This inbox is answered by the Agent Bot "{{bot}}", which is not from this instance. Binding replaces it, and unbinding later does not bring it back.')
// translate('errors.inboxAgentBotUnreadable', 'Could not read which Agent Bot answers this inbox on Chatwoot. If another one is attached, binding replaces it, and unbinding later does not bring it back.')
// translate('errors.agentAlreadyObserves', 'This agent already observes this inbox. Remove it as an observer before making it the answering agent.')
// translate('errors.observerNotMonitoring', 'Only an agent in monitoring mode can observe an inbox.')
// translate('errors.observeTakenBack', 'This observe was undone while the attachment was still in flight. Try again.')
// translate('errors.observeRacedAnother', 'Another observe of this inbox was in flight and did not complete. Try again.')
// translate('errors.agentIsResponder', 'This agent already answers this inbox; it cannot observe it too.')
// translate('errors.chatwootObserverUnsupported', 'This Chatwoot has no observer binding on inboxes. Observers need the fazer.ai Chatwoot with agent bot observers.')
// translate('errors.chatwootDomainConfirmMismatch', 'The domain confirmation does not match.')
// translate('errors.chatwootNameConfirmMismatch', 'The name confirmation does not match.')
// translate('errors.chatwootRebindFailed', 'The bot could not be reconnected to Chatwoot.')
// translate('errors.chatwootDeploymentNotFound', 'No Chatwoot deployment is connected.')
// translate('errors.chatwootDifferentDeployment', 'This tenant is already connected to a different Chatwoot deployment. Disconnect it first to switch servers.')
// translate('errors.chatwootInstanceNotFound', 'Chatwoot instance not found.')
// translate('errors.chatwootRemovalReconnected', 'This Chatwoot account was reconnected while it was being removed; remove it again to finish.')
// translate('errors.chatwootRemovalTurnRunning', 'A conversation of this Chatwoot account is being answered right now; remove it again in a moment to finish.')
// NOTE: the account bound and the cap are separate keys because they send the operator to
// different places: one to the account list, the other to a smaller request.
// translate('errors.chatwootAccountNotOnDeployment', 'This Chatwoot deployment does not report account(s) {{accounts}}. Pick from the accounts its token can reach.')
// translate('errors.chatwootTooManyAccounts', 'Too many accounts in one request ({{count}}); at most {{max}} accounts can be set at once.')
// translate('errors.chatwootProfileFailed', 'Chatwoot could not be reached with the URL and token provided.')
// translate('errors.inboxNotBound', 'This inbox has no agent to reconnect.')
// translate('errors.inboxNotFound', 'Inbox not found.')
// translate('errors.inboxStillExists', 'This inbox still exists in Chatwoot. Delete it there first.')
// translate('errors.chatwootInboxProbeFailed', 'Could not confirm with Chatwoot that this inbox was deleted.')
// translate('errors.voiceInboxNotWhatsapp', 'Only a WhatsApp inbox takes calls.')
// translate('errors.voiceInboxNotConnector', 'Only a WhatsApp inbox on the fazer.ai connector takes calls.')
// translate('errors.voiceAgentRequired', 'Only a calls agent answers calls.')
// translate('errors.voiceInboxChatwootUnreachable', 'The binding was saved, but Chatwoot could not be reached. Saving any calls agent again retries it.')
// translate('errors.voiceAgentNotResponder', 'A calls agent does not answer messages. Choose it under Calls agent.')

// Chatwoot instance + inbox management (per-tenant). TENANT_ADMIN. SEPARATE from the public webhook
// receiver controller (same /v1/chatwoot prefix; no path overlap: /instances* + /inboxes* here vs
// /webhook/:routeToken there). Tokens are write-only — never returned. The inbox→agent binding is
// the load-bearing route: it decides which agent answers which inbox.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

export const chatwootAdminController = new Elysia({
  prefix: "/v1/chatwoot",
  tags: ["Channels"],
})
  .use(tenancyPlugin)
  // The tenant's single Chatwoot deployment (base URL + shared token) and its accounts. This is the
  // primary read for the Channels screen: the connection is registered once, accounts hang off it.
  .get(
    "/deployment",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      ...(await getChatwootDeployment(ctxOrThrow(tenantContext))),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get Chatwoot deployment",
        "The tenant's Chatwoot deployment (base URL; admin-token presence) and its accounts. `deployment` is null when none is connected yet.",
      ),
      response: errors(401, 403, 404),
    },
  )
  // Register the deployment from a base URL + admin token, entered ONCE. Validates the credentials by
  // probing /profile and returns the reachable accounts for the pick-list. A second, different base
  // URL is rejected (one deployment per tenant); the same base URL refreshes the stored token.
  .post(
    "/deployment",
    async ({ tenantContext, body }) => {
      const b = body as {
        baseUrl: string;
        adminToken: string;
        webhookBaseUrl?: string | null;
        publicUrl?: string | null;
      };
      return {
        instance: instanceIdentity,
        ...(await connectChatwootDeployment(ctxOrThrow(tenantContext), {
          baseUrl: b.baseUrl,
          adminToken: b.adminToken,
          webhookBaseUrl: b.webhookBaseUrl,
          publicUrl: b.publicUrl,
        })),
      };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Connect Chatwoot deployment",
        "Register the tenant's Chatwoot deployment (base URL + admin token, entered once). Validates the credentials and returns the accounts they can reach.",
      ),
      body: t.Object({
        baseUrl: t.String({
          description: "Base URL of the Chatwoot installation.",
        }),
        adminToken: t.String({
          minLength: 1,
          description:
            "Chatwoot admin/user access token; encrypted at rest, never returned.",
        }),
        webhookBaseUrl: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "The base this Chatwoot calls the agents on (each bot's webhook). Empty or null means PUBLIC_URL; set it to the agents' private address when the Chatwoot reaches them on a private network.",
          }),
        ),
        publicUrl: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "The address people open this Chatwoot on, used for the links the console and case notes print. Empty or null means the base URL.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 409, 422, 502),
    },
  )
  // Rotate the deployment's admin token (validated against the live deployment before it persists).
  .patch(
    "/deployment",
    async ({ tenantContext, body }) => {
      const b = body as {
        baseUrl?: string;
        adminToken?: string;
        webhookBaseUrl?: string | null;
        publicUrl?: string | null;
      };
      return {
        instance: instanceIdentity,
        deployment: await updateChatwootDeployment(
          ctxOrThrow(tenantContext),
          b,
        ),
      };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Edit Chatwoot deployment",
        "Moves the deployment to a new base URL of the same Chatwoot, replaces its admin token for every account under it, or sets its two optional addresses. A new base URL must answer as the same Chatwoot, with the same user behind the token and every connected account under its id.",
      ),
      body: t.Object({
        baseUrl: t.Optional(
          t.String({
            minLength: 1,
            description:
              "A new address of the same Chatwoot. Passes the connection's SSRF check (SSRF_INTERNAL_TARGETS included) and is verified with the token (the new one when sent, else the saved one); another Chatwoot is refused with 422 and nothing is written. Agent Bots keep their webhook.",
          }),
        ),
        adminToken: t.Optional(
          t.String({
            minLength: 1,
            description: "New admin token; encrypted at rest, never returned.",
          }),
        ),
        webhookBaseUrl: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "The base this Chatwoot calls the agents on (each bot's webhook). Empty or null means PUBLIC_URL, and the agents' private address fits when the Chatwoot reaches them on a private network. A new value moves the deployment's live bots onto it.",
          }),
        ),
        publicUrl: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "The address people open this Chatwoot on, used for the links the console and case notes print. Empty or null means the base URL.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422, 502),
    },
  )
  // Tear down the whole Chatwoot connection (the "switch servers" path): wipes the local mirror
  // (accounts/conversations/inboxes/bots/contacts). HARD-gated: SUPER_ADMIN only, the operator must
  // re-type the deployment domain AND confirm with their password (step-up). Irreversible.
  .delete(
    "/deployment",
    async ({ tenantContext, body, request, server }) => {
      const ctx = ctxOrThrow(tenantContext);
      // Every account is emptied in batches that outlast the server's idle timeout, as in the account
      // removal below.
      server?.timeout(request, 0);
      const b = body as { confirmDomain: string; password?: string };
      const { deployment } = await getChatwootDeployment(ctx);
      if (!deployment) {
        throw new NotFoundError(
          "no chatwoot deployment connected",
          "errors.chatwootDeploymentNotFound",
        );
      }
      let host = "";
      try {
        host = new URL(deployment.baseUrl).host;
      } catch {
        host = deployment.baseUrl;
      }
      if (b.confirmDomain.trim() !== host) {
        throw new AppError(
          "domain confirmation does not match",
          400,
          "errors.chatwootDomainConfirmMismatch",
        );
      }
      await confirmStepUp(ctx, b.password);
      await disconnectChatwootDeployment(ctx);
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Disconnect Chatwoot deployment",
        "Irreversibly disconnect the tenant's Chatwoot and wipe its local mirror (to switch servers). SUPER_ADMIN only; requires re-typing the domain and the current password.",
      ),
      body: t.Object({
        confirmDomain: t.String({
          description: "The deployment host, re-typed to confirm.",
        }),
        password: t.Optional(
          t.String({ minLength: 1, description: STEP_UP_PASSWORD_DESCRIPTION }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  // Re-list the accounts the deployment's STORED token can reach (for the "manage accounts" editor —
  // no token re-entry). 502 when Chatwoot is unreachable.
  .get(
    "/deployment/accounts",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      accounts: await listDeploymentAccounts(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "List reachable accounts",
        "List the accounts the deployment's stored token can reach (no token re-entry).",
      ),
      response: errors(400, 401, 403, 404, 502),
    },
  )
  // Apply the operator's account selection as a diff: newly-selected accounts are connected (+ inboxes
  // synced), de-selected active ones are soft-disconnected (history kept).
  .put(
    "/deployment/accounts",
    async ({ tenantContext, body }) => {
      const b = body as { accountIds: number[] };
      return {
        instance: instanceIdentity,
        accounts: await setConnectedAccounts(
          ctxOrThrow(tenantContext),
          b.accountIds,
        ),
      };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Set connected accounts",
        "Connect the selected accounts (syncing their inboxes) and soft-disconnect the de-selected ones, keeping their history.",
      ),
      body: t.Object({
        accountIds: t.Array(tRanged(CHATWOOT_ID_RANGE), {
          description: "The Chatwoot account ids that should be connected.",
        }),
      }),
      response: errors(400, 401, 403, 404, 422, 502),
    },
  )
  .delete(
    "/instances/:id",
    async ({ tenantContext, params }) => {
      await softDisconnectChatwootInstance(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Disconnect Chatwoot account",
        "Soft-disconnect a Chatwoot account: unbind its inboxes' agents and stop handling its traffic, keeping the conversations/analytics rows for history. Reconnect to resume.",
      ),
      params: t.Object({
        id: t.String({ description: "Chatwoot instance id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/instances/:id/reconnect",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      result: await reconnectChatwootInstance(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Reconnect Chatwoot account",
        "Clear a soft-disconnected account's disconnect flag so it resumes handling traffic. Re-bind agents to its inboxes afterward.",
      ),
      params: t.Object({
        id: t.String({ description: "Chatwoot instance id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // HARD-remove an account (the "move account to another tenant" path): wipes its local mirror,
  // freeing the (server, account) slot for another tenant. HARD-gated: SUPER_ADMIN, re-typed account
  // name (or id) AND the acting user's password. Irreversible.
  .post(
    "/instances/:id/remove",
    async ({ tenantContext, params, body, request, server }) => {
      const ctx = ctxOrThrow(tenantContext);
      // A large account is emptied in batches that outlast the server's idle timeout, and nothing is
      // sent until they end; without lifting it the console shows a failure while the removal goes on.
      server?.timeout(request, 0);
      const b = body as { confirmName: string; password?: string };
      const id = requireDbId(params.id);
      const instance = await getChatwootInstance(ctx, id);
      const expected = instance.accountName ?? String(instance.accountId);
      if (b.confirmName.trim() !== expected) {
        throw new AppError(
          "name confirmation does not match",
          400,
          "errors.chatwootNameConfirmMismatch",
        );
      }
      await confirmStepUp(ctx, b.password);
      await removeChatwootInstance(ctx, id);
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "SUPER_ADMIN",
      detail: doc(
        "Remove Chatwoot account",
        "Permanently remove an account from this tenant (wipes its local mirror), freeing it to be assigned to another tenant. SUPER_ADMIN only; requires re-typing the account name and the current password.",
      ),
      params: t.Object({
        id: t.String({ description: "Chatwoot instance id (BigInt string)." }),
      }),
      body: t.Object({
        confirmName: t.String({
          description: "The account name (or its id), re-typed to confirm.",
        }),
        password: t.Optional(
          t.String({ minLength: 1, description: STEP_UP_PASSWORD_DESCRIPTION }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/instances/:id/sync-inboxes",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      result: await syncInboxes(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Sync inboxes",
        "Pull the inbox list from Chatwoot into the local mirror.",
      ),
      params: t.Object({
        id: t.String({ description: "Chatwoot instance id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .get(
    "/inboxes",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      inboxes: await listInboxes(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List inboxes",
        "List the tenant's mirrored Chatwoot inboxes.",
      ),
      response: errors(401, 403, 404),
    },
  )
  // Live per-inbox bot status for the Channels UI: each bound inbox → "active" | "missing" (its
  // persona bot still exists on Chatwoot, or was deleted out-of-band). Read-only/best-effort; an
  // unreachable instance simply omits its inboxes (the client shows them as unverified).
  .get(
    "/inboxes/bot-status",
    async ({ tenantContext }) => {
      const reconciled = await reconcileInboxBots(ctxOrThrow(tenantContext));
      return {
        instance: instanceIdentity,
        statuses: reconciled.inboxes,
        // NOTE: keyed `${inboxId}:${agentId}`, one entry per observer binding.
        observerStatuses: reconciled.observers,
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Reconcile inbox bot status",
        "Per bound inbox and per observer binding, whether that persona's Chatwoot Agent Bot still exists (active) or was deleted out-of-band (missing).",
      ),
      response: errors(400, 401, 403, 404),
    },
  )
  // Live health of a web-widget inbox's website_url (the WhatsApp→website-chat redirect target), so
  // the editor's Redirect tab can warn when the configured URL is missing/invalid instead of failing
  // silently. Read-only; a scheme-less URL is reported "recovered" (the runtime repairs it).
  .get(
    "/inboxes/:id/widget-health",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await getWidgetInboxHealth(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Web-widget inbox health",
        "For a web-widget inbox, the website_url set on Chatwoot and whether it is a valid redirect target (ok | recovered | invalid | missing | unknown). `unknown` means Chatwoot was unreachable, so the URL could not be verified (no false alert).",
      ),
      params: t.Object({
        id: t.String({ description: "Mirror inbox id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // Live agents + teams for the handoff-targeting picker, scoped to the accounts the agent serves
  // (via the inboxes it answers or observes). The agents are the members of those inboxes. `accounts`
  // lists those accounts: 0 ⇒ no inbox bound, 1 ⇒ agents/teams populated from that account, ≥2 ⇒
  // ambiguous (pinned disabled in the editor). `inboxesWithoutMembers` names the bound inboxes nobody
  // is a member of, and `unreadable` the lists Chatwoot did not return.
  .get(
    "/agents-teams/:agentId",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      ...(await listAgentsAndTeams(
        ctxOrThrow(tenantContext),
        requireDbId(params.agentId, "agentId"),
        {
          inboxId:
            query.inboxId === undefined
              ? undefined
              : requireDbId(query.inboxId, "inboxId"),
        },
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List agents and teams",
        "Read live handoff targets for an agent: the members of the inboxes it is bound to (answering or observing) and the account's teams, plus the bound inboxes that have no members and the lists Chatwoot did not return (for handoff targeting).",
      ),
      params: t.Object({
        agentId: t.String({ description: "Agent id (BigInt string)." }),
      }),
      query: t.Object({
        inboxId: t.Optional(
          t.String({
            description:
              "Only this one of the agent's inboxes, and the teams of its account (BigInt string).",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // Approved WhatsApp HSM templates available to an agent's inbox(es), for the service-window
  // template picker. Empty for baileys inboxes (no HSM) → the editor keeps a free-text field.
  .get(
    "/service-window-templates/:agentId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await listServiceWindowTemplates(
        ctxOrThrow(tenantContext),
        requireDbId(params.agentId, "agentId"),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List service-window templates",
        "List approved WhatsApp HSM templates for an agent's inboxes.",
      ),
      params: t.Object({
        agentId: t.String({ description: "Agent id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // Account labels available to an agent's inbox(es), for the follow-up step's label picker. Empty
  // when no inbox is bound or Chatwoot is unreachable → the editor keeps a free-text field.
  .get(
    "/labels/:agentId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await listInboxLabels(
        ctxOrThrow(tenantContext),
        requireDbId(params.agentId, "agentId"),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List inbox labels",
        "List Chatwoot account labels available to an agent's inboxes.",
      ),
      params: t.Object({
        agentId: t.String({ description: "Agent id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  // NOTE: Custom-attribute definitions available to an agent's inbox(es), for the attribute-context
  // picker. Empty when no inbox is bound or Chatwoot is unreachable → the editor keeps free text.
  .get(
    "/custom-attributes/:agentId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await listInboxCustomAttributes(
        ctxOrThrow(tenantContext),
        requireDbId(params.agentId, "agentId"),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List custom attribute definitions",
        "List Chatwoot custom attribute definitions available to an agent's inboxes.",
      ),
      params: t.Object({
        agentId: t.String({ description: "Agent id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .get(
    "/inboxes/:id/held-conversations",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      held: await previewInboxChange(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        optionalDbId(query.agentId, "agentId") ?? null,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Preview an agent change on an inbox",
        "How many conversations in progress move when the inbox's agent changes, and where they go: `agent` when the new agent takes them over, `team` when they are opened for people, `none` when the agent is the one already bound. Changes nothing.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      query: t.Object({
        agentId: t.Optional(
          t.String({
            description:
              "The agent about to be bound (BigInt string). Omit it to preview unbinding.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404),
    },
  )
  .patch(
    "/inboxes/:id",
    async ({ tenantContext, params, body }) => {
      const b = body as {
        agentId?: string | null;
        replaceForeignBot?: boolean;
      };
      const agentId = optionalDbId(b.agentId, "agentId") ?? null;
      return {
        instance: instanceIdentity,
        inbox: await bindInbox(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          agentId,
          {},
          undefined,
          { replaceForeignBot: b.replaceForeignBot === true },
        ),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Bind inbox to agent",
        "Sets or clears which agent answers an inbox. Binding provisions the instance's Agent Bot when needed and connects it to the inbox on Chatwoot, and unbinding disconnects it. Unbinding an inbox deleted in Chatwoot still succeeds, since there is no bot left to disconnect.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      body: t.Object({
        agentId: t.Union([t.String(), t.Null()], {
          description:
            "Agent id (BigInt string) to bind, or null to unbind the inbox. The conversations the previous agent was holding go to the new one, or are opened for the team when there is none or it cannot answer, in the background. GET /v1/chatwoot/inboxes/{id}/held-conversations says how many.",
        }),
        replaceForeignBot: t.Optional(
          t.Boolean({
            description:
              "Confirms replacing an Agent Bot this instance does not own, or one that could not be read. Unbinding later does not bring the replaced bot back. Without it, such a bind answers 409.",
          }),
        ),
      }),
      response: errors(
        400,
        401,
        403,
        404,
        [
          409,
          "The inbox is answered by an Agent Bot this instance does not own or that could not be read, and the error names the field `replaceForeignBot`. Or the inbox's Chatwoot account is disconnected and must be reconnected first.",
        ],
        422,
        [
          502,
          "Chatwoot could not complete the bot operation, unreachable or refusing it.",
        ],
      ),
    },
  )
  // The VOICE binding: the voice agent that answers the inbox's calls, beside the
  // responder above, which answers its messages.
  .put(
    "/inboxes/:id/voice-agent",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      ...(await bindInboxVoiceAgent(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        optionalDbId((body as { agentId: string | null }).agentId, "agentId") ??
          null,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Set the voice agent of an inbox",
        "Sets or clears which voice agent answers the inbox's WhatsApp calls, apart from the agent that answers its messages, and writes it to the fazer.ai Chatwoot so the call audio comes to this deployment. Only an enabled voice agent in production takes the calls, and otherwise they ring the human agents.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      body: t.Object({
        agentId: t.Union([t.String(), t.Null()], {
          description: "Voice agent id (BigInt string), or null to unbind.",
        }),
      }),
      response: errors(
        400,
        401,
        403,
        404,
        [
          409,
          "The inbox's Chatwoot account is disconnected and must be reconnected first.",
        ],
        [
          422,
          "The inbox is not WhatsApp or not on the fazer.ai connector, the agent is not a voice agent, or the request is not valid.",
        ],
        [
          502,
          "Chatwoot could not be written. The binding is kept, and saving the agent writes it again.",
        ],
      ),
    },
  )
  // The OBSERVER binding: a monitoring agent attached to the inbox on the fork as an
  // observer, receiving every event on its own route and answering nothing. Independent of the
  // responder above; an inbox can carry several observers.
  .post(
    "/inboxes/:id/observers",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      inbox: await observeInbox(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId((body as { agentId: string }).agentId),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Add an observer to an inbox",
        "Attaches a MONITORING agent to the inbox as an observer, which receives every event of the inbox on its own Agent Bot and never answers. The inbox keeps starting conversations open for whoever answers it. It needs the fazer.ai Chatwoot with Agent Bot observers.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      body: t.Object({
        agentId: t.String({
          description: "Agent id (BigInt string) of a monitoring agent.",
        }),
      }),
      response: errors(
        400,
        401,
        403,
        404,
        409,
        [
          422,
          "The agent is not in monitoring mode, already answers the inbox, or the request is not valid.",
        ],
        [
          502,
          "Chatwoot could not complete the operation, unreachable, refusing it or without observer bindings.",
        ],
      ),
    },
  )
  .delete(
    "/inboxes/:id/observers/:agentId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      inbox: await unobserveInbox(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.agentId),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Remove an observer from an inbox",
        "Detach the agent's bot as an observer of the inbox on Chatwoot and forget the binding. Succeeds when the inbox was deleted in Chatwoot or the bot was already detached there. 404 when the agent does not observe the inbox; 502 when Chatwoot was unreachable.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
        agentId: t.String({ description: "Agent id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404, 502),
    },
  )
  // Remove the mirror row of an inbox that was deleted in Chatwoot. Refuses (409) while the inbox
  // still exists there: the mirror is rebuilt by the next message that inbox sends, so removing a
  // live one silently drops the binding instead of removing anything.
  .delete(
    "/inboxes/:id",
    async ({ tenantContext, params }) => {
      await removeInbox(ctxOrThrow(tenantContext), requireDbId(params.id));
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Remove inbox mirror",
        "Removes the local mirror of an inbox that was deleted in Chatwoot, once Chatwoot answers that it is gone. Past conversations are kept and stop naming an inbox, while past usage and log lines keep naming the removed one.",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      response: errors(
        400,
        401,
        403,
        404,
        [409, "The inbox still exists in Chatwoot, so delete it there first."],
        [502, "Chatwoot could not confirm that the inbox is gone."],
      ),
    },
  )
  // Re-provision + reconnect the bound inbox's persona bot (recovery when the bot was deleted on
  // Chatwoot). ensureAgentBot self-heals; 409 if the inbox has no agent bound, 502 if Chatwoot is down.
  .post(
    "/inboxes/:id/reconnect",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      inbox: await reconnectInbox(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Reconnect inbox bot",
        "Re-provision and reconnect the bound persona's Chatwoot Agent Bot for an inbox (recovery when it was deleted out-of-band).",
      ),
      params: t.Object({
        id: t.String({ description: "Inbox id (BigInt string)." }),
      }),
      response: errors(400, 401, 403, 404, 409, 502),
    },
  );
