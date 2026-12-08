import { type DocumentDecoration, Elysia, t } from "elysia";
import {
  doc,
  errors,
  jsonResponse,
  MCP_SECURITY_SCHEME,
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

// What a client posts, as the SDK's `JSONRPCMessageSchema` accepts it: a request (with `id`), a
// notification (without), or the result or error answering a request of the server. Published in
// the spec only: the transport validates the message itself, so the route declares no body schema.
// `t.Integer` in Elysia also takes a numeric string, which the SDK refuses.
const JsonInteger = t.Unsafe<number>({ type: "integer" });
const RequestId = t.Union([t.String(), JsonInteger]);
const JsonRpcMessage = t.Union(
  [
    t.Object(
      {
        jsonrpc: t.Literal("2.0"),
        id: t.Optional(RequestId),
        method: t.String({
          description:
            "The MCP method, such as `initialize`, `tools/list` or `tools/call`.",
        }),
        params: t.Optional(t.Record(t.String(), t.Unknown())),
      },
      {
        additionalProperties: false,
        description: "A request, or a notification when `id` is absent.",
      },
    ),
    t.Object(
      {
        jsonrpc: t.Literal("2.0"),
        id: RequestId,
        result: t.Record(t.String(), t.Unknown()),
      },
      { additionalProperties: false, description: "A result." },
    ),
    t.Object(
      {
        jsonrpc: t.Literal("2.0"),
        id: t.Optional(RequestId),
        error: t.Object({
          code: JsonInteger,
          message: t.String(),
          data: t.Optional(t.Unknown()),
        }),
      },
      { additionalProperties: false, description: "An error." },
    ),
  ],
  { description: "A JSON-RPC 2.0 message." },
);

// The schema slot of a request body in Elysia's types, which are OpenAPI 3.0's. The published
// document is 3.1 (src/api/lib/openapi-document.ts), where `const` and `type: "null"` are legal.
type BodySchema = Extract<
  NonNullable<DocumentDecoration["requestBody"]>,
  { content: unknown }
>["content"][string]["schema"];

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
          "Model Context Protocol transport (Streamable HTTP, stateless), authenticated by its own Bearer token, not the app cookie. A missing or invalid token returns 401 with the RFC 9728 resource-metadata pointer. A principal bound to a tenant acts in it, and a fleet principal, key or OAuth grant, names the tenant in a tool's `tenant` argument.",
        ),
        // The transport's own Bearer scheme (an MCP OAuth access token or an API key), never the
        // cookie and never the REST scheme, which reads only an API key.
        security: [{ [MCP_SECURITY_SCHEME]: [] }],
        requestBody: {
          required: true,
          description:
            "A JSON-RPC 2.0 message, or a batch of at most 100, as the MCP client sends it. `Accept` must list both `application/json` and `text/event-stream`, or the transport answers 406.",
          content: {
            "application/json": {
              schema: t.Union([
                JsonRpcMessage,
                t.Array(JsonRpcMessage, { maxItems: 100 }),
              ]) as unknown as BodySchema,
              example: { jsonrpc: "2.0", id: 1, method: "tools/list" },
            },
          },
        },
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
