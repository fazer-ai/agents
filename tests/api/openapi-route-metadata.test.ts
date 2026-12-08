import { describe, expect, test } from "bun:test";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import Ajv2020 from "ajv/dist/2020";
import {
  declareTenantHeader,
  fileBodiesAsMultipart,
  HEADER_PARAMETERS_KEY,
  inlinedComponents,
  MCP_SECURITY_SCHEME,
  NO_TENANT_SELECTOR,
  OPENAPI_PUBLISH_HEADER,
  servedSpecResponse,
  TENANT_SELECTOR_KEY,
} from "@/api/lib/openapi";
import {
  CHATWOOT_DELIVERY_HEADER,
  CHATWOOT_SIGNATURE_HEADER,
  CHATWOOT_TIMESTAMP_HEADER,
} from "@/modules/chatwoot/signing";
import { CATALOG } from "@/modules/integrations/catalog";
import {
  DEFAULT_SIGNATURE_HEADER,
  DEFAULT_STATIC_HEADER,
} from "@/modules/webhooks/inbound/auth";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// What the spec says about who can call an operation and how: the session-only routes, the tenant
// header, and the media type of a file upload. Each claim is checked against the routes themselves,
// so a new route that refuses an API key, ignores the tenant, or takes a file cannot be published
// with the wrong metadata.
setupPrismaMock();
const app = (await import("@/app")).default;

type Operation = {
  security?: unknown[];
  parameters?: { name?: string; in?: string; required?: boolean }[];
  requestBody?: { required?: boolean; content?: Record<string, unknown> };
};
type Spec = {
  security?: unknown[];
  components?: { securitySchemes?: Record<string, unknown> };
  paths: Record<string, Record<string, Operation>>;
};

