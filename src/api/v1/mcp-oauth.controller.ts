import { randomBytes } from "node:crypto";
import { Elysia, t } from "elysia";
import type { UserRole } from "@/../generated/prisma/client";
import {
  doc,
  errors,
  NO_TENANT_SELECTOR,
  OAuthErrorResponse,
  SESSION_ONLY,
  successStatus,
} from "@/api/lib/openapi";
import basePrisma from "@/api/lib/prisma";
import { requireSession } from "@/api/lib/step-up";
import { clientKey } from "@/api/middlewares/rateLimit";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import config from "@/config";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import {
  asPrincipalOn,
  roleAtLeast,
  runScoped,
  type TenantContext,
} from "@/lib/tenancy";
import { roleIn } from "@/lib/tenancy/role-in";
import { auditMutationOn } from "@/modules/audit/service";
import {
  consumePendingAuthorization,
  createPendingAuthorization,
  findApproval,
  getPendingAuthorization,
  isApprovalSufficient,
  issueConsentCsrf,
  upsertApproval,
} from "@/modules/mcp/oauth/consent";
import { validateRedirectUris } from "@/modules/mcp/oauth/dcr";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshAccessToken,
  type TokenResponse,
} from "@/modules/mcp/oauth/grant";
import { issuerUrl, mcpResourceId } from "@/modules/mcp/oauth/metadata";
import { MCP_SCOPES, type McpScope } from "@/modules/mcp/oauth/tokens";

// MCP OAuth 2.1 grant endpoints. /authorize is behind the APP session (the user is already logged
// in) and issues a code only for scopes the principal may hold + a redirect_uri in the client's
// EXACT allowlist (no open redirect). /token (public; PKCE is the public-client proof) exchanges a
// code or rotates a refresh token. Clients are pre-registered (DCR is off by default).

// A requested scope is granted only if the principal's role is high enough.
function filterScopes(requested: string[], role: UserRole): McpScope[] {
  const out: McpScope[] = [];
  for (const s of requested) {
    if (!(MCP_SCOPES as readonly string[]).includes(s)) continue;
    if (s === "mcp:admin" && role !== "SUPER_ADMIN") continue;
    if (s === "mcp:write" && !roleAtLeast(role, "TENANT_ADMIN")) continue;
    out.push(s as McpScope);
  }
  return out;
}

// RFC 8707 §2.2: if the client sends a `resource` indicator, it must designate our canonical MCP
// resource id (trailing-slash insensitive). Absent → tolerated and assumed canonical (older clients);
// a mismatch is rejected with invalid_target. The token's `aud` is bound to the canonical id either way.
function resourceOk(resource: string | undefined): boolean {
  if (!resource) return true;
  const norm = (s: string) => s.replace(/\/$/, "");
  return norm(resource) === norm(mcpResourceId());
}

function toTokenBody(r: TokenResponse) {
  return {
    access_token: r.accessToken,
    token_type: r.tokenType,
    expires_in: r.expiresIn,
    refresh_token: r.refreshToken,
    scope: r.scopes.join(" "),
  };
}

// Builds an authorization-response redirect back to the client. RFC 9207: `iss` is always added so
// the client can verify which authorization server answered (mix-up defense).
function authorizeRedirect(
  redirectUri: string,
  params: { code?: string; error?: string; state?: string | null },
): string {
  const url = new URL(redirectUri);
  if (params.code) url.searchParams.set("code", params.code);
  if (params.error) url.searchParams.set("error", params.error);
  if (params.state) url.searchParams.set("state", params.state);
  url.searchParams.set("iss", issuerUrl());
  return url.toString();
}

