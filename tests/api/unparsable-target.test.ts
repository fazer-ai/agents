import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { connect } from "node:net";
import logger from "@/api/lib/logger";
import EN_CATALOG from "@/api/locales/en.json";
import { buildApp } from "@/app";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// A request whose target `new URL` refuses (HTTP/1.1 with an empty `Host`) cannot be built with
// `new Request`, so it goes over a raw socket to a listening `buildApp()`, as a client would send
// it. A real `Bun.serve` needs Bun's own Response and Headers, which happy-dom replaces.
setupPrismaMock();
const nativeGlobals = globalThis as unknown as {
  BunResponse: typeof Response;
  BunHeaders: typeof Headers;
};
const happyResponse = globalThis.Response;
const happyHeaders = globalThis.Headers;
const BUILD = { version: "9.9.3", buildId: "9.9.3+t" };
let port = 0;
let stopServer: (() => void) | undefined;
beforeAll(async () => {
  (globalThis as { Response: typeof Response }).Response =
    nativeGlobals.BunResponse;
  (globalThis as { Headers: typeof Headers }).Headers =
    nativeGlobals.BunHeaders;
  const app = await buildApp({ build: BUILD });
  app.get("/__target/ok", () => "ok");
  const listening = app.listen({
    port: 0,
    hostname: "127.0.0.1",
  }) as unknown as {
    server: { port: number; stop(force: boolean): void };
  };
  port = listening.server.port;
  stopServer = () => listening.server.stop(true);
});
afterAll(() => {
  stopServer?.();
  (globalThis as { Response: typeof Response }).Response = happyResponse;
  (globalThis as { Headers: typeof Headers }).Headers = happyHeaders;
});

function raw(
  head: string,
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => {
      const status = Number(data.match(/^HTTP\/1\.1 (\d{3})/)?.[1] ?? 0);
      const split = data.indexOf("\r\n\r\n");
      resolve({
        status,
        head: data.slice(0, split).toLowerCase(),
        body: data.slice(split + 4),
      });
    });
    socket.on("error", reject);
    socket.write(`${head}\r\nConnection: close\r\n\r\n`);
  });
}

const emptyHost = (path: string) => raw(`GET ${path} HTTP/1.1\r\nHost:`);

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
let info: ReturnType<typeof spyOn>;
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
  info.mockRestore();
});
beforeEach(() => {
  warn = spyOn(logger, "warn");
  error = spyOn(logger, "error");
  info = spyOn(logger, "info");
});

const lines = (spy: ReturnType<typeof spyOn>): string[] =>
  spy.mock.calls.map((args: unknown[]) =>
    args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "),
  );

describe("a request target that does not parse", () => {
  test("is refused with a 400 in the app's own words", async () => {
    const res = await emptyHost("/__target/ok");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: EN_CATALOG.errors.invalidRequest,
    });
    // The refusal names the served build and carries helmet's headers, as every response does.
    expect(res.head).toContain(`x-app-build: ${BUILD.buildId}`);
    expect(res.head).toContain("x-content-type-options: nosniff");
  });

  test("writes one warn line that does not echo the target, and no ERROR", async () => {
    await emptyHost("/__target/ok?token=s3cret");
    expect(error).not.toHaveBeenCalled();
    const refused = lines(warn).filter((l) => l.includes("unparsable"));
    expect(refused).toHaveLength(1);
    expect(refused[0]).not.toContain("s3cret");
    expect(refused[0]).not.toContain("__target");
  });

  test("is refused before routing and auth", async () => {
    expect((await emptyHost("/api/v1/agents")).status).toBe(400);
    expect((await emptyHost("/api/no-such-route")).status).toBe(400);
  });

  test("is refused before the metrics tally, so no metrics line is written", async () => {
    expect((await emptyHost("/api/v1/metrics/kpis")).status).toBe(400);
    expect(lines(info).some((l) => l.includes("metrics request"))).toBe(false);
  });

  test("a target that parses is served as before", async () => {
    const res = await raw("GET /__target/ok HTTP/1.1\r\nHost: localhost");
    expect(res.status).toBe(200);
    expect(res.body).toContain("ok");
    expect(lines(warn).some((l) => l.includes("unparsable"))).toBe(false);
  });
});