async function spec(published: boolean): Promise<Spec> {
  const res = await app.handle(
    new Request("http://localhost/api/docs/json", {
      headers: published ? { [OPENAPI_PUBLISH_HEADER]: "1" } : {},
    }),
  );
  expect(res.status).toBe(200);
  // the shared errors and tenant header in place, where each operation points at them
  return inlinedComponents((await res.json()) as Spec);
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

// Each REST route with its handler and the operation the spec publishes for it.
async function routesWithOperations(): Promise<
  { label: string; source: string; op: Operation; security: unknown[] }[]
> {
  const doc = await spec(true);
  const out = [];
  for (const route of app.routes) {
    if (!HTTP_METHODS.has(route.method) || !route.path.startsWith("/api/"))
      continue;
    // The served document keeps a group index route's trailing slash (`/v1/agents/`); the
    // published copy drops it (scripts/build-openapi.ts), so the label uses the published spelling.
    const served = route.path.slice(4).replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const path =
      served !== "/" && served.endsWith("/") ? served.slice(0, -1) : served;
    const method = route.method.toLowerCase();
    const op = doc.paths[served]?.[method] ?? doc.paths[path]?.[method];
    if (!op) continue;
    out.push({
      label: `${route.method} ${path}`,
      // NOTE: the handler's own text, read only to find which routes call `requireSession` or
      // go through `sessionOf`, the passkeys helper that calls it.
      source: String(route.handler),
      op,
      security: op.security ?? doc.security ?? [],
    });
  }
  return out;
}

// A schema node with `format: "binary"`, the shape a `t.File` takes.
const hasBinary = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(hasBinary)
    : node !== null && typeof node === "object"
      ? (node as Record<string, unknown>).format === "binary" ||
        Object.values(node).some(hasBinary)
      : false;

const hasTenantHeader = (op: Operation) =>
  (op.parameters ?? []).some(
    (p) => p.name === "x-tenant-id" && p.in === "header",
  );

describe("the published OpenAPI document", () => {
  test("a route that refuses an API key declares only the session", async () => {
    const routes = await routesWithOperations();
    const sessionOnly = routes.filter(
      (r) =>
        r.source.includes("requireSession(") || r.source.includes("sessionOf("),
    );
    expect(sessionOnly.length).toBeGreaterThan(0);
    // the session, and nothing an API key could answer; an anonymous alternative (`{}`) only on
    // the OAuth authorization page, which takes a visitor without one
    const anonymousAllowed = new Set(["GET /v1/mcp/oauth/authorize"]);
    expect(
      sessionOnly
        .filter(
          (r) =>
            JSON.stringify(r.security) !==
            JSON.stringify(
              anonymousAllowed.has(r.label)
                ? [{ sessionCookie: [] }, {}]
                : [{ sessionCookie: [] }],
            ),
        )
        .map((r) => r.label),
    ).toEqual([]);
    for (const label of [
      "POST /v1/api-keys",
      "POST /v1/api-keys/fleet",
      "POST /admin/super-admins",
      "GET /auth/passkeys",
    ])
      expect(sessionOnly.map((r) => r.label)).toContain(label);
  });

  // The header picks the tenant of a fleet key or SUPER_ADMIN session and the membership (and role)
  // of a person in several tenants. It is left off only where it picks no tenant: the caller's own
  // account, the creation of a tenant, a SUPER_ADMIN route on the instance itself, and an operation
  // that authenticates by other means.
  const NO_TENANT = new Set([
    "GET /v1/mcp/me/connections",
    "DELETE /v1/mcp/me/connections/{clientId}",
    "GET /v1/mcp/oauth/authorize",
    "POST /v1/tenants",
    "DELETE /v1/tenants/{id}",
    "PATCH /auth/password",
    "GET /auth/passkeys",
    "POST /auth/passkeys/register/options",
    "POST /auth/passkeys/register",
    "GET /auth/passkeys/offer",
    "POST /auth/passkeys/offer/dismiss",
    "PATCH /auth/passkeys/{passkeyId}",
    "DELETE /auth/passkeys/{passkeyId}",
    "POST /realtime/notify-me",
    "GET /updates",
    "PATCH /v1/branding",
    "PUT /v1/branding/asset/{kind}/{variant}",
    "DELETE /v1/branding/asset/{kind}/{variant}",
    "GET /admin/tenants",
    "GET /admin/super-admins/preview",
    "POST /admin/super-admins",
    "GET /v1/mcp/admin/connection",
    "GET /v1/mcp/admin/clients",
    "POST /v1/mcp/admin/clients",
    "PATCH /v1/mcp/admin/clients/{clientId}",
    "DELETE /v1/mcp/admin/clients/{clientId}",
    "GET /v1/mcp/admin/tokens",
    "DELETE /v1/mcp/admin/tokens/{jti}",
    "GET /v1/mcp/admin/approvals",
    "DELETE /v1/mcp/admin/approvals/{id}",
    "POST /v1/mcp",
    "GET /v1/meta",
    "GET /v1/conversations/chatwoot-link",
    "GET /v1/api-keys/fleet",
    "POST /v1/api-keys/fleet",
    "DELETE /v1/api-keys/fleet/{id}",
    "GET /v1/mcp/oauth/consent/{req}",
    "POST /v1/mcp/oauth/consent/{req}",
    "GET /v1/instance-health",
    "GET /v1/instance-health/database",
    "GET /v1/instance-health/channels",
    "POST /v1/instance-health/channels",
    "PATCH /v1/instance-health/channels/{id}",
    "DELETE /v1/instance-health/channels/{id}",
    "POST /v1/instance-health/channels/{id}/test",
    "GET /v1/instance-health/thresholds",
    "PUT /v1/instance-health/thresholds/{signal}",
    "DELETE /v1/instance-health/thresholds/{signal}",
  ]);
  const withoutTenant = (label: string) =>
    NO_TENANT.has(label) || label.includes(" /d/");

  test("the tenant header is declared exactly where it picks the tenant", async () => {
    const routes = await routesWithOperations();
    const authenticated = routes.filter((r) => r.security.length > 0);
    expect(
      routes
        .filter((r) => hasTenantHeader(r.op))
        .filter((r) => r.security.length === 0 || withoutTenant(r.label))
        .map((r) => r.label),
    ).toEqual([]);
    expect(
      authenticated
        .filter((r) => !hasTenantHeader(r.op) && !withoutTenant(r.label))
        .map((r) => r.label),
    ).toEqual([]);
    // every listed exception is a real authenticated operation, so a renamed route cannot hide
    const labels = authenticated.map((r) => r.label);
    expect([...NO_TENANT].filter((l) => !labels.includes(l))).toEqual([]);
    // a person in two tenants reaches the second one's record only through the header
    for (const label of [
      "GET /v1/tenants/{id}",
      "PATCH /v1/tenants/{id}",
      "GET /v1/agents",
      "POST /admin/invitations",
      "PATCH /auth/me",
      "GET /v1/mcp/me/info",
    ])
      expect(
        hasTenantHeader(routes.find((r) => r.label === label)?.op ?? {}),
      ).toBe(true);
  });

  // Bug it catches: the authorization endpoint published as session-only, so a reader (or a
  // generated client) takes the anonymous first visit, which answers 302 to the login, as refused.
  test("the OAuth authorization endpoint takes an anonymous visitor, never an API key", async () => {
    const routes = await routesWithOperations();
    const op = routes.find((r) => r.label === "GET /v1/mcp/oauth/authorize");
    expect(op?.security).toEqual([{ sessionCookie: [] }, {}]);
  });

  // Bug it catches: `GET /auth/me` published as anonymous-only, so a person in two tenants is not
  // offered the header that picks which membership (tenant, name and role) the answer describes.
  test("GET /auth/me is optionally authenticated and takes the tenant header", async () => {
    const routes = await routesWithOperations();
    const op = routes.find((r) => r.label === "GET /auth/me");
    // anonymous or the session: the header picks nothing for an API key (a tenant key keeps its
    // tenant, a fleet key reports none), so Bearer is not offered next to it
    expect(op?.security).toEqual([{}, { sessionCookie: [] }]);
    expect(hasTenantHeader(op?.op ?? {})).toBe(true);
  });

  // Bug it catches: the OAuth authorization page, a browser navigation that never sends the header,
  // published with x-tenant-id once it gained an anonymous alternative.
  test("GET /auth/me is the only operation open to an anonymous caller that takes the tenant header", async () => {
    for (const published of [true, false]) {
      const doc = await spec(published);
      const withHeader = Object.entries(doc.paths).flatMap(([path, item]) =>
        Object.entries(item)
          .filter(([, op]) => {
            const security = (op.security ?? doc.security ?? []) as object[];
            const anonymous =
              security.length === 0 ||
              security.some((s) => Object.keys(s).length === 0);
            return anonymous && hasTenantHeader(op);
          })
          .map(([method]) => `${method.toUpperCase()} ${path}`),
      );
      expect(withHeader).toEqual(["GET /auth/me"]);
    }
  });

  test("both spellings of the spec URL carry the same metadata", async () => {
    const at = async (url: string) =>
      (
        await app.handle(
          new Request(url, { headers: { [OPENAPI_PUBLISH_HEADER]: "1" } }),
        )
      ).text();
    const plain = await at("http://localhost/api/docs/json");
    expect(await at("http://localhost/api/docs/json/")).toBe(plain);
    expect(plain).not.toContain(TENANT_SELECTOR_KEY);
  });

  test("the tenant header is optional, with no value, and the opt-out key never leaks", async () => {
    const doc = await spec(true);
    const text = JSON.stringify(doc);
    expect(text).not.toContain(TENANT_SELECTOR_KEY);
    for (const [path, item] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(item))
        for (const p of op.parameters ?? [])
          if (p.name === "x-tenant-id")
            expect({ at: `${method} ${path}`, ...p }).toEqual({
              at: `${method} ${path}`,
              name: "x-tenant-id",
              in: "header",
              required: false,
              description: expect.stringContaining("fleet API key"),
              schema: { type: "string" },
            } as never);
  });

  test("the development spec prefills the tenant header for Scalar", async () => {
    const paths = (await spec(false)).paths;
    const op = (paths["/v1/agents/"] ?? paths["/v1/agents"])?.get;
    expect(op).toBeDefined();
    const header = (op?.parameters ?? []).find(
      (p) => p.name === "x-tenant-id",
    ) as Record<string, unknown> | undefined;
    expect(header).toMatchObject({
      required: true,
      schema: { default: "1" },
      example: "1",
    });
  });

  // Bug it catches: an optionally authenticated operation (GET /auth/me) prefilled with tenant 1,
  // so the default "Try it" of a member outside tenant 1 gets a 403 instead of their membership.
  test("the development spec leaves the tenant header unset where auth is optional", async () => {
    const paths = (await spec(false)).paths;
    const op = (paths["/auth/me"] ?? paths["/auth/me/"])?.get;
    const header = (op?.parameters ?? []).find(
      (p) => p.name === "x-tenant-id",
    ) as Record<string, unknown> | undefined;
    expect(header).toBeDefined();
    expect(header?.required).toBe(false);
    expect(header && "example" in header).toBe(false);
    expect(JSON.stringify(header?.schema)).toBe(
      JSON.stringify({ type: "string" }),
    );
  });

  // Bug it catches: the development spec requiring x-tenant-id (prefilled with 1) on an operation
  // whose path already names the tenant, against the header's own description.
  test("the development spec leaves the tenant header unset where the path names the tenant", async () => {
    const paths = (await spec(false)).paths;
    for (const method of ["get", "patch"] as const) {
      const op = paths["/v1/tenants/{id}"]?.[method];
      const header = (op?.parameters ?? []).find(
        (p) => p.name === "x-tenant-id",
      ) as Record<string, unknown> | undefined;
      expect(header).toBeDefined();
      expect(header?.required).toBe(false);
      expect(header && "example" in header).toBe(false);
    }
  });

  // Both documents: the one Scalar shows in development and the published one.
  test("a file upload is published as multipart/form-data only", async () => {
    for (const published of [true, false]) {
      const doc = await spec(published);
      const uploads = Object.entries(doc.paths).flatMap(([path, item]) =>
        Object.entries(item)
          .filter(([, op]) =>
            Object.values(op.requestBody?.content ?? {}).some(hasBinary),
          )
          .map(([method, op]) => ({
            label: `${method.toUpperCase()} ${path}`,
            types: Object.keys(op.requestBody?.content ?? {}),
          })),
      );
      expect(uploads.map((u) => u.label)).toContain(
        "POST /v1/tenant-settings/company/logo",
      );
      expect(
        uploads.filter((u) => u.types.join() !== "multipart/form-data"),
      ).toEqual([]);
      const multipart = doc.paths["/v1/tenant-settings/company/logo"]?.post
        ?.requestBody?.content?.["multipart/form-data"] as
        | { schema: { properties: { file: Record<string, unknown> } } }
        | undefined;
      const file = multipart?.schema.properties.file ?? {};
      expect(file).toMatchObject({ type: "string", format: "binary" });
      expect("default" in file).toBe(false);
    }
  });

  // Bug it catches: the MCP transport published as unauthenticated, or under the REST API key's
  // scheme, so a reference reader is offered no token or the wrong one, and a REST client is told
  // an MCP OAuth token works there (REST only reads API keys).
  test("the MCP transport takes its own Bearer scheme, which no REST operation takes", async () => {
    const doc = await spec(true);
    const op = (doc.paths["/v1/mcp/"] ?? doc.paths["/v1/mcp"])?.post;
    expect(op?.security).toEqual([{ [MCP_SECURITY_SCHEME]: [] }]);
    expect(hasTenantHeader(op as Operation)).toBe(false);
    expect(
      doc.components?.securitySchemes?.[MCP_SECURITY_SCHEME],
    ).toMatchObject({ type: "http", scheme: "bearer" });
    const others = Object.entries(doc.paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(
          ([method, o]) =>
            (o.security ?? doc.security ?? []).some(
              (r) =>
                typeof r === "object" &&
                r !== null &&
                MCP_SECURITY_SCHEME in (r as object),
            ) && `${method} ${path.replace(/\/$/, "")}` !== "post /v1/mcp",
        )
        .map(([method]) => `${method} ${path}`),
    );
    expect(others).toEqual([]);
    expect(
      (doc.security ?? []).some(
        (r) =>
          typeof r === "object" &&
          r !== null &&
          MCP_SECURITY_SCHEME in (r as object),
      ),
    ).toBe(false);
  });

  // Bug it catches: the transport with no request body, so a generated client or curl sends
  // nothing a JSON-RPC server can answer.
  test("the MCP transport declares the JSON-RPC body it reads", async () => {
    const doc = await spec(true);
    const op = (doc.paths["/v1/mcp/"] ?? doc.paths["/v1/mcp"])?.post;
    const media = op?.requestBody?.content?.["application/json"] as
      | { schema?: Record<string, unknown>; example?: unknown }
      | undefined;
    expect(op?.requestBody?.required).toBe(true);
    const validate = new Ajv2020({ strict: false }).compile(
      media?.schema ?? {},
    );
    expect(media?.example).toBeDefined();
    expect(validate(media?.example)).toBe(true);
    // the spec agrees with the schema the transport parses with, both ways
    const samples: unknown[] = [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "x" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } },
      { jsonrpc: "2.0", error: { code: -32700, message: "parse" } },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: [] },
      { jsonrpc: "2.0", id: null, method: "tools/list" },
      { jsonrpc: "2.0", id: 1.5, method: "tools/list" },
      { jsonrpc: "1.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "2.0", id: 1, method: "tools/list", extra: true },
      { jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "x" } },
    ];
    for (const sample of samples) {
      expect([sample, validate(sample)]).toEqual([
        sample,
        JSONRPCMessageSchema.safeParse(sample).success,
      ]);
    }
    const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect(validate([request, samples[2]])).toBe(true);
    expect(validate([])).toBe(true);
    expect(validate(Array.from({ length: 100 }, () => request))).toBe(true);
    expect(validate(Array.from({ length: 101 }, () => request))).toBe(false);
  });

  // Bug it catches: a signed webhook published with only its route token, so the reference offers
  // no field for the signature and every request it builds answers 401; or a header published
  // under a name the verifier does not read.
  test("the signed webhooks declare the headers their verifiers read, and a body", async () => {
    const doc = await spec(true);
    const header = (op: Operation | undefined, name: string) =>
      (op?.parameters ?? []).find((p) => p.in === "header" && p.name === name);
    const chatwoot = doc.paths["/v1/chatwoot/webhook/{routeToken}"]?.post;
    expect(header(chatwoot, CHATWOOT_SIGNATURE_HEADER)?.required).toBe(true);
    expect(header(chatwoot, CHATWOOT_TIMESTAMP_HEADER)?.required).toBe(true);
    expect(header(chatwoot, CHATWOOT_DELIVERY_HEADER)?.required).toBe(false);
    expect(chatwoot?.requestBody?.required).toBe(true);
    expect(chatwoot?.requestBody?.content?.["application/json"]).toBeDefined();

    const inbound = doc.paths["/v1/integrations/inbound/{routeToken}"]?.post;
    expect(header(inbound, DEFAULT_SIGNATURE_HEADER)?.required).toBe(false);
    expect(header(inbound, DEFAULT_STATIC_HEADER)?.required).toBe(false);
    const asaas = CATALOG.find((e) => e.catalogType === "ASAAS");
    expect(header(inbound, asaas?.inboundAuthHeader ?? "")?.required).toBe(
      false,
    );

    for (const op of [chatwoot, inbound]) {
      expect(
        (op?.parameters ?? []).some(
          (p) => p.in === "path" && p.name === "routeToken",
        ),
      ).toBe(true);
    }
    expect(JSON.stringify(doc)).not.toContain(HEADER_PARAMETERS_KEY);
  });
});

