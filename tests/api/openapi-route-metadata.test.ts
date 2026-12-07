import { describe, expect, test } from "bun:test";
import {
  declareTenantHeader,
  fileBodiesAsMultipart,
  NO_TENANT_SELECTOR,
  OPENAPI_PUBLISH_HEADER,
  TENANT_SELECTOR_KEY,
} from "@/api/lib/openapi";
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
  requestBody?: { content?: Record<string, unknown> };
};
type Spec = {
  security?: unknown[];
  paths: Record<string, Record<string, Operation>>;
};

async function spec(published: boolean): Promise<Spec> {
  const res = await app.handle(
    new Request("http://localhost/api/docs/json", {
      headers: published ? { [OPENAPI_PUBLISH_HEADER]: "1" } : {},
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Spec;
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
      // read the tenant context; a helper that does it for the handler hides it from this check.
      source: String(route.handler),
      op,
      security: op.security ?? doc.security ?? [],
    });
  }
  return out;
}

const hasTenantHeader = (op: Operation) =>
  (op.parameters ?? []).some(
    (p) => p.name === "x-tenant-id" && p.in === "header",
  );

describe("the published OpenAPI document", () => {
  test("a route that refuses an API key declares only the session", async () => {
    const routes = await routesWithOperations();
    const sessionOnly = routes.filter((r) =>
      r.source.includes("requireSession("),
    );
    expect(sessionOnly.length).toBeGreaterThan(0);
    expect(
      sessionOnly
        .filter(
          (r) =>
            JSON.stringify(r.security) !==
            JSON.stringify([{ sessionCookie: [] }]),
        )
        .map((r) => r.label),
    ).toEqual([]);
    for (const label of [
      "POST /v1/api-keys",
      "POST /v1/api-keys/fleet",
      "POST /admin/super-admins",
    ])
      expect(sessionOnly.map((r) => r.label)).toContain(label);
  });

  test("the tenant header is declared only where the handler runs in a tenant", async () => {
    const routes = await routesWithOperations();
    const misplaced = routes
      .filter((r) => hasTenantHeader(r.op))
      .filter(
        (r) => r.security.length === 0 || !r.source.includes("tenantContext"),
      )
      .map((r) => r.label);
    expect(misplaced).toEqual([]);
    // and it is there on the tenant's own routes
    const labels = routes
      .filter((r) => hasTenantHeader(r.op))
      .map((r) => r.label);
    expect(labels).toContain("GET /v1/agents");
    expect(labels).toContain("POST /v1/api-keys");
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

  // The committed copy, since the media types are normalized by `bun openapi:generate`.
  test("a file upload is published as multipart/form-data only", async () => {
    const doc = (await Bun.file(
      new URL("../../openapi.json", import.meta.url),
    ).json()) as Spec;
    const uploads = Object.entries(doc.paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([, op]) =>
          JSON.stringify(op.requestBody?.content ?? {}).includes('"binary"'),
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
  });
  // Bug it catches: the MCP transport published as unauthenticated, so a reader sends no token.
  test("the MCP transport takes a Bearer token and not the cookie", async () => {
    const doc = await spec(true);
    const op = (doc.paths["/v1/mcp/"] ?? doc.paths["/v1/mcp"])?.post;
    expect(op?.security).toEqual([{ bearerToken: [] }]);
    expect(hasTenantHeader(op as Operation)).toBe(false);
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
    const plain = { type: "object", properties: { name: { type: "string" } } };
    const out = fileBodiesAsMultipart({
      paths: { "/up": { post: body(file) }, "/json": { post: body(plain) } },
    }) as { paths: Record<string, { post: ReturnType<typeof body> }> };
    expect(out.paths["/up"].post.requestBody).toEqual({
      required: true,
      content: { "multipart/form-data": { schema: file } },
    });
    expect(out.paths["/json"].post).toEqual(body(plain));
  });
});
