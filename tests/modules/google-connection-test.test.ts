import { describe, expect, test } from "bun:test";
import type { PrismaClient } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  type GoogleConnectionTestDeps,
  testGoogleConnection,
} from "@/modules/integrations/google-mcp/connection-test";
import {
  type FakeGoogleCalendar,
  fakeGoogleCalendar,
} from "../utils/fake-google-calendar-mcp";

// The connection test of a Google credential, against the fake Calendar MCP server: each refusal
// Google can give comes back as the one step that fixes it, and the write and invite probes leave
// the calendar the way the agent's own cancel does.

const ctx = {
  tenantId: null,
  userId: null,
  role: "TENANT_ADMIN",
} as unknown as TenantContext;
const noBase = undefined as unknown as PrismaClient;
type GoogleAccess = Awaited<
  ReturnType<NonNullable<GoogleConnectionTestDeps["resolveAccess"]>>
>;
const ACCESS: GoogleAccess = {
  accessToken: "tok",
  email: "a@example.com",
  sub: "s1",
  clientId: "c",
};
const NOW = new Date("2099-06-22T15:00:00Z");

function run(
  fake: FakeGoogleCalendar,
  opts: {
    calendarId?: string;
    tokenValid?: boolean;
    resolveAccess?: () => Promise<GoogleAccess>;
    tokenInfo?: "down";
    assertSafe?: (url: string) => Promise<void>;
    usage?: unknown[];
  } = {},
) {
  const tokeninfo: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/tokeninfo") {
      tokeninfo.push(String(init?.body));
      if (opts.tokenInfo === "down") return Response.json({}, { status: 503 });
      return opts.tokenValid === false
        ? Response.json({ error: "invalid_token" }, { status: 400 })
        : Response.json({ aud: "x", expires_in: 3000 });
    }
    return fake.fetchImpl(input, init);
  }) as typeof fetch;
  return {
    tokeninfo,
    report: testGoogleConnection(
      opts.usage ? ({ ...ctx, tenantId: 1n } as TenantContext) : ctx,
      1n,
      opts.calendarId ? { calendarId: opts.calendarId } : {},
      noBase,
      {
        fetchImpl,
        assertSafe: opts.assertSafe ?? (async () => undefined),
        resolveAccess: opts.resolveAccess ?? (async () => ACCESS),
        now: () => NOW,
        ...(opts.usage
          ? {
              recordUsage: async (_t, _r, event) => {
                await new Promise((done) => setImmediate(done));
                opts.usage?.push(event);
              },
            }
          : {}),
      },
    ),
  };
}

const steps = (r: Awaited<ReturnType<typeof testGoogleConnection>>) =>
  r.checks.map((c) => `${c.check}:${c.status}${c.step ? `:${c.step}` : ""}`);

