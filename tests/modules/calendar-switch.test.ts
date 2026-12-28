import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  assertAgentToolGrantsResolvable,
  replaceAgentToolSelections,
  updateAgentAndGrants,
} from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import { calendarPathInUse } from "@/modules/appointments/calendar-path";
import { recordAppointment } from "@/modules/appointments/record";
import {
  appointmentReminderHandler,
  cancelThreadAppointments,
  hasLiveAppointment,
} from "@/modules/appointments/reminders";
import {
  type CalendarSwitchDeps,
  planCalendarSwitch,
  switchCalendarIntegration,
} from "@/modules/integrations/calendar-switch";
import type { GoogleConnectionReport } from "@/modules/integrations/google-mcp/connection-test";
import { integrationSwitch } from "@/modules/mcp/write-webhooks";
import { calendarSuite } from "../utils/calendar-suite";
import { seedChatwootInstance } from "../utils/chatwoot";
import { fakeGoogleCalendar } from "../utils/fake-google-calendar-mcp";
import { fakeGoogleCalendarRest } from "../utils/fake-google-calendar-rest";

// Turning a Google Calendar integration into the other one, the refusal of both on one agent, and what
// follows the integration in use from then on: /reset and the reminder.

const s = await calendarSuite();
const LEGACY = "GOOGLE_CALENDAR";
const MCP = "GOOGLE_CALENDAR_MCP";
let seq = 0;

