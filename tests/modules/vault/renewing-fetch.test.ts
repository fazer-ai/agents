import { describe, expect, test } from "bun:test";
import { renewingFetch } from "@/modules/vault/renewing-fetch";

// The single retry of a request whose token the API refused, whatever the caller built it with.

// The old one is spelled the same in a header, a URL and a body. The new one is not.
const OLD = "old-token-1";
const NEW = 'new/token+"&2=';

function api(statuses: number[]) {
  const seen: { url: string; init?: RequestInit }[] = [];
  const impl = async (input: unknown, init?: unknown) => {
    seen.push({ url: String(input), init: init as RequestInit });
    return new Response("body", { status: statuses[seen.length - 1] ?? 200 });
  };
  return { seen, impl: impl as unknown as typeof fetch };
}

const renewTo =
  (token: string | null, log: string[] = []) =>
  async (rejected: string) => {
    log.push(rejected);
    return token;
  };

describe("renewingFetch", () => {
  test("a 401 is answered with one more request, the new token everywhere the old one was", async () => {
    const { seen, impl } = api([401, 200]);
    const send = renewingFetch(impl, [{ token: OLD, renew: renewTo(NEW) }]);
    const res = await send(`https://api.example.com/x?k=${OLD}`, {
      method: "POST",
      headers: {
        "X-Access-Token": OLD,
        "X-Other": "kept",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: OLD, n: 1 }),
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    const again = seen[1];
    expect(new URL(again?.url ?? "").searchParams.get("k")).toBe(NEW);
    expect(new Headers(again?.init?.headers).get("x-access-token")).toBe(NEW);
    expect(new Headers(again?.init?.headers).get("x-other")).toBe("kept");
    expect(JSON.parse(String(again?.init?.body))).toEqual({ token: NEW, n: 1 });
    expect(again?.init?.method).toBe("POST");
  });

  test("a form body gets the new token form-encoded", async () => {
    const { seen, impl } = api([401, 200]);
    const send = renewingFetch(impl, [{ token: OLD, renew: renewTo(NEW) }]);
    await send("https://api.example.com/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `token=${OLD}&n=1`,
    });
    const form = new URLSearchParams(String(seen[1]?.init?.body));
    expect(Object.fromEntries(form)).toEqual({ token: NEW, n: "1" });
  });

  test("a second 401 is the answer, and any other status is never retried", async () => {
    const twice = api([401, 401]);
    const log: string[] = [];
    const send = renewingFetch(twice.impl, [
      { token: OLD, renew: renewTo(NEW, log) },
    ]);
    expect((await send("https://api.example.com/")).status).toBe(401);
    expect(twice.seen).toHaveLength(2);
    expect(log).toEqual([OLD]);
    for (const status of [403, 500]) {
      const other = api([status]);
      const s = renewingFetch(other.impl, [
        { token: OLD, renew: renewTo(NEW) },
      ]);
      expect((await s("https://api.example.com/")).status).toBe(status);
      expect(other.seen).toHaveLength(1);
    }
  });

  test("no other token, a renewal that fails or a guard that says no leaves the 401", async () => {
    const cases = [
      { renew: renewTo(null) },
      { renew: renewTo(OLD) },
      {
        renew: async () => {
          throw new Error("endpoint down");
        },
      },
      { renew: renewTo(NEW), beforeResend: async () => false },
      {
        renew: renewTo(NEW),
        beforeResend: async () => {
          throw new Error("blocked");
        },
      },
    ];
    for (const { renew, beforeResend } of cases) {
      const { seen, impl } = api([401]);
      const send = renewingFetch(impl, [{ token: OLD, renew }], {
        beforeResend,
      });
      const res = await send("https://api.example.com/");
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("body");
      expect(seen).toHaveLength(1);
    }
  });

  test("a long-lived caller goes on with the renewed token without another 401", async () => {
    const { seen, impl } = api([401, 200, 200]);
    const send = renewingFetch(impl, [{ token: OLD, renew: renewTo(NEW) }]);
    const init = { headers: { authorization: `Bearer ${OLD}` } };
    await send("https://api.example.com/", init);
    await send("https://api.example.com/", init);
    expect(seen).toHaveLength(3);
    expect(new Headers(seen[2]?.init?.headers).get("authorization")).toBe(
      `Bearer ${NEW}`,
    );
  });

  test("a caller that gives up does not wait for the renewal", async () => {
    const { seen, impl } = api([401]);
    const send = renewingFetch(impl, [
      { token: OLD, renew: () => new Promise(() => undefined) },
    ]);
    await expect(
      send("https://api.example.com/", { signal: AbortSignal.timeout(30) }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });
});