describe("declareTenantHeader", () => {
  const generated = () => ({
    security: [{ bearerToken: [] }],
    paths: {
      "/a": {
        get: {},
        post: { ...(NO_TENANT_SELECTOR as object) },
        put: { security: [] },
        patch: { parameters: [{ name: "x-tenant-id", in: "header" }] },
      },
      "/w": { ws: { ...(NO_TENANT_SELECTOR as object) } },
    },
  });

  test("declares it on authenticated operations that did not opt out, and leaves the input alone", () => {
    const input = generated();
    const out = declareTenantHeader(input, { prefill: false });
    const names = (op: { parameters?: { name: string }[] }) =>
      (op.parameters ?? []).map((p) => p.name);
    expect(names(out.paths["/a"].get as never)).toEqual(["x-tenant-id"]);
    expect(names(out.paths["/a"].post as never)).toEqual([]);
    expect(names(out.paths["/a"].put as never)).toEqual([]);
    expect(names(out.paths["/a"].patch as never)).toEqual(["x-tenant-id"]);
    expect(JSON.stringify(out)).not.toContain(TENANT_SELECTOR_KEY);
    expect(input).toEqual(generated());
  });
});

describe("fileBodiesAsMultipart", () => {
  test("a body with a file keeps only multipart, any other body is left as it is", () => {
    const body = (schema: object) => ({
      requestBody: {
        required: true,
        content: {
          "application/json": { schema },
          "application/x-www-form-urlencoded": { schema },
          "multipart/form-data": { schema },
        },
      },
    });
    const file = {
      type: "object",
      properties: { file: { type: "string", format: "binary" } },
    };
    // a property named "binary" and an enum value "binary" are not files
    const plain = {
      type: "object",
      properties: {
        binary: { type: "string" },
        kind: { type: "string", enum: ["binary", "text"] },
      },
    };
    const out = fileBodiesAsMultipart({
      paths: { "/up": { post: body(file) }, "/json": { post: body(plain) } },
    }) as {
      paths: Record<
        string,
        {
          post: {
            requestBody: {
              required: boolean;
              content: Record<string, unknown>;
            };
          };
        }
      >;
    };
    expect(out.paths["/up"]?.post.requestBody).toEqual({
      required: true,
      content: { "multipart/form-data": { schema: file } },
    });
    expect(out.paths["/json"]?.post).toEqual(body(plain));
  });
});