describe.skipIf(!s.dbUp)("switching the Google Calendar integration", () => {
  let instanceId = 0n;
  beforeAll(async () => {
    await s.start("cal-switch");
    instanceId = (
      await seedChatwootInstance(s.su, {
        tenantId: s.tenantId(),
        accountId: 9_207_100 + (process.pid % 1000),
      })
    ).id;
  });
  afterAll(() => s.stop());

  const ctx = (): TenantContext => ({
    tenantId: s.tenantId(),
    userId: null,
    role: "TENANT_ADMIN",
  });
  const named = (n: string) => `${n} ${++seq}`;

  async function credential(approved = true, email = "clinica@example.com") {
    const { id } = await s.su.vaultEntry.create({
      data: {
        tenantId: s.tenantId(),
        name: named("google"),
        kind: "google_oauth",
        secret: encryptJson({
          clientId: "client",
          clientSecret: "x",
          accessToken: "fresh",
          refreshToken: "r",
          expiresAt: Date.now() + 3_600_000,
          email,
          // Connected before the id was kept, when the address alone names the account.
          ...(email === "clinica@example.com" ? { sub: "S-1" } : {}),
        }),
      },
      select: { id: true },
    });
    if (approved)
      await s.su.googleToolApproval.createMany({
        data: ["create_event", "update_event"].map((tool) => ({
          tenantId: s.tenantId(),
          vaultEntryId: id,
          tool,
          accountKey: "sub:S-1",
          googleSubject: "S-1",
          googleAccount: "clinica@example.com",
          oauthClientId: "client",
          approvedAt: new Date(),
        })),
      });
    return id;
  }
  async function integration(
    catalogType: string,
    over: { credentialId?: bigint; name?: string; enabled?: boolean } = {},
  ) {
    return s.su.integrationInstance.create({
      data: {
        tenantId: s.tenantId(),
        catalogType,
        name: over.name ?? named("Agenda"),
        enabled: over.enabled ?? true,
        config: { calendarIds: ["primary", "sala"], timeZone: "UTC" },
        credentialRef: over.credentialId ? `vault:${over.credentialId}` : null,
      },
    });
  }
  const grant = (id: bigint) => ({
    source: "INTEGRATION",
    integrationInstanceId: String(id),
    enabledTools: ["calendar_list_events"],
  });
  async function agent(...ids: bigint[]) {
    const a = await s.su.agent.create({
      data: { tenantId: s.tenantId(), name: named("Bia"), systemPrompt: "x" },
      select: { id: true, name: true },
    });
    if (ids.length > 0)
      await s.su.agentToolSelection.createMany({
        data: ids.map((id) => ({
          tenantId: s.tenantId(),
          agentId: a.id,
          source: "INTEGRATION" as const,
          integrationInstanceId: id,
          knowledgeBaseIds: [],
          enabledTools: ["calendar_list_events"],
        })),
      });
    return a;
  }
  const rest = fakeGoogleCalendarRest();
  const deps = (over: Partial<GoogleConnectionReport> = {}) => {
    const tested: bigint[] = [];
    const d: CalendarSwitchDeps = {
      testConnection: (async (_c: unknown, entryId: bigint) => {
        tested.push(entryId);
        return {
          ok: true,
          checks: [],
          calendars: [
            { id: "clinica@example.com", summary: "Clínica" },
            { id: "sala", summary: "Sala" },
          ],
          ...over,
        };
      }) as never,
      resolveToken: async () => "tok",
      assertSafe: async () => undefined,
      fetchImpl: rest.fetchImpl,
    };
    return { d, tested };
  };
  const typeOf = async (...ids: bigint[]) =>
    (
      await s.su.integrationInstance.findMany({
        where: { id: { in: ids } },
        orderBy: { id: "asc" },
        select: { catalogType: true },
      })
    ).map((r) => r.catalogType);
  async function refusal(p: Promise<unknown>): Promise<AppError> {
    try {
      await p;
    } catch (e) {
      if (e instanceof AppError) return e;
      throw e;
    }
    throw new Error("expected a refusal");
  }

  test("the row stays, with its config and grants, both ways, and each way is audited", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const a = await agent(i.id);
    const { d } = deps();
    await switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d);
    expect(await typeOf(i.id)).toEqual([MCP]);
    const { d: back, tested } = deps({ ok: false });
    await switchCalendarIntegration(ctx(), i.id, { to: LEGACY }, s.app, back);
    const now = await s.su.integrationInstance.findUniqueOrThrow({
      where: { id: i.id },
    });
    expect({
      type: now.catalogType,
      config: now.config,
      credential: now.credentialRef,
      tested,
      grants: await s.su.agentToolSelection.findMany({
        where: { agentId: a.id },
        select: { integrationInstanceId: true, enabledTools: true },
      }),
      audited: await s.su.auditLog.count({
        where: {
          tenantId: s.tenantId(),
          action: "integration.update",
          target: `integration:${i.id}`,
        },
      }),
    }).toEqual({
      type: LEGACY,
      config: i.config,
      credential: i.credentialRef,
      tested: [],
      grants: [
        {
          integrationInstanceId: i.id,
          enabledTools: ["calendar_list_events"],
        },
      ],
      audited: 2,
    });
  });

  test("a connection that fails refuses the switch and names the step", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const { d } = deps({
      ok: false,
      checks: [{ check: "calendar", status: "failed", step: "agent_flag" }],
    });
    const e = await refusal(
      switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d),
    );
    const none = await integration(LEGACY);
    const e2 = await refusal(planCalendarSwitch(ctx(), none.id, MCP, s.app, d));
    expect({
      status: e.statusCode,
      key: e.translationKey,
      noCredential: e2.translationKey,
      type: await typeOf(i.id),
    }).toEqual({
      status: 409,
      key: "errors.googleSwitchAgentFlag",
      noCredential: "errors.integrationSwitchNoCredential",
      type: [LEGACY],
    });
  });

  test("a calendar the MCP server does not list is named, and `primary` is not one", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const { d } = deps({ calendars: [{ id: "x", summary: "x" }] });
    const plan = await planCalendarSwitch(ctx(), i.id, MCP, s.app, d);
    expect(plan.unreadableCalendars.map((c) => c.calendarId)).toEqual(["sala"]);
  });

  // The third of the three last answers: one confirmation for all, saying which ones lack it.
  test("those that share an agent go together, with one confirmation naming who lacks the permission", async () => {
    const ok = await credential();
    const lacking = await credential(false);
    const a = await integration(LEGACY, { credentialId: ok });
    const b = await integration(LEGACY, { credentialId: lacking });
    const c = await integration(LEGACY, {
      credentialId: lacking,
      enabled: false,
    });
    const alone = await integration(LEGACY, { credentialId: ok });
    await agent(a.id, b.id);
    await agent(b.id, c.id);
    await agent(alone.id);
    const { d, tested } = deps();
    const plan = await planCalendarSwitch(ctx(), a.id, MCP, s.app, d);
    expect(plan.integrations.map((i) => i.name)).toEqual([
      a.name,
      b.name,
      c.name,
    ]);
    expect(plan.missingApproval.map((i) => i.name)).toEqual([b.name, c.name]);
    expect(tested).toEqual([ok, lacking]);
    const e = await refusal(
      switchCalendarIntegration(ctx(), a.id, { to: MCP }, s.app, d),
    );
    expect(e.translationParams).toEqual({ names: `${b.name}, ${c.name}` });
    expect(await typeOf(a.id, b.id, c.id)).toEqual([LEGACY, LEGACY, LEGACY]);
    await switchCalendarIntegration(
      ctx(),
      a.id,
      { to: MCP, confirmed: true },
      s.app,
      d,
    );
    expect(await typeOf(a.id, b.id, c.id, alone.id)).toEqual([
      MCP,
      MCP,
      MCP,
      LEGACY,
    ]);
  });

  test("a name the other type already has is refused before anything changes", async () => {
    const name = named("Mesma");
    const i = await integration(LEGACY, {
      name,
      credentialId: await credential(),
    });
    await integration(MCP, { name });
    const e = await refusal(
      switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, deps().d),
    );
    expect([e.statusCode, e.translationKey]).toEqual([
      409,
      "errors.integrationSwitchNameTaken",
    ]);
  });

  test("an integration tied in by an agent saved during the review is not left behind", async () => {
    const cred = await credential();
    const a = await integration(LEGACY, { credentialId: cred });
    const b = await integration(LEGACY, { credentialId: cred });
    const { d } = deps();
    const test = d.testConnection as NonNullable<typeof d.testConnection>;
    d.testConnection = async (...args) => {
      await agent(a.id, b.id);
      return test(...args);
    };
    const e = await refusal(
      switchCalendarIntegration(ctx(), a.id, { to: MCP }, s.app, d),
    );
    expect([e.translationKey, await typeOf(a.id, b.id)]).toEqual([
      "errors.integrationSwitchChanged",
      [LEGACY, LEGACY],
    ]);
  });

  test("a request repeated after it went through does not take the integration back", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const { d } = deps();
    await switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d);
    const again = await refusal(
      switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d),
    );
    const seen = await refusal(planCalendarSwitch(ctx(), i.id, MCP, s.app, d));
    expect([
      again.statusCode,
      again.translationKey,
      seen.translationKey,
      await typeOf(i.id),
    ]).toEqual([
      409,
      "errors.integrationSwitchAlready",
      "errors.integrationSwitchAlready",
      [MCP],
    ]);
  });

  test("a booking of another account, closed with no mark, or closed by a /reset and changed in Google since, counts as not found, and a cancelled one does not", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const t = s.tenantId();
    const booked = async (
      name: string,
      over: Partial<Parameters<typeof recordAppointment>[0]>,
      closed: { cancelledAt: Date; legacyResetAt?: Date } | null = null,
      event: Parameters<typeof rest.add>[0] | object = {},
    ) => {
      const externalId = `${name}${t}`;
      rest.add({
        id: externalId,
        summary: "Consulta",
        extendedProperties: { private: { secv4Contact: `${t}:7` } },
        ...event,
      });
      await recordAppointment({
        tenantId: t,
        threadId: `${t}:1:6`,
        externalId,
        startISO: "2099-06-22T10:00:00-03:00",
        summary: "Consulta",
        contactId: 7n,
        googleAccount: "clinica@example.com",
        base: s.app,
        ...over,
      });
      if (closed)
        await s.su.appointment.updateMany({
          where: { tenantId: t, externalId },
          data: closed,
        });
    };
    const count = async () =>
      (await planCalendarSwitch(ctx(), i.id, MCP, s.app, deps().d))
        .bookingsWithoutCustomer;
    const at = new Date();
    rest.events.length = 0;
    const seen: unknown[] = [];
    await booked("same", {});
    seen.push(await count());
    await booked("account", { googleAccount: "outra@example.com" });
    seen.push(await count());
    await booked("reset", {}, { cancelledAt: at, legacyResetAt: at });
    seen.push(await count());
    await booked("closed", {}, { cancelledAt: at });
    seen.push(await count());
    await booked(
      "marked",
      {},
      { cancelledAt: at },
      {
        summary: "[CANCELADO] Consulta",
      },
    );
    seen.push(await count());
    const reset = { cancelledAt: at, legacyResetAt: at };
    await booked("resettime", {}, reset, {
      start: { dateTime: "2099-06-22T15:00:00-03:00" },
    });
    seen.push(await count());
    await booked("resettitle", {}, reset, { summary: "Outra" });
    seen.push(await count());
    await booked("resetplace", { calendarId: "sala" }, reset);
    seen.push(await count());
    // Moved while the record stands, the tools still reach it.
    await booked("time", {}, null, {
      start: { dateTime: "2099-06-22T15:00:00-03:00" },
    });
    seen.push(await count());
    rest.events.length = 0;
    expect(seen).toEqual([0, 1, 1, 2, 2, 3, 4, 5, 5]);
  });

  test("an account whose address was stored with capitals reaches its bookings in the count", async () => {
    const t = s.tenantId();
    const i = await integration(LEGACY, {
      credentialId: await credential(true, "Clinica@Example.com"),
    });
    const externalId = `caps${t}`;
    rest.events.length = 0;
    rest.add({
      id: externalId,
      extendedProperties: { private: { secv4Contact: `${t}:7` } },
    });
    await recordAppointment({
      tenantId: t,
      threadId: `${t}:1:9`,
      externalId,
      startISO: "2099-06-22T10:00:00-03:00",
      contactId: 7n,
      googleAccount: "clinica@example.com",
      base: s.app,
    });
    const plan = await planCalendarSwitch(ctx(), i.id, MCP, s.app, deps().d);
    rest.events.length = 0;
    expect(plan.bookingsWithoutCustomer).toBe(0);
  });

  test("the way back counts what was cancelled over MCP on a calendar that blocks the others", async () => {
    const t = s.tenantId();
    const cancelledAt = new Date();
    const cal = `bloqueio${t}`;
    for (const [name, over, row] of [
      ["counts", {}, { cancelledAt }],
      ["stands", {}, {}],
      ["byreset", {}, { cancelledAt, legacyResetAt: cancelledAt }],
      ["noevent", {}, { cancelledAt, endedAt: cancelledAt }],
      ["rest", { googlePath: "rest" }, { cancelledAt }],
      ["past", { startISO: "2020-06-22T10:00:00-03:00" }, { cancelledAt }],
      ["other", { calendarId: `livre${t}` }, { cancelledAt }],
    ] as const) {
      await recordAppointment({
        tenantId: t,
        threadId: `${t}:1:8`,
        externalId: `block${name}${t}`,
        startISO: "2099-06-22T10:00:00-03:00",
        calendarId: cal,
        googlePath: "mcp",
        base: s.app,
        ...over,
      });
      await s.su.appointment.updateMany({
        where: { tenantId: t, externalId: `block${name}${t}` },
        data: row,
      });
    }
    const count = async (calendarIds: string[], type = MCP) => {
      const i = await integration(type, { credentialId: await credential() });
      await s.su.integrationInstance.update({
        where: { id: i.id },
        data: { config: { calendarIds, blockingCalendarIds: [cal] } },
      });
      const to = type === MCP ? LEGACY : MCP;
      return (await planCalendarSwitch(ctx(), i.id, to, s.app, deps().d))
        .cancelledStillBlocking;
    };
    expect([
      await count([cal, "sala"]),
      await count([cal]),
      await count([cal, "sala"], LEGACY),
    ]).toEqual([1, 0, 0]);
  });

  test("the bookings ahead with no customer on record are counted, and unknown when Google does not say", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const t = s.tenantId();
    rest.events.length = 0;
    const known = `known${t}`;
    for (const [id, stamp] of [
      [known, `${t}:7`],
      [`orphan${t}`, `${t}:7`],
      [`elsewhere${t}`, "999999:7"],
    ] as const)
      rest.add({
        id,
        extendedProperties: { private: { secv4Contact: stamp } },
      });
    rest.add({ id: `team${t}` });
    await recordAppointment({
      tenantId: t,
      threadId: `${t}:1:5`,
      externalId: known,
      startISO: "2099-06-22T10:00:00-03:00",
      contactId: 7n,
      base: s.app,
    });
    // A record a previous release left without its contact, in a conversation that has one: not
    // counted, since its customer's first read fills it.
    const threadId = await conversation(null);
    const contact = await s.su.contact.create({
      data: {
        tenantId: t,
        chatwootInstanceId: instanceId,
        chatwootContactId: 990000 + ++seq,
      },
      select: { id: true },
    });
    await s.su.conversation.updateMany({
      where: { tenantId: t, threadId },
      data: { contactId: contact.id },
    });
    const late = `late${t}`;
    rest.add({
      id: late,
      extendedProperties: { private: { secv4Contact: `${t}:${contact.id}` } },
    });
    await recordAppointment({
      tenantId: t,
      threadId,
      externalId: late,
      startISO: "2099-06-22T10:00:00-03:00",
      base: s.app,
    });
    // Another, in a conversation where a second record names someone else: nobody's, so it is counted.
    const shared = await conversation(null);
    await s.su.conversation.updateMany({
      where: { tenantId: t, threadId: shared },
      data: { contactId: contact.id },
    });
    const doubt = `doubt${t}`;
    rest.add({
      id: doubt,
      extendedProperties: { private: { secv4Contact: `${t}:${contact.id}` } },
    });
    for (const [externalId, contactId] of [
      [doubt, null],
      // Never the customer above: a fixed id is that customer's in a database just created.
      [`named${t}`, contact.id + 1n],
    ] as const)
      await recordAppointment({
        tenantId: t,
        threadId: shared,
        externalId,
        startISO: "2099-06-22T11:00:00-03:00",
        contactId,
        base: s.app,
      });
    const { d } = deps();
    const before = await planCalendarSwitch(ctx(), i.id, MCP, s.app, d);
    rest.refuse = () => ({ status: 500 });
    const mute = await planCalendarSwitch(ctx(), i.id, MCP, s.app, d);
    rest.refuse = () => null;
    rest.events.length = 0;
    expect([
      before.bookingsWithoutCustomer,
      mute.bookingsWithoutCustomer,
    ]).toEqual([2, null]);
    expect((await s.row(late))?.contactId).toBeNull();
    await switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d);
  });

  test("the count reads every page of a calendar, and gives up past its limit", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const page = (n: number, last: number) => ({
      status: 200,
      json: {
        items: [
          {
            id: `page${n}x${s.tenantId()}`,
            extendedProperties: {
              private: { secv4Contact: `${s.tenantId()}:7` },
            },
          },
        ],
        ...(n < last ? { nextPageToken: String(n + 1) } : {}),
      },
    });
    const count = async (last: number) => {
      rest.refuse = (c) => page(Number(c.query.get("pageToken") ?? 1), last);
      const plan = await planCalendarSwitch(ctx(), i.id, MCP, s.app, deps().d);
      rest.refuse = () => null;
      return plan.bookingsWithoutCustomer;
    };
    expect([await count(2), await count(50)]).toEqual([2, null]);
  });

  test("a credential that is no Google account, one changed meanwhile and an agent with both are refused", async () => {
    const i = await integration(LEGACY, { credentialId: await credential() });
    const { d } = deps();
    const test = d.testConnection as NonNullable<typeof d.testConnection>;
    const other = await credential();
    d.testConnection = async (...args) => {
      await s.su.integrationInstance.update({
        where: { id: i.id },
        data: { credentialRef: `vault:${other}` },
      });
      return test(...args);
    };
    const changed = await refusal(
      switchCalendarIntegration(ctx(), i.id, { to: MCP }, s.app, d),
    );
    await s.su.vaultEntry.update({
      where: { id: other },
      data: { kind: "api_key" },
    });
    const kind = await refusal(
      planCalendarSwitch(ctx(), i.id, MCP, s.app, deps().d),
    );
    // No save of an agent allows both, so this one is written past it.
    const mcp = await integration(MCP);
    const a = await agent(i.id, mcp.id);
    const both = await refusal(
      planCalendarSwitch(ctx(), i.id, MCP, s.app, deps().d),
    );
    expect([
      changed.translationKey,
      kind.translationKey,
      both.translationKey,
      both.translationParams,
    ]).toEqual([
      "errors.integrationSwitchChanged",
      "errors.integrationSwitchNoCredential",
      "errors.integrationSwitchAgentConflict",
      { agents: a.name },
    ]);
  });

  test("the MCP tool previews the same plan and applies only when told", async () => {
    const i = await integration(LEGACY, {
      credentialId: await credential(false),
    });
    const principal = {
      tenantId: s.tenantId(),
      userId: null,
      role: "TENANT_ADMIN",
      scopes: ["mcp:write"],
    } as never;
    const all = { ...deps().d, base: s.app };
    const args = { integration_id: String(i.id), to: MCP } as const;
    const preview = await integrationSwitch(principal, args, all);
    expect(preview).toMatchObject({
      ok: true,
      data: { dryRun: true, plan: { to: MCP } },
    });
    expect(
      await integrationSwitch(principal, { ...args, dry_run: false }, all),
    ).toMatchObject({ ok: false });
    expect(await typeOf(i.id)).toEqual([LEGACY]);
    await integrationSwitch(
      principal,
      { ...args, dry_run: false, confirm_missing_permission: true },
      all,
    );
    expect(await typeOf(i.id)).toEqual([MCP]);
  });

  test("an agent is refused both, a disabled one included, and may trade one for the other", async () => {
    const legacy = await integration(LEGACY);
    const mcp = await integration(MCP, { enabled: false });
    const a = await agent(legacy.id);
    const e = await refusal(
      replaceAgentToolSelections(
        ctx(),
        a.id,
        [grant(legacy.id), grant(mcp.id)],
        s.app,
      ),
    );
    // The refusal says which of them the agent already has, and names the input for the console.
    expect([
      e.statusCode,
      e.translationKey,
      e.translationParams,
      e.field,
    ]).toEqual([
      409,
      "errors.agentHasLegacyCalendar",
      { legacy: legacy.name, current: mcp.name },
      "grants",
    ]);
    expect(e.message).toContain(`already uses "${legacy.name}" (legacy)`);
    // The preview of the MCP tool says the same as the write.
    const preview = await refusal(
      assertAgentToolGrantsResolvable(
        ctx(),
        [grant(legacy.id), grant(mcp.id)],
        s.app,
        a.id,
      ),
    );
    expect(preview.message).toBe(e.message);
    const both = await refusal(
      updateAgentAndGrants(
        ctx(),
        a.id,
        {},
        [grant(legacy.id), grant(mcp.id)],
        s.app,
      ),
    );
    expect(both.translationKey).toBe("errors.agentHasLegacyCalendar");
    // Of several of a type, the one named is the one the agent has.
    const older = await integration(LEGACY);
    const newer = await integration(LEGACY);
    await replaceAgentToolSelections(ctx(), a.id, [grant(newer.id)], s.app);
    const among = await refusal(
      replaceAgentToolSelections(
        ctx(),
        a.id,
        [grant(older.id), grant(newer.id), grant(mcp.id)],
        s.app,
      ),
    );
    expect(among.translationParams).toEqual({
      legacy: newer.name,
      current: mcp.name,
    });
    // An agent with neither has none to name.
    await replaceAgentToolSelections(ctx(), a.id, [], s.app);
    const neither = await refusal(
      replaceAgentToolSelections(
        ctx(),
        a.id,
        [grant(legacy.id), grant(mcp.id)],
        s.app,
      ),
    );
    expect(neither.translationKey).toBe("errors.agentTwoCalendarIntegrations");
    await replaceAgentToolSelections(ctx(), a.id, [grant(mcp.id)], s.app);
    const wayBack = await refusal(
      replaceAgentToolSelections(
        ctx(),
        a.id,
        [grant(legacy.id), grant(mcp.id)],
        s.app,
      ),
    );
    expect(wayBack.translationKey).toBe("errors.agentHasCurrentCalendar");
    expect(wayBack.message).toContain(`already uses "${mcp.name}"`);
    // An import that brings both is refused as well, and leaves no agent behind.
    const bundle = await exportAgent(ctx(), a.id, s.app);
    const brought = named("Importada");
    const both2 = {
      ...bundle,
      agent: {
        ...bundle.agent,
        name: brought,
        tools: [legacy, mcp].map((i) => ({
          ...bundle.agent.tools[0],
          catalogType: i.catalogType,
          integration: i.name,
        })),
      },
    };
    expect(
      (await refusal(importAgent(ctx(), both2, s.app))).translationKey,
    ).toBe("errors.agentTwoCalendarIntegrations");
    expect(
      await s.su.agent.count({
        where: { tenantId: s.tenantId(), name: brought },
      }),
    ).toBe(0);
    const [only] = await s.su.agentToolSelection.findMany({
      where: { agentId: a.id },
    });
    expect(only?.integrationInstanceId).toBe(mcp.id);
  });

  // An agent answering a conversation, with the integration of the given type (or none enabled).
  async function conversation(type: string | null, enabled = true) {
    const conv = 880000 + ++seq;
    const i = type ? await integration(type, { enabled }) : null;
    const a = await agent(...(i ? [i.id] : []));
    const inbox = await s.su.inbox.create({
      data: {
        tenantId: s.tenantId(),
        chatwootInstanceId: instanceId,
        chatwootInboxId: conv,
        name: "WhatsApp",
        agentId: a.id,
      },
    });
    await s.su.conversation.create({
      data: {
        tenantId: s.tenantId(),
        chatwootInstanceId: instanceId,
        chatwootConversationId: conv,
        inboxId: inbox.id,
        status: "open",
        threadId: `${s.tenantId()}:${instanceId}:${conv}`,
      },
    });
    return `${s.tenantId()}:${instanceId}:${conv}`;
  }

  test("an agent that somehow has both has none in use", async () => {
    const threadId = await conversation(MCP);
    const [grantRow] = await s.su.agentToolSelection.findMany({
      where: { tenantId: s.tenantId() },
      orderBy: { id: "desc" },
      take: 1,
    });
    expect(await calendarPathInUse(s.tenantId(), threadId, s.app)).toBe("mcp");
    await s.su.agentToolSelection.create({
      data: {
        tenantId: s.tenantId(),
        agentId: grantRow?.agentId as bigint,
        source: "INTEGRATION",
        integrationInstanceId: (await integration(LEGACY)).id,
        knowledgeBaseIds: [],
        enabledTools: [],
      },
    });
    expect(await calendarPathInUse(s.tenantId(), threadId, s.app)).toBeNull();
  });

  // [the integration in use, whether it is enabled, who booked, whether /reset leaves it standing].
  // The disabled rows are the second of the three last answers.
  const MATRIX = [
    [MCP, true, "rest", true],
    [MCP, true, "mcp", true],
    [LEGACY, true, "rest", false],
    [LEGACY, true, "mcp", false],
    [MCP, false, "rest", false],
    [LEGACY, false, "mcp", true],
    [null, true, "mcp", true],
    [null, true, "rest", false],
  ] as const;
  for (const [type, enabled, booked, stands] of MATRIX) {
    const label = `${type ?? "no integration"}${enabled ? "" : " (disabled)"}, booked by ${booked}`;

    test(`/reset: ${label}`, async () => {
      const threadId = await conversation(type, enabled);
      const externalId = `reset${s.tenantId()}x${++seq}`;
      await recordAppointment({
        tenantId: s.tenantId(),
        threadId,
        externalId,
        startISO: "2099-06-22T10:00:00-03:00",
        googlePath: booked,
        base: s.app,
      });
      // The reminder of a booking that stands stays armed, or the customer keeps the hour and is never
      // told of it. One with no record has nothing to stand for it.
      const reminder = (
        eventId: string,
        offset: number,
        status: "PENDING" | "DEAD",
      ) =>
        s.su.schedulerJob.create({
          data: {
            tenantId: s.tenantId(),
            kind: "APPOINTMENT_REMINDER",
            dedupeKey: `reminder:${eventId}:${offset}`,
            status,
            runAt: new Date("2099-06-22T12:00:00Z"),
            payload: { threadId, eventId, calendarId: "primary" },
          },
        });
      const jobs = [
        await reminder(externalId, 1, "PENDING"),
        await reminder(externalId, 24, "DEAD"),
        await reminder(`${externalId}lost`, 1, "PENDING"),
      ];
      await cancelThreadAppointments(s.tenantId(), threadId, s.app);
      expect({
        stands: (await s.row(externalId))?.standing,
        marked: (await s.row(externalId))?.marked,
      }).toEqual({ stands, marked: !stands });
      const after = await s.su.schedulerJob.findMany({
        where: { id: { in: jobs.map((j) => j.id) } },
        orderBy: { id: "asc" },
      });
      expect(
        after.map((j) => [
          j.status,
          (j.payload as { cancelledAt?: string }).cancelledAt !== undefined,
        ]),
      ).toEqual([
        [stands ? "PENDING" : "DONE", !stands],
        ["DEAD", !stands],
        ["DONE", true],
      ]);
      // What the follow-up asks before it holds or resumes.
      expect(await hasLiveAppointment(s.tenantId(), threadId, s.app)).toBe(
        stands,
      );
    });

    test(`the reminder asks through the integration in use: ${label}`, async () => {
      const threadId = await conversation(type, enabled);
      const externalId = `rem${s.tenantId()}x${++seq}`;
      const startISO = new Date(Date.now() + 7_200_000).toISOString();
      await recordAppointment({
        tenantId: s.tenantId(),
        threadId,
        externalId,
        startISO,
        calendarId: "primary",
        googlePath: booked,
        base: s.app,
      });
      const job = await s.su.schedulerJob.create({
        data: {
          tenantId: s.tenantId(),
          kind: "APPOINTMENT_REMINDER",
          dedupeKey: `reminder:${externalId}:60`,
          status: "CLAIMED",
          runAt: new Date(),
          payload: {
            threadId,
            eventId: externalId,
            calendarId: "primary",
            credentialRef: `vault:${await credential()}`,
            startISO,
            isLast: true,
          },
        },
      });
      const over = fakeGoogleCalendar();
      const api = fakeGoogleCalendarRest();
      const realFetch = globalThis.fetch;
      const before = config.ssrf.allowPrivateTargets;
      config.ssrf.allowPrivateTargets = true;
      // Neither has the event, which ends the job as soon as it is asked.
      globalThis.fetch = ((url: string, init?: RequestInit) =>
        String(url).startsWith("https://www.googleapis.com/")
          ? api.fetchImpl(url, init)
          : over.fetchImpl(url, init)) as typeof fetch;
      try {
        await appointmentReminderHandler(
          {
            id: job.id,
            tenantId: s.tenantId(),
            kind: "APPOINTMENT_REMINDER",
            payload: job.payload as Record<string, unknown>,
            attempts: 0,
            claimSeq: job.claimSeq,
          },
          s.app,
        );
      } finally {
        globalThis.fetch = realFetch;
        config.ssrf.allowPrivateTargets = before;
      }
      const useMcp = enabled && type ? type === MCP : booked === "mcp";
      expect({
        mcp: over.callsTo("get_event").length,
        rest: api.calls.length,
      }).toEqual({ mcp: useMcp ? 1 : 0, rest: useMcp ? 0 : 1 });
    });
  }
});
