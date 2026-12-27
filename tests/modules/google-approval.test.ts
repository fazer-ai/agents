import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { HTTP_IDLE_TIMEOUT_S } from "@/api/lib/http-idle";
import logger from "@/api/lib/logger";
import { ConflictError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  answerGoogleApproval,
  type GoogleApprovalDeps,
  type GoogleApprovalFailed,
  type GoogleApprovalQuestion,
  type GoogleTestEvent,
  readGoogleApprovalStatus,
  requestGoogleApproval,
  requestGoogleChangeApproval,
} from "@/modules/integrations/google-mcp/approval";
import {
  type ApprovalTimes,
  approvalState,
} from "@/modules/integrations/google-mcp/approval-store";
import {
  type GoogleMcpUsageEvent,
  recordGoogleMcpUsage,
} from "@/modules/integrations/google-mcp/usage";
import { dbProbeFailed } from "@/tests/db-gate";
import { fakeGoogleApproval } from "../utils/fake-google-approval";

// A person's "always allow" on Google's booking tool: what is asked, what is sent back, what stays
// on record, and what the person is told of the test event it leaves. On the test database under the runtime role.

const DAY = 86_400_000;

describe("the state of an approval on record", () => {
  const T0 = new Date("2027-01-01T12:00:00Z");
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const row = (over: Partial<ApprovalTimes> = {}): ApprovalTimes => ({
    approvedAt: T0,
    lastRefusedAt: null,
    lastOkAt: null,
    ...over,
  });
  const cases: [string, ApprovalTimes | null, number, string][] = [
    ["nothing on record", null, 0, "none"],
    ["just approved", row(), 1000, "approved"],
    ["15 days left", row(), 75 * DAY, "approved"],
    ["14 days left", row(), 76 * DAY, "expiring"],
    ["the last second", row(), 90 * DAY - 1000, "expiring"],
    ["the estimated date", row(), 90 * DAY, "expired"],
    [
      "refused 1 s after the click, read at once",
      row({ lastRefusedAt: at(1000) }),
      2000,
      "unconfirmed",
    ],
    [
      "that refusal still the last answer after a minute, or days",
      row({ lastRefusedAt: at(59_000) }),
      5 * DAY,
      "unconfirmed",
    ],
    [
      "refused once the first minute is over",
      row({ lastRefusedAt: at(60_000) }),
      60_000,
      "refused",
    ],
    [
      "that early refusal does not outlive the estimated end",
      row({ lastRefusedAt: at(1000) }),
      90 * DAY,
      "expired",
    ],
    [
      "accepted after the estimated end",
      row({ lastOkAt: at(91 * DAY) }),
      95 * DAY,
      "outlasted",
    ],
    [
      "accepted only before the estimated end",
      row({ lastOkAt: at(89 * DAY) }),
      95 * DAY,
      "expired",
    ],
    [
      "refused after being accepted past the estimated end",
      row({ lastOkAt: at(91 * DAY), lastRefusedAt: at(92 * DAY) }),
      95 * DAY,
      "refused",
    ],
    [
      "accepted after that refusal",
      row({ lastRefusedAt: at(1000), lastOkAt: at(12_000) }),
      60_000,
      "approved",
    ],
    [
      "refused after it had worked, dates still ahead",
      row({ lastOkAt: at(DAY), lastRefusedAt: at(2 * DAY) }),
      3 * DAY,
      "refused",
    ],
    [
      "a refusal beats the estimated end too",
      row({ lastRefusedAt: at(89 * DAY) }),
      91 * DAY,
      "refused",
    ],
    [
      "a refusal from before the click says nothing about it",
      row({ lastRefusedAt: at(-1000) }),
      DAY,
      "approved",
    ],
  ];
  test.each(cases)("%s", (_name, r, after, want) => {
    expect(approvalState(r, at(after))).toBe(want as never);
  });
});

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

const CLINIC = { sub: "sub-clinic", email: "clinic@example.com" };
const OTHER = { sub: "sub-other", email: "other@example.com" };

const SERVICE_DISABLED = await Bun.file(
  "tests/fixtures/google-mcp/calendar-tools-call-service-disabled.json",
).text();

