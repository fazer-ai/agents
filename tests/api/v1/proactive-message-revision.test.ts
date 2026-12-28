import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { SignJWT } from "jose";
import config from "@/config";
import { mockFindUnique, setupPrismaMock } from "@/tests/utils/prisma-mock";

// The revision a client edited, on the PATCH of a proactive message: a route that dropped it would
// write over another person's save, and the service could not tell. The refusal itself is proven
// against the database in tests/modules/proactive-messages.test.ts.

const BunRequest = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

setupPrismaMock();

const service = await import("@/modules/proactive-messages/service");
// A copy taken before the mock: Bun updates the imported namespace in place.
const real = { ...service };
const calls: unknown[][] = [];
mock.module("@/modules/proactive-messages/service", () => ({
  ...real,
  updateProactiveDefinition: async (...args: unknown[]) => {
    calls.push(args);
    return {
      id: "7",
      agentId: "1",
      key: "aviso",
      name: "Novo",
      inboxId: "3",
      inboxSupportsTemplates: true,
      inboxContent: "template",
      canSend: false,
      description: "",
      template: null,
      text: null,
      options: [],
      answerWindowHours: 24,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  },
}));
const server = (await import("@/app")).default;

afterAll(() => {
  mock.module("@/modules/proactive-messages/service", () => real);
});

const cookie = async () => {
  const user = {
    id: 6147n,
    tenantId: 31n,
    email: "admin@example.com",
    passwordHash: null,
    googleId: null,
    name: null,
    role: "TENANT_ADMIN" as const,
    lastLoginAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  mockFindUnique.mockImplementation(() => Promise.resolve(user));
  const token = await new SignJWT({
    userId: "6147",
    email: user.email,
    role: user.role,
    tenantId: "31",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(config.jwtSecret));
  return `fazerai_auth_token=${token}`;
};

const patch = async (body: Record<string, unknown>) =>
  server.handle(
    new BunRequest("http://localhost/api/v1/proactive-messages/7", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: await cookie() },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  calls.length = 0;
});

test("the revision travels beside the patch, never as one of its fields", async () => {
  const at = "2026-12-20T10:11:12.345Z";
  const res = await patch({ name: "Novo", expectedUpdatedAt: at });
  expect(res.status).toBe(200);
  expect(calls[0]?.slice(1)).toEqual([
    7n,
    { name: "Novo" },
    {},
    { expectedUpdatedAt: new Date(at) },
  ]);
});

test("a patch that names no revision asks for none", async () => {
  expect((await patch({ name: "Novo" })).status).toBe(200);
  expect(calls[0]?.slice(1)).toEqual([7n, { name: "Novo" }, {}, {}]);
});

test("a revision that is no date is refused, not ignored", async () => {
  const res = await patch({ name: "Novo", expectedUpdatedAt: "ontem" });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.status).toBeLessThan(500);
  expect(calls).toEqual([]);
});

test("a field of `retry` left out stays out, so the service can keep the stored one", async () => {
  const behavior = (retry: object) => ({
    type: "action",
    tool: { kind: "http", id: "5" },
    retry,
    reply: { success: "Ok", failure: "Não deu" },
  });
  for (const retry of [{ attempts: 2 }, {}, { enabled: false }]) {
    calls.length = 0;
    const res = await patch({
      options: [{ index: 0, text: "Confirmar", behavior: behavior(retry) }],
    });
    expect(res.status).toBe(200);
    const sent = calls[0]?.[2] as {
      options: Array<{ behavior: { retry: object } }>;
    };
    expect(sent.options[0]?.behavior.retry).toEqual(retry);
  }
});
