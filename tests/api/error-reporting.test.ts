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
import { Elysia, status, t } from "elysia";
import { authPlugin } from "@/api/lib/auth";
import {
  closeErrorReporting,
  reportError,
  SHUTDOWN_FLUSH_MS,
  startErrorReporting,
} from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { buildApp } from "@/app";
import config from "@/config";
import { AppError, ServiceUnavailableError } from "@/lib/errors";
import { asProviderFailure } from "@/lib/provider-failure";
import { CUT_SETTLE_MS } from "@/lib/shutdown";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import {
  errorCollector,
  PLANTED_TEXT,
  plantedIn,
} from "@/tests/utils/error-collector";
import {
  mockFindUnique,
  mockUser,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

setupPrismaMock();
const app = await buildApp();
const agent = { ...mockUser, role: "AGENT" as const };
mockFindUnique.mockImplementation(() => Promise.resolve(agent));
const { token } = (await (
  await new Elysia()
    .use(authPlugin)
    .post("/mint", async ({ setAuthCookie }) => ({
      token: await setAuthCookie(agent, agent.passwordHash),
    }))
    .handle(new Request("http://localhost/mint", { method: "POST" }))
).json()) as { token: string };
const BunRequest = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

const throws = (error: () => unknown) => () => {
  throw error();
};
app.use(
  new Elysia()
    .use(authPlugin)
    .patch(
      "/api/__report/signed/:id",
      throws(() => new TypeError(PLANTED_TEXT)),
      { requireAuth: true },
    )
    .get(
      "/api/__report/own-words",
      throws(() =>
        Object.assign(new AppError("The turn failed", 500), {
          cause: new RangeError(PLANTED_TEXT),
        }),
      ),
    )
    .get(
      "/api/__report/provider",
      throws(() => asProviderFailure(new Error(PLANTED_TEXT))),
    )
    .get(
      "/api/__report/chatwoot",
      throws(() => new ChatwootApiError(401, "GET /x")),
    )
    .get(
      "/api/__report/outside-in-own-words",
      throws(() =>
        Object.assign(new AppError("The turn failed", 500), {
          cause: new ChatwootApiError(503, "GET /x"),
        }),
      ),
    )
    .group("/api/__report/root", (root) =>
      root.get(
        "/",
        throws(() => new Error("x")),
      ),
    )
    .get("/api/__report/shape", () => ({ wrong: PLANTED_TEXT }) as never, {
      response: { 200: t.Object({ expected: t.String() }) },
    })
    .get(
      "/api/__report/refused",
      throws(() => new AppError("no", 422)),
    )
    .get(
      "/api/__report/outside",
      throws(() => new AppError("the provider refused", 502)),
    )
    .get(
      "/api/__report/unavailable",
      throws(() => new ServiceUnavailableError("busy")),
    )
    .get(
      "/api/__report/chosen",
      throws(() => status(503, "later")),
    )
    .post("/api/__report/body", () => "ok", {
      body: t.Object({ name: t.String() }),
    }),
);
app.compile();

const send = async (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("cookie", `fazerai_auth_token=${token}`);
  const response = await app.handle(
    new BunRequest(`http://localhost${path}`, { ...init, headers }),
  );
  return { status: response.status, body: await response.text() };
};

const off = { ...config.errorReporting };
let collector: ReturnType<typeof errorCollector>;
const quiet = ["warn", "error"] as const;
let silenced: { mockRestore: () => void }[] = [];

beforeAll(() => {
  silenced = quiet.map((level) =>
    spyOn(logger, level).mockImplementation(() => {}),
  );
});
afterAll(() => {
  for (const spy of silenced) spy.mockRestore();
});
beforeEach(() => {
  collector = errorCollector();
});
afterEach(async () => {
  await closeErrorReporting();
  config.errorReporting = { ...off };
  await collector.stop();
});

function turnOn() {
  config.errorReporting = {
    destination: collector.destination,
    release: "agents@1.2.3",
    environment: "staging",
  };
  startErrorReporting();
}

describe("a request that fails", () => {
  test("is one event, with the route registered and the account, and nothing planted", async () => {
    turnOn();
    const answer = await send(
      `/api/__report/signed/987?q=${encodeURIComponent(PLANTED_TEXT)}`,
      {
        method: "PATCH",
        headers: { "x-test": PLANTED_TEXT, "x-forwarded-for": "203.0.113.77" },
        body: PLANTED_TEXT,
      },
    );
    expect(answer).toEqual({ status: 500, body: "Something went wrong" });
    await closeErrorReporting();
    expect(collector.received).toHaveLength(1);
    const [{ event, raw }] = collector.received as [
      (typeof collector.received)[0],
    ];
    expect(event).toMatchObject({
      release: "agents@1.2.3",
      environment: "staging",
      tags: { method: "PATCH", route: "/api/__report/signed/:id" },
      user: { id: String(agent.id) },
      exception: {
        values: [{ type: "TypeError", value: "(message withheld)" }],
      },
    });
    expect(plantedIn(raw)).toEqual([]);
    for (const unsaid of [
      "/987",
      "203.0.113.77",
      token,
      agent.email,
      "pubkey@",
      "ip_address",
      "server_name",
    ])
      expect(raw).not.toContain(unsaid);
  });

  test("answered in the app's own words, it is one event with its cause", async () => {
    turnOn();
    expect((await send("/api/__report/own-words")).status).toBe(500);
    await closeErrorReporting();
    expect(collector.received).toHaveLength(1);
    const values = collector.received[0]?.event.exception.values;
    expect(values?.map((value) => value.type)).toEqual([
      "RangeError",
      "AppError",
    ]);
    expect(plantedIn(collector.received[0]?.raw ?? "")).toEqual([]);
  });

  test("a route registered as the root of its prefix has no slash at its end", async () => {
    turnOn();
    expect((await send("/api/__report/root")).status).toBe(500);
    await closeErrorReporting();
    expect(collector.received.map(({ event }) => event.tags.route)).toEqual([
      "/api/__report/root",
    ]);
  });

  test("an answer of ours out of its own shape is one event", async () => {
    turnOn();
    expect((await send("/api/__report/shape")).status).toBe(500);
    await closeErrorReporting();
    expect(collector.received).toHaveLength(1);
    expect(plantedIn(collector.received[0]?.raw ?? "")).toEqual([]);
  });
});

test("a refusal, a deliberate 503 and a failure outside the app are no events", async () => {
  turnOn();
  const json = { "content-type": "application/json" };
  const answers = [
    await send("/api/__report/refused"),
    await send("/api/__report/outside"),
    await send("/api/__report/unavailable"),
    await send("/api/__report/chosen"),
    await send("/api/__report/nowhere"),
    await send("/api/__report/body", {
      method: "POST",
      headers: json,
      body: "{",
    }),
    await send("/api/__report/body", {
      method: "POST",
      headers: json,
      body: "{}",
    }),
  ];
  expect(answers.map(({ status }) => status)).toEqual([
    422, 502, 503, 503, 404, 400, 422,
  ]);
  reportError(new Error("the control"));
  await closeErrorReporting();
  expect(collector.received).toHaveLength(1);
});

test("a failure outside the app that nobody translated answers the same 500 and is no event", async () => {
  turnOn();
  const generic = { status: 500, body: "Something went wrong" };
  expect(await send("/api/__report/provider")).toEqual(generic);
  expect(await send("/api/__report/chatwoot")).toEqual(generic);
  expect(await send("/api/__report/outside-in-own-words")).toEqual({
    status: 500,
    body: '{"error":"The turn failed"}',
  });
  reportError(new Error("the control"));
  await closeErrorReporting();
  expect(collector.received).toHaveLength(1);
});

test("with a service that never answers, a shutdown still ends in Docker's 10 seconds", async () => {
  await collector.stop();
  collector = errorCollector(() => new Promise<Response>(() => {}));
  turnOn();
  reportError(new Error("x"));
  const startedAt = performance.now();
  await closeErrorReporting();
  const waited = performance.now() - startedAt;
  // The default of SHUTDOWN_DRAIN_MS, what follows a drain that reached it, and this wait.
  expect(7_000 + CUT_SETTLE_MS + SHUTDOWN_FLUSH_MS).toBeLessThan(10_000);
  expect(waited).toBeGreaterThanOrEqual(SHUTDOWN_FLUSH_MS - 5);
  expect(waited).toBeLessThan(10_000 - 7_000 - CUT_SETTLE_MS);
});

test("without a DSN nothing is sent and no listener is added", async () => {
  const listeners = () =>
    (["uncaughtException", "unhandledRejection"] as const).map((event) =>
      (process as NodeJS.EventEmitter).listenerCount(event),
    );
  const before = listeners();
  const fetched = spyOn(globalThis, "fetch");
  try {
    startErrorReporting();
    expect(listeners()).toEqual(before);
    expect(await send("/api/__report/signed/1", { method: "PATCH" })).toEqual({
      status: 500,
      body: "Something went wrong",
    });
    expect(fetched).not.toHaveBeenCalled();
  } finally {
    fetched.mockRestore();
  }
});

test("an error that cannot be read changes no answer", async () => {
  turnOn();
  const hostile = new Error("x");
  Object.defineProperty(hostile, "stack", {
    get() {
      throw new Error("no");
    },
  });
  expect(() => reportError(hostile)).not.toThrow();
});