describe("servedSpecResponse", () => {
  const request = new Request("http://localhost/api/docs/json");

  test("a Response on the spec path, such as the rate limiter's 429, passes through untouched", () => {
    const refusal = new Response(
      JSON.stringify({ error: "Rate limit exceeded." }),
      {
        status: 429,
        headers: { "retry-after": "60", "content-type": "application/json" },
      },
    );
    expect(servedSpecResponse(refusal, request)).toBeUndefined();
    expect(refusal.status).toBe(429);
    expect(refusal.headers.get("retry-after")).toBe("60");
  });

  test("a body that is not an OpenAPI document passes through untouched", () => {
    expect(servedSpecResponse({ error: "boom" }, request)).toBeUndefined();
    expect(servedSpecResponse("text", request)).toBeUndefined();
  });

  test("the generated document is transformed", () => {
    const spec = {
      openapi: "3.0.3",
      paths: { "/a": { get: { security: [{ bearerToken: [] }] } } },
    };
    const out = servedSpecResponse(spec, request) as {
      paths: { "/a": { get: { parameters?: unknown[] } } };
      components: { parameters: Record<string, { name: string }> };
    };
    expect(out.paths["/a"].get.parameters).toEqual([
      { $ref: "#/components/parameters/TenantId" },
    ]);
    expect(out.components.parameters.TenantId?.name).toBe("x-tenant-id");
  });
});
