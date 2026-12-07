import { expect, test } from "bun:test";

// The document the dev server serves at /api/docs/json, read as `bun openapi:generate` reads it (the
// publish header, so the tenant header carries no Scalar prefill), is the committed openapi.json, field
// for field: the version it declares, every path as written (no trailing slash) and the servers entry.
// Both come out of src/api/lib/openapi-document.ts, and this pins that they do, on both spellings of
// the spec URL.
// A fresh process, as a booted server: the plugin builds the document once, from route schemas that
// Elysia rewrites as other tests in this process compile their validators, so an in-process read
// would depend on which test ran first.
const SERVE = `
const { default: app } = await import("@/app");
const { OPENAPI_PUBLISH_HEADER } = await import("@/api/lib/openapi");
const read = async (url) => {
  const res = await app.handle(new Request(url, { headers: { [OPENAPI_PUBLISH_HEADER]: "1" } }));
  return { status: res.status, body: await res.json() };
};
const plain = await read("http://localhost/api/docs/json");
const slashed = await read("http://localhost/api/docs/json/");
await Bun.write(Bun.stdout, JSON.stringify({ ...plain, slashed }));
process.exit(0);
`;

test("GET /api/docs/json serves the committed openapi.json", async () => {
  const child = Bun.spawn([process.execPath, "-e", SERVE], {
    // Not this process's environment: the test preload sets switches (an in-memory mailer) that only
    // the suite accepts. The child reads the checkout's .env like the generator does.
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "development",
      LOG_LEVEL: "warn",
      CLIENT_CHANNEL_ENABLED: "false",
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const {
    status,
    body: served,
    slashed,
  } = JSON.parse(out) as {
    status: number;
    body: { openapi: string; paths: Record<string, unknown> };
    slashed: { status: number; body: unknown };
  };
  expect(status).toBe(200);
  expect(slashed.status).toBe(200);
  expect(slashed.body).toEqual(served);
  const committed = await Bun.file("openapi.json").json();
  expect(served.openapi).toBe(committed.openapi);
  expect(Object.keys(served.paths).filter((p) => p.endsWith("/"))).toEqual([]);
  expect(served).toEqual(committed);
}, 60_000);