describe("google connection test", () => {
  const recorded = async (hold: boolean) => {
    const fake = fakeGoogleCalendar({
      calendars: [{ id: "c1@example.com", summary: "Clínica" }],
    });
    if (hold)
      fake.refuse = (tool) => (tool === "create_event" ? "approval" : null);
    const usage: { record: { tool: string }; account?: unknown }[] = [];
    await run(fake, { calendarId: "c1@example.com", usage }).report;
    return usage.map((u) => [u.record.tool, u.account]);
  };

  test("a refused change speaks for the account's approval, and is on record before the report", async () => {
    expect(await recorded(true)).toEqual([
      ["list_calendars", undefined],
      ["create_event", { email: "a@example.com", sub: "s1", clientId: "c" }],
    ]);
  });

  test("an accepted one says nothing of it, since Google never asks on a calendar shared with no one", async () => {
    expect((await recorded(false)).map(([, account]) => account)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("a working credential lists its calendars and skips the write without a calendar", async () => {
    const fake = fakeGoogleCalendar({
      calendars: [{ id: "c1@example.com", summary: "Clínica" }],
    });
    const r = await run(fake).report;
    expect(r.ok).toBe(true);
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:skipped",
      "invite:skipped",
    ]);
    expect(r.calendars).toEqual([{ id: "c1@example.com", summary: "Clínica" }]);
    expect(fake.callsTo("create_event")).toEqual([]);
  });

  test("a valid token the MCP server refuses points at the AI agent flag, not at reconnecting", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = () => ({ http: 401, body: {} });
    const { report, tokeninfo } = run(fake);
    const r = await report;
    expect(r.ok).toBe(false);
    expect(steps(r)).toEqual(["token:ok", "calendar:failed:agent_flag"]);
    // The token goes in the body, never in the URL.
    expect(tokeninfo).toEqual(["access_token=tok"]);
    expect(JSON.stringify(r)).not.toContain('tok"');
  });

  test("a token Google itself rejects points at reconnecting", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = () => ({ http: 401, body: {} });
    const r = await run(fake, { tokenValid: false }).report;
    expect(steps(r)).toEqual([
      "token:failed:reconnect",
      "calendar:failed:reconnect",
    ]);
  });

  test("a token endpoint that does not answer settles neither the token nor the flag", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = () => ({ http: 401, body: {} });
    const r = await run(fake, { tokenInfo: "down" }).report;
    expect(steps(r)).toEqual(["token:skipped", "calendar:failed:retry"]);
  });

  test("a refresh Google's token endpoint fails to answer asks for a retry, not a reconnect", async () => {
    const fake = fakeGoogleCalendar();
    const r = await run(fake, {
      resolveAccess: async () => {
        throw new AppError("google token endpoint error: 503", 502);
      },
    }).report;
    expect(steps(r)).toEqual(["token:failed:retry"]);
  });

  test("a disabled MCP service points at enabling it, not at the flag", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = () => ({
      http: 403,
      body: {
        error: {
          code: 403,
          message:
            "Calendar MCP API has not been used in project 1 before or it is disabled.",
          status: "PERMISSION_DENIED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "SERVICE_DISABLED",
            },
          ],
        },
      },
    });
    const r = await run(fake).report;
    expect(steps(r)).toEqual(["token:ok", "calendar:failed:enable_service"]);
    expect(steps(r).join()).not.toContain("agent_flag");
  });

  test("a credential that cannot be refreshed asks to reconnect before calling Google", async () => {
    const fake = fakeGoogleCalendar();
    const r = await run(fake, {
      resolveAccess: async () => {
        throw new AppError("google_oauth credential is not connected", 400);
      },
    }).report;
    expect(steps(r)).toEqual(["token:failed:reconnect"]);
    expect(fake.calls).toEqual([]);
  });

  test("with a calendar, the write and the invite are tried and both probes end cancelled and free", async () => {
    const fake = fakeGoogleCalendar();
    const r = await run(fake, { calendarId: "c1@example.com" }).report;
    expect(r.ok).toBe(true);
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:ok",
      "invite:ok",
    ]);
    expect(fake.events).toHaveLength(2);
    for (const e of fake.events) {
      expect(e.calendarId).toBe("c1@example.com");
      expect(e.summary).toBe("[CANCELADO] fazer.ai agents: connection test");
      expect(e.availability).toBe("AVAILABILITY_FREE");
      expect(e.attendees ?? []).toEqual([]);
      // In the past, so it never sits in an upcoming view.
      expect(Date.parse(String(e.start.dateTime))).toBeLessThan(NOW.getTime());
    }
    const invite = fake.callsTo("create_event")[1]?.args;
    expect(invite).toMatchObject({
      attendees: [{ email: "connection-test@example.com" }],
      notificationLevel: "NONE",
    });
    expect(fake.calls.map((c) => c.tool)).not.toContain("delete_event");
  });

  test("writes held for approval point at the write policy and leave no event", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = (tool) => (tool === "create_event" ? "approval" : null);
    const r = await run(fake, { calendarId: "c1@example.com" }).report;
    expect(r.ok).toBe(false);
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:failed:write_policy",
      "invite:skipped",
    ]);
    expect(fake.events).toEqual([]);
  });

  test("an invite held for approval is reported, and the test still passes", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = (tool, args) =>
      tool === "create_event" && Array.isArray(args.attendees)
        ? "approval"
        : null;
    const usage: { account?: unknown; guest?: string }[] = [];
    const r = await run(fake, { calendarId: "c1@example.com", usage }).report;
    expect(r.ok).toBe(true);
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:ok",
      "invite:failed:invite_policy",
    ]);
    expect(fake.events).toHaveLength(1);
    // Marked as a refusal over the guest, which alone does not say booking is held.
    expect(usage.filter((u) => u.account).map((u) => u.guest)).toEqual([
      "asked",
    ]);
  });

  test("the selector offers calendars past the first page", async () => {
    const fake = fakeGoogleCalendar({
      calendars: Array.from({ length: 260 }, (_, i) => ({
        id: `c${i}@example.com`,
        summary: `C${i}`,
      })),
    });
    const r = await run(fake).report;
    expect(r.calendars).toHaveLength(260);
    expect(fake.callsTo("list_calendars")).toHaveLength(2);
  });

  test("a failed later page of calendars fails the read instead of offering a partial list", async () => {
    const fake = fakeGoogleCalendar({
      calendars: Array.from({ length: 260 }, (_, i) => ({
        id: `c${i}@example.com`,
        summary: `C${i}`,
      })),
    });
    fake.refuse = (tool, args) =>
      tool === "list_calendars" && args.pageToken
        ? { http: 503, body: {} }
        : null;
    const r = await run(fake).report;
    expect(r.ok).toBe(false);
    expect(steps(r)).toEqual(["token:ok", "calendar:failed:retry"]);
  });

  test("an invite probe Google will not clean up is not reported as working", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = (tool, args) =>
      tool === "update_event" && Array.isArray(args.removedAttendeeEmails)
        ? "approval"
        : null;
    const usage: unknown[] = [];
    const r = await run(fake, { calendarId: "primary", usage }).report;
    // The guest's cleanup held for approval says nothing about guestless writes, which went through.
    expect(JSON.stringify(usage)).not.toContain("agent_policy");
    expect(JSON.stringify(usage)).toContain('"write":{"ok":true}');
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:ok",
      "invite:failed:invite_policy",
    ]);
    expect(r.checks.at(-1)?.detail).toContain("delete it by hand");
  });

  test("a cleanup that cannot resolve Google's host still names the event left behind", async () => {
    const fake = fakeGoogleCalendar();
    let calls = 0;
    const r = await run(fake, {
      calendarId: "primary",
      assertSafe: async () => {
        calls += 1;
        // list_calendars, create_event, then the cleanup.
        if (calls === 3) throw new Error("getaddrinfo ENOTFOUND");
      },
    }).report;
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:failed:retry",
      "invite:skipped",
    ]);
    expect(r.checks[2]?.detail).toContain("delete it by hand");
  });

  test("a probe created without an id is a failed write that names the event to delete", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = (tool) =>
      tool === "create_event"
        ? {
            http: 200,
            body: {
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [{ type: "text", text: "{}" }],
                structuredContent: {},
              },
            },
          }
        : null;
    const r = await run(fake, { calendarId: "primary" }).report;
    expect(steps(r)).toEqual([
      "token:ok",
      "calendar:ok",
      "write:failed",
      "invite:skipped",
    ]);
    expect(r.checks[2]?.detail).toContain("delete it by hand");
    expect(r.ok).toBe(false);
  });
});