describe.skipIf(!dbUp)("approving Google's booking tool", () => {
  let tenantId = 0n;
  let entryId = 0n;
  let google = fakeGoogleApproval();
  let account: { sub: string | null; email: string } = CLINIC;
  let now = new Date("2027-01-10T15:40:00Z");
  let brand: string | null = null;
  let clientId = "c";
  let calendarId = "agenda";

  const ctx = (userId = 7n): TenantContext => ({
    tenantId,
    userId,
    role: "TENANT_ADMIN",
  });
  const deps = (): GoogleApprovalDeps => ({
    fetchImpl: google.fetchImpl,
    assertSafe: async () => {},
    resolveAccess: async () => ({ accessToken: "tok", clientId, ...account }),
    now: () => now,
    brandName: async () => brand,
  });
  const ask = async (language: "pt-BR" | "en" = "pt-BR") =>
    requestGoogleApproval(
      ctx(),
      entryId,
      { connection: (await status(language)).connection, calendarId, language },
      appDb,
      deps(),
    );
  const question = async (): Promise<GoogleApprovalQuestion> => {
    const r = await ask();
    if (r.status !== "question") throw new Error(`no question: ${r.status}`);
    return r;
  };
  const answer = (
    envelope: string,
    choice: "always" | "deny" = "always",
    userId?: bigint,
  ) =>
    answerGoogleApproval(
      ctx(userId),
      entryId,
      { envelope, choice },
      appDb,
      deps(),
    );
  const askChange = (ev: Pick<GoogleTestEvent, "handle">, userId?: bigint) =>
    requestGoogleChangeApproval(
      ctx(userId),
      entryId,
      { event: ev.handle ?? "", language: "pt-BR" },
      appDb,
      deps(),
    );
  const changeQuestion = async (ev: GoogleTestEvent) => {
    const r = await askChange(ev);
    if (r.status !== "question") throw new Error(`no question: ${r.status}`);
    return r;
  };
  const startOf = () =>
    new Date(
      [...google.state.events.values()][0]?.start.dateTime ?? "",
    ).toISOString();
  const status = (language: "pt-BR" | "en" = "pt-BR") =>
    readGoogleApprovalStatus(
      ctx(),
      entryId,
      {
        clientId,
        clientSecret: "s",
        accessToken: "a",
        refreshToken: "r",
        email: account.email,
        ...(account.sub ? { sub: account.sub } : {}),
      },
      language,
      appDb,
      { now: () => now, brandName: async () => brand },
    );
  const state = async () => (await status()).tools[0]?.state;
  const changeState = async () => (await status()).tools[1]?.state;
  const agentHears = (
    tool: string,
    outcome: "ok" | "approval_required",
    about: Partial<GoogleMcpUsageEvent> = {},
  ) =>
    recordGoogleMcpUsage(
      tenantId,
      `vault:${entryId}`,
      {
        record: { product: "calendar", endpoint: "v1self", tool, outcome },
        account: { ...CLINIC, clientId },
        ...about,
      },
      appDb,
      now,
    );
  const audit = async () =>
    (
      await suDb.auditLog.findMany({
        where: { tenantId, action: { startsWith: "google_approval" } },
        orderBy: { id: "asc" },
      })
    ).map((a) => a.action);
  const later = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  // An approval clicked through, and the event it left in the calendar.
  const approve = async () => {
    const r = await answer((await question()).envelope);
    if (r.status !== "approved" || !r.event) throw new Error(r.status);
    return r.event;
  };
  const trail = async () =>
    (
      await suDb.auditLog.findMany({
        where: { tenantId, action: { startsWith: "google_approval" } },
        orderBy: { id: "asc" },
      })
    ).map(
      (a): Record<string, unknown> => ({
        action: a.action,
        ...(a.after as object),
      }),
    );
  const link = "https://www.google.com/calendar/event?eid=ev2";

  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "GA", slug: `ga-${process.pid}` },
      })
    ).id;
    entryId = (
      await suDb.vaultEntry.create({
        data: {
          tenantId,
          name: "agenda",
          kind: "google_oauth",
          secret: encryptJson({ clientId: "c" }),
        },
      })
    ).id;
  });
  beforeEach(async () => {
    google = fakeGoogleApproval();
    account = CLINIC;
    brand = null;
    clientId = "c";
    calendarId = "agenda";
    now = new Date("2027-01-10T15:40:00Z");
    await suDb.googleToolApproval.deleteMany({ where: { tenantId } });
    await suDb.$executeRawUnsafe(
      `DELETE FROM audit_logs WHERE tenant_id = ${tenantId}`,
    );
  });
  afterAll(async () => {
    if (tenantId) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM audit_logs WHERE tenant_id = ${tenantId}`,
      );
      await suDb.tenant.delete({ where: { id: tenantId } });
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("opening the question creates nothing and records nothing", async () => {
    const q = await question();
    expect(q.title).toBe("Allow fazer.ai agents to use create_event?");
    expect(q.message).toContain("[CANCELADO]");
    expect(google.state.events.size).toBe(0);
    expect(google.state.calls.map((c) => c.choice)).toEqual([null]);
    expect(await status()).toEqual({
      account: CLINIC.email,
      connection: expect.any(String),
      eventTitle: expect.any(String),
      tools: [
        {
          tool: "create_event",
          state: "none",
          approvedAt: null,
          expiresAt: null,
          refusedAt: null,
        },
        {
          tool: "update_event",
          state: "none",
          approvedAt: null,
          expiresAt: null,
          refusedAt: null,
        },
      ],
    });
    expect(await audit()).toEqual([]);
  });

  test("always allow books the test event, starts the 90 days, and the audit tells who and where", async () => {
    const q = await question();
    later(60_000);
    const r = await answer(q.envelope);
    const title = [...google.state.events.values()][0]?.summary ?? "";
    expect(r).toEqual({
      status: "approved",
      event: {
        title,
        link,
        account: CLINIC.email,
        handle: expect.any(String),
      },
    });
    expect(google.state.calls.at(-1)?.choice).toBe("ALLOW_TOOL_ALWAYS");
    expect(google.state.calls.every((c) => c.endpoint === "v1")).toBe(true);
    expect((await status()).tools[0]).toMatchObject({
      state: "approved",
      approvedAt: "2027-01-10T15:41:00.000Z",
      expiresAt: "2027-04-10T15:41:00.000Z",
    });
    const [row] = await suDb.googleToolApproval.findMany({
      where: { tenantId },
    });
    expect(row?.approvedBy).toBe(7n);
    expect(await trail()).toEqual([
      {
        action: "google_approval.grant",
        tool: "create_event",
        choice: "always",
        account: CLINIC.email,
        approvedAt: "2027-01-10T15:41:00.000Z",
        event: { title, link },
      },
    ]);
  });

  test("the test event is harmless: past, free, cancelled, no guest, no email", async () => {
    await approve();
    const [ev] = [...google.state.events.values()];
    expect(ev?.args).toEqual({
      calendarId: "agenda",
      summary: ev?.summary,
      startTime: "2027-01-09T15:00:00+00:00",
      endTime: "2027-01-09T15:15:00+00:00",
      availability: "AVAILABILITY_FREE",
      notificationLevel: "NONE",
    });
    expect(ev?.summary).toMatch(
      /^\[CANCELADO\] Teste de permissão: fazer\.ai agents, pode apagar \([2-9A-Z]{5}\)$/,
    );
  });

  test("the title follows the console's language and the installation's brand", async () => {
    google.state.policy = "open";
    brand = "Clínica Sol";
    await ask("en");
    expect([...google.state.events.values()][0]?.summary).toMatch(
      /^\[CANCELLED\] Permission test: Clínica Sol, safe to delete \(/,
    );
  });

  test("Google's requestState is written nowhere", async () => {
    const r = await changeQuestion(await approve());
    const stored = JSON.stringify(
      [
        await suDb.googleToolApproval.findMany({ where: { tenantId } }),
        await suDb.auditLog.findMany({ where: { tenantId } }),
      ],
      (_k, v) => (typeof v === "bigint" ? String(v) : v),
    );
    expect(google.state.states).toHaveLength(2);
    for (const s of google.state.states) {
      expect(stored).not.toContain(s);
      // Encrypted for the browser too.
      expect(JSON.stringify(r)).not.toContain(s);
    }
  });

  test("not allowing sends Google nothing, approves nothing and is audited", async () => {
    const q = await question();
    const before = google.state.calls.length;
    expect(await answer(q.envelope, "deny")).toEqual({ status: "denied" });
    expect(google.state.calls.length).toBe(before);
    expect(google.state.events.size).toBe(0);
    expect(await state()).toBe("none");
    expect(await trail()).toEqual([
      {
        action: "google_approval.deny",
        tool: "create_event",
        choice: "deny",
        account: CLINIC.email,
      },
    ]);
  });

  test("a request opened on a screen that shows another account calls nobody", async () => {
    const { connection } = await status();
    const go = () =>
      requestGoogleApproval(
        ctx(),
        entryId,
        { connection, calendarId, language: "en" },
        appDb,
        deps(),
      );
    account = OTHER;
    await expect(go()).rejects.toMatchObject({ statusCode: 409 });
    account = CLINIC;
    clientId = "c2";
    await expect(go()).rejects.toMatchObject({ statusCode: 409 });
    expect(google.state.calls).toEqual([]);
  });

  test("only the question is asked in the console's language", async () => {
    await changeQuestion(await approve());
    expect(
      google.state.calls.map((c) => [c.tool, c.language?.slice(0, 2)]),
    ).toEqual([
      ["create_event", "pt"],
      ["create_event", "pt"],
      ["get_event", "en"],
      ["update_event", "pt"],
    ]);
  });

  test("a question answered too late sends nothing", async () => {
    const q = await question();
    later(10 * 60_000);
    const before = google.state.calls.length;
    expect(await answer(q.envelope)).toEqual({
      status: "failed",
      reason: "expired",
    });
    expect(google.state.calls.length).toBe(before);
  });

  test("a question Google forgot is expired, never answered again by itself", async () => {
    const q = await question();
    google.state.forgetStates = true;
    expect(await answer(q.envelope)).toEqual({
      status: "failed",
      reason: "expired",
    });
    expect(google.state.events.size).toBe(0);
    expect(await state()).toBe("none");
  });

  test("a second click on the same answer sends nothing more", async () => {
    const q = await question();
    await answer(q.envelope);
    later(1000);
    const before = google.state.calls.length;
    expect(await answer(q.envelope)).toEqual({
      status: "approved",
      event: null,
    });
    expect(google.state.calls.length).toBe(before);
    expect((await status()).tools[0]?.approvedAt).toBe(
      "2027-01-10T15:40:00.000Z",
    );
    expect(await audit()).toEqual(["google_approval.grant"]);
  });

  test("the answer belongs to who asked, on that credential", async () => {
    const q = await question();
    const bad = { statusCode: 400 };
    const opts = { envelope: q.envelope, choice: "always" as const };
    await expect(
      answerGoogleApproval(ctx(8n), entryId, opts, appDb, deps()),
    ).rejects.toMatchObject(bad);
    await expect(
      answerGoogleApproval(ctx(), entryId + 1n, opts, appDb, deps()),
    ).rejects.toMatchObject(bad);
    await expect(answer("garbage")).rejects.toMatchObject(bad);
    // A question is not an event, nor the other way around.
    await expect(askChange({ handle: q.envelope })).rejects.toMatchObject(bad);
    expect(google.state.events.size).toBe(0);
    const ev = await approve();
    await expect(answer(ev.handle ?? "")).rejects.toMatchObject(bad);
    await expect(askChange(ev, 8n)).rejects.toMatchObject(bad);
  });

  test("a blocking administrator and one that wants every call reviewed are told apart", async () => {
    google.state.policy = "block";
    expect(await ask()).toMatchObject({
      status: "failed",
      reason: "admin_blocked",
    });
    google.state.policy = "once_only";
    expect(await ask()).toMatchObject({
      status: "failed",
      reason: "no_always",
    });
    expect(google.state.events.size).toBe(0);
  });

  test("when Google asks nothing, no approval is recorded and the audit tells the event", async () => {
    google.state.policy = "open";
    const r = await ask();
    if (r.status !== "not_asked") throw new Error(r.status);
    const { title } = r.event;
    const link = "https://www.google.com/calendar/event?eid=ev1";
    expect(r.event).toMatchObject({ link, account: CLINIC.email });
    expect(await state()).toBe("none");
    expect(await askChange(r.event)).toEqual({ status: "not_asked" });
    expect(startOf()).toBe("2027-01-09T15:15:00.000Z");
    expect(await changeState()).toBe("none");
    const event = { title, link };
    const account = CLINIC.email;
    const action = "google_approval.not_asked";
    expect(await trail()).toEqual([
      { action, tool: "create_event", account, event },
      { action, tool: "update_event", account, event },
    ]);
  });

  describe("a slow Google", () => {
    // The budget's clock, moved by hand.
    let spent = 0;
    let slowAccess = 0;
    let onFetch = () => {};
    const slow = (): GoogleApprovalDeps => ({
      ...deps(),
      tick: () => spent,
      fetchImpl: ((...args: Parameters<typeof fetch>) => {
        onFetch();
        return google.fetchImpl(...args);
      }) as typeof fetch,
      resolveAccess: async () => {
        spent += slowAccess;
        return { accessToken: "tok", ...account, clientId };
      },
    });
    const answerSlowly = (envelope: string) =>
      answerGoogleApproval(
        ctx(),
        entryId,
        { envelope, choice: "always" },
        appDb,
        slow(),
      );
    // The time limits the calls to Google were given, in order.
    const limitsOf = async (act: () => Promise<unknown>) => {
      const spy = spyOn(globalThis, "setTimeout");
      const limits: number[] = [];
      onFetch = () => limits.push(Number(spy.mock.calls.at(-1)?.[1]));
      try {
        await act();
      } finally {
        onFetch = () => {};
        spy.mockRestore();
      }
      return limits;
    };
    beforeEach(() => {
      spent = 0;
      slowAccess = 0;
    });

    test("the calls of a request fit the time the server keeps its connection open", async () => {
      const q = await changeQuestion(await approve());
      slowAccess = 6000;
      const limits = await limitsOf(() => answerSlowly(q.envelope));
      expect(limits).toEqual([5000, 14_000]);
      expect(slowAccess + limits.reduce((a, b) => a + b)).toBeLessThanOrEqual(
        HTTP_IDLE_TIMEOUT_S * 1000,
      );
      expect(HTTP_IDLE_TIMEOUT_S).toBe(25);
    });

    test("with no time left nothing is sent, and it says so", async () => {
      const q = await question();
      const before = google.state.calls.length;
      slowAccess = 18_000;
      await expect(answerSlowly(q.envelope)).rejects.toMatchObject({
        statusCode: 504,
        translationKey: "errors.googleApprovalTooSlow",
      });
      expect(google.state.calls.length).toBe(before);
      expect(await state()).toBe("none");
    });

    test("time that ran out on the reading of the event leaves it where it was", async () => {
      const q = await changeQuestion(await approve());
      google.state.whileReading = async () => {
        spent = 18_000;
      };
      await expect(answerSlowly(q.envelope)).rejects.toMatchObject({
        statusCode: 504,
      });
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
    });
  });

  test("a token Google could not be asked to renew sends nothing, and it says so", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const q = await question();
      const before = google.state.calls.length;
      await expect(
        answerGoogleApproval(
          ctx(),
          entryId,
          { envelope: q.envelope, choice: "always" },
          appDb,
          {
            ...deps(),
            resolveAccess: async () => {
              throw new TypeError("fetch failed");
            },
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 504,
        translationKey: "errors.googleApprovalTooSlow",
      });
      expect(google.state.calls.length).toBe(before);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("a credential that has to be reconnected keeps its own message", async () => {
    const q = await question();
    const refusal = new ConflictError("reconnect the Google account");
    await expect(
      answerGoogleApproval(
        ctx(),
        entryId,
        { envelope: q.envelope, choice: "always" },
        appDb,
        {
          ...deps(),
          resolveAccess: async () => {
            throw refusal;
          },
        },
      ),
    ).rejects.toBe(refusal);
  });

  test("the title of the event is told before anything is sent, and is the one used", async () => {
    const shown = await status();
    expect(shown.eventTitle).toMatch(/^\[CANCELADO\] .*\([2-9A-Z]{5}\)$/);
    expect(google.state.calls).toEqual([]);
    expect((await status()).eventTitle).not.toBe(shown.eventTitle);
    google.state.policy = "open";
    const r = await requestGoogleApproval(
      ctx(),
      entryId,
      { connection: shown.connection, calendarId, language: "pt-BR" },
      appDb,
      deps(),
    );
    expect(r).toMatchObject({ event: { title: shown.eventTitle } });
    expect([...google.state.events.values()][0]?.summary).toBe(
      shown.eventTitle,
    );
  });

  describe("an answer that got lost", () => {
    const unknown = (title: string): GoogleApprovalFailed => ({
      status: "failed",
      reason: "unknown",
      event: { title, link: null, account: CLINIC.email, handle: null },
    });

    test.each(["loseAnswerTo", "dropCallTo"] as const)(
      "approves nothing, then or later, and gives the title to look for: %s",
      async (how) => {
        const q = await question();
        google.state[how] = "create_event";
        expect(await answer(q.envelope)).toEqual(
          unknown(expect.stringMatching(/^\[CANCELADO\].*\([2-9A-Z]{5}\)$/)),
        );
        expect(await audit()).toEqual([]);
        later(5 * 60_000);
        expect((await ask()).status).toBe(
          how === "loseAnswerTo" ? "not_asked" : "question",
        );
        expect(await state()).toBe("none");
      },
    );

    test("keeps the technical cause in the log, off the screen", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const ev = await approve();
        google.state.dropCallTo = "get_event";
        const read = await askChange(ev);
        google.state.dropCallTo = "create_event";
        const created = await ask();
        const told = JSON.stringify([read, created]);
        const logged = JSON.stringify(warn.mock.calls);
        expect([read, created]).toMatchObject([
          { reason: "unproven" },
          { reason: "unknown" },
        ]);
        expect(told).not.toContain("could not reach Google");
        expect(logged.match(/could not reach Google/g)).toHaveLength(2);
      } finally {
        warn.mockRestore();
      }
    });

    test("to a creation Google did not ask about gives the title too", async () => {
      google.state.policy = "open";
      google.state.loseAnswerTo = "create_event";
      const r = await ask();
      expect(r).toEqual(
        unknown([...google.state.events.values()][0]?.summary ?? ""),
      );
    });

    test("about moving approves nothing, and the event is no longer the one to move", async () => {
      const ev = await approve();
      const q = await changeQuestion(ev);
      google.state.loseAnswerTo = "update_event";
      const r = await answer(q.envelope);
      expect(r).toMatchObject({ status: "failed", reason: "unknown" });
      expect("event" in r).toBe(false);
      expect(await changeState()).toBe("none");
      expect(await askChange(ev)).toEqual({
        status: "failed",
        reason: "changed",
      });
      expect(await audit()).toEqual(["google_approval.grant"]);
    });
  });

  test("an event Google describes without an id or a link still gives its title", async () => {
    google.state.policy = "open";
    google.state.createdAs = { id: "ev1" };
    const r = await ask();
    expect(r).toMatchObject({
      status: "not_asked",
      event: { link: null, handle: null, title: expect.any(String) },
    });
    google.state.createdAs = "?";
    expect((await ask()).status).toBe("not_asked");
  });

  describe("a refusal with no approval on record", () => {
    const rows = () =>
      suDb.googleToolApproval.findMany({ where: { tenantId } });

    test("is told with its date, on that tool, account and client only", async () => {
      await agentHears("update_event", "approval_required");
      expect((await status()).tools).toMatchObject([
        { tool: "create_event", state: "none", refusedAt: null },
        {
          tool: "update_event",
          state: "held",
          approvedAt: null,
          expiresAt: null,
          refusedAt: "2027-01-10T15:40:00.000Z",
        },
      ]);
      clientId = "c2";
      expect(await changeState()).toBe("none");
      clientId = "c";
      account = OTHER;
      expect(await changeState()).toBe("none");
    });

    test("never reads as an approval, however old it is", async () => {
      await agentHears("create_event", "approval_required");
      for (const days of [0, 80, 200]) {
        now = new Date(now.getTime() + days * DAY);
        expect((await status()).tools[0]).toMatchObject({
          state: "held",
          approvedAt: null,
          expiresAt: null,
        });
      }
    });

    test("heard many times at once stays on one row, and every call is counted", async () => {
      await suDb.googleMcpCallCount.deleteMany({ where: { tenantId } });
      await Promise.all(
        Array.from({ length: 8 }, () =>
          agentHears("create_event", "approval_required"),
        ),
      );
      later(60_000);
      await agentHears("create_event", "approval_required");
      expect(await rows()).toHaveLength(1);
      expect((await status()).tools[0]?.refusedAt).toBe(
        "2027-01-10T15:41:00.000Z",
      );
      const [day] = await suDb.googleMcpCallCount.findMany({
        where: { tenantId },
      });
      expect(day?.calls).toBe(9);
    });

    test("heard at once on both sides of midnight keeps the count of each day", async () => {
      // One day's calls wait for each other on its count, so only two days can race for the row.
      await suDb.googleMcpCallCount.deleteMany({ where: { tenantId } });
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
          later(i % 2 === 0 ? DAY : -DAY);
          return agentHears("update_event", "approval_required");
        }),
      );
      expect(await rows()).toHaveLength(1);
      const days = await suDb.googleMcpCallCount.findMany({
        where: { tenantId },
      });
      expect(days.map((d) => d.calls)).toEqual([10, 10]);
    });

    test("goes away when Google later runs a change with that tool", async () => {
      await agentHears("update_event", "approval_required");
      later(60_000);
      await agentHears("create_event", "ok");
      expect(await changeState()).toBe("held");
      await agentHears("update_event", "ok", { unchanged: true });
      expect(await changeState()).toBe("held");
      await agentHears("update_event", "ok");
      expect((await status()).tools[1]).toMatchObject({
        state: "none",
        refusedAt: null,
      });
    });

    test("is filled by the approval that follows, on the same row", async () => {
      await agentHears("create_event", "approval_required");
      const [before] = await rows();
      later(60_000);
      await approve();
      const [after, ...more] = await rows();
      expect(more).toEqual([]);
      expect(after?.id).toBe(before?.id as bigint);
      expect(after?.approvedBy).toBe(7n);
      expect(await state()).toBe("approved");
    });

    test("only of the guest says nothing about booking", async () => {
      await agentHears("create_event", "approval_required", {
        guest: "asked",
      });
      later(1000);
      await agentHears("create_event", "ok", { guest: "dropped" });
      expect(await state()).toBe("none");
      expect(await rows()).toEqual([]);
      await agentHears("create_event", "approval_required", {
        guest: "asked",
      });
      await agentHears("create_event", "approval_required", {
        guest: "dropped",
      });
      expect(await state()).toBe("held");
    });

    test("of a tool nobody can approve is not kept", async () => {
      await agentHears("get_event", "approval_required");
      expect(await rows()).toEqual([]);
    });

    test("that cannot be written does not fail the call", async () => {
      await agentHears("create_event", "approval_required", {
        account: { ...CLINIC, clientId: "bad\u0000id" },
      });
      expect(await rows()).toEqual([]);
    });
  });

  test("with an approval on record, a refused invite counts and the booking without the guest does not hide it", async () => {
    await approve();
    later(5 * 60_000);
    await agentHears("create_event", "approval_required", { guest: "asked" });
    later(1000);
    await agentHears("create_event", "ok", { guest: "dropped" });
    await agentHears("create_event", "ok", { unchanged: true });
    expect(await state()).toBe("refused");
  });

  describe("an answer Google turned down", () => {
    const invalid = () =>
      google.rpc({ error: { code: -32602, message: "Invalid params." } }, 400);

    test("says so with Google's words, approves nothing and is not sent again", async () => {
      const q = await question();
      google.state.refuseAnswer = invalid;
      const before = google.state.calls.length;
      expect(await answer(q.envelope)).toMatchObject({
        status: "failed",
        reason: "answer_refused",
        detail: expect.stringContaining("Invalid params."),
      });
      expect(google.state.calls.length).toBe(before + 1);
      expect(await state()).toBe("none");
    });

    test("the same for a tool error, and for moving", async () => {
      const change = await changeQuestion(await approve());
      google.state.refuseAnswer = () => google.isError("No longer valid.");
      expect(await answer(change.envelope)).toMatchObject({
        reason: "answer_refused",
        detail: "No longer valid.",
      });
      expect(await changeState()).toBe("none");
    });

    test.each([
      [
        "a blocking administrator",
        () => google.isError("Blocked.", "AdminPolicyBlock"),
        "admin_blocked",
      ],
      [
        "a refused token",
        () => new Response("Invalid token", { status: 401 }),
        "refused",
      ],
      [
        "a service turned off",
        () => new Response(SERVICE_DISABLED, { status: 403 }),
        "refused",
      ],
      [
        "too many calls",
        () => new Response("slow down", { status: 429 }),
        "refused",
      ],
      ["no answer", () => new Response("down", { status: 503 }), "unknown"],
      [
        "an answer nobody can read",
        () => new Response("<html>", { status: 200 }),
        "unknown",
      ],
    ])("keeps the known cause: %s", async (_n, refusal, reason) => {
      const q = await question();
      google.state.refuseAnswer = refusal;
      expect(await answer(q.envelope)).toMatchObject({ reason });
    });

    test("a request Google turns down before any question is not called expired", async () => {
      google.state.refuseRequest = invalid;
      expect(await ask()).toMatchObject({ reason: "refused" });
    });
  });

  test("an answer after another person's approval sends nothing and keeps the first", async () => {
    const first = await question();
    later(60_000);
    const second = await question();
    later(60_000);
    await answer(first.envelope);
    later(60_000);
    expect(await answer(second.envelope)).toEqual({
      status: "approved",
      event: null,
    });
    expect(google.state.events.size).toBe(1);
    expect((await status()).tools[0]?.approvedAt).toBe(
      "2027-01-10T15:42:00.000Z",
    );
    expect(await audit()).toEqual(["google_approval.grant"]);
  });

  test("the approval dates from the click, and a refusal heard while Google answered does not count", async () => {
    const q = await question();
    google.state.whileAnswering = async () => {
      later(20_000);
      await agentHears("create_event", "approval_required");
    };
    await answer(q.envelope);
    later(5 * 60_000);
    expect((await status()).tools[0]).toMatchObject({
      state: "approved",
      approvedAt: "2027-01-10T15:40:00.000Z",
    });
  });

  test("an answer given while another one is on its way keeps the first", async () => {
    const [first, second] = [await question(), await question()];
    later(60_000);
    await Promise.all([answer(first.envelope), answer(second.envelope)]);
    expect((await status()).tools[0]?.state).toBe("approved");
    // The approval before this question is not taken for one given since.
    google.state.allowed.clear();
    later(DAY);
    const again = await question();
    later(60_000);
    expect((await answer(again.envelope)).status).toBe("approved");
    expect((await status()).tools[0]?.approvedAt).toBe(now.toISOString());
  });

  describe("the second request, for moving and cancelling", () => {
    test("asks by moving the test event, and only the click approves it", async () => {
      const ev = await approve();
      const q = await changeQuestion(ev);
      expect(q.title).toBe(
        "Allow fazer.ai agents to use update_event for this event?",
      );
      expect(google.state.calls.at(-1)).toMatchObject({
        endpoint: "v1",
        tool: "update_event",
        choice: null,
        args: {
          calendarId: "agenda",
          eventId: "ev2",
          startTime: "2027-01-09T15:15:00+00:00",
          endTime: "2027-01-09T15:30:00+00:00",
          notificationLevel: "NONE",
        },
      });
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
      expect(await changeState()).toBe("none");
      later(60_000);
      const before = google.state.calls.length;
      expect(await answer(q.envelope)).toEqual({
        status: "approved",
        event: { ...ev, handle: null },
      });
      expect(
        google.state.calls.slice(before).map((c) => [c.tool, c.choice]),
      ).toEqual([
        ["get_event", null],
        ["update_event", "ALLOW_TOOL_ALWAYS"],
      ]);
      expect((await status()).tools[1]).toMatchObject({
        tool: "update_event",
        state: "approved",
        approvedAt: "2027-01-10T15:41:00.000Z",
      });
      expect(google.state.events.size).toBe(1);
      expect((await trail()).at(-1)).toMatchObject({
        action: "google_approval.grant",
        tool: "update_event",
        event: { title: ev.title, link: ev.link },
      });
    });

    test("denied sends nothing, leaves booking approved and the event where it was", async () => {
      const q = await changeQuestion(await approve());
      const before = google.state.calls.length;
      expect(await answer(q.envelope, "deny")).toEqual({ status: "denied" });
      expect(google.state.calls.length).toBe(before);
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
      expect([await state(), await changeState()]).toEqual([
        "approved",
        "none",
      ]);
      expect(await audit()).toEqual([
        "google_approval.grant",
        "google_approval.deny",
      ]);
    });

    const CASES: [string, () => void, string][] = [
      [
        "edited",
        () => google.edit({ start: { dateTime: "2027-02-01T12:00:00Z" } }),
        "changed",
      ],
      [
        "given a reminder",
        () =>
          google.edit(
            { overrideReminders: { reminders: [{ minutes: 30 }] } },
            false,
          ),
        "changed",
      ],
      [
        "without the default reminders",
        () => google.edit({ useDefaultReminders: false }, false),
        "changed",
      ],
      ["deleted", () => google.state.events.clear(), "gone"],
      [
        "held by Google from being read",
        () => {
          google.state.holdReads = true;
        },
        "unproven",
      ],
      [
        "unreadable, with no answer from Google",
        () => {
          google.state.dropCallTo = "get_event";
        },
        "unproven",
      ],
    ];
    test.each(CASES)(
      "an event %s is not moved, before the question or before the answer",
      async (_n, change, reason) => {
        const ev = await approve();
        change();
        const sent = () =>
          google.state.calls.filter((c) => c.tool === "update_event").length;
        expect(await askChange(ev)).toMatchObject({ status: "failed", reason });
        expect(sent()).toBe(0);
        google = fakeGoogleApproval();
        await suDb.googleToolApproval.deleteMany({ where: { tenantId } });
        const q = await changeQuestion(await approve());
        change();
        expect(await answer(q.envelope)).toMatchObject({
          status: "failed",
          reason,
        });
        expect(sent()).toBe(1);
        expect(await changeState()).toBe("none");
      },
    );

    test("fields Google leaves empty are not taken for an edit", async () => {
      const ev = await approve();
      google.edit({ overrideReminders: {}, useDefaultReminders: true }, false);
      expect((await askChange(ev)).status).toBe("question");
    });

    test("refusals and limits reach the person as in the first one", async () => {
      const ev = await approve();
      google.state.policy = "once_only";
      expect(await askChange(ev)).toMatchObject({ reason: "no_always" });
      google.state.policy = "block";
      expect(await askChange(ev)).toMatchObject({ reason: "admin_blocked" });
      google.state.policy = "ask";
      const q = await changeQuestion(ev);
      google.state.forgetStates = true;
      expect(await answer(q.envelope)).toEqual({
        status: "failed",
        reason: "expired",
      });
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
      expect(await changeState()).toBe("none");
    });

    test("is not asked for another account, another OAuth client or an old event", async () => {
      const ev = await approve();
      google.state.calls.length = 0;
      account = OTHER;
      await expect(askChange(ev)).rejects.toMatchObject({ statusCode: 409 });
      account = CLINIC;
      clientId = "c2";
      const expired = { status: "failed", reason: "expired" } as const;
      expect(await askChange(ev)).toEqual(expired);
      clientId = "c";
      later(10 * 60_000);
      expect(await askChange(ev)).toEqual(expired);
      expect(google.state.calls).toEqual([]);
    });

    test("each tool keeps its own refusal", async () => {
      await answer((await changeQuestion(await approve())).envelope);
      later(5 * 60_000);
      await agentHears("update_event", "approval_required");
      expect([await state(), await changeState()]).toEqual([
        "approved",
        "refused",
      ]);
    });
  });

  describe("another Google account on the credential", () => {
    test("has no approval, and coming back restores the date", async () => {
      await approve();
      account = OTHER;
      expect((await status()).tools[0]?.state).toBe("none");
      account = CLINIC;
      later(DAY);
      expect((await status()).tools[0]).toMatchObject({
        state: "approved",
        approvedAt: "2027-01-10T15:40:00.000Z",
      });
    });

    test("another OAuth client of the same account has no approval, and its question is not this one's", async () => {
      const q = await changeQuestion(await approve());
      clientId = "c2";
      expect((await status()).tools[0]?.state).toBe("none");
      expect(await answer(q.envelope)).toEqual({
        status: "failed",
        reason: "expired",
      });
      clientId = "c";
      expect(await state()).toBe("approved");
    });

    test("between the question and the answer refuses the answer", async () => {
      const q = await question();
      account = OTHER;
      await expect(answer(q.envelope)).rejects.toMatchObject({
        statusCode: 409,
        translationKey: "errors.googleApprovalAccountChanged",
      });
      expect(google.state.events.size).toBe(0);
    });

    test("the same email under another account id is another account", async () => {
      await approve();
      account = { sub: "sub-reassigned", email: CLINIC.email };
      expect(await state()).toBe("none");
      // Only a side with no id goes by the email.
      account = { sub: null, email: CLINIC.email };
      expect(await state()).toBe("approved");
    });
  });

  describe("what the agent's own calls say afterwards", () => {
    const agentCall = (
      outcome: "ok" | "approval_required",
      who = CLINIC,
      endpoint: "v1self" | "v1" = "v1self",
      tool = "create_event",
      client = "c",
    ) =>
      recordGoogleMcpUsage(
        tenantId,
        `vault:${entryId}`,
        {
          record: { product: "calendar", endpoint, tool, outcome },
          account: { ...who, clientId: client },
        },
        appDb,
        now,
      );

    test("a refusal after the click takes the approval down, and a new one starts over", async () => {
      await approve();
      later(DAY);
      await agentCall("ok");
      expect(await state()).toBe("approved");
      later(DAY);
      await agentCall("approval_required");
      expect((await status()).tools[0]).toMatchObject({
        state: "refused",
        refusedAt: now.toISOString(),
      });
      google.state.allowed.clear();
      later(DAY);
      await approve();
      expect((await status()).tools[0]).toMatchObject({
        state: "approved",
        approvedAt: now.toISOString(),
      });
    });

    test("a refusal in the first minute only waits for the next answer", async () => {
      await approve();
      later(1000);
      await agentCall("approval_required");
      expect(await state()).toBe("unconfirmed");
      later(DAY);
      expect(await state()).toBe("unconfirmed");
      await agentCall("approval_required");
      expect(await state()).toBe("refused");
      await agentCall("ok");
      expect(await state()).toBe("approved");
    });

    test("a call accepted after the estimated date ends the expired state, with no new date", async () => {
      await approve();
      later(91 * DAY);
      expect(await state()).toBe("expired");
      await agentCall("ok");
      expect((await status()).tools[0]).toMatchObject({
        state: "outlasted",
        approvedAt: "2027-01-10T15:40:00.000Z",
        expiresAt: "2027-04-10T15:40:00.000Z",
      });
    });

    test("another account, another tool and the person's endpoint say nothing about it", async () => {
      await approve();
      later(DAY);
      await agentCall("approval_required", OTHER);
      await agentCall("approval_required", CLINIC, "v1");
      await agentCall("approval_required", CLINIC, "v1self", "update_event");
      // A call already on its way with another OAuth client's token.
      await agentCall(
        "approval_required",
        CLINIC,
        "v1self",
        "create_event",
        "c0",
      );
      expect(await state()).toBe("approved");
    });
  });
});
