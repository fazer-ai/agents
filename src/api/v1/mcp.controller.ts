import { Elysia, t } from "elysia";
import {
  doc,
  errors,
  jsonResponse,
  NO_TENANT_SELECTOR,
  successResponses,
} from "@/api/lib/openapi";
import config from "@/config";
import { verifyApiKey } from "@/modules/api-keys/verify";
import {
  mcpPrincipalFromApiKey,
  verifyAccessToken,
} from "@/modules/mcp/oauth/tokens";
import { handleMcpRequest } from "@/modules/mcp/server";

// The MCP transport endpoint. Authenticated by its OWN OAuth Bearer token (NOT the app cookie) —
// verifyAccessToken re-resolves the principal on every request. As an ALTERNATIVE (OAuth stays the
// default, discoverable path), a per-tenant API key (Bearer fazerai_…) is also accepted: it maps to an
// MCP principal scoped mcp:read+mcp:write (never mcp:admin). A missing/invalid token returns 401 with
// the RFC 9728 resource-metadata pointer so a client can discover the OAuth server.
// This path is exempt from the global per-IP rate limit (isMcpTransport in middlewares/rateLimit);
// per-token throttling is single-replica for the MVP.

function bearer(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
}

// What the transport answers with `enableJsonResponse` (src/modules/mcp/server.ts): a JSON-RPC 2.0
// response to a request, or a batch of them, and 202 with no body when the message was only
// notifications or responses.
const JsonRpcResponse = t.Object(
  {
    jsonrpc: t.Literal("2.0"),
    id: t.Union([t.String(), t.Number(), t.Null()]),
    result: t.Optional(
      t.Record(t.String(), t.Unknown(), {
        description: "The method's result, present when it succeeded.",
      }),
    ),
    error: t.Optional(
      t.Object(
        {
          code: t.Number(),
          message: t.String(),
          data: t.Optional(t.Unknown()),
        },
        { description: "The JSON-RPC error, present when the method failed." },
      ),
    ),
  },
  { description: "A JSON-RPC 2.0 response." },
);

export const mcpController = new Elysia({
  prefix: "/v1/mcp",
  tags: ["MCP"],
})
  .post(
    "/",
    async ({ request, set }) => {
      const token = bearer(request);
      let principal = token ? await verifyAccessToken(token) : null;
      // OAuth access token is the default; fall back to a per-tenant API key (Bearer).
      if (!principal && token) {
        const apiPrincipal = await verifyApiKey(token);
        if (apiPrincipal) principal = mcpPrincipalFromApiKey(apiPrincipal);
      }
      if (!principal) {
        set.status = 401;
        set.headers["WWW-Authenticate"] =
          `Bearer resource_metadata="${config.publicUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`;
        return { error: "invalid_token" };
      }
      return handleMcpRequest(request, principal);
    },
    {
      detail: {
        ...doc(
          "MCP transport endpoint",
          "Model Context Protocol transport, authenticated by its own OAuth Bearer token, not the app cookie. A missing or invalid token returns 401 with the RFC 9728 resource-metadata pointer. The tenant comes from the token, and a fleet principal picks it per call in a tool's `tenant` argument, not with `x-tenant-id`.",
        ),
        // A Bearer token (an MCP OAuth access token or an API key), never the cookie. The tenant
        // comes from the token, or from the `tenant` argument of a tool for a fleet key.
        security: [{ bearerToken: [] }],
        ...NO_TENANT_SELECTOR,
        ...successResponses({
          200: jsonResponse(
            "The JSON-RPC response to the request, or the array of responses to a batch.",
            t.Union([JsonRpcResponse, t.Array(JsonRpcResponse)]),
          ),
          202: {
            description:
              "Accepted: the message carried only notifications or responses, which get no reply.",
          },
        }),
      },
      response: errors(401),
    },
  )
  // NOTE: This Streamable HTTP transport is stateless and tools-only (no server-initiated messages),
  // so the OPTIONAL GET SSE stream (server-to-client) and DELETE session teardown are not offered.
  // Per the MCP spec we answer 405 + `Allow: POST`. Without these routes a client that probes GET to
  // open the stream falls through to the /api/* 404 guard (app.ts) and reconnects in a tight loop.
  .get(
    "/",
    ({ set }) => {
      set.status = 405;
      set.headers.Allow = "POST";
      return { error: "method_not_allowed" };
    },
    // Out of the published spec: the route only ever answers 405, so there is no success to
    // document, and a client of the reference has nothing to call here.
    { detail: { hide: true } },
  )
  .delete(
    "/",
    ({ set }) => {
      set.status = 405;
      set.headers.Allow = "POST";
      return { error: "method_not_allowed" };
    },
    { detail: { hide: true } },
  );
