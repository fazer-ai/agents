import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import type { TenantContext } from "@/lib/tenancy";
import {
  answerGoogleApproval,
  answerGoogleEventRemoval,
  dismissGoogleApprovalEvent,
  type GoogleApprovalDeps,
  type GoogleApprovalQuestion,
  PERSONS_FIELDS,
  readGoogleApprovalStatus,
  requestGoogleApproval,
  requestGoogleChangeApproval,
  requestGoogleEventRemoval,
} from "@/modules/integrations/google-mcp/approval";
import {
  type ApprovalTimes,
  approvalState,
} from "@/modules/integrations/google-mcp/approval-store";
import {
  type GoogleMcpUsageEvent,
  readGoogleCredentialIssues,
  recordGoogleMcpUsage,
} from "@/modules/integrations/google-mcp/usage";
import { dbProbeFailed } from "@/tests/db-gate";
import { fakeGoogleApproval } from "../utils/fake-google-approval";

// A person's "always allow" on Google's booking tool: what is asked, what is sent back, what stays
// on record, and that the test event never gets lost. On the test database under the runtime role.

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
      "that refusal still the last answer after a minute",
      row({ lastRefusedAt: at(1000) }),
      60_000,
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
      { connection: (await status()).connection, calendarId, language },
      appDb,
      deps(),
    );
  const question = async (): Promise<GoogleApprovalQuestion> => {
    const r = await ask();
    if (r.status !== "question") throw new Error(`no question: ${r.status}`);
    return r;
  };
  const answer = (envelope: string, choice: "always" | "deny" = "always") =>
    answerGoogleApproval(ctx(), entryId, { envelope, choice }, appDb, deps());
  const askRemoval = (id: string) =>
    requestGoogleEventRemoval(
      ctx(),
      entryId,
      BigInt(id),
      { language: "pt-BR" },
      appDb,
      deps(),
    );
  const askChange = (id: string) =>
    requestGoogleChangeApproval(
      ctx(),
      entryId,
      BigInt(id),
      { language: "pt-BR" },
      appDb,
      deps(),
    );
  const changeQuestion = async (id: string) => {
    const r = await askChange(id);
    if (r.status !== "question") throw new Error(`no question: ${r.status}`);
    return r;
  };
  const startOf = () =>
    new Date(
      [...google.state.events.values()][0]?.start.dateTime ?? "",
    ).toISOString();
  const status = () =>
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
      appDb,
      now,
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
  // An approval clicked through, with its event left in the calendar.
  const approve = async () => {
    const r = await answer((await question()).envelope);
    if (r.status !== "approved" || !r.eventId) throw new Error(r.status);
    return r.eventId;
  };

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
    await suDb.googleApprovalEvent.deleteMany({ where: { tenantId } });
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
      events: [],
    });
    expect(await audit()).toEqual([]);
  });

  test("always allow books the test event, starts the 90 days and is audited", async () => {
    const eventId = await approve();
    expect(google.state.calls.at(-1)?.choice).toBe("ALLOW_TOOL_ALWAYS");
    expect(google.state.calls.every((c) => c.endpoint === "v1")).toBe(true);
    const s = await status();
    expect(s.tools[0]).toMatchObject({
      state: "approved",
      approvedAt: "2027-01-10T15:40:00.000Z",
      expiresAt: "2027-04-10T15:40:00.000Z",
    });
    expect(s.events).toMatchObject([
      { id: eventId, created: true, reachable: true, account: CLINIC.email },
    ]);
    const [log] = await suDb.auditLog.findMany({
      where: { tenantId, action: "google_approval.grant" },
    });
    expect(log).toMatchObject({ actorId: 7n, target: `vault:${entryId}` });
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
    const id = await approve();
    const r = await askRemoval(id);
    expect(r.status).toBe("question");
    const stored = JSON.stringify(
      [
        await suDb.googleToolApproval.findMany({ where: { tenantId } }),
        await suDb.googleApprovalEvent.findMany({ where: { tenantId } }),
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

  test("not allowing sends Google the refusal, approves nothing and is audited", async () => {
    const r = await answer((await question()).envelope, "deny");
    expect(r).toEqual({ status: "denied", eventId: null });
    expect(google.state.calls.at(-1)?.choice).toBe("DENY_ONCE");
    expect(google.state.events.size).toBe(0);
    expect(await state()).toBe("none");
    expect((await status()).events).toEqual([]);
    expect(await audit()).toEqual(["google_approval.deny"]);
  });

  test("a refusal Google overran, because another answer had allowed it, leaves the event tracked", async () => {
    const first = await question();
    const second = await question();
    await answer(first.envelope);
    const r = await answer(second.envelope, "deny");
    if (r.status !== "denied" || !r.eventId) throw new Error(r.status);
    expect(google.state.events.size).toBe(2);
    expect((await status()).events.map((e) => e.id)).toContain(r.eventId);
    expect((await askRemoval(r.eventId)).status).toBe("question");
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
    const id = await approve();
    google.state.events.clear();
    await askRemoval(id);
    expect(
      google.state.calls.map((c) => [c.tool, c.language?.slice(0, 2)]),
    ).toEqual([
      ["create_event", "pt"],
      ["create_event", "pt"],
      ["get_event", "en"],
      ["list_events", "en"],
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
    expect((await status()).events).toEqual([]);
  });

  test("a second click on the same answer books no second event", async () => {
    const q = await question();
    await answer(q.envelope);
    await expect(answer(q.envelope)).rejects.toMatchObject({
      statusCode: 409,
      translationKey: "errors.googleApprovalAlreadyAnswered",
    });
    expect(google.state.events.size).toBe(1);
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
    // A question to book is not an answer to delete.
    await expect(
      answerGoogleEventRemoval(
        ctx(),
        entryId,
        1n,
        { envelope: q.envelope },
        appDb,
        deps(),
      ),
    ).rejects.toMatchObject(bad);
    expect(google.state.events.size).toBe(0);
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
    expect((await status()).events).toEqual([]);
  });

  test("when Google asks nothing, no date is recorded and the event is still tracked", async () => {
    google.state.policy = "open";
    const r = await ask();
    if (r.status !== "not_asked") throw new Error(r.status);
    expect(await state()).toBe("none");
    expect(await audit()).toEqual([]);
    expect((await status()).events.map((e) => e.id)).toEqual([
      String(r.eventId),
    ]);
  });

  describe("an answer that got lost", () => {
    test("is found by its event, with the approval dated from the click", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      expect(await answer(q.envelope)).toMatchObject({
        status: "failed",
        reason: "unknown",
      });
      expect(await state()).toBe("none");
      const [left] = (await status()).events;
      expect(left?.created).toBe(false);
      later(5 * 60_000);
      // Looking for it opens the delete question, on the event that was found.
      expect((await askRemoval(String(left?.id))).status).toBe("question");
      expect((await status()).tools[0]).toMatchObject({
        state: "approved",
        approvedAt: "2027-01-10T15:40:00.000Z",
      });
      expect((await status()).events[0]?.created).toBe(true);
      expect(await audit()).toEqual(["google_approval.grant"]);
    });

    test("a new request brings back the lost one instead of booking a second event", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      const r = await requestGoogleApproval(
        ctx(8n),
        entryId,
        {
          connection: (await status()).connection,
          calendarId,
          language: "pt-BR",
        },
        appDb,
        deps(),
      );
      expect(r).toMatchObject({ status: "recovered" });
      expect(google.state.events.size).toBe(1);
      expect(await state()).toBe("approved");
      // The administrator who found it is the actor, and the one who clicked is named.
      const [log] = await suDb.auditLog.findMany({
        where: { tenantId, action: "google_approval.grant" },
      });
      expect(log).toMatchObject({
        actorId: 8n,
        after: { approvedBy: "7", recovered: true },
      });
      const [row] = await suDb.googleToolApproval.findMany({
        where: { tenantId },
      });
      expect(row?.approvedBy).toBe(7n);
    });

    test("sent through another OAuth client does not stand for this one", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      clientId = "c2";
      google.state.allowed.clear();
      expect((await ask()).status).toBe("question");
      expect(await state()).toBe("none");
      // The left event is still listed, and settling it credits the client that asked.
      const [left] = (await status()).events;
      expect((await askRemoval(String(left?.id))).status).toBe("question");
      expect(await state()).toBe("none");
      clientId = "c";
      expect(await state()).toBe("approved");
    });

    test("is not settled by a copy or by an edited event", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      const [ev] = [...google.state.events.values()];
      if (!ev) throw new Error("no event");
      google.state.events.set("copy", { ...ev, id: "copy" });
      google.state.allowed.clear();
      expect((await ask()).status).toBe("question");
      google.state.events.delete("copy");
      ev.summary = `Consulta ${ev.summary}`;
      expect((await ask()).status).toBe("question");
      expect((await status()).events).toHaveLength(1);
      expect(await state()).toBe("none");
    });

    test("out of reach on another calendar does not hold a new request", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      google.state.allowed.clear();
      google.state.hidden.add("agenda");
      calendarId = "sala";
      expect((await ask()).status).toBe("question");
      expect((await status()).events).toHaveLength(1);
    });

    test("still on its way to one calendar holds only that one", async () => {
      const q = await question();
      google.state.dropCallTo = "create_event";
      await answer(q.envelope);
      expect(await ask()).toEqual({ status: "failed", reason: "checking" });
      calendarId = "sala";
      expect((await ask()).status).toBe("question");
    });

    test("that approved nothing is left alone by a request for another calendar", async () => {
      google.state.policy = "open";
      google.state.loseAnswerTo = "create_event";
      await ask();
      google.state.policy = "ask";
      google.state.calls.length = 0;
      calendarId = "sala";
      expect((await ask()).status).toBe("question");
      expect(google.state.calls.map((c) => c.tool)).toEqual(["create_event"]);
    });

    test("keeps what the agent heard after the click", async () => {
      await approve();
      google.state.allowed.clear();
      later(DAY);
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      await recordGoogleMcpUsage(
        tenantId,
        `vault:${entryId}`,
        {
          record: {
            product: "calendar",
            endpoint: "v1self",
            tool: "create_event",
            outcome: "approval_required",
          },
          account: { ...CLINIC, clientId },
        },
        appDb,
        now,
      );
      expect((await ask()).status).toBe("recovered");
      expect(await state()).toBe("refused");
    });

    test("is searched to the last page, and an unreadable list proves nothing", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      google.state.brokenList = true;
      expect(await ask()).toMatchObject({ reason: "unknown" });
      google.state.brokenList = false;
      google.state.unrelated = 30;
      expect(await ask()).toMatchObject({ reason: "unknown" });
      expect((await status()).events).toHaveLength(1);
      google.state.unrelated = 3;
      expect((await ask()).status).toBe("recovered");
    });

    test("carries a refusal heard before a first approval was found", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      await agentHears("create_event", "approval_required");
      expect((await ask()).status).toBe("recovered");
      expect(await state()).toBe("refused");
    });

    test("carries a refusal of the guest too, which counts once there is an approval", async () => {
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      await agentHears("create_event", "approval_required", {
        guest: "asked",
      });
      await agentHears("create_event", "ok", { guest: "dropped" });
      expect((await ask()).status).toBe("recovered");
      expect(await state()).toBe("refused");
    });

    test("clears the write warning the refused booking had left", async () => {
      await suDb.googleMcpCallCount.deleteMany({ where: { tenantId } });
      later(-60_000);
      await recordGoogleMcpUsage(
        tenantId,
        `vault:${entryId}`,
        {
          record: {
            product: "calendar",
            endpoint: "v1self",
            tool: "create_event",
            outcome: "approval_required",
          },
          write: { ok: false, cause: "agent_policy" },
        },
        suDb,
        now,
      );
      later(60_000);
      const q = await question();
      google.state.loseAnswerTo = "create_event";
      await answer(q.envelope);
      later(5 * 60_000);
      expect(
        (await readGoogleCredentialIssues(suDb, tenantId, [entryId], now)).map(
          (i) => i.problem,
        ),
      ).toEqual(["agent_policy"]);
      expect((await ask()).status).toBe("recovered");
      expect(
        await readGoogleCredentialIssues(suDb, tenantId, [entryId], now),
      ).toEqual([]);
    });

    test("holds a new request while the event may still appear, then lets go", async () => {
      const q = await question();
      google.state.dropCallTo = "create_event";
      expect(await answer(q.envelope)).toMatchObject({ reason: "unknown" });
      expect(await ask()).toEqual({ status: "failed", reason: "checking" });
      later(2 * 60_000);
      expect((await ask()).status).toBe("question");
      expect((await status()).events).toEqual([]);
      expect(await state()).toBe("none");
    });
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
      expect((await status()).events).toEqual([]);
    });

    test("the same for a tool error, for moving and for deleting", async () => {
      const id = await approve();
      const change = await changeQuestion(id);
      google.state.refuseAnswer = () => google.isError("No longer valid.");
      expect(await answer(change.envelope)).toMatchObject({
        reason: "answer_refused",
        detail: "No longer valid.",
      });
      const r = await askRemoval(id);
      if (r.status !== "question") throw new Error(r.status);
      google.state.refuseAnswer = invalid;
      expect(
        await answerGoogleEventRemoval(
          ctx(),
          entryId,
          BigInt(id),
          { envelope: r.envelope },
          appDb,
          deps(),
        ),
      ).toMatchObject({ reason: "answer_refused" });
      expect(google.state.events.size).toBe(1);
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

  test("an answer Google did not need keeps the approval that came first", async () => {
    const first = await question();
    later(60_000);
    const second = await question();
    later(60_000);
    await answer(first.envelope);
    later(60_000);
    expect((await answer(second.envelope)).status).toBe("approved");
    expect((await status()).tools[0]?.approvedAt).toBe(
      "2027-01-10T15:42:00.000Z",
    );
    expect(await audit()).toEqual(["google_approval.grant"]);
  });

  describe("the second request, for moving and cancelling", () => {
    test("asks by moving the test event, and only the click approves it", async () => {
      const id = await approve();
      const q = await changeQuestion(id);
      expect(q.title).toBe(
        "Allow fazer.ai agents to use update_event for this event?",
      );
      expect(google.state.calls.at(-1)).toMatchObject({
        endpoint: "v1",
        tool: "update_event",
        choice: null,
        args: {
          startTime: "2027-01-09T15:15:00+00:00",
          endTime: "2027-01-09T15:30:00+00:00",
          notificationLevel: "NONE",
        },
      });
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
      expect(await changeState()).toBe("none");
      later(60_000);
      expect(await answer(q.envelope)).toEqual({
        status: "approved",
        eventId: id,
      });
      expect(google.state.calls.at(-1)?.choice).toBe("ALLOW_TOOL_ALWAYS");
      expect((await status()).tools[1]).toMatchObject({
        tool: "update_event",
        state: "approved",
        approvedAt: "2027-01-10T15:41:00.000Z",
      });
      expect(google.state.events.size).toBe(1);
      expect((await askRemoval(id)).status).toBe("question");
    });

    test("denied leaves booking approved and the event ready to go", async () => {
      const id = await approve();
      const q = await changeQuestion(id);
      expect(await answer(q.envelope, "deny")).toEqual({
        status: "denied",
        eventId: id,
      });
      expect(google.state.calls.at(-1)?.choice).toBe("DENY_ONCE");
      expect([await state(), await changeState()]).toEqual([
        "approved",
        "none",
      ]);
      expect(await audit()).toEqual([
        "google_approval.grant",
        "google_approval.deny",
      ]);
      expect((await askRemoval(id)).status).toBe("question");
    });

    test("not asked records no date, and the moved event is still the test one", async () => {
      google.state.policy = "open";
      const r = await ask();
      if (r.status !== "not_asked" || !r.eventId) throw new Error(r.status);
      expect(await askChange(r.eventId)).toEqual({ status: "not_asked" });
      expect(startOf()).toBe("2027-01-09T15:15:00.000Z");
      expect(await askChange(r.eventId)).toEqual({ status: "not_asked" });
      expect(startOf()).toBe("2027-01-09T15:30:00.000Z");
      expect(await changeState()).toBe("none");
      expect((await askRemoval(r.eventId)).status).toBe("question");
    });

    test("a lost answer is proven by the event's new time", async () => {
      const id = await approve();
      const q = await changeQuestion(id);
      google.state.loseAnswerTo = "update_event";
      later(60_000);
      expect(await answer(q.envelope)).toMatchObject({ reason: "unknown" });
      expect(await changeState()).toBe("none");
      later(5 * 60_000);
      await agentHears("update_event", "ok");
      expect(await askChange(id)).toEqual({ status: "recovered" });
      expect((await status()).tools[1]).toMatchObject({
        state: "approved",
        approvedAt: "2027-01-10T15:41:00.000Z",
      });
      const logs = await suDb.auditLog.findMany({
        where: { tenantId, action: "google_approval.grant" },
        orderBy: { id: "asc" },
      });
      expect(logs.at(-1)?.after).toMatchObject({
        tool: "update_event",
        recovered: true,
        approvedBy: "7",
      });
    });

    test("deleting the event settles a lost answer too", async () => {
      const id = await approve();
      const q = await changeQuestion(id);
      google.state.loseAnswerTo = "update_event";
      await answer(q.envelope);
      expect((await askRemoval(id)).status).toBe("question");
      expect(await changeState()).toBe("approved");
    });

    test("an answer that never reached Google approves nothing and can be asked again", async () => {
      const id = await approve();
      const q = await changeQuestion(id);
      google.state.dropCallTo = "update_event";
      expect(await answer(q.envelope)).toMatchObject({ reason: "unknown" });
      expect((await askChange(id)).status).toBe("question");
      expect(await changeState()).toBe("none");
      expect((await askRemoval(id)).status).toBe("question");
      expect(await changeState()).toBe("none");
    });

    test("refusals and limits reach the person as in the first one", async () => {
      const id = await approve();
      google.state.policy = "once_only";
      expect(await askChange(id)).toMatchObject({ reason: "no_always" });
      google.state.policy = "block";
      expect(await askChange(id)).toMatchObject({ reason: "admin_blocked" });
      google.state.policy = "ask";
      const q = await changeQuestion(id);
      google.state.forgetStates = true;
      expect(await answer(q.envelope)).toEqual({
        status: "failed",
        reason: "expired",
      });
      expect(startOf()).toBe("2027-01-09T15:00:00.000Z");
      expect(await changeState()).toBe("none");
    });

    test("an event somebody edited is not moved", async () => {
      const id = await approve();
      for (const e of google.state.events.values()) e.summary = "Consulta";
      google.state.calls.length = 0;
      expect(await askChange(id)).toEqual({
        status: "failed",
        reason: "changed",
      });
      expect(google.state.calls.map((c) => c.tool)).toEqual(["get_event"]);
    });

    test("is not asked for another account or OAuth client", async () => {
      const id = await approve();
      google.state.calls.length = 0;
      account = OTHER;
      await expect(askChange(id)).rejects.toMatchObject({ statusCode: 409 });
      account = CLINIC;
      clientId = "c2";
      await expect(askChange(id)).rejects.toMatchObject({ statusCode: 409 });
      expect(google.state.calls.some((c) => c.tool === "update_event")).toBe(
        false,
      );
    });

    test("each tool keeps its own refusal", async () => {
      const id = await approve();
      await answer((await changeQuestion(id)).envelope);
      later(5 * 60_000);
      await agentHears("update_event", "approval_required");
      expect([await state(), await changeState()]).toEqual([
        "approved",
        "refused",
      ]);
    });
  });

  test("every field Google gives an event is either checked before deleting or Google's own", async () => {
    const { body } = await Bun.file(
      "tests/fixtures/google-mcp/calendar-v1-tools-list.json",
    ).json();
    const tool = body.result.tools.find(
      (x: { name: string }) => x.name === "get_event",
    );
    const checked = [
      "summary",
      "start",
      "end",
      "availability",
      "eventType",
      "status",
      "visibility",
      "useDefaultReminders",
      ...PERSONS_FIELDS,
    ];
    // Written by Google, or the older name of a checked one.
    const googles = [
      "id",
      "htmlLink",
      "created",
      "updated",
      "creator",
      "organizer",
      "transparency",
    ];
    expect(Object.keys(tool.outputSchema.properties).sort()).toEqual(
      [...checked, ...googles].sort(),
    );
  });

  describe("the test event", () => {
    test("is deleted by a person's answer to Google's own question", async () => {
      const id = await approve();
      const r = await askRemoval(id);
      if (r.status !== "question") throw new Error(r.status);
      expect(google.state.events.size).toBe(1);
      expect(
        await answerGoogleEventRemoval(
          ctx(),
          entryId,
          BigInt(id),
          { envelope: r.envelope },
          appDb,
          deps(),
        ),
      ).toEqual({ status: "removed" });
      expect(google.state.calls.at(-1)).toMatchObject({
        tool: "delete_event",
        choice: "ALLOW_ONCE",
      });
      expect(google.state.events.size).toBe(0);
      expect((await status()).events).toEqual([]);
      expect(await audit()).toEqual([
        "google_approval.grant",
        "google_approval_event.remove",
      ]);
      expect(await state()).toBe("approved");
    });

    test("stays listed when the person walks away before deleting it", async () => {
      const id = await approve();
      await askRemoval(id);
      later(30 * DAY);
      expect((await status()).events.map((e) => e.id)).toEqual([id]);
      expect((await askRemoval(id)).status).toBe("question");
    });

    test("already deleted in Google is recognized, with no question", async () => {
      const id = await approve();
      google.state.events.clear();
      expect(await askRemoval(id)).toEqual({ status: "removed" });
      expect((await status()).events).toEqual([]);
      expect(google.state.calls.some((c) => c.tool === "delete_event")).toBe(
        false,
      );
    });

    test("on a calendar Google stopped showing is not taken as gone", async () => {
      const id = await approve();
      google.state.calendarHidden = true;
      expect(await askRemoval(id)).toMatchObject({
        status: "failed",
        reason: "unproven",
      });
      expect((await status()).events).toHaveLength(1);
    });

    test.each([
      ["a guest", { attendees: [{ email: "ana@example.com" }] }],
      ["another time", { start: { dateTime: "2027-02-01T12:00:00Z" } }],
      [
        "a whole move to another day",
        {
          start: { dateTime: "2027-02-01T12:00:00Z" },
          end: { dateTime: "2027-02-01T12:15:00Z" },
        },
      ],
      ["a longer slot", { end: { dateTime: "2027-01-09T16:00:00Z" } }],
      ["a note", { description: "Retorno" }],
      ["a repetition", { recurrence: ["RRULE:FREQ=WEEKLY"] }],
      ["a place in a series", { recurringEventId: "serie" }],
      ["an attachment", { attachments: [{ fileUrl: "https://x.test" }] }],
      ["a video room", { conferenceUrl: "https://meet.example.com/a" }],
      ["its time held", { availability: "AVAILABILITY_BUSY" }],
      ["no word on its time", { availability: undefined }],
      ["reminders of its own", { overrideReminders: [{ minutes: 10 }] }],
      ["its reminders off", { useDefaultReminders: false }],
      ["its visibility set", { visibility: "private" }],
      ["a tentative status", { status: "tentative" }],
      ["another kind", { eventType: "FOCUS_TIME" }],
    ])("with %s is somebody's, even under the same title", async (_n, edit) => {
      const id = await approve();
      const r = await askRemoval(id);
      if (r.status !== "question") throw new Error(r.status);
      for (const e of google.state.events.values()) Object.assign(e, edit);
      expect(await askRemoval(id)).toEqual({
        status: "failed",
        reason: "changed",
      });
      expect(
        await answerGoogleEventRemoval(
          ctx(),
          entryId,
          BigInt(id),
          { envelope: r.envelope },
          appDb,
          deps(),
        ),
      ).toEqual({ status: "failed", reason: "changed" });
      expect(google.state.events.size).toBe(1);
    });

    // Before the credential reconnects it still has the old address, which can be somebody else's.
    test.each([
      ["reconnected", { email: "novo@example.com" }],
      ["not reconnected", {}],
    ])(
      "is followed when the account of its primary calendar is renamed, %s",
      async (_n, now) => {
        calendarId = CLINIC.email;
        const id = await approve();
        google.state.primary = "novo@example.com";
        account = { ...CLINIC, ...now };
        for (const e of google.state.events.values())
          e.calendarId = "novo@example.com";
        expect((await askRemoval(id)).status).toBe("question");
      },
    );

    test("somebody turned into a real one is never offered for deletion", async () => {
      const id = await approve();
      for (const e of google.state.events.values()) e.summary = "Consulta";
      expect(await askRemoval(id)).toEqual({
        status: "failed",
        reason: "changed",
      });
      expect(google.state.calls.some((c) => c.tool === "delete_event")).toBe(
        false,
      );
    });

    test("that Google will not let us read is not offered for deletion", async () => {
      const id = await approve();
      google.state.holdReads = true;
      expect(await askRemoval(id)).toMatchObject({
        status: "failed",
        reason: "unproven",
      });
      expect(google.state.calls.some((c) => c.tool === "delete_event")).toBe(
        false,
      );
    });

    test("turned into a real one with the question open is not deleted", async () => {
      const id = await approve();
      const r = await askRemoval(id);
      if (r.status !== "question") throw new Error(r.status);
      for (const e of google.state.events.values()) e.summary = "Consulta";
      expect(
        await answerGoogleEventRemoval(
          ctx(),
          entryId,
          BigInt(id),
          { envelope: r.envelope },
          appDb,
          deps(),
        ),
      ).toEqual({ status: "failed", reason: "changed" });
      expect(google.state.events.size).toBe(1);
    });

    test("is dismissed by hand without asking Google", async () => {
      const id = await approve();
      const calls = google.state.calls.length;
      await dismissGoogleApprovalEvent(ctx(), entryId, BigInt(id), appDb);
      expect((await status()).events).toEqual([]);
      expect(google.state.calls.length).toBe(calls);
      expect(await audit()).toContain("google_approval_event.remove");
    });
  });

  describe("another Google account on the credential", () => {
    test("has no approval, keeps the event listed with its account, and coming back restores the date", async () => {
      const id = await approve();
      const q = await question().catch(() => null);
      expect(q).toBeNull();
      account = OTHER;
      const s = await status();
      expect(s.tools[0]?.state).toBe("none");
      expect(s.events[0]).toMatchObject({
        id,
        reachable: false,
        account: CLINIC.email,
      });
      await expect(askRemoval(id)).rejects.toMatchObject({ statusCode: 409 });
      account = CLINIC;
      later(DAY);
      expect((await status()).tools[0]).toMatchObject({
        state: "approved",
        approvedAt: "2027-01-10T15:40:00.000Z",
      });
    });

    test("another OAuth client of the same account has no approval either", async () => {
      const id = await approve();
      const q = await askRemoval(id);
      if (q.status !== "question") throw new Error(q.status);
      clientId = "c2";
      const s = await status();
      expect(s.tools[0]?.state).toBe("none");
      // The event is the account's, so it can still be deleted, through a question of this client.
      expect(s.events[0]?.reachable).toBe(true);
      expect(
        await answerGoogleEventRemoval(
          ctx(),
          entryId,
          BigInt(id),
          { envelope: q.envelope },
          appDb,
          deps(),
        ),
      ).toEqual({ status: "failed", reason: "expired" });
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

    test("a refusal in the first minute only waits", async () => {
      await approve();
      later(1000);
      await agentCall("approval_required");
      expect(await state()).toBe("unconfirmed");
      later(60_000);
      expect(await state()).toBe("refused");
      await agentCall("ok");
      expect(await state()).toBe("approved");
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
