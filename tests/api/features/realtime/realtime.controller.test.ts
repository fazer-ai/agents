import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import { POLL_DEADLINE_MS, until } from "@/tests/utils/poll";
import {
  type MockUserEntity,
  mockFindUnique,
  mockUser,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

setupPrismaMock();

const { realtimeController } = await import(
  "@/api/features/realtime/realtime.controller"
);
const { broadcastConversationEvent, setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
const { authPlugin } = await import("@/api/lib/auth");

// tests/setup.ts captures Bun's native WebSocket and Response classes
// before happy-dom replaces them globally. Bun.serve needs the native
// Response (happy-dom's spec one is unrecognized by Bun's TCP layer);
// WebSocket tests need the Bun-only `{ headers }` constructor option that
// the spec WebSocket rejects. We restore `Response` to the native one only
// for the duration of this file.
const nativeGlobals = globalThis as unknown as {
  BunWebSocket: typeof WebSocket;
  BunResponse: typeof Response;
};
const happyResponse = globalThis.Response;

const HASH = "$2b$10$thepasswordhash";
const ACCOUNTS: MockUserEntity[] = [
  { ...mockUser, passwordHash: HASH },
  {
    ...mockUser,
    id: BigInt(2),
    tenantId: BigInt(2),
    email: "two@example.com",
    passwordHash: HASH,
  },
];

// `Elysia.listen()` returns the Elysia instance whose runtime shape
// exposes the underlying `Bun.Server` via `.server`, but TS surfaces a wider
// type that doesn't include `server`. Cast at the boundary.
interface ListeningApp {
  server: {
    port: number;
    publish(topic: string, data: string): unknown;
    stop(force: boolean): void;
  };
}
let server: ListeningApp["server"] | null = null;
let host = "";
const cookies: string[] = [];

beforeAll(async () => {
  (globalThis as { Response: typeof Response }).Response =
    nativeGlobals.BunResponse;
  const app = new Elysia()
    .use(authPlugin)
    .post("/mint/:index", async ({ params, setAuthCookie }) => ({
      token: await setAuthCookie(
        ACCOUNTS[Number(params.index)] as MockUserEntity,
        HASH,
      ),
    }))
    .group("/api", (a) => a.use(realtimeController));
  for (const index of ACCOUNTS.keys()) {
    const minted = await app.handle(
      new Request(`http://localhost/mint/${index}`, { method: "POST" }),
    );
    const { token } = (await minted.json()) as { token: string };
    cookies.push(`fazerai_auth_token=${token}`);
  }
  const listening = app.listen({
    port: 0,
    hostname: "127.0.0.1",
  }) as unknown as ListeningApp;
  server = listening.server;
  host = `127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  (globalThis as { Response: typeof Response }).Response = happyResponse;
});

beforeEach(() => {
  mockFindUnique.mockReset();
  mockFindUnique.mockImplementation(
    (async (args: { where: { id: bigint } }) =>
      ACCOUNTS.find((a) => a.id === args.where.id) ?? null) as never,
  );
  setPublisher((topic, data) => server?.publish(topic, data));
});

afterEach(() => {
  setPublisher(() => undefined);
});

function connect(path: string, cookie?: string) {
  const WS = nativeGlobals.BunWebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  const ws = new WS(
    `ws://${host}${path}`,
    cookie ? { headers: { Cookie: cookie } } : undefined,
  );
  const messages: { type: string }[] = [];
  const settled = new Promise<{ opened: boolean; code: number | null }>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error(`no handshake within ${POLL_DEADLINE_MS}ms`));
      }, POLL_DEADLINE_MS);
      ws.addEventListener("open", () => {
        clearTimeout(timeout);
        resolve({ opened: true, code: null });
      });
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve({ opened: false, code: event.code });
      });
      ws.addEventListener("message", (event) => {
        messages.push(JSON.parse(String(event.data)));
      });
    },
  );
  return { ws, messages, settled };
}

describe("realtimeController WS auth gate", () => {
  test("rejects upgrade without an auth cookie", async () => {
    const result = await connect("/api/realtime/events").settled;
    expect(result.opened).toBe(false);
    // NOTE: Pre-upgrade rejection (HTTP 401 from `requireAuth`) surfaces as
    // CloseEvent.code 1002 (Protocol Error) in Bun's WebSocket client,
    // because the handshake didn't receive a 101 Switching Protocols. The
    // custom 4xxx codes (4401, 4402) only apply once the upgrade has
    // succeeded. Browsers may surface this as 1006 instead.
    expect([1002, 1006]).toContain(result.code as number);
  });
});

describe("the realtime routes", () => {
  // The controller's whole surface: a route added here arrives with tests of its own.
  test("the per-tenant events channel is the only one", () => {
    expect(
      realtimeController.routes.map(({ method, path }) => `${method} ${path}`),
    ).toEqual(["WS /realtime/events"]);
  });

  test("a signed-in client asking for a path that does not exist is refused at the handshake", async () => {
    const result = await connect("/api/realtime/echo", cookies[0]).settled;
    expect(result.opened).toBe(false);
  });

  test("an event of a tenant reaches the accounts of that tenant and no other", async () => {
    const [one, two] = cookies.map((cookie) =>
      connect("/api/realtime/events", cookie),
    );
    if (!one || !two) throw new Error("expected two accounts");
    await until("both subscriptions", () =>
      [one, two].every((c) => c.messages.some((m) => m.type === "subscribed")),
    );
    const event = (conversationId: string) => ({
      conversationId,
      status: "open",
      assigneeId: null,
      assigneeType: null,
      lastEventAt: null,
    });
    broadcastConversationEvent(BigInt(1), event("10"));
    broadcastConversationEvent(BigInt(2), event("20"));
    await until("each account's own event", () =>
      [one, two].every((c) => c.messages.length > 1),
    );
    const received = [one, two].map((c) =>
      c.messages.slice(1).map((m) => m as unknown as { tenantId: string }),
    );
    expect(received).toEqual([
      [expect.objectContaining({ tenantId: "1", conversationId: "10" })],
      [expect.objectContaining({ tenantId: "2", conversationId: "20" })],
    ]);
    one.ws.close(1000, "done");
    two.ws.close(1000, "done");
  });
});