export const mcpOAuthController = new Elysia({
  prefix: "/v1/mcp/oauth",
  tags: ["MCP"],
})
  .use(tenancyPlugin)
  // NOTE: RFC 7591 Dynamic Client Registration. OPEN by default (every supported MCP client self-registers
  // and none has a fallback); MCP_DCR_ENABLED=false closes it and the route then returns 404 (no
  // signal that it exists). It registers a PUBLIC PKCE client (token_endpoint_auth_method "none");
  // redirect_uris pass the strict allowlist; requested scopes are intersected with MCP_SCOPES (the
  // effective grant is still role-gated at /authorize).
  .post(
    "/register",
    async ({ body, set }) => {
      if (!config.mcpDcrEnabled) {
        set.status = 404;
        return { error: "not_found" };
      }
      const reason = validateRedirectUris(body.redirect_uris);
      if (reason) {
        set.status = 400;
        return { error: "invalid_redirect_uri", error_description: reason };
      }
      const requested = (body.scope ?? "")
        .split(/\s+/)
        .filter((s): s is McpScope =>
          (MCP_SCOPES as readonly string[]).includes(s),
        );
      const scopes: McpScope[] = requested.length ? requested : ["mcp:read"];
      const clientId = randomBytes(16).toString("hex");
      await basePrisma.mcpOAuthClient.create({
        data: {
          clientId,
          name: body.client_name ?? "Dynamically Registered Client",
          redirectUris: body.redirect_uris,
          grantTypes: ["authorization_code", "refresh_token"],
          scopes,
          // Provenance, not trust: a self-registered client is shown as "unverified" on the consent
          // screen and never skips it (firstParty stays false until an admin explicitly promotes it).
          dynamicallyRegistered: true,
        },
      });
      set.status = 201;
      return {
        client_id: clientId,
        redirect_uris: body.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: scopes.join(" "),
      };
    },
    {
      detail: {
        ...successStatus(201),
        ...doc(
          "Register an MCP OAuth client",
          "RFC 7591 Dynamic Client Registration for a public PKCE client. Enabled by default: registers the redirect URIs (strict allowlist) and intersects scopes with the supported set. With MCP_DCR_ENABLED=false it returns 404, with no signal the route exists.",
        ),
        security: [],
      },
      response: {
        400: OAuthErrorResponse,
        404: OAuthErrorResponse,
        ...errors(422),
      },
      body: t.Object({
        redirect_uris: t.Array(
          t.String({ minLength: 1, description: "An allowed redirect URI." }),
          {
            minItems: 1,
            description:
              "Exact redirect URIs the client may use (no wildcards).",
          },
        ),
        client_name: t.Optional(
          t.String({ description: "Human-readable client name." }),
        ),
        scope: t.Optional(
          t.String({
            description:
              'Space-separated requested scopes (e.g. "mcp:read mcp:write"); intersected with the supported set.',
          }),
        ),
        grant_types: t.Optional(
          t.Array(t.String(), {
            description:
              "Ignored; the server always grants authorization_code + refresh_token.",
          }),
        ),
        response_types: t.Optional(
          t.Array(t.String(), { description: 'Ignored; always ["code"].' }),
        ),
        token_endpoint_auth_method: t.Optional(
          t.String({ description: 'Ignored; public clients use "none".' }),
        ),
      }),
    },
  )
  .get(
    "/authorize",
    async ({ tenantContext, query, set, request }) => {
      const ctx: TenantContext | null = tenantContext;
      // NOTE: reached by a browser navigation, so an anonymous visitor gets the login screen rather
      // than 401/403 JSON while the MCP client waits for a callback (`redirect` is our own path, and
      // LoginPage honors only single-leading-slash local paths). The client and redirect_uri checks
      // stay below this gate so an anonymous caller cannot probe what is registered; the only
      // redirect it can get is this local /login one.
      if (!ctx?.userId) {
        const here = new URL(request.url);
        return new Response(null, {
          status: 302,
          headers: {
            location: `/login?redirect=${encodeURIComponent(`${here.pathname}${here.search}`)}`,
          },
        });
      }
      // NOTE: a Bearer API key is an authenticated principal here too, and would mint a code (a
      // first-party client skips consent) whose grant outlives the key.
      requireSession(ctx);

      const client = await basePrisma.mcpOAuthClient.findUnique({
        where: { clientId: query.client_id },
      });
      // Invalid client / unregistered redirect_uri → DO NOT redirect (anti open-redirect); 400.
      if (!client?.redirectUris.includes(query.redirect_uri)) {
        set.status = 400;
        return { error: "invalid_client" };
      }
      if (query.response_type !== "code") {
        set.status = 400;
        return { error: "unsupported_response_type" };
      }
      if (query.code_challenge_method !== "S256" || !query.code_challenge) {
        set.status = 400;
        return { error: "invalid_request" };
      }
      // RFC 8707: a divergent resource indicator is a protocol error → 400, never a redirect.
      if (!resourceOk(query.resource)) {
        set.status = 400;
        return { error: "invalid_target" };
      }

      const requested = (query.scope ?? "").split(/\s+/).filter(Boolean);
      const granted = filterScopes(requested, ctx.role);

      // Decide whether the consent screen can be skipped: a first-party (trusted) client, or a
      // remembered approval that already covers every scope we would grant (escalation re-prompts).
      let skipConsent = client.firstParty;
      if (!skipConsent) {
        const approval = await findApproval(ctx.userId, query.client_id);
        skipConsent =
          !!approval && isApprovalSufficient(approval.scopes, granted);
      }

      if (skipConsent) {
        const code = await createAuthorizationCode({
          clientId: query.client_id,
          userId: ctx.userId,
          // A SUPER_ADMIN token is fleet-level (tenant-agnostic): it picks the target tenant per MCP
          // call, so it is minted tenant-LESS regardless of which tenant the browser session was on
          // (the /authorize nav carries no x-tenant-id anyway). Tenant users stay bound to their tenant.
          tenantId: ctx.role === "SUPER_ADMIN" ? null : ctx.tenantId,
          redirectUri: query.redirect_uri,
          scopes: granted,
          codeChallenge: query.code_challenge,
          codeChallengeMethod: "S256",
          resource: query.resource ?? null,
        });
        return new Response(null, {
          status: 302,
          headers: {
            location: authorizeRedirect(query.redirect_uri, {
              code,
              state: query.state ?? null,
            }),
          },
        });
      }

      // Otherwise park a pending authorization and hand the user to the SPA consent screen. The code
      // is minted later, FROM THIS stored record, only on explicit approval (see POST /consent).
      const { requestId } = await createPendingAuthorization({
        clientId: query.client_id,
        userId: ctx.userId,
        // Tenant-less for a fleet-level SUPER_ADMIN (per-call tenant targeting); see the skip-consent
        // branch above. The consent screen shows no tenant for such a token (tenantName stays null).
        tenantId: ctx.role === "SUPER_ADMIN" ? null : ctx.tenantId,
        redirectUri: query.redirect_uri,
        scopes: granted,
        codeChallenge: query.code_challenge,
        codeChallengeMethod: "S256",
        resource: query.resource ?? null,
        state: query.state ?? null,
      });
      return new Response(null, {
        status: 302,
        headers: {
          location: `/oauth/consent?req=${encodeURIComponent(requestId)}`,
        },
      });
    },
    {
      detail: {
        ...doc(
          "Authorization endpoint",
          "OAuth 2.1 authorization endpoint, opened by a browser behind the app session: an anonymous visitor signs in first and comes back here. A signed-in visitor goes to the consent screen, or back to the client with a single-use code when the client is first-party or a prior approval covers it.",
        ),
        // The session, or no credential at all: the anonymous visit is the start of the flow and
        // answers 302 to the login. An API key is refused (403), so Bearer is not offered.
        security: [{ sessionCookie: [] }, {}],
        // A browser navigation, which never sends x-tenant-id: the header is not offered.
        ...NO_TENANT_SELECTOR,
      },
      // NOTE: every success path here is a redirect (login, consent, or the client callback), so the
      // 302 is the operation's real contract and belongs in the spec — `errors()` alone would
      // document only the rejections. Body is empty; the destination travels in `Location`.
      response: {
        302: t.Void({
          description:
            "Redirect to the login screen, the only redirect before authentication, to the consent screen, or to the client's registered callback with code, state and iss. The destination is in the `Location` header.",
        }),
        ...errors(
          [
            400,
            "The request is not valid: an unknown client, a redirect_uri outside its list, a response type other than `code`, a missing or non-S256 PKCE challenge, or a `resource` that is not this server's. It is answered here and never redirected to the supplied redirect_uri.",
          ],
          403,
          422,
        ),
      },
      query: t.Object({
        client_id: t.String({
          minLength: 1,
          description: "The registered OAuth client id.",
        }),
        redirect_uri: t.String({
          minLength: 1,
          description:
            "Must exactly match one of the client's registered redirect URIs.",
        }),
        response_type: t.String({
          description: 'Must be "code" (authorization-code flow).',
        }),
        code_challenge: t.Optional(
          t.String({ description: "PKCE code challenge (required; S256)." }),
        ),
        code_challenge_method: t.Optional(
          t.String({ description: 'PKCE method; must be "S256".' }),
        ),
        scope: t.Optional(
          t.String({
            description:
              "Space-separated requested scopes; granted scopes are role-gated.",
          }),
        ),
        state: t.Optional(
          t.String({
            description:
              "Opaque value echoed back on the redirect (CSRF binding).",
          }),
        ),
        resource: t.Optional(
          t.String({
            description: "RFC 8707 resource indicator the token is bound to.",
          }),
        ),
      }),
    },
  )
  // Consent screen data. The SPA fetches this for a pending authorization (parked by /authorize) and
  // renders the approve/deny card. 404 for an unknown/expired/consumed request or one owned by a
  // different user. Also mints the one-time CSRF token the approve/deny POST must echo back.
  .get(
    "/consent/:req",
    async ({ getAuthUser, params }) => {
      // requireAuth already gated; this is defensive (and narrows the type).
      const user = await getAuthUser();
      if (!user) throw new UnauthorizedError();
      // The pending record is bound to a user id, and a key carries its creator's: without this a
      // key could read, and below approve, a consent the person parked from their browser.
      requireSession(user);
      const pending = await getPendingAuthorization(params.req, user.id);
      if (!pending) throw new NotFoundError();
      const csrfToken = await issueConsentCsrf(params.req, user.id);
      if (!csrfToken) throw new NotFoundError();
      const client = await basePrisma.mcpOAuthClient.findUnique({
        where: { clientId: pending.clientId },
        select: { name: true, firstParty: true, dynamicallyRegistered: true },
      });
      let tenantName: string | null = null;
      if (pending.tenantId !== null) {
        try {
          const tenant = await runScoped(
            { tenantId: pending.tenantId, userId: user.id, role: user.role },
            (db) => db.tenant.findFirst({ select: { name: true } }),
          );
          tenantName = tenant?.name ?? null;
        } catch {
          tenantName = null;
        }
      }
      let redirectHost = pending.redirectUri;
      try {
        redirectHost = new URL(pending.redirectUri).host;
      } catch {
        // keep the raw string if it does not parse
      }
      return {
        clientName: client?.name ?? pending.clientId,
        firstParty: client?.firstParty ?? false,
        // "Unverified" ⟺ self-registered AND not promoted to trusted: drives the consent warning.
        unverified:
          (client?.dynamicallyRegistered ?? false) &&
          !(client?.firstParty ?? false),
        redirectUri: pending.redirectUri,
        redirectHost,
        scopes: pending.scopes,
        tenantName,
        accountEmail: user.email,
        csrfToken,
      };
    },
    {
      detail: {
        ...doc(
          "Consent screen data",
          "Returns the details of a pending authorization (client, redirect destination, scopes, tenant, account) for the SPA consent screen, plus a one-time CSRF token. 404 if the request is unknown, expired, already consumed, or owned by a different user.",
        ),
        ...SESSION_ONLY,
        ...NO_TENANT_SELECTOR,
      },
      requireAuth: true,
      response: errors(401, 403, 404),
      params: t.Object({
        req: t.String({
          minLength: 1,
          description: "The opaque pending-authorization id from /authorize.",
        }),
      }),
    },
  )
  // Records the user's consent decision. Verifies the CSRF token and single-use-consumes the pending
  // record; on approve, mints the authorization code FROM THE STORED RECORD (never from this body)
  // and remembers the approval. Returns the redirect URL for the SPA to navigate to.
  .post(
    "/consent/:req",
    async ({ tenantContext, params, body }) => {
      const sessionCtx = tenantContext;
      if (!sessionCtx?.userId) throw new UnauthorizedError();
      requireSession(sessionCtx);
      const userId = sessionCtx.userId;
      // The decision acts in the tenant the request was PARKED for, not the one the console
      // tab has selected: /authorize carries no selector, so it parked under the person's default
      // membership. They still have to belong there, with the role read now.
      let ctx = sessionCtx;
      if (sessionCtx.role !== "SUPER_ADMIN") {
        const parked = await getPendingAuthorization(params.req, userId);
        if (
          parked &&
          parked.tenantId !== null &&
          parked.tenantId !== sessionCtx.tenantId
        ) {
          const role = await roleIn(basePrisma, userId, parked.tenantId);
          if (role !== null)
            ctx = { ...sessionCtx, tenantId: parked.tenantId, role };
        }
      }
      // Mirrors /authorize, which parks a tenant-less pending for a fleet-level SUPER_ADMIN: the
      // console's `X-Tenant-Id` SELECTOR must not decide which trail a decision joins.
      const scopeTenantId = ctx.role === "SUPER_ADMIN" ? null : ctx.tenantId;

      // One transaction for the decision and its audit row, so a granted consent cannot leave
      // no trace. A denial is a mutation too: the consumption is the write, and the row belongs to it.
      const decided = await asPrincipalOn(basePrisma, ctx, async (db) => {
        const pending = await consumePendingAuthorization(
          params.req,
          userId,
          body.csrfToken,
          db,
        );
        if (!pending) throw new NotFoundError();
        // NOTE: the principal changed under the request (the person left the parked tenant, or a
        // fleet administrator was demoted, since /authorize). The row would be filed elsewhere, and
        // consenting on an unattributable trail is worse than refusing.
        if (pending.tenantId !== scopeTenantId) {
          throw new ConflictError(
            "the signed-in principal no longer matches this authorization request",
          );
        }

        if (body.decision === "deny") {
          await auditMutationOn(db, ctx, pending.tenantId, {
            action: "mcp_oauth_consent.deny",
            target: `client:${pending.clientId}`,
            after: { scopes: pending.scopes },
          });
          return {
            redirect: authorizeRedirect(pending.redirectUri, {
              error: "access_denied",
              state: pending.state,
            }),
          };
        }

        const code = await createAuthorizationCode({
          clientId: pending.clientId,
          userId: pending.userId,
          tenantId: pending.tenantId,
          redirectUri: pending.redirectUri,
          scopes: pending.scopes,
          codeChallenge: pending.codeChallenge,
          codeChallengeMethod: pending.codeChallengeMethod,
          resource: pending.resource,
          base: db,
        });
        await upsertApproval(
          pending.userId,
          pending.clientId,
          pending.scopes,
          db,
        );
        await auditMutationOn(db, ctx, pending.tenantId, {
          action: "mcp_oauth_consent.grant",
          target: `client:${pending.clientId}`,
          after: { scopes: pending.scopes },
        });
        return {
          redirect: authorizeRedirect(pending.redirectUri, {
            code,
            state: pending.state,
          }),
        };
      });
      return decided;
    },
    {
      detail: {
        ...doc(
          "Record a consent decision",
          "Approves or denies a pending authorization. Verifies the CSRF token and single-use-consumes the request; on approve, mints the authorization code from the stored record and remembers the approval (revocable). Returns { redirect } for the SPA to navigate to.",
        ),
        ...SESSION_ONLY,
        ...NO_TENANT_SELECTOR,
      },
      requireAuth: true,
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({
        req: t.String({
          minLength: 1,
          description: "The opaque pending-authorization id from /authorize.",
        }),
      }),
      body: t.Object({
        decision: t.Union([t.Literal("approve"), t.Literal("deny")], {
          description: "Whether to approve or deny the authorization.",
        }),
        csrfToken: t.String({
          minLength: 1,
          description: "The CSRF token returned by GET /consent/:req.",
        }),
      }),
    },
  )
  .post(
    "/token",
    async ({ body, set, request, server }) => {
      // RFC 8707: reject a resource indicator that is not our canonical MCP resource id.
      if (!resourceOk(body.resource)) {
        set.status = 400;
        return { error: "invalid_target" };
      }
      if (body.grant_type === "authorization_code") {
        if (!body.code || !body.redirect_uri || !body.code_verifier) {
          set.status = 400;
          return { error: "invalid_request" };
        }
        const r = await exchangeAuthorizationCode({
          code: body.code,
          clientId: body.client_id,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
          resource: body.resource ?? null,
        });
        return toTokenBody(r);
      }
      if (body.grant_type === "refresh_token") {
        if (!body.refresh_token) {
          set.status = 400;
          return { error: "invalid_request" };
        }
        const r = await refreshAccessToken({
          refreshToken: body.refresh_token,
          clientId: body.client_id,
          caller: {
            ip: clientKey(request, server),
            userAgent: request.headers.get("user-agent"),
          },
        });
        return toTokenBody(r);
      }
      set.status = 400;
      return { error: "unsupported_grant_type" };
    },
    {
      detail: {
        ...doc(
          "Token endpoint",
          "OAuth 2.1 token endpoint (public; PKCE is the public-client proof). Exchanges an authorization code or rotates a refresh token. A rotated refresh token presented again before its successor is used gets that same successor; one behind a used successor revokes the grant.",
        ),
        security: [],
      },
      response: { 400: OAuthErrorResponse, ...errors(422) },
      body: t.Object({
        grant_type: t.String({
          description: 'Either "authorization_code" or "refresh_token".',
        }),
        client_id: t.String({
          minLength: 1,
          description: "The registered OAuth client id.",
        }),
        code: t.Optional(
          t.String({
            description: "Authorization code (authorization_code grant).",
          }),
        ),
        redirect_uri: t.Optional(
          t.String({
            description:
              "Must match the one used at /authorize (authorization_code grant).",
          }),
        ),
        code_verifier: t.Optional(
          t.String({
            description:
              "PKCE verifier for the code_challenge (authorization_code grant).",
          }),
        ),
        refresh_token: t.Optional(
          t.String({
            description: "The refresh token to rotate (refresh_token grant).",
          }),
        ),
        resource: t.Optional(
          t.String({
            description: "RFC 8707 resource indicator the token is bound to.",
          }),
        ),
      }),
    },
  );
