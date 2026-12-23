import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cancelAppointmentRecord,
  cancelThreadAppointmentRecords,
  recordAppointment,
} from "@/modules/appointments/record";
import {
  getToolpack,
  type ToolpackCtx,
} from "@/modules/integrations/toolpacks";
import { googleCalendarToolpack } from "@/modules/integrations/toolpacks/google-calendar";
import {
  at,
  calendarSuite,
  HOUSE_CALENDAR,
  listedIds,
  ROOM_CALENDAR,
  said,
} from "../utils/calendar-suite";
import {
  type FakeRestCalendar,
  fakeGoogleCalendarRest,
} from "../utils/fake-google-calendar-rest";

// Back on the legacy Google Calendar integration, with bookings the MCP one made or cancelled: what
// google-calendar-legacy.ts does around a toolpack that knows nothing of them.

const s = await calendarSuite();
const CONTACT = 7n;
let seq = 0;

describe.skipIf(!s.dbUp)("back on the legacy calendar integration", () => {
  beforeAll(() => s.start("cal-legacy-layer"));
  afterAll(() => s.stop());

  const stamp = (contact: bigint) => `${s.tenantId()}:${contact}`;
  const id = (name: string) => `${name}${s.tenantId()}x${++seq}`;

  async function record(
    externalId: string,
    over: Partial<Parameters<typeof recordAppointment>[0]> = {},
  ) {
    await recordAppointment({
      tenantId: s.tenantId(),
      threadId: `${s.tenantId()}:1:1`,
      externalId,
      startISO: at("10:00"),
      summary: "Consulta",
      calendarId: "primary",
      contactId: CONTACT,
      credentialRef: "vault:1",
      googleAccount: "clinica@example.com",
      googlePath: "mcp",
      base: s.app,
      ...over,
    });
  }

  const pathOf = async (externalId: string) =>
    (
      await s.su.appointment.findFirst({
        where: { tenantId: s.tenantId(), externalId },
        select: { googlePath: true },
      })
    )?.googlePath ?? null;

  const cancelled: string[] = [];
  function run(
    rest: FakeRestCalendar,
    name: string,
    args: Record<string, unknown> = {},
    over: Partial<ToolpackCtx> & { calendarIds?: string[] } = {},
  ) {
    const { calendarIds = ["primary"], ...ctx } = over;
    const [tool] = (
      getToolpack("GOOGLE_CALENDAR") as typeof googleCalendarToolpack
    ).build(
      {
        instanceId: 1n,
        catalogType: "GOOGLE_CALENDAR",
        config: { calendarIds },
        credentialRef: "vault:1",
        enabledTools: [name],
      },
      {
        tenantId: s.tenantId(),
        base: s.app,
        threadId: `${s.tenantId()}:1:1`,
        contactDbId: CONTACT,
        resolveCredential: async () => "tok",
        resolveGoogleAccess: async () => ({
          token: "tok",
          account: "clinica@example.com",
          subject: null,
          clientId: "c",
        }),
        assertSafe: async () => undefined,
        fetchImpl: rest.fetchImpl,
        cancelAppointment: async (e: string) => {
          cancelled.push(e);
        },
        ...ctx,
      } as ToolpackCtx,
    );
    return (
      tool as unknown as { invoke: (a: unknown) => Promise<unknown> }
    ).invoke(args);
  }
  const contactOf = (n: number) => 1000n + BigInt(n);

  test("with nothing of the MCP one, the calls and the answer are the legacy pack's alone", async () => {
    const contact = contactOf(1);
    const mine = id("own");
    const both = [];
    for (const wrapped of [true, false]) {
      const rest = fakeGoogleCalendarRest();
      rest.add({
        id: mine,
        extendedProperties: { private: { secv4Contact: stamp(contact) } },
      });
      rest.add({ id: id("team") });
      const ctx = { contactDbId: contact };
      let out: unknown;
      if (wrapped) {
        let opened = 0;
        out = await run(
          rest,
          "calendar_list_events",
          {},
          {
            ...ctx,
            resolveGoogleAccess: async () => {
              opened += 1;
              return null;
            },
          },
        );
        expect(opened).toBe(0);
      } else {
        const [bare] = googleCalendarToolpack.build(
          {
            instanceId: 1n,
            catalogType: "GOOGLE_CALENDAR",
            config: { calendarIds: ["primary"] },
            credentialRef: "vault:1",
            enabledTools: ["calendar_list_events"],
          },
          {
            tenantId: s.tenantId(),
            base: s.app,
            threadId: "x",
            contactDbId: contact,
            resolveCredential: async () => "tok",
            assertSafe: async () => undefined,
            fetchImpl: rest.fetchImpl,
          } as ToolpackCtx,
        );
        out = await (
          bare as unknown as { invoke: (a: unknown) => Promise<unknown> }
        ).invoke({});
      }
      both.push({
        out,
        calls: rest.calls.map((c) => [c.method, c.eventId, String(c.query)]),
      });
    }
    expect(both[0]).toEqual(both[1] as (typeof both)[0]);
    expect(both[0]?.calls).toHaveLength(1);
    expect(listedIds(both[0]?.out)).toEqual([mine]);
  });

  test("a booking of the MCP one is stamped with its contact, told to nobody, and listed", async () => {
    const contact = contactOf(2);
    const ev = id("standing");
    await record(ev, { contactId: contact });
    const rest = fakeGoogleCalendarRest();
    rest.add({ id: ev });
    const out = await run(
      rest,
      "calendar_list_events",
      {},
      {
        contactDbId: contact,
      },
    );
    const patch = rest.calls.find((c) => c.method === "PATCH");
    expect({
      listed: listedIds(out),
      stamp: rest.stampOf(ev),
      notify: patch?.query.get("sendUpdates"),
      body: patch?.body,
      path: await pathOf(ev),
    }).toEqual({
      listed: [ev],
      stamp: stamp(contact),
      notify: "none",
      body: {
        extendedProperties: { private: { secv4Contact: stamp(contact) } },
      },
      path: "rest",
    });
    // The second look asks nothing about it.
    rest.calls.length = 0;
    await run(rest, "calendar_list_events", {}, { contactDbId: contact });
    expect(rest.calls).toHaveLength(1);
  });

  for (const stamped of [false, true])
    test(`a confirmation given on the MCP one comes along${stamped ? ", on an event the legacy one had stamped" : ""}`, async () => {
      const contact = contactOf(stamped ? 12 : 3);
      const ev = id("confirmed");
      await record(ev, { contactId: contact });
      const confirmedAt = new Date("2026-12-20T12:00:00.000Z");
      await s.su.appointment.updateMany({
        where: { tenantId: s.tenantId(), externalId: ev },
        data: { confirmedAt },
      });
      const rest = fakeGoogleCalendarRest();
      const real = rest.add({
        id: ev,
        ...(stamped && {
          extendedProperties: { private: { secv4Contact: stamp(contact) } },
        }),
      });
      await run(rest, "calendar_list_events", {}, { contactDbId: contact });
      expect(real.extendedProperties?.private).toEqual({
        secv4Contact: stamp(contact),
        secv4Confirmed: confirmedAt.toISOString(),
      });
    });

  test("another contact's stamp is never touched, and the booking is not reached", async () => {
    const contact = contactOf(4);
    const ev = id("foreign");
    await record(ev, { contactId: contact });
    const rest = fakeGoogleCalendarRest();
    rest.add({
      id: ev,
      extendedProperties: { private: { secv4Contact: stamp(99n) } },
    });
    const list = await run(
      rest,
      "calendar_list_events",
      {},
      {
        contactDbId: contact,
      },
    );
    const cancel = await run(
      rest,
      "calendar_cancel_event",
      { eventId: ev },
      { contactDbId: contact },
    );
    expect({
      listed: listedIds(list),
      note: said(list).includes("could not be checked"),
      cancel: said(cancel).includes("could not be checked"),
      stamp: rest.stampOf(ev),
      writes: rest.calls.filter((c) => c.method !== "GET"),
    }).toEqual({
      listed: [],
      note: true,
      cancel: true,
      stamp: stamp(99n),
      writes: [],
    });
  });

  for (const how of ["the record", "the title alone"] as const)
    test(`a booking cancelled on the MCP one, as ${how} says, loses its stamp and is not listed`, async () => {
      const contact = contactOf(how === "the record" ? 5 : 6);
      const ev = id("gone");
      await record(ev, { contactId: contact });
      if (how === "the record")
        await s.su.appointment.updateMany({
          where: { tenantId: s.tenantId(), externalId: ev },
          data: { cancelledAt: new Date() },
        });
      const rest = fakeGoogleCalendarRest();
      rest.add({
        id: ev,
        summary: "[CANCELADO] Consulta",
        extendedProperties: { private: { secv4Contact: stamp(contact) } },
      });
      cancelled.length = 0;
      const out = await run(
        rest,
        "calendar_list_events",
        {},
        {
          contactDbId: contact,
        },
      );
      expect({
        out: said(out),
        stamp: rest.stampOf(ev),
        retired: [...cancelled],
      }).toEqual({
        out: "[]",
        stamp: null,
        retired: how === "the record" ? [] : [ev],
      });
      const move = await run(
        rest,
        "calendar_update_event",
        { eventId: ev, start: at("16:00"), end: at("17:00") },
        { contactDbId: contact },
      );
      expect(said(move)).toContain("was cancelled");
      expect(rest.calls.filter((c) => c.body?.start)).toEqual([]);
    });

  // The first of the three last answers: a /reset with the legacy one in use, before anything was
  // stamped, closes the record and not the booking.
  test("one a /reset closed still shows, stamped only on this contact's own event", async () => {
    const contact = contactOf(7);
    const mine = id("reset");
    const theirs = id("resetother");
    const threadId = `${s.tenantId()}:1:${777000 + seq}`;
    await record(mine, { contactId: contact, threadId });
    await record(theirs, { contactId: 98n, threadId });
    await cancelThreadAppointmentRecords(s.tenantId(), threadId, "rest", s.app);
    const rest = fakeGoogleCalendarRest();
    rest.add({ id: mine });
    rest.add({ id: theirs });
    const out = await run(
      rest,
      "calendar_list_events",
      {},
      {
        contactDbId: contact,
      },
    );
    expect({
      listed: listedIds(out),
      mine: rest.stampOf(mine),
      theirs: rest.stampOf(theirs),
    }).toEqual({ listed: [mine], mine: stamp(contact), theirs: null });
  });

  test("Google not answering is a failure, never an empty list", async () => {
    const contact = contactOf(8);
    const ev = id("mute");
    await record(ev, { contactId: contact });
    for (const [method, status, json] of [
      ["GET", 500, undefined],
      ["GET", 401, undefined],
      ["PATCH", 503, undefined],
      ["PATCH", 403, { error: { errors: [{ reason: "rateLimitExceeded" }] } }],
    ] as const) {
      const rest = fakeGoogleCalendarRest();
      rest.add({ id: ev });
      rest.refuse = (c) =>
        c.eventId === ev && c.method === method ? { status, json } : null;
      const out = said(
        await run(rest, "calendar_list_events", {}, { contactDbId: contact }),
      );
      expect({ method, status, out }).toMatchObject({
        out: expect.stringContaining("Failed to reach Google Calendar"),
      });
    }
    expect(await pathOf(ev)).toBe("mcp");
  });

  test("one moved to another allowed calendar is followed there", async () => {
    const contact = contactOf(9);
    const ev = id("moved");
    await record(ev, { contactId: contact });
    const rest = fakeGoogleCalendarRest();
    rest.add({ id: ev, calendarId: ROOM_CALENDAR });
    await run(rest, "calendar_list_events", {}, {
      contactDbId: contact,
      calendarIds: ["primary", ROOM_CALENDAR],
    } as never);
    expect(rest.stampOf(ev)).toBe(stamp(contact));
  });

  // By Google's reference, the calendar an event left still answers for it, as cancelled.
  for (const [what, where, refuse, expected] of [
    ["moved to another allowed calendar", ROOM_CALENDAR, null, "standing"],
    ["deleted", null, null, "closed"],
    ["moved, and the other calendar down", ROOM_CALENDAR, 503, "unreached"],
    ["moved, and the other calendar denied", ROOM_CALENDAR, 403, "unchecked"],
    ["gone, and the other calendar not visible", null, 404, "unchecked"],
    ["gone, and the other calendar down after a 404", null, 0, "unreached"],
  ] as const)
    test(`an event the recorded calendar answers as cancelled: ${what}`, async () => {
      const contact = contactOf(200 + ++seq);
      const ev = id("left");
      await record(ev, { contactId: contact });
      const rest = fakeGoogleCalendarRest();
      rest.add({ id: ev });
      if (where) rest.move(ev, where);
      else rest.remove(ev);
      rest.refuse = (c) =>
        refuse !== null && c.calendarId === ROOM_CALENDAR
          ? { status: refuse || (c.eventId ? 404 : 503) }
          : null;
      const ctx = {
        contactDbId: contact,
        calendarIds: ["primary", ROOM_CALENDAR],
      };
      cancelled.length = 0;
      const cancel = said(
        await run(
          rest,
          "calendar_cancel_event",
          { eventId: ev, calendarId: ROOM_CALENDAR },
          // The pack's own cancel is not what is asked here.
          { ...ctx, cancelAppointment: async (e) => void cancelled.push(e) },
        ),
      );
      const said_ = cancel.includes("already cancelled")
        ? "closed"
        : cancel.includes("could not be checked")
          ? "unchecked"
          : cancel.includes("Failed to reach")
            ? "unreached"
            : "standing";
      expect({
        said: said_,
        retired: expected === "standing" ? [] : [...cancelled],
        deleted: rest.calls.some((c) => c.method === "DELETE"),
      }).toEqual({
        said: expected,
        retired: expected === "closed" ? [ev] : [],
        deleted: expected === "standing",
      });
    });

  // The team moved the booking away and the recorded calendar kept a guest's copy of it, which has the
  // same id. Cancelling the copy would leave the real event standing.
  for (const [what, held, expected] of [
    ["the event is on another allowed calendar", "standing", "followed"],
    ["no allowed calendar has the event", "standing", "unchecked"],
    ["the copy was removed too", "cancelled", "unchecked"],
  ] as const)
    test(`a guest's copy on the recorded calendar is not the booking: ${what}`, async () => {
      const contact = contactOf(260 + ++seq);
      const ev = id("copy");
      await record(ev, { contactId: contact });
      const rest = fakeGoogleCalendarRest();
      const copy = rest.add({
        id: ev,
        organizer: { email: ROOM_CALENDAR },
        ...(held === "cancelled" ? { status: "cancelled" } : {}),
      });
      if (expected === "followed")
        rest.add({ id: ev, calendarId: ROOM_CALENDAR });
      const before = structuredClone(copy);
      cancelled.length = 0;
      const ctx = {
        contactDbId: contact,
        calendarIds: ["primary", ROOM_CALENDAR],
      };
      const list = said(
        await run(rest, "calendar_list_events", { calendarId: "primary" }, ctx),
      );
      const cancel = said(
        await run(
          rest,
          "calendar_cancel_event",
          { eventId: ev, calendarId: ROOM_CALENDAR },
          ctx,
        ),
      );
      const onRoom = rest.events.find((e) => e.calendarId === ROOM_CALENDAR);
      expect({
        listSays: list.includes("could not be checked"),
        cancelSays: cancel.includes("could not be checked"),
        copy,
        retired: cancelled.length > 0,
        original: onRoom?.status ?? null,
      }).toEqual({
        listSays: expected === "unchecked",
        cancelSays: expected === "unchecked",
        copy: before,
        retired: expected === "followed",
        original: expected === "followed" ? "cancelled" : null,
      });
    });

  test("a guest's copy beside the event that moved does not hide where it went", async () => {
    const contact = contactOf(16);
    const ev = id("beside");
    await record(ev, { contactId: contact });
    const rest = fakeGoogleCalendarRest();
    rest.add({ id: ev });
    rest.move(ev, ROOM_CALENDAR);
    const copy = rest.add({
      id: ev,
      calendarId: HOUSE_CALENDAR,
      organizer: { email: ROOM_CALENDAR },
    });
    await run(
      rest,
      "calendar_list_events",
      {},
      {
        contactDbId: contact,
        calendarIds: ["primary", ROOM_CALENDAR, HOUSE_CALENDAR],
      },
    );
    expect([rest.stampOf(ev), copy.extendedProperties]).toEqual([
      stamp(contact),
      undefined,
    ]);
  });

  test("an event the recorded calendar does not know, and no other holds, is not proof it is gone", async () => {
    const contact = contactOf(15);
    const ev = id("unknown");
    await record(ev, { contactId: contact });
    cancelled.length = 0;
    const out = await run(
      fakeGoogleCalendarRest(),
      "calendar_cancel_event",
      { eventId: ev, calendarId: "primary" },
      { contactDbId: contact, calendarIds: ["primary", ROOM_CALENDAR] },
    );
    expect([said(out).includes("could not be checked"), cancelled]).toEqual([
      true,
      [],
    ]);
  });

  // A booking the legacy one made, that the MCP one then writes on. The record says so before Google is
  // asked, so an answer that is lost is looked up on the way back, and a refusal leaves no trace.
  const LOST = "lost" as const;
  const REFUSED = { isError: "Invalid value." };
  for (const [op, how, applied, prior] of [
    ["cancel", "done", true, "rest"],
    ["cancel", "refused", false, "rest"],
    ["cancel", "refused", false, null],
    ["cancel", "lost", true, "rest"],
    ["cancel", "lost", false, "rest"],
    ["confirm", "done", true, "rest"],
    ["confirm", "refused", false, "rest"],
    ["confirm", "lost", true, "rest"],
    ["rename", "lost", true, "rest"],
    ["rename", "refused", false, "rest"],
  ] as const)
    test(`${op} over MCP on a legacy booking (${prior ?? "no path"}), ${how}${how === "lost" ? (applied ? ", carried out" : ", not carried out") : ""}: the way back`, async () => {
      const contact = contactOf(300 + ++seq);
      const h = s.harness(contact);
      const ev = h.fake.addEvent({
        id: id("wrote"),
        summary: "Consulta",
        start: at("10:00"),
        end: at("11:00"),
      });
      await record(ev.id, { contactId: contact, googlePath: "rest" });
      if (prior === null)
        await s.su.appointment.updateMany({
          where: { tenantId: s.tenantId(), externalId: ev.id },
          data: { googlePath: null },
        });
      const during: (string | null)[] = [];
      const real = h.ctx().fetchImpl as typeof fetch;
      h.fake.refuse = (tool) =>
        tool !== "update_event" || how === "done"
          ? null
          : how === "lost"
            ? LOST
            : REFUSED;
      const fetchImpl = (async (...a: Parameters<typeof fetch>) => {
        if (String(a[1]?.body ?? "").includes('"update_event"'))
          during.push(await pathOf(ev.id));
        return real(...a);
      }) as unknown as typeof fetch;
      const before = { ...ev };
      const name = {
        cancel: "calendar_cancel_event",
        confirm: "calendar_confirm_appointment",
        rename: "calendar_update_event",
      }[op];
      await h
        .tool(name, undefined, { fetchImpl })
        .invoke({
          eventId: ev.id,
          ...(op === "rename" ? { summary: "Retorno" } : {}),
        })
        .catch(() => null);
      if (!applied) Object.assign(ev, before);
      const after = await pathOf(ev.id);
      const rest = fakeGoogleCalendarRest();
      const live = rest.add({
        id: ev.id,
        summary: ev.summary,
        extendedProperties: { private: { secv4Contact: stamp(contact) } },
      });
      const list = await run(
        rest,
        "calendar_list_events",
        {},
        { contactDbId: contact },
      );
      const gone = op === "cancel" && applied;
      expect({
        during,
        after,
        listed: listedIds(list),
        stamped: rest.stampOf(ev.id) !== null,
        confirmed: !!live.extendedProperties?.private.secv4Confirmed,
      }).toEqual({
        during: ["mcp"],
        after: how === "refused" ? prior : "mcp",
        listed: gone ? [] : [ev.id],
        stamped: !gone,
        confirmed: op === "confirm" && how === "done",
      });
    });

  // Moved, but where to cannot be said: nothing is stamped, and what the list answers tells the two
  // apart, a refusal that may pass and one that will not.
  for (const [what, set, answer] of [
    [
      "copied on two allowed calendars",
      (rest: FakeRestCalendar, ev: string) => {
        rest.add({ id: ev, calendarId: ROOM_CALENDAR });
        rest.add({ id: ev, calendarId: HOUSE_CALENDAR });
      },
      "could not be checked",
    ],
    [
      "a guest's copy",
      (rest: FakeRestCalendar, ev: string) => {
        rest.add({
          id: ev,
          calendarId: ROOM_CALENDAR,
          organizer: { email: HOUSE_CALENDAR },
        });
      },
      "could not be checked",
    ],
    [
      "one calendar that did not answer",
      (rest: FakeRestCalendar, ev: string) => {
        rest.add({ id: ev, calendarId: ROOM_CALENDAR });
        rest.refuse = (c) =>
          c.eventId && c.calendarId === HOUSE_CALENDAR ? { status: 503 } : null;
      },
      "Failed to reach Google Calendar",
    ],
    [
      "an event seen without its title",
      (rest: FakeRestCalendar, ev: string) => {
        rest.add({ id: ev, summary: undefined });
      },
      "could not be checked",
    ],
  ] as const)
    test(`${what}: nothing is stamped, and the list says so`, async () => {
      const contact = contactOf(20 + ++seq);
      const ev = id("unsure");
      await record(ev, { contactId: contact });
      const rest = fakeGoogleCalendarRest();
      set(rest, ev);
      const out = await run(
        rest,
        "calendar_list_events",
        { calendarId: "primary" },
        {
          contactDbId: contact,
          calendarIds: ["primary", ROOM_CALENDAR, HOUSE_CALENDAR],
        },
      );
      expect(said(out)).toContain(answer);
      expect(rest.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    });

  test("cancelling a booking a /reset closed says it is cancelled, no longer reset", async () => {
    const contact = contactOf(17);
    const ev = id("resetgone");
    const threadId = `${s.tenantId()}:1:${779000 + seq}`;
    await record(ev, { contactId: contact, threadId, googlePath: "rest" });
    await cancelThreadAppointmentRecords(s.tenantId(), threadId, "rest", s.app);
    const marked = (await s.row(ev))?.marked;
    const rest = fakeGoogleCalendarRest();
    rest.add({
      id: ev,
      extendedProperties: { private: { secv4Contact: stamp(contact) } },
    });
    const out = await run(
      rest,
      "calendar_cancel_event",
      { eventId: ev, calendarId: "primary" },
      {
        contactDbId: contact,
        cancelAppointment: (e) =>
          cancelAppointmentRecord(s.tenantId(), e, s.app),
      },
    );
    expect(said(out)).toContain("was cancelled");
    expect([marked, await s.row(ev)]).toMatchObject([
      true,
      { standing: false, marked: false },
    ]);
  });

  test("a past booking that cannot be checked says nothing", async () => {
    const contact = contactOf(19);
    const ev = id("past");
    await record(ev, {
      contactId: contact,
      startISO: "2020-06-22T10:00:00-03:00",
    });
    const rest = fakeGoogleCalendarRest();
    const out = await run(
      rest,
      "calendar_list_events",
      {},
      { contactDbId: contact },
    );
    expect(said(out)).toBe("[]");
  });

  test("one of another Google account is told, not dropped", async () => {
    const contact = contactOf(10);
    const ev = id("account");
    await record(ev, {
      contactId: contact,
      googleAccount: "outra@example.com",
    });
    const rest = fakeGoogleCalendarRest();
    rest.add({ id: ev });
    const out = await run(
      rest,
      "calendar_list_events",
      {},
      {
        contactDbId: contact,
      },
    );
    expect({
      note: said(out).includes("could not be checked"),
      asked: rest.calls.filter((c) => c.eventId).length,
    }).toEqual({ note: true, asked: 0 });
  });

  test("one recorded on a calendar this integration does not have says nothing in the list, and is told by its id", async () => {
    const contact = contactOf(13);
    const ev = id("otheragent");
    await record(ev, {
      contactId: contact,
      calendarId: ROOM_CALENDAR,
      googleAccount: "outra@example.com",
    });
    const rest = fakeGoogleCalendarRest();
    const ctx = { contactDbId: contact };
    const list = await run(rest, "calendar_list_events", {}, ctx);
    const one = await run(rest, "calendar_cancel_event", { eventId: ev }, ctx);
    expect([said(list), said(one).includes("could not be checked")]).toEqual([
      "[]",
      true,
    ]);
  });

  test("a title the legacy one changes goes to the record, one a /reset closed included", async () => {
    const contact = contactOf(14);
    const rest = fakeGoogleCalendarRest();
    const seen: unknown[] = [];
    for (const how of ["standing", "reset", "refused"] as const) {
      const ev = id(how);
      const threadId = `${s.tenantId()}:1:${778000 + seq}`;
      await record(ev, { contactId: contact, threadId, googlePath: "rest" });
      if (how === "reset")
        await cancelThreadAppointmentRecords(
          s.tenantId(),
          threadId,
          "rest",
          s.app,
        );
      rest.add({
        id: ev,
        summary: "Consulta",
        extendedProperties: { private: { secv4Contact: stamp(contact) } },
      });
      rest.refuse = (c) =>
        how === "refused" && c.method === "PATCH" ? { status: 400 } : null;
      await run(
        rest,
        "calendar_update_event",
        { eventId: ev, summary: "Retorno" },
        { contactDbId: contact },
      );
      const row = await s.su.appointment.findFirst({
        where: { tenantId: s.tenantId(), externalId: ev },
        select: { summary: true, cancelledAt: true },
      });
      seen.push([how, row?.summary, row?.cancelledAt === null]);
    }
    expect(seen).toEqual([
      ["standing", "Retorno", true],
      ["reset", "Retorno", false],
      ["refused", "Consulta", true],
    ]);
  });

  test("a booking of the legacy one names its path and its Google account", async () => {
    const contact = contactOf(11);
    const rest = fakeGoogleCalendarRest();
    const real = rest.fetchImpl;
    const booked: unknown[] = [];
    await run(
      rest,
      "calendar_create_event",
      { summary: "Consulta", start: at("10:00"), end: at("11:00") },
      {
        contactDbId: contact,
        appointmentBooked: async (a) => {
          booked.push(a);
        },
        fetchImpl: (async (url: string, init?: RequestInit) => {
          if (String(url).includes("/freeBusy"))
            return Response.json({ calendars: { primary: { busy: [] } } });
          if (init?.method === "POST")
            return Response.json({
              id: "new",
              start: { dateTime: at("10:00") },
              end: { dateTime: at("11:00") },
            });
          return real(url, init);
        }) as never,
      },
    );
    expect(booked).toMatchObject([
      {
        eventId: "new",
        googlePath: "rest",
        googleAccount: "clinica@example.com",
      },
    ]);
  });
});
