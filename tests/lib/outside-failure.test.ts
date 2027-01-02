import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Prisma } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { runModelCall } from "@/graph/model-limit";
import { fetchBounded } from "@/lib/outbound";
import {
  isOutsideFailure,
  markOutboundError,
  markOutsideFailure,
} from "@/lib/outside-failure";
import { asProviderFailure } from "@/lib/provider-failure";
import {
  ChatwootClient,
  fetchChatwootProfile,
} from "@/modules/chatwoot/client";
import { embedQuery } from "@/modules/rag/embeddings";
import { NativeResponse } from "@/tests/utils/error-collector";

// The mark is put by the code that makes the call, so each case goes through the real one, with the
// answer of the other side as the only thing invented.

const native = globalThis as unknown as { BunFetch: typeof fetch };
// What the runtime's own `fetch` throws for a port nobody listens on.
const refused = (() =>
  native.BunFetch("http://127.0.0.1:1/")) as unknown as typeof fetch;
const answers = (body: string, status = 200) =>
  (async () => new NativeResponse(body, { status })) as unknown as typeof fetch;
const fails = (error: unknown) =>
  (async () => {
    throw error;
  }) as unknown as typeof fetch;
const thrownBy = (call: () => Promise<unknown>) =>
  call().then(
    () => {
      throw new Error("it did not fail");
    },
    (error: unknown) => error,
  );

let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(logger, "warn").mockImplementation(() => {});
});
afterAll(() => quiet.mockRestore());

const chatwoot = (fetchImpl: typeof fetch, mute = false) =>
  new ChatwootClient(
    {
      baseUrl: "http://127.0.0.1:1",
      accountId: 1,
      adminToken: "a",
      botToken: "b",
      mute,
    },
    fetchImpl,
  );
const search = (fetchImpl: typeof fetch, baseURL: string | null = null) =>
  embedQuery(
    "x",
    { model: "text-embedding-3-small", apiKey: "k", baseURL } as Parameters<
      typeof embedQuery
    >[1],
    {
      fetchImpl,
      assertSafe: async (url: string) => url,
    } as unknown as Parameters<typeof embedQuery>[2],
  );
const bounded = (fetchImpl: typeof fetch, timeoutMs = 5_000) =>
  fetchBounded("http://127.0.0.1:1/", {}, { timeoutMs, fetchImpl });
const profile = (fetchImpl: typeof fetch) =>
  fetchChatwootProfile({ baseUrl: "http://127.0.0.1:1", token: "t" }, {
    fetchImpl,
    assertSafe: async () => undefined,
  } as unknown as Parameters<typeof fetchChatwootProfile>[1]);
const modelCall = (run: () => Promise<unknown>) =>
  runModelCall(run, { deadlineMs: 5_000 } as Parameters<
    typeof runModelCall
  >[1]);

const queryFailed = () =>
  new Prisma.PrismaClientKnownRequestError("x", {
    code: "P2010",
    clientVersion: "7",
  });
const bug = () => new TypeError("undefined is not an object");

describe("the failure of something outside", () => {
  test.each<[string, () => Promise<unknown>]>([
    ["Chatwoot refused", () => chatwoot(answers("{}", 401)).getConversation(1)],
    ["Chatwoot is down", () => chatwoot(refused).getConversation(1)],
    [
      "a write to a Chatwoot that is down",
      () => chatwoot(refused).toggleStatus(1, "open"),
    ],
    [
      "a proxy answered a page for Chatwoot",
      () => chatwoot(answers("<html>")).getConversation(1),
    ],
    ["Chatwoot is down as the accounts are read", () => profile(refused)],
    [
      "Chatwoot answered a page for the accounts",
      () => profile(answers("<html>")),
    ],
    ["an embedding was refused", () => search(answers("{}", 401))],
    [
      "an embedding of another width",
      () =>
        search(
          answers(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] })),
          "http://127.0.0.1:1",
        ),
    ],
    [
      "a model refused",
      () =>
        modelCall(() =>
          Promise.reject(Object.assign(new Error("x"), { status: 401 })),
        ),
    ],
    [
      "a model answered nothing",
      () =>
        modelCall(() =>
          Promise.reject(
            new TypeError(
              "undefined is not an object (evaluating 'generations[0][0].message')",
            ),
          ),
        ),
    ],
    ["a service an operator configured is down", () => bounded(refused)],
    [
      "a service an operator configured is slow",
      () =>
        bounded(
          ((_url: string, init: RequestInit) =>
            new Promise((_, reject) => {
              init.signal?.addEventListener("abort", () =>
                reject(new DOMException("x", "AbortError")),
              );
            })) as unknown as typeof fetch,
          1,
        ),
    ],
  ])("%s", async (_name, call) => {
    expect(isOutsideFailure(await thrownBy(call))).toBe(true);
  });

  test("it is still one when another error carries it, or a provider's wrapper is wrapped again", () => {
    const inner = asProviderFailure(
      Object.assign(new Error("x"), { status: 429 }),
    );
    expect(isOutsideFailure(new Error("y", { cause: inner }))).toBe(true);
    expect(isOutsideFailure(asProviderFailure(inner))).toBe(true);
    const empty = markOutsideFailure(new Error("none", { cause: bug() }));
    expect(isOutsideFailure(asProviderFailure(empty))).toBe(true);
  });
});

describe("a failure of ours on the same path", () => {
  test.each<[string, () => Error]>([
    ["a query", queryFailed],
    ["a mistake in the code", bug],
    [
      "a name that does not exist",
      () => new ReferenceError("x is not defined"),
    ],
  ])("%s", async (_name, make) => {
    for (const call of [
      () => chatwoot(fails(make())).getConversation(1),
      () => bounded(fails(make())),
      () => profile(fails(make())),
      () => modelCall(() => Promise.reject(make())),
    ])
      expect(isOutsideFailure(await thrownBy(call))).toBe(false);
  });

  test("a client that refuses to write to the customer says the code is wrong, not Chatwoot", async () => {
    const error = await thrownBy(() =>
      chatwoot(answers("{}"), true).sendMessage(1, "oi"),
    );
    expect((error as Error).name).toBe("ChatwootMutedError");
    expect(isOutsideFailure(error)).toBe(false);
  });

  test("a database that refuses the connection, which reads like any service that is down", () => {
    const down = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    expect(isOutsideFailure(down)).toBe(false);
  });

  test("a value that is no error, and a cause that goes round", () => {
    expect(isOutsideFailure("text")).toBe(false);
    expect(markOutboundError("text", "text")).toBe("text");
    const round = new Error("x");
    round.cause = round;
    expect(isOutsideFailure(round)).toBe(false);
  });
});
