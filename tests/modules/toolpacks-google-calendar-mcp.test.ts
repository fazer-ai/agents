import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolMessage } from "@langchain/core/messages";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import {
  recordAppointment,
  settleLegacyClosedAppointment,
} from "@/modules/appointments/record";
import { cancelThreadAppointments } from "@/modules/appointments/reminders";
import { googleCalendarMcpToolpack } from "@/modules/integrations/toolpacks/google-calendar-mcp";
import type { ToolpackCtx } from "@/modules/integrations/toolpacks/types";
import { resolveGoogleCredentialAccess } from "@/modules/vault/injectable";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  type CalendarHarness,
  calendarHarness,
  calendarSel,
} from "../utils/calendar-toolpack-harness";
import {
  type FakeGoogleCalendar,
  fakeGoogleCalendar,
} from "../utils/fake-google-calendar-mcp";

// The six Calendar tools against an in-memory Google Calendar behind the MCP wire
// (tests/utils/fake-google-calendar-mcp.ts). Ownership is the local appointment record, so the
// suite runs on the test database: every case books through the tool (which writes the record
// with the contact) or seeds the record the way the platform writes it.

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

const TZ = "America/Sao_Paulo";
const CONTACT_A = 7n;
const CONTACT_B = 8n;
const DAY = "2099-06-22";
const at = (hm: string) => `${DAY}T${hm}:00-03:00`;

let tenantId = 0n;

function localHM(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

const sel = calendarSel;
type Harness = CalendarHarness;

function harness(contactDbId: bigint | null = CONTACT_A): Harness {
  return calendarHarness({ tenantId, db: appDb, contactDbId });
}

// The same calendar seen from another contact's conversation.
function sameCalendar(h: Harness, contactDbId: bigint | null): Harness {
  return calendarHarness({ tenantId, db: appDb, contactDbId, fake: h.fake });
}

async function book(
  h: Harness,
  hm = "10:00",
  extra: Record<string, unknown> = {},
  config: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const out = (await h
    .tool("calendar_create_event", { createMeetLink: false, ...config })
    .invoke({
      summary: "Consulta",
      start: at(hm),
      end: at(`${String(Number(hm.slice(0, 2)) + 1).padStart(2, "0")}:00`),
      ...extra,
    })) as string;
  return JSON.parse(out) as Record<string, unknown>;
}

async function rowOf(externalId: string) {
  return suDb.appointment.findFirst({
    where: { tenantId, externalId },
    select: {
      contactId: true,
      cancelledAt: true,
      confirmedAt: true,
      startIso: true,
    },
  });
}

function writesTo(fake: FakeGoogleCalendar) {
  return fake.calls.filter(
    (c) => c.tool === "create_event" || c.tool === "update_event",
  );
}

beforeAll(async () => {
  if (!dbUp) return;
  const t = await suDb.tenant.create({
    data: { name: "GCAL", slug: `gcal-mcp-${process.pid}` },
  });
  tenantId = t.id;
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.tenant.delete({ where: { id: tenantId } });
});

describe("google calendar toolpack — allowlist (fail-closed)", () => {
  const ctx = {
    tenantId: 1n,
    base: undefined as unknown as PrismaClient,
    threadId: "1:1:1",
    resolveCredential: async () => "t",
  } as ToolpackCtx;
  test("empty allowlist → no tools", () => {
    expect(googleCalendarMcpToolpack.build(sel(), ctx)).toEqual([]);
  });
  test("only allowlisted tools are exposed", () => {
    const tools = googleCalendarMcpToolpack.build(
      sel({ enabledTools: ["calendar_list_events"] }),
      ctx,
    );
    expect(tools.map((t) => t.name)).toEqual(["calendar_list_events"]);
  });
  test("all six when granted, and an unknown name yields nothing", () => {
    const names = googleCalendarMcpToolpack.toolSpecs.map((s) => s.name);
    expect(names.sort()).toEqual([
      "calendar_cancel_event",
      "calendar_check_availability",
      "calendar_confirm_appointment",
      "calendar_create_event",
      "calendar_list_events",
      "calendar_update_event",
    ]);
    expect(
      googleCalendarMcpToolpack.build(sel({ enabledTools: names }), ctx),
    ).toHaveLength(6);
    expect(
      googleCalendarMcpToolpack.build(sel({ enabledTools: ["bogus"] }), ctx),
    ).toEqual([]);
  });
});

describe.skipIf(!dbUp)("google calendar toolpack — the MCP wire", () => {
  test("every call goes to /mcp/v1self with the bearer only in Authorization", async () => {
    const h = harness();
    const created = await book(h);
    const out = (await h.tool("calendar_list_events").invoke({})) as string;
    expect(out).toContain(String(created.id));
    expect(out).not.toContain("tok_live");
    expect(h.fake.calls.length).toBeGreaterThan(0);
    for (const c of h.fake.calls) {
      expect(c.url).toBe("https://calendarmcp.googleapis.com/mcp/v1self");
      expect(c.authorization).toBe("Bearer tok_live");
    }
    expect(h.fake.foreign).toEqual([]);
  });

  test("a create sends the integration's wall clock with its offset, and no timeZone that would drop it", async () => {
    const h = harness();
    await h.tool("calendar_create_event", { createMeetLink: false }).invoke({
      summary: "Consulta",
      start: "2099-06-22T13:00:00Z",
      end: "2099-06-22T14:00:00Z",
    });
    const args = h.fake.callsTo("create_event")[0]?.args ?? {};
    expect(args).toMatchObject({
      calendarId: "primary",
      startTime: "2099-06-22T10:00:00-03:00",
      endTime: "2099-06-22T11:00:00-03:00",
    });
    expect(args).not.toHaveProperty("timeZone");
  });

  // 2099-11-01 is when New York falls back: 01:00 happens twice, at 05:00Z and at 06:00Z.
  const NY = { timeZone: "America/New_York", createMeetLink: false };

  test("the second 01:00 of a DST fallback is booked at its own instant, not the first", async () => {
    const h = harness();
    await h.tool("calendar_create_event", NY).invoke({
      summary: "Consulta",
      start: "2099-11-01T06:00:00Z",
      end: "2099-11-01T06:30:00Z",
    });
    expect(h.fake.events.at(-1)?.start.dateTime).toBe(
      "2099-11-01T06:00:00.000Z",
    );
  });

  test("an availability range that ends inside the repeated hour still reads the events there", async () => {
    const h = harness();
    h.fake.addEvent({
      start: "2099-11-01T06:00:00Z",
      end: "2099-11-01T06:30:00Z",
    });
    const out = JSON.parse(
      (await h
        .tool("calendar_check_availability", {
          ...NY,
          slotDurationMinutes: 30,
          slotGranularityMinutes: 30,
        })
        .invoke({
          timeMin: "2099-11-01T05:30:00Z",
          timeMax: "2099-11-01T06:30:00Z",
        })) as string,
    ) as { slots: { start: string }[] };
    expect(out.slots.map((x) => new Date(x.start).toISOString())).toEqual([
      "2099-11-01T05:30:00.000Z",
    ]);
  });

  test("missing credential → friendly error, nothing sent", async () => {
    const h = harness();
    const tool = googleCalendarMcpToolpack.build(
      sel({
        enabledTools: ["calendar_check_availability"],
        credentialRef: null,
        config: { calendarIds: ["primary"] },
      }),
      h.ctx(),
    )[0];
    const out = (await tool?.invoke({
      timeMin: at("00:00"),
      timeMax: at("23:00"),
    })) as string;
    expect(out.toLowerCase()).toContain("not connected");
    expect(h.fake.calls).toHaveLength(0);
  });

  test("several allowed calendars + no arg → asks to choose; an arg outside the list is refused", async () => {
    const h = harness();
    const cfg = { calendarIds: ["a@example.com", "b@example.com"] };
    expect(
      (await h.tool("calendar_create_event", cfg).invoke({
        summary: "x",
        start: at("10:00"),
        end: at("11:00"),
      })) as string,
    ).toContain("Multiple calendars");
    expect(
      (await h.tool("calendar_create_event", cfg).invoke({
        summary: "x",
        start: at("10:00"),
        end: at("11:00"),
        calendarId: "evil@example.com",
      })) as string,
    ).toContain("not allowed");
    expect(h.fake.calls).toHaveLength(0);
  });

  test("a friendly calendar name (label) resolves to its id", async () => {
    const h = harness();
    await h
      .tool("calendar_check_availability", {
        calendarIds: ["a@example.com", "b@example.com"],
        calendarLabels: { "a@example.com": "Dr. Ana" },
      })
      .invoke({
        timeMin: at("00:00"),
        timeMax: at("23:00"),
        calendarId: "dr. ana",
      });
    expect(h.fake.callsTo("list_events")[0]?.args.calendarId).toBe(
      "a@example.com",
    );
  });

  test("a single allowed calendar is pinned: no tool offers calendarId, an invented one is dropped", async () => {
    const h = harness();
    const PINNED = "clinic@group.calendar.google.com";
    for (const name of googleCalendarMcpToolpack.toolSpecs.map((s) => s.name)) {
      const shape = (
        h.tool(name, { calendarIds: [PINNED] }).schema as {
          shape?: Record<string, unknown>;
        }
      ).shape;
      expect(Object.keys(shape ?? {})).not.toContain("calendarId");
    }
    const out = (await h
      .tool("calendar_check_availability", { calendarIds: [PINNED] })
      .invoke({
        timeMin: at("00:00"),
        timeMax: at("23:00"),
        calendarId: "My Calendar Integration",
      })) as string;
    expect(out).not.toContain("not allowed");
    expect(h.fake.callsTo("list_events")[0]?.args.calendarId).toBe(PINNED);
  });

  test("every call is reported for the per-credential count, failures included", async () => {
    const h = harness();
    h.fake.refuse = (tool) =>
      tool === "list_events" ? { http: 401, body: {} } : null;
    await h.tool("calendar_check_availability").invoke({
      timeMin: at("00:00"),
      timeMax: at("23:00"),
    });
    h.fake.refuse = () => null;
    await book(h);
    expect(h.usage.length).toBe(h.fake.calls.length);
    expect(h.usage[0]?.record.outcome).toBe("unauthorized");
    const create = h.usage.find((u) => u.record.tool === "create_event");
    expect(create?.write).toEqual({ ok: true });
  });
});

describe.skipIf(!dbUp)(
  "google calendar toolpack — per-contact isolation by the local record",
  () => {
    test("an appointment the staff moved in Google is listed by its live time, not the recorded one", async () => {
      const h = harness(701n);
      const created = await book(h, "10:00");
      const ev = h.fake.events.find((e) => e.id === created.id);
      if (!ev) throw new Error("no event");
      ev.start = { dateTime: "2099-06-26T14:00:00-03:00" };
      ev.end = { dateTime: "2099-06-26T15:00:00-03:00" };
      const out = JSON.parse(
        (await h.tool("calendar_list_events").invoke({
          timeMin: "2099-06-26T00:00:00-03:00",
          timeMax: "2099-06-27T00:00:00-03:00",
        })) as string,
      ) as Array<{ id: string }>;
      expect(out.map((e) => e.id)).toEqual([String(created.id)]);
    });

    test("an appointment already cancelled by marking is not listed, and its record stops standing", async () => {
      const h = harness(703n);
      const created = await book(h, "10:00");
      const id = String(created.id);
      const ev = h.fake.events.find((e) => e.id === id);
      if (!ev) throw new Error("no event");
      ev.summary = "[CANCELADO] Consulta";
      ev.availability = "AVAILABILITY_FREE";
      const out = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      expect(out).toEqual([]);
      expect((await rowOf(id))?.cancelledAt).not.toBeNull();
    });

    test("records whose events are gone in Google do not crowd out a live one", async () => {
      const h = harness(702n);
      for (let i = 0; i < 26; i++) {
        const day = String(1 + (i % 28)).padStart(2, "0");
        const ev = h.fake.addEvent({
          start: `2099-03-${day}T10:00:00-03:00`,
          end: `2099-03-${day}T11:00:00-03:00`,
        });
        await h.own(ev);
      }
      const live = h.fake.events[25];
      h.fake.events.splice(0, 25);
      const out = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as { appointments: Array<{ id: string }>; note: string };
      expect(out.appointments.map((e) => e.id)).toEqual([String(live?.id)]);
      // Too many to look for one by one: the rest are told, never dropped in silence.
      expect(out.note).toContain("may still stand");
    });

    // A credential reconnected to another Google account finds none of the first account's events,
    // so not-found is no proof the booking is gone: the record stays for when the right account
    // is back, and only a cancel the customer asks for retires it.
    test("an event Google cannot find is left out without retiring its record", async () => {
      const h = harness(707n);
      const created = await book(h, "10:00");
      const id = String(created.id);
      const kept = h.fake.events.splice(0, h.fake.events.length);
      const listed = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as unknown[];
      const moved = (await h
        .tool("calendar_update_event", {
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
        })
        .invoke({
          eventId: id,
          start: at("14:00"),
          end: at("15:00"),
        })) as string;
      const confirmed = (await h
        .tool("calendar_confirm_appointment")
        .invoke({ eventId: id })) as string;
      const standing = (await rowOf(id))?.cancelledAt ?? null;
      h.fake.events.push(...kept);
      const back = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      expect({
        listed,
        movedGone: moved.includes("no longer stands"),
        confirmedGone: confirmed.includes("no longer stands"),
        standing,
        back: back.map((e) => e.id),
      }).toEqual({
        listed: [],
        movedGone: true,
        confirmedGone: true,
        standing: null,
        back: [id],
      });
    });

    // A reconnect through OAuth can put another Google account under the same credential.
    test("a record of another Google account under the same credential is ignored, never retired", async () => {
      const h = harness(708n);
      const created = await book(h, "10:00");
      const id = String(created.id);
      const other = fakeGoogleCalendar();
      const asOther = (name: string) =>
        h.tool(
          name,
          { slotDurationMinutes: 60, slotGranularityMinutes: 60 },
          {
            fetchImpl: other.fetchImpl,
            account: "outra@example.com",
          },
        );
      const listed = JSON.parse(
        (await asOther("calendar_list_events").invoke({})) as string,
      ) as unknown[];
      const moved = (await asOther("calendar_update_event").invoke({
        eventId: id,
        start: at("14:00"),
        end: at("15:00"),
      })) as string;
      const back = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      const row = await suDb.appointment.findFirst({
        where: { tenantId, externalId: id },
        select: { cancelledAt: true, googleAccount: true },
      });
      expect({
        listed,
        otherCalls: other.calls.length,
        moveRefused: moved.includes("not associated with this customer"),
        row,
        back: back.map((e) => e.id),
      }).toEqual({
        listed: [],
        otherCalls: 0,
        moveRefused: true,
        row: { cancelledAt: null, googleAccount: "clinica@example.com" },
        back: [id],
      });
    });

    // A reconnect to another account between two reads of the credential: the booking is recorded
    // under the account its bearer belongs to, read once with it.
    test("a booking records the account of the token it was made with, even if the credential moves on mid-call", async () => {
      const h = harness(719n);
      const answers = ["clinica@example.com", "outra@example.com"];
      let reads = 0;
      const out = (await h
        .tool(
          "calendar_create_event",
          { createMeetLink: false },
          {
            resolveGoogleAccess: async () => {
              const account = answers[Math.min(reads, 1)] ?? null;
              reads += 1;
              return { token: "tok_live", account };
            },
          },
        )
        .invoke({
          summary: "Consulta",
          start: at("16:00"),
          end: at("17:00"),
        })) as string;
      const id = String((JSON.parse(out) as { id: string }).id);
      const row = await suDb.appointment.findFirst({
        where: { tenantId, externalId: id },
        select: { googleAccount: true },
      });
      expect({ reads, account: row?.googleAccount }).toEqual({
        reads: 1,
        account: "clinica@example.com",
      });
    });

    // The account's stable id (`sub`) decides when the record and the caller both have one, so a
    // Workspace admin renaming the account's email does not lose its bookings. Without one on either
    // side, the email decides, as before.
    describe("the account's stable id", () => {
      const seed = async (
        h: Harness,
        contact: bigint,
        key: string,
        who: { googleAccount: string | null; googleSubject?: string | null },
      ) => {
        const ev = h.fake.addEvent({
          id: `sub-${key}-${process.pid}`,
          start: at("10:00"),
          end: at("11:00"),
        });
        await recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId: ev.id,
          startISO: at("10:00"),
          calendarId: "primary",
          contactId: contact,
          credentialRef: "vault:1",
          googleAccount: who.googleAccount,
          googleSubject: who.googleSubject ?? null,
          base: appDb,
        });
        return ev;
      };
      const listedBy = async (
        h: Harness,
        over: { account: string | null; subject: string | null },
      ) =>
        (
          JSON.parse(
            (await h
              .tool("calendar_list_events", {}, over)
              .invoke({})) as string,
          ) as Array<{ id: string }>
        ).map((e) => e.id);
      const subjectOf = async (id: string) =>
        (
          await suDb.appointment.findFirst({
            where: { tenantId, externalId: id },
            select: { googleSubject: true },
          })
        )?.googleSubject ?? null;

      test("an email renamed by an admin still reaches the account's bookings", async () => {
        const h = harness(740n);
        const ev = await seed(h, 740n, "rename", {
          googleAccount: "antigo@example.com",
          googleSubject: "S-740",
        });
        expect(
          await listedBy(h, { account: "novo@example.com", subject: "S-740" }),
        ).toEqual([ev.id]);
      });

      test("the same email under another account id never reaches them", async () => {
        const h = harness(741n);
        await seed(h, 741n, "other", {
          googleAccount: "clinica@example.com",
          googleSubject: "S-741",
        });
        expect(
          await listedBy(h, {
            account: "clinica@example.com",
            subject: "S-OTHER",
          }),
        ).toEqual([]);
      });

      test("a credential connected before the id was kept still reaches them by email", async () => {
        const h = harness(742n);
        const ev = await seed(h, 742n, "old", {
          googleAccount: "clinica@example.com",
          googleSubject: "S-742",
        });
        expect(
          await listedBy(h, { account: "clinica@example.com", subject: null }),
        ).toEqual([ev.id]);
      });

      test("a record that names an account id but no email is never reached through the credential alone", async () => {
        const h = harness(744n);
        const ev = await seed(h, 744n, "noemail", {
          googleAccount: null,
          googleSubject: "S-744",
        });
        const over = { account: "clinica@example.com" };
        expect({
          other: await listedBy(h, { ...over, subject: "S-OTHER" }),
          unknown: await listedBy(h, { ...over, subject: null }),
          same: await listedBy(h, { ...over, subject: "S-744" }),
        }).toEqual({ other: [], unknown: [], same: [ev.id] });
      });

      test("a record bound by email takes the id on the first read that confirms it, and a booking records both", async () => {
        const h = harness(743n);
        const ev = await seed(h, 743n, "adopt", {
          googleAccount: "clinica@example.com",
        });
        const listed = await listedBy(h, {
          account: "clinica@example.com",
          subject: "S-743",
        });
        const out = (await h
          .tool(
            "calendar_create_event",
            { createMeetLink: false },
            { account: "clinica@example.com", subject: "S-743" },
          )
          .invoke({
            summary: "Consulta",
            start: at("16:00"),
            end: at("17:00"),
          })) as string;
        const booked = String((JSON.parse(out) as { id: string }).id);
        expect({
          listed,
          adopted: await subjectOf(ev.id),
          booked: await subjectOf(booked),
        }).toEqual({ listed: [ev.id], adopted: "S-743", booked: "S-743" });
      });
    });

    // The id of an account's primary calendar is its email, so an admin renaming the account renames
    // the calendar too, and the records keep the old one.
    describe("the primary calendar of a renamed account", () => {
      const OLD = "antigo@example.com";
      const NEW = "novo@example.com";
      const SUB = "S-RENAMED";
      const seed = async (
        h: Harness,
        contact: bigint,
        key: string,
        over: {
          from?: string;
          eventOn?: string;
          calendarId?: string;
          eventStart?: string;
        } = {},
      ) => {
        const from = over.from ?? OLD;
        const ev = h.fake.addEvent({
          id: `primary-${key}-${process.pid}`,
          summary: "Consulta",
          calendarId: over.eventOn ?? NEW,
          start: over.eventStart ?? at("10:00"),
          end: over.eventStart ? at("16:00") : at("11:00"),
        });
        await recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId: ev.id,
          startISO: at("10:00"),
          summary: "Consulta",
          calendarId: over.calendarId ?? from,
          contactId: contact,
          credentialRef: "vault:1",
          googleAccount: from,
          googleSubject: SUB,
          base: appDb,
        });
        return ev;
      };
      const say = (
        h: Harness,
        name: string,
        args: Record<string, unknown>,
        calendarIds: string[],
        who: { account: string; subject: string | null },
      ) =>
        h
          .tool(name, { calendarIds }, who)
          .invoke(args)
          .then(String, (e: unknown) => String(e));
      const askedOf = (h: Harness, id: string) =>
        h.fake.calls
          .filter((c) => c.args.eventId === id)
          .map((c) => c.args.calendarId);

      for (const [way, contact, from, to] of [
        ["renamed", 756n, OLD, NEW],
        ["renamed back", 757n, NEW, OLD],
      ] as const) {
        test(`${way}: the customer still lists, confirms, moves and cancels, always on the calendar's current id`, async () => {
          const h = harness(contact);
          const ev = await seed(h, contact, way.replace(" ", "-"), {
            from,
            eventOn: to,
          });
          const who = { account: to, subject: SUB };
          const list = await say(h, "calendar_list_events", {}, [to], who);
          const confirm = await say(
            h,
            "calendar_confirm_appointment",
            { eventId: ev.id },
            [to],
            who,
          );
          const move = await say(
            h,
            "calendar_update_event",
            { eventId: ev.id, start: at("15:00"), end: at("16:00") },
            [to],
            who,
          );
          const cancel = await say(
            h,
            "calendar_cancel_event",
            { eventId: ev.id },
            [to],
            who,
          );
          expect({
            listed: list.includes(ev.id),
            confirmed: confirm.includes("marked as confirmed"),
            moved: move.includes(ev.id),
            cancelled: cancel.includes("was cancelled"),
            asked: [...new Set(askedOf(h, ev.id))],
          }).toEqual({
            listed: true,
            confirmed: true,
            moved: true,
            cancelled: true,
            asked: [to],
          });
        });
      }

      // Each of these must reach nothing and ask Google nothing about the booking.
      for (const [key, contact, over, calendarIds, who] of [
        [
          "the old address given to another person",
          758n,
          { eventOn: OLD },
          [OLD],
          { account: OLD, subject: "S-HEIR" },
        ],
        [
          "another account whose address is on the list",
          759n,
          {},
          [NEW],
          { account: NEW, subject: "S-HEIR" },
        ],
        [
          "an account the platform has no id for",
          760n,
          {},
          [NEW],
          { account: NEW, subject: null },
        ],
        [
          "a booking on a colleague's calendar",
          761n,
          { calendarId: "colega@example.com" },
          [NEW],
          { account: NEW, subject: SUB },
        ],
        [
          "the primary calendar off the allowed list",
          762n,
          {},
          ["agenda-da-clinica@example.com"],
          { account: NEW, subject: SUB },
        ],
      ] as const) {
        test(`${key}: the booking stays out of reach`, async () => {
          const h = harness(contact);
          const ev = await seed(h, contact, String(contact), over);
          const list = await say(
            h,
            "calendar_list_events",
            {},
            [...calendarIds],
            who,
          );
          const cancel = await say(
            h,
            "calendar_cancel_event",
            { eventId: ev.id },
            [...calendarIds],
            who,
          );
          expect({
            listed: list.includes(ev.id),
            refused: /not associated|no longer allows/.test(cancel),
            asked: askedOf(h, ev.id),
            standing: (await rowOf(ev.id))?.cancelledAt === null,
          }).toEqual({
            listed: false,
            refused: true,
            asked: [],
            standing: true,
          });
        });
      }

      test("a record the old /reset closed is reopened on the current id, by the list and by id, and stays reachable", async () => {
        const who = { account: NEW, subject: SUB };
        const run = async (contact: bigint, first: "list" | "id") => {
          const h = harness(contact);
          const ev = await seed(h, contact, `legacy-${first}`);
          const closedAt = new Date("2026-12-01T12:00:00Z");
          await suDb.appointment.updateMany({
            where: { tenantId, externalId: ev.id },
            data: { cancelledAt: closedAt, legacyResetAt: closedAt },
          });
          if (first === "list")
            await say(h, "calendar_list_events", {}, [NEW], who);
          else
            await say(
              h,
              "calendar_confirm_appointment",
              { eventId: ev.id },
              [NEW],
              who,
            );
          const list = await say(h, "calendar_list_events", {}, [NEW], who);
          return {
            standing: (await rowOf(ev.id))?.cancelledAt === null,
            listed: list.includes(ev.id),
            asked: [...new Set(askedOf(h, ev.id))],
          };
        };
        const ok = { standing: true, listed: true, asked: [NEW] };
        expect({
          list: await run(763n, "list"),
          id: await run(764n, "id"),
        }).toEqual({ list: ok, id: ok });
      });

      test("a conflicting booking is read on the current id, so one the team moved away does not hold the start", async () => {
        const h = harness(765n);
        const other = await seed(h, 765n, "conflict", {
          eventStart: at("15:00"),
        });
        const legacy = h.fake.addEvent({
          id: `primary-waiting-${process.pid}`,
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        });
        await recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId: legacy.id,
          startISO: at("10:00"),
          summary: "Consulta",
          calendarId: "primary",
          contactId: 765n,
          base: appDb,
        });
        const closedAt = new Date("2026-12-01T12:00:00Z");
        await suDb.appointment.updateMany({
          where: { tenantId, externalId: legacy.id },
          data: { cancelledAt: closedAt, legacyResetAt: closedAt },
        });
        await say(
          h,
          "calendar_list_events",
          { calendarId: "primary" },
          ["primary", NEW],
          { account: NEW, subject: SUB },
        );
        expect({
          asked: askedOf(h, other.id),
          reopened: (await rowOf(legacy.id))?.cancelledAt === null,
        }).toEqual({ asked: [NEW], reopened: true });
      });

      test("a move made while the list still has the old id keeps the booking reachable once the list has the new one", async () => {
        const h = harness(766n);
        const ev = await seed(h, 766n, "window", { eventOn: OLD });
        const who = { account: NEW, subject: SUB };
        await say(
          h,
          "calendar_update_event",
          { eventId: ev.id, start: at("15:00"), end: at("16:00") },
          [OLD],
          who,
        );
        const live = h.fake.events.find((e) => e.id === ev.id);
        if (!live) throw new Error("no event");
        live.calendarId = NEW;
        const list = await say(h, "calendar_list_events", {}, [NEW], who);
        expect({
          moved: localHM((await rowOf(ev.id))?.startIso ?? at("00:00")),
          listed: list.includes(ev.id),
        }).toEqual({ moved: "15:00", listed: true });
      });
    });

    test("a record that names no Google account takes the one that reads its event", async () => {
      const h = harness(709n);
      const ev = h.fake.addEvent({
        id: `noacct-${process.pid}`,
        start: at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: at("10:00"),
        calendarId: "primary",
        contactId: 709n,
        credentialRef: "vault:1",
        base: appDb,
      });
      await h.tool("calendar_list_events").invoke({});
      const row = await suDb.appointment.findFirst({
        where: { tenantId, externalId: ev.id },
        select: { googleAccount: true, credentialRef: true },
      });
      expect(row).toEqual({
        googleAccount: "clinica@example.com",
        credentialRef: "vault:1",
      });
    });

    test("an account that sees the event without its title does not become the booking's, by the list, by id or as a conflict", async () => {
      const run = async (contact: bigint, how: "list" | "id" | "conflict") => {
        const h = harness(contact);
        const ev = h.fake.addEvent({
          id: `limited-${contact}-${process.pid}`,
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        });
        const record = (externalId: string) =>
          recordAppointment({
            tenantId,
            threadId: h.threadId,
            externalId,
            startISO: at("10:00"),
            summary: "Consulta",
            calendarId: "primary",
            contactId: contact,
            base: appDb,
          });
        await record(ev.id);
        let asked = ev.id;
        if (how === "conflict") {
          const legacy = h.fake.addEvent({
            id: `limited-legacy-${contact}-${process.pid}`,
            summary: "Consulta",
            start: at("10:00"),
            end: at("11:00"),
          });
          await record(legacy.id);
          const closedAt = new Date("2026-12-01T12:00:00Z");
          await suDb.appointment.updateMany({
            where: { tenantId, externalId: legacy.id },
            data: { cancelledAt: closedAt, legacyResetAt: closedAt },
          });
          asked = legacy.id;
        }
        h.fake.refuse = (tool, args) =>
          tool === "get_event" && args.eventId === ev.id
            ? {
                answer: {
                  id: ev.id,
                  status: "confirmed",
                  visibility: "private",
                  start: ev.start,
                  end: ev.end,
                },
              }
            : tool === "update_event"
              ? { http: 403 }
              : null;
        const limited = { account: "limitada@example.com", subject: "S-LIM" };
        if (how === "list")
          await h.tool("calendar_list_events", {}, limited).invoke({});
        else
          await h
            .tool("calendar_confirm_appointment", {}, limited)
            .invoke({ eventId: asked })
            .catch(() => undefined);
        const row = await suDb.appointment.findFirst({
          where: { tenantId, externalId: ev.id },
          select: { googleAccount: true, googleSubject: true },
        });
        h.fake.refuse = () => null;
        const listed = (await h
          .tool(
            "calendar_list_events",
            {},
            { account: "dona@example.com", subject: "S-DONA" },
          )
          .invoke({})) as string;
        return { ...row, listed: listed.includes(ev.id) };
      };
      const free = { googleAccount: null, googleSubject: null, listed: true };
      expect({
        list: await run(778n, "list"),
        id: await run(779n, "id"),
        conflict: await run(780n, "conflict"),
      }).toEqual({ list: free, id: free, conflict: free });
    });

    test("an account known only by its id is taken by the record that names none", async () => {
      const h = harness(781n);
      const ev = h.fake.addEvent({
        id: `subonly-${process.pid}`,
        start: at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: at("10:00"),
        calendarId: "primary",
        contactId: 781n,
        base: appDb,
      });
      await h
        .tool("calendar_list_events", {}, { account: null, subject: "S-781" })
        .invoke({});
      expect(
        await suDb.appointment.findFirst({
          where: { tenantId, externalId: ev.id },
          select: { googleAccount: true, googleSubject: true },
        }),
      ).toEqual({ googleAccount: null, googleSubject: "S-781" });
    });

    test("an answer about another event, or none, adopts no account", async () => {
      const h = harness(724n);
      const ev = h.fake.addEvent({
        id: `wrongid-${process.pid}`,
        start: at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: at("10:00"),
        calendarId: "primary",
        contactId: 724n,
        credentialRef: "vault:1",
        base: appDb,
      });
      h.fake.refuse = (tool) =>
        tool === "get_event"
          ? { answer: { id: "some-other-event", summary: "Outra" } }
          : null;
      await h.tool("calendar_list_events").invoke({});
      await h
        .tool("calendar_confirm_appointment")
        .invoke({ eventId: ev.id })
        .catch(() => undefined);
      const row = await suDb.appointment.findFirst({
        where: { tenantId, externalId: ev.id },
        select: { googleAccount: true },
      });
      expect(row?.googleAccount).toBeNull();
    });

    test("a list says it may be missing a booking when Google's answer about it cannot be used", async () => {
      const h = harness(751n);
      const { id } = await book(h);
      h.fake.refuse = (tool) =>
        tool === "get_event"
          ? { answer: { id: "some-other-event", summary: "Outra" } }
          : null;
      const wrongId = (await h
        .tool("calendar_list_events")
        .invoke({})) as string;
      h.fake.refuse = (tool) => (tool === "get_event" ? { answer: {} } : null);
      const noEvent = (await h
        .tool("calendar_list_events")
        .invoke({})) as string;
      const row = await rowOf(String(id));
      expect({
        wrongId: wrongId.includes("could not be checked"),
        noEvent: noEvent.includes("could not be checked"),
        standing: row?.cancelledAt === null,
      }).toEqual({ wrongId: true, noEvent: true, standing: true });
    });

    // What the previous release closed while the start was ahead: a /reset (event standing) or a
    // cancel (event deleted). Seeded the way the ownership migration leaves it: owned, closed,
    // marked, and naming no credential or account.
    const closedBefore = async (
      h: Harness,
      contact: bigint,
      over: {
        summary?: string | null;
        eventStart?: string;
        eventSummary?: string;
        key?: string;
        closedAt?: Date;
        start?: string;
      } = {},
    ) => {
      const ev = h.fake.addEvent({
        id: `legacy-${contact}-${over.key ?? "0"}-${process.pid}`,
        summary: over.eventSummary ?? "Consulta",
        start: over.eventStart ?? over.start ?? at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: over.start ?? at("10:00"),
        summary: over.summary === undefined ? "Consulta" : over.summary,
        calendarId: "primary",
        contactId: contact,
        base: appDb,
      });
      const closedAt = over.closedAt ?? new Date("2026-12-01T12:00:00Z");
      await suDb.appointment.updateMany({
        where: { tenantId, externalId: ev.id },
        data: { cancelledAt: closedAt, legacyResetAt: closedAt },
      });
      return ev;
    };
    const state = async (externalId: string) => {
      const r = await suDb.appointment.findMany({
        where: { tenantId, externalId },
        select: {
          cancelledAt: true,
          legacyResetAt: true,
          credentialRef: true,
          googleAccount: true,
        },
      });
      return {
        rows: r.length,
        standing: r[0]?.cancelledAt === null,
        marked: r[0]?.legacyResetAt !== null,
        credentialRef: r[0]?.credentialRef ?? null,
        googleAccount: r[0]?.googleAccount ?? null,
      };
    };

    test("a booking the old /reset closed is listed again, its record reopened under the credential and account that read it, with no reminder back", async () => {
      const h = harness(710n);
      const ev = await closedBefore(h, 710n);
      const listed = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      const reminders = await suDb.schedulerJob.count({
        where: {
          tenantId,
          kind: "APPOINTMENT_REMINDER",
          dedupeKey: { contains: ev.id },
        },
      });
      expect({
        listed: listed.map((e) => e.id),
        state: await state(ev.id),
        reminders,
      }).toEqual({
        listed: [ev.id],
        state: {
          rows: 1,
          standing: true,
          marked: false,
          credentialRef: "vault:1",
          googleAccount: "clinica@example.com",
        },
        reminders: 0,
      });
    });

    test("a booking the old release really cancelled stays closed, and one Google cannot find keeps its mark", async () => {
      const h = harness(711n);
      const ev = await closedBefore(h, 711n);
      h.fake.events.splice(
        h.fake.events.findIndex((e) => e.id === ev.id),
        1,
      );
      const listed = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as { appointments: unknown[]; note: string };
      // The record names no account, so nothing proves which `primary` it was booked on.
      expect(listed.note).toContain(
        "Whether it still stands could not be checked",
      );
      expect({
        listed: listed.appointments,
        state: await state(ev.id),
      }).toEqual({
        listed: [],
        state: {
          rows: 1,
          standing: false,
          marked: true,
          credentialRef: null,
          googleAccount: null,
        },
      });
    });

    // The team moves and renames bookings in Google, and nothing on the event says whether it is still
    // the customer's. Closing the record on that lost a standing booking without a word, so the mark
    // stays and the team is asked. An event the agent cancelled is the one closed for good, in silence.
    test("an event the staff moved or renamed since is not taken back but told, and one cancelled here is closed for good without a word", async () => {
      const seen: unknown[] = [];
      for (const [i, [name, over]] of (
        [
          ["moved", { eventStart: at("15:00") }],
          ["renamed", { eventSummary: "Reunião interna" }],
          ["confirmed", { eventSummary: "[CONFIRMADO] Consulta" }],
          ["cancelled", { eventSummary: "[CANCELADO] Consulta" }],
          [
            "cancelled, moved",
            { eventSummary: "[CANCELADO] Consulta", eventStart: at("15:00") },
          ],
        ] as const
      ).entries()) {
        const contact = 7120n + BigInt(i);
        const h = harness(contact);
        const ev = await closedBefore(h, contact, over);
        const out = String(await h.tool("calendar_list_events").invoke({}));
        const { standing, marked } = await state(ev.id);
        seen.push([
          name,
          out === "[]",
          out.includes("another title or another time"),
          standing,
          marked,
        ]);
      }
      expect(seen).toEqual([
        ["moved", false, true, false, true],
        ["renamed", false, true, false, true],
        ["confirmed", false, false, true, false],
        ["cancelled", true, false, false, false],
        ["cancelled, moved", true, false, false, false],
      ]);
    });

    test("an event marked cancelled here is never taken back, even on a record that kept no title", async () => {
      const h = harness(721n);
      const ev = await closedBefore(h, 721n, {
        summary: null,
        eventSummary: "[CANCELADO] Consulta",
      });
      await h.tool("calendar_list_events").invoke({});
      expect([
        (await state(ev.id)).standing,
        (await state(ev.id)).marked,
      ]).toEqual([false, false]);
    });

    test("ten that Google cannot find do not keep the next one from being settled", async () => {
      const h = harness(720n);
      const lost: string[] = [];
      for (let i = 0; i < 10; i++) {
        const ev = await closedBefore(h, 720n, {
          key: `lost${i}`,
          closedAt: new Date(Date.UTC(2026, 10, 1 + i)),
          start: `2099-06-2${i % 8}T08:00:00-03:00`,
          eventStart: `2099-06-2${i % 8}T08:00:00-03:00`,
        });
        lost.push(ev.id);
      }
      h.fake.events.splice(0, h.fake.events.length);
      const kept = await closedBefore(h, 720n, {
        key: "kept",
        closedAt: new Date("2026-12-15T12:00:00Z"),
      });
      type Listed = { appointments: Array<{ id: string }>; note: string };
      const first = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Listed;
      const second = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Listed;
      expect({
        first: first.appointments.length,
        // Both say the list may be missing one: ten are left to check, then the lost ones failed.
        warned: [first.note, second.note].every((n) =>
          n.includes("could not be checked"),
        ),
        second: second.appointments.map((e) => e.id),
        lostStillMarked: (await Promise.all(lost.map(state))).every(
          (x) => x.marked && !x.standing,
        ),
      }).toEqual({
        first: 0,
        warned: true,
        second: [kept.id],
        lostStillMarked: true,
      });
    });

    test("an eleventh closed record left to read is told, and read by the next list", async () => {
      const h = harness(728n);
      for (let i = 0; i < 11; i++)
        await closedBefore(h, 728n, {
          key: `many${i}`,
          eventSummary: "[CANCELADO] Consulta",
        });
      const lists = [];
      for (let i = 0; i < 3; i++) {
        const before = h.fake.callsTo("get_event").length;
        const out = String(await h.tool("calendar_list_events").invoke({}));
        lists.push([
          out.includes("could not be checked"),
          h.fake.callsTo("get_event").length - before,
        ]);
      }
      // The ten lost their mark, and their starts are ahead, so they are read again after the eleventh.
      expect(lists).toEqual([
        [true, 10],
        [true, 10],
        [true, 10],
      ]);
      const left = await suDb.appointment.count({
        where: { tenantId, contactId: 728n, legacyResetAt: { not: null } },
      });
      expect(left).toBe(0);
    });

    test("no reopen while the same contact has a live booking at that start, the mark kept, and the unique id keeps a second row off the event", async () => {
      const h = harness(723n);
      const ev = await closedBefore(h, 723n);
      // The team booked the customer again by hand, on a new event, at the same hour.
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: `rebooked-723-${process.pid}`,
        startISO: at("10:00"),
        summary: "Consulta",
        calendarId: "primary",
        contactId: 723n,
        base: appDb,
      });
      const reopened = await settleLegacyClosedAppointment(
        tenantId,
        ev.id,
        "reopen",
        { credentialRef: "vault:1", googleAccount: "clinica@example.com" },
        appDb,
      );
      const duplicate = await suDb.appointment
        .create({
          data: {
            tenantId,
            threadId: h.threadId,
            externalId: ev.id,
            provider: "google_calendar",
            startAt: new Date(at("10:00")),
            startIso: at("10:00"),
          },
        })
        .then(
          () => "inserted",
          () => "refused",
        );
      expect({
        reopened,
        after: await state(ev.id),
        duplicate,
      }).toEqual({
        reopened: false,
        // Kept for a later read: the other booking's local start may be stale.
        after: {
          rows: 1,
          standing: false,
          marked: true,
          credentialRef: null,
          googleAccount: null,
        },
        duplicate: "refused",
      });
    });

    test("once the other booking at that start stops standing, the next read reopens the waiting one", async () => {
      const h = harness(726n);
      const ev = await closedBefore(h, 726n);
      const other = `rebooked-726-${process.pid}`;
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: other,
        startISO: at("10:00"),
        summary: "Consulta",
        calendarId: "primary",
        contactId: 726n,
        base: appDb,
      });
      const caller = {
        credentialRef: "vault:1",
        googleAccount: "clinica@example.com",
      };
      const waiting = await settleLegacyClosedAppointment(
        tenantId,
        ev.id,
        "reopen",
        caller,
        appDb,
      );
      await suDb.appointment.updateMany({
        where: { tenantId, externalId: other },
        data: { cancelledAt: new Date() },
      });
      const reopened = await settleLegacyClosedAppointment(
        tenantId,
        ev.id,
        "reopen",
        caller,
        appDb,
      );
      expect({
        waiting,
        reopened,
        standing: (await state(ev.id)).standing,
      }).toEqual({ waiting: false, reopened: true, standing: true });
    });

    test("two closed records of one contact at one start, settled at once, reopen only one", async () => {
      const h = harness(727n);
      const a = await closedBefore(h, 727n, { key: "a" });
      const b = await closedBefore(h, 727n, { key: "b" });
      const caller = {
        credentialRef: "vault:1",
        googleAccount: "clinica@example.com",
      };
      const both = await Promise.all(
        [a.id, b.id].map((id) =>
          settleLegacyClosedAppointment(tenantId, id, "reopen", caller, appDb),
        ),
      );
      const standing = [
        (await state(a.id)).standing,
        (await state(b.id)).standing,
      ];
      expect({
        reopened: both.filter(Boolean).length,
        standing: standing.filter(Boolean).length,
      }).toEqual({ reopened: 1, standing: 1 });
    });

    test("an event whose start cannot be read keeps the mark", async () => {
      const h = harness(728n);
      const ev = await closedBefore(h, 728n);
      h.fake.refuse = (tool, args) =>
        tool === "get_event" && args.eventId === ev.id
          ? { answer: { id: ev.id, summary: "Consulta", start: {} } }
          : null;
      await h.tool("calendar_list_events").invoke({});
      const s = await state(ev.id);
      expect([s.standing, s.marked]).toEqual([false, true]);
    });

    // An account with limited access to a shared calendar sees a private event with its details
    // hidden: the id and the times, no title.
    test("an event whose title is hidden settles nothing: the mark stays, and the account that sees it reopens the record", async () => {
      const run = async (contact: bigint, summary: string | null) => {
        const h = harness(contact);
        const ev = await closedBefore(h, contact, { summary });
        const seen = h.fake.events.find((e) => e.id === ev.id);
        if (!seen) throw new Error("no event");
        h.fake.refuse = (tool, args) =>
          tool === "get_event" && args.eventId === ev.id
            ? {
                answer: {
                  id: ev.id,
                  status: "confirmed",
                  visibility: "private",
                  start: seen.start,
                  end: seen.end,
                },
              }
            : null;
        const listed = (await h
          .tool("calendar_list_events")
          .invoke({})) as string;
        const hidden = await state(ev.id);
        h.fake.refuse = () => null;
        await h.tool("calendar_list_events").invoke({});
        return {
          warned: listed.includes("could not be checked"),
          standing: hidden.standing,
          marked: hidden.marked,
          reopenedAfter: (await state(ev.id)).standing,
        };
      };
      expect({
        titled: await run(752n, "Consulta"),
        untitled: await run(753n, null),
      }).toEqual({
        titled: {
          warned: true,
          standing: false,
          marked: true,
          reopenedAfter: true,
        },
        // Once seen, the title is one this record never had: it may be someone else's booking.
        untitled: {
          warned: true,
          standing: false,
          marked: true,
          reopenedAfter: false,
        },
      });
    });

    test("with no credential a call by id says not connected, never that the booking is someone else's", async () => {
      const h = harness(729n);
      const ev = h.fake.addEvent({
        id: `nocred-${process.pid}`,
        start: at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: at("10:00"),
        calendarId: "primary",
        contactId: 729n,
        credentialRef: "vault:1",
        googleAccount: "clinica@example.com",
        base: appDb,
      });
      const out = await h
        .tool(
          "calendar_confirm_appointment",
          {},
          {
            resolveGoogleAccess: async () => null,
          },
        )
        .invoke({ eventId: ev.id })
        .then(String, (e: unknown) => String(e));
      expect([
        out.includes("not associated"),
        out.includes("not connected"),
      ]).toEqual([false, true]);
    });

    test("a booking moved in Google, its record still at the old start, does not keep the closed one waiting", async () => {
      const h = harness(730n);
      const ev = await closedBefore(h, 730n);
      // The team rebooked the customer at that hour, then moved the new booking in Google only.
      const moved = h.fake.addEvent({
        id: `moved-730-${process.pid}`,
        summary: "Consulta",
        start: at("15:00"),
        end: at("16:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: moved.id,
        startISO: at("10:00"),
        summary: "Consulta",
        calendarId: "primary",
        contactId: 730n,
        credentialRef: "vault:1",
        googleAccount: "clinica@example.com",
        base: appDb,
      });
      const listed = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      expect({
        standing: (await state(ev.id)).standing,
        listed: listed.map((e) => e.id).sort(),
      }).toEqual({ standing: true, listed: [ev.id, moved.id].sort() });
    });

    // What holds a closed record's start is any live booking of the contact, but only the ones this
    // integration reaches are asked of Google: an id another system wrote, a calendar off the list
    // or another account's booking never leaves in a get_event. One that may be on the same calendar holds
    // the start by its record.
    describe("a conflicting booking outside this integration", () => {
      const conflict = (
        h: Harness,
        contact: bigint,
        externalId: string,
        over: Partial<Parameters<typeof recordAppointment>[0]> = {},
      ) =>
        recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId,
          startISO: at("10:00"),
          summary: "Consulta",
          calendarId: "primary",
          contactId: contact,
          credentialRef: "vault:1",
          googleAccount: "clinica@example.com",
          base: appDb,
          ...over,
        });
      const asked = (h: Harness) =>
        h.fake.callsTo("get_event").map((c) => c.args.eventId);

      for (const [key, contact, over] of [
        [
          "http-tool",
          745n,
          {
            provider: "feegow",
            calendarId: null,
            credentialRef: null,
            googleAccount: null,
          },
        ],
        [
          "unplaced, of another account",
          769n,
          { calendarId: null, googleAccount: "outra@example.com" },
        ],
        ["off-list", 746n, { calendarId: "diretoria@example.com" }],
        ["other-account", 747n, { googleAccount: "outra@example.com" }],
      ] as const) {
        // On a calendar that is known and is another one, it is another appointment.
        const holds = over.calendarId === null;
        test(`${key}: its id is never sent to Google, and it ${holds ? "still holds the start" : "holds nothing here"}`, async () => {
          const h = harness(contact);
          const ev = await closedBefore(h, contact);
          const id = `conflict-${key}-${process.pid}`;
          await conflict(h, contact, id, over);
          await h.tool("calendar_list_events").invoke({});
          const s = await state(ev.id);
          expect({
            asked: [...new Set(asked(h))],
            standing: s.standing,
            marked: s.marked,
          }).toEqual({ asked: [ev.id], standing: !holds, marked: holds });
        });
      }

      test("one that names no account takes the one that reads it, so another account under the credential cannot cancel it", async () => {
        const h = harness(754n);
        const ev = await closedBefore(h, 754n);
        const other = h.fake.addEvent({
          id: `unbound-754-${process.pid}`,
          start: at("10:00"),
          end: at("11:00"),
        });
        await conflict(h, 754n, other.id, {
          credentialRef: null,
          googleAccount: null,
        });
        await h
          .tool("calendar_confirm_appointment")
          .invoke({ eventId: ev.id })
          .catch(() => undefined);
        const bound = await state(other.id);
        // The credential is reconnected to an account that does not see the event.
        h.fake.events.splice(0, h.fake.events.length);
        const out = await h
          .tool(
            "calendar_cancel_event",
            {},
            {
              resolveGoogleAccess: async () => ({
                token: "tok_live",
                account: "outra@example.com",
                subject: null,
              }),
            },
          )
          .invoke({ eventId: other.id })
          .then(String, (e: unknown) => String(e));
        expect({
          credentialRef: bound.credentialRef,
          googleAccount: bound.googleAccount,
          saidCancelled: out.includes("cancelled"),
          standing: (await state(other.id)).standing,
        }).toEqual({
          credentialRef: "vault:1",
          googleAccount: "clinica@example.com",
          saidCancelled: false,
          standing: true,
        });
      });

      test("another system's booking holds the start even when it shares the id of a Google one that moved away", async () => {
        const h = harness(748n);
        const ev = await closedBefore(h, 748n);
        const id = `shared-748-${process.pid}`;
        h.fake.addEvent({ id, start: at("15:00"), end: at("16:00") });
        await conflict(h, 748n, id);
        await conflict(h, 748n, id, {
          provider: "feegow",
          calendarId: null,
          credentialRef: null,
          googleAccount: null,
        });
        await h.tool("calendar_list_events").invoke({});
        expect((await state(ev.id)).standing).toBe(false);
      });

      test("one that could not be read is a failure to retry, one read standing is another booking", async () => {
        const run = async (contact: bigint, broken: boolean) => {
          const h = harness(contact);
          const ev = await closedBefore(h, contact);
          const other = h.fake.addEvent({
            id: `unread-${contact}-${process.pid}`,
            start: at("10:00"),
            end: at("11:00"),
          });
          await conflict(h, contact, other.id);
          if (broken)
            h.fake.refuse = (tool, args) =>
              tool === "get_event" && args.eventId === other.id
                ? { http: 503 }
                : null;
          const out = await h
            .tool("calendar_confirm_appointment")
            .invoke({ eventId: ev.id })
            .then(String, (e: unknown) => String(e));
          const s = await state(ev.id);
          return {
            another: out.includes("already has another appointment"),
            retry: out.includes("Try again shortly"),
            standing: s.standing,
            marked: s.marked,
          };
        };
        expect({
          unread: await run(749n, true),
          standing: await run(750n, false),
        }).toEqual({
          unread: {
            another: false,
            retry: true,
            standing: false,
            marked: true,
          },
          standing: {
            another: true,
            retry: false,
            standing: false,
            marked: true,
          },
        });
      });
    });

    test("a read Google holds for approval while settling is said as such, never as something to try again", async () => {
      const run = async (contact: bigint, held: "event" | "conflict") => {
        const h = harness(contact);
        const ev = await closedBefore(h, contact);
        const other = h.fake.addEvent({
          id: `held-${contact}-${process.pid}`,
          start: at("10:00"),
          end: at("11:00"),
        });
        await recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId: other.id,
          startISO: at("10:00"),
          calendarId: "primary",
          contactId: contact,
          base: appDb,
        });
        const id = held === "event" ? ev.id : other.id;
        h.fake.refuse = (tool, args) =>
          tool === "get_event" && args.eventId === id ? "approval" : null;
        // The conflict is a live booking too, so a list that reads it fails as a whole: only the
        // settling is asked here, with the live read answered.
        let reads = 0;
        const refuse = h.fake.refuse;
        h.fake.refuse = (tool, args) => {
          if (tool === "get_event" && args.eventId === id && reads++ > 0)
            return null;
          return refuse(tool, args);
        };
        const list = (await h
          .tool("calendar_list_events")
          .invoke({})) as string;
        h.fake.refuse = refuse;
        const out = await h
          .tool("calendar_confirm_appointment")
          .invoke({ eventId: ev.id })
          .then(String, (e: unknown) => String(e));
        const s = await state(ev.id);
        return {
          held: out.includes("refused to let this calendar be read"),
          again: out.includes("Try again shortly"),
          listHeld: list.includes("calling again gives the same answer"),
          listAgain: list.includes("Call again shortly"),
          standing: s.standing,
          marked: s.marked,
        };
      };
      const want = {
        held: true,
        again: false,
        listHeld: true,
        listAgain: false,
        standing: false,
        marked: true,
      };
      expect({
        event: await run(782n, "event"),
        conflict: await run(783n, "conflict"),
      }).toEqual({ event: want, conflict: want });
    });

    test("a record that kept no title is not reopened on a titled event, only on an untitled one", async () => {
      const h = harness(731n);
      const titled = await closedBefore(h, 731n, {
        key: "titled",
        summary: null,
        eventSummary: "Consulta Maria",
      });
      const bare = await closedBefore(h, 731n, {
        key: "bare",
        summary: null,
        eventSummary: "",
        start: at("14:00"),
        eventStart: at("14:00"),
      });
      await h.tool("calendar_list_events").invoke({});
      expect({
        titled: (await state(titled.id)).standing,
        bare: (await state(bare.id)).standing,
      }).toEqual({ titled: false, bare: true });
    });

    test("with no contact in scope the by-id tools refuse before touching the credential", async () => {
      const h = harness(732n);
      let reads = 0;
      const over = {
        contactDbId: null,
        resolveGoogleAccess: async () => {
          reads += 1;
          return { token: "tok_live", account: "clinica@example.com" };
        },
      };
      const outs = await Promise.all(
        [
          ["calendar_update_event", { eventId: "x", summary: "y" }],
          ["calendar_cancel_event", { eventId: "x" }],
          ["calendar_confirm_appointment", { eventId: "x" }],
        ].map(([name, args]) =>
          h
            .tool(name as string, {}, over)
            .invoke(args as Record<string, unknown>)
            .then(String, (e: unknown) => String(e)),
        ),
      );
      expect({
        reads,
        refused: outs.every((o) => o.includes("no contact in scope")),
      }).toEqual({ reads: 0, refused: true });
    });

    test("a reopen names the credential and the account that read the event", async () => {
      const h = harness(722n);
      const ev = await closedBefore(h, 722n);
      const reopened = await settleLegacyClosedAppointment(
        tenantId,
        ev.id,
        "reopen",
        { credentialRef: "vault:9", googleAccount: "leu@example.com" },
        appDb,
      );
      const after = await state(ev.id);
      expect({ reopened, after }).toEqual({
        reopened: true,
        after: {
          rows: 1,
          standing: true,
          marked: false,
          credentialRef: "vault:9",
          googleAccount: "leu@example.com",
        },
      });
    });

    test("Google failing leaves the mark for the next call, and the list still answers", async () => {
      const h = harness(715n);
      const ev = await closedBefore(h, 715n);
      h.fake.refuse = (tool, args) =>
        tool === "get_event" && args.eventId === ev.id ? { http: 503 } : null;
      const first = (await h.tool("calendar_list_events").invoke({})) as string;
      const during = await state(ev.id);
      h.fake.refuse = () => null;
      const again = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      expect({
        first: JSON.parse(first),
        during: [during.standing, during.marked],
        again: again.map((e) => e.id),
        after: [(await state(ev.id)).standing, (await state(ev.id)).marked],
      }).toEqual({
        first: {
          appointments: [],
          note: "Some of this customer's earlier bookings could not be checked with Google Calendar yet, so this list may be missing one. Call again shortly if the one you need is not here.",
        },
        during: [false, true],
        again: [ev.id],
        after: [true, false],
      });
    });

    test("a call by id on a closed record Google could not read says so, never that the booking is someone else's", async () => {
      const h = harness(725n);
      const ev = await closedBefore(h, 725n);
      const move = () =>
        h
          .tool("calendar_update_event", {
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ eventId: ev.id, start: at("14:00"), end: at("15:00") })
          .then(String, (e: unknown) => String(e));
      h.fake.refuse = (tool, args) =>
        tool === "get_event" && args.eventId === ev.id ? { http: 503 } : null;
      const failing = await move();
      const disconnected = await h
        .tool(
          "calendar_update_event",
          { slotDurationMinutes: 60, slotGranularityMinutes: 60 },
          { resolveGoogleAccess: async () => null },
        )
        .invoke({ eventId: ev.id, start: at("14:00"), end: at("15:00") })
        .then(String, (e: unknown) => String(e));
      h.fake.events.splice(
        h.fake.events.findIndex((e) => e.id === ev.id),
        1,
      );
      h.fake.refuse = () => null;
      const deleted = await move();
      expect({
        failing: [
          failing.includes("not associated"),
          failing.includes("Try again"),
        ],
        disconnected: [
          disconnected.includes("not associated"),
          disconnected.includes("not connected"),
        ],
        deleted: [
          deleted.includes("not associated"),
          // The record names no account, so `primary` may be another one's: not proven removed.
          deleted.includes("no longer stands"),
          deleted.includes("may still stand"),
        ],
        marked: (await state(ev.id)).marked,
      }).toEqual({
        failing: [false, true],
        disconnected: [false, true],
        deleted: [false, false, true],
        marked: true,
      });
    });

    test("a move by id settles the closed record first, then moves it, on the one row the id names", async () => {
      const h = harness(716n);
      const ev = await closedBefore(h, 716n);
      const out = (await h
        .tool("calendar_update_event", {
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
        })
        .invoke({
          eventId: ev.id,
          start: at("14:00"),
          end: at("15:00"),
        })) as string;
      expect({
        refused: out.includes("not associated"),
        movedTo: localHM(
          String(h.fake.events.find((e) => e.id === ev.id)?.start.dateTime),
        ),
        state: await state(ev.id),
      }).toEqual({
        refused: false,
        movedTo: "14:00",
        state: {
          rows: 1,
          standing: true,
          marked: false,
          credentialRef: "vault:1",
          googleAccount: "clinica@example.com",
        },
      });
      // One record per event, by the table's own key: a reopen can never leave a second one.
      const duplicate = await suDb.appointment
        .create({
          data: {
            tenantId,
            threadId: h.threadId,
            externalId: ev.id,
            startAt: new Date(),
            startIso: at("10:00"),
          },
        })
        .then(
          () => "inserted",
          () => "refused",
        );
      expect(duplicate).toBe("refused");
    });

    test("another contact's closed record is never settled or reopened by this one", async () => {
      const h = harness(717n);
      const ev = await closedBefore(h, 717n);
      const other = sameCalendar(h, 718n);
      await other.tool("calendar_list_events").invoke({});
      const moved = (await other.tool("calendar_update_event").invoke({
        eventId: ev.id,
        start: at("14:00"),
        end: at("15:00"),
      })) as string;
      expect({
        refused: moved.includes("not associated"),
        state: [(await state(ev.id)).standing, (await state(ev.id)).marked],
      }).toEqual({ refused: true, state: [false, true] });
    });

    test("after /reset the customer still lists, moves and cancels the appointment", async () => {
      const h = harness(704n);
      const created = await book(h, "10:00");
      const id = String(created.id);
      await cancelThreadAppointments(tenantId, h.threadId, appDb);
      const listed = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      await h
        .tool("calendar_update_event", {
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
        })
        .invoke({ eventId: id, start: at("14:00"), end: at("15:00") });
      const movedTo = localHM(
        String(h.fake.events.find((e) => e.id === id)?.start.dateTime),
      );
      const cancelled = (await h
        .tool("calendar_cancel_event")
        .invoke({ eventId: id })) as string;
      expect({
        listed: listed.map((e) => e.id),
        movedTo,
        cancelled: cancelled.includes("cancelled"),
        summary: h.fake.events.find((e) => e.id === id)?.summary,
      }).toEqual({
        listed: [id],
        movedTo: "14:00",
        cancelled: true,
        summary: "[CANCELADO] Consulta",
      });
    });

    test("a cancel Google accepted retires the record when noting the event's end fails", async () => {
      const h = harness();
      const { id } = await book(h);
      const failing = appDb.$extends({
        query: {
          appointment: {
            async updateMany({ args, query }) {
              if ("endedAt" in args.data) throw new Error("connection lost");
              return query(args);
            },
          },
        },
      }) as unknown as typeof appDb;
      const out = (await h
        .tool("calendar_cancel_event", {}, { base: failing })
        .invoke({ eventId: id })) as string;
      expect(out).toContain("was cancelled");
      expect((await rowOf(String(id)))?.cancelledAt).not.toBeNull();
    });

    // The same `primary` under another Google account is another calendar.
    const otherAccount = (h: Harness, name: string) => {
      const b = fakeGoogleCalendar();
      return {
        fake: b,
        tool: () =>
          googleCalendarMcpToolpack.build(
            sel({
              enabledTools: [name],
              credentialRef: "vault:2",
              config: {
                calendarIds: ["primary"],
                slotDurationMinutes: 60,
                slotGranularityMinutes: 60,
              },
            }),
            h.ctx({
              fetchImpl: b.fetchImpl,
              account: "outra@example.com",
            }),
          )[0] as unknown as ReturnType<Harness["tool"]>,
      };
    };

    test("after the integration's credential changes, the old account's records are ignored, never retired", async () => {
      const h = harness(705n);
      const created = await book(h, "10:00");
      const id = String(created.id);
      const list = otherAccount(h, "calendar_list_events");
      const underB = JSON.parse(
        (await list.tool().invoke({})) as string,
      ) as unknown[];
      const move = otherAccount(h, "calendar_update_event");
      const moved = (await move.tool().invoke({
        eventId: id,
        start: at("14:00"),
        end: at("15:00"),
      })) as string;
      const underA = JSON.parse(
        (await h.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string }>;
      expect({
        underB,
        bCalls: [...list.fake.calls, ...move.fake.calls].map((c) => c.tool),
        moveRefused: moved.includes("not associated with this customer"),
        cancelledAt: (await rowOf(id))?.cancelledAt ?? null,
        underA: underA.map((e) => e.id),
      }).toEqual({
        underB: [],
        bCalls: [],
        moveRefused: true,
        cancelledAt: null,
        underA: [id],
      });
    });

    test("a record from before credentials were recorded is kept when another account cannot find it, and adopted by the one that can", async () => {
      const h = harness(706n);
      const ev = h.fake.addEvent({
        id: `legacy-${process.pid}`,
        start: at("10:00"),
        end: at("11:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: at("10:00"),
        calendarId: "primary",
        contactId: 706n,
        base: appDb,
      });
      const b = otherAccount(h, "calendar_list_events");
      await b.tool().invoke({});
      const afterB = await suDb.appointment.findFirst({
        where: { tenantId, externalId: ev.id },
        select: { cancelledAt: true, credentialRef: true },
      });
      await h.tool("calendar_list_events").invoke({});
      const afterA = await suDb.appointment.findFirst({
        where: { tenantId, externalId: ev.id },
        select: { cancelledAt: true, credentialRef: true },
      });
      expect({ afterB, afterA }).toEqual({
        afterB: { cancelledAt: null, credentialRef: null },
        afterA: { cancelledAt: null, credentialRef: "vault:1" },
      });
    });

    test("contact B neither lists, moves, confirms nor cancels contact A's appointment", async () => {
      const a = harness(CONTACT_A);
      const created = await book(a);
      const id = String(created.id);
      const before = JSON.stringify(a.fake.events.find((e) => e.id === id));
      // The fake has no extendedProperties at all: ownership can only be the record.
      expect(before).not.toContain("extendedProperties");
      const b = sameCalendar(a, CONTACT_B);
      const list = (await b.tool("calendar_list_events").invoke({})) as string;
      expect(list).not.toContain(id);
      for (const [name, args] of [
        [
          "calendar_update_event",
          { eventId: id, start: at("15:00"), end: at("16:00") },
        ],
        ["calendar_confirm_appointment", { eventId: id }],
        ["calendar_cancel_event", { eventId: id }],
      ] as const) {
        const out = (await b.tool(name).invoke(args)) as string;
        expect(out).toContain("not associated with this customer");
      }
      expect(JSON.stringify(a.fake.events.find((e) => e.id === id))).toBe(
        before,
      );
      expect(writesTo(a.fake).filter((c) => c.args.eventId === id)).toEqual([]);
      const row = await rowOf(id);
      expect(row).toMatchObject({
        contactId: CONTACT_A,
        cancelledAt: null,
        confirmedAt: null,
      });
    });

    test("an event with no record (staff, or booked before records) is invisible to every contact", async () => {
      const a = harness(CONTACT_A);
      const staff = a.fake.addEvent({
        id: "staff_1",
        start: at("09:00"),
        end: at("10:00"),
      });
      expect(
        (await a.tool("calendar_list_events").invoke({})) as string,
      ).not.toContain(staff.id);
      expect(
        (await a
          .tool("calendar_cancel_event")
          .invoke({ eventId: staff.id })) as string,
      ).toContain("not associated with this customer");
      expect(writesTo(a.fake)).toEqual([]);
    });

    test("a record without an owner (thread never matched to a contact) is reachable by nobody", async () => {
      const a = harness(CONTACT_A);
      const ev = a.fake.addEvent({
        id: "legacy_1",
        start: at("11:00"),
        end: at("12:00"),
      });
      await recordAppointment({
        tenantId,
        threadId: `${tenantId}:1:999`,
        externalId: ev.id,
        startISO: at("11:00"),
        calendarId: "primary",
        base: appDb,
      });
      expect(
        (await a
          .tool("calendar_confirm_appointment")
          .invoke({ eventId: ev.id })) as string,
      ).toContain("not associated with this customer");
    });

    test("no contact in scope → every per-contact tool refuses before any call", async () => {
      const h = harness(null);
      for (const [name, args] of [
        ["calendar_list_events", {}],
        [
          "calendar_create_event",
          { summary: "x", start: at("10:00"), end: at("11:00") },
        ],
        ["calendar_cancel_event", { eventId: "x" }],
      ] as const) {
        expect((await h.tool(name).invoke(args)) as string).toContain(
          "no contact in scope",
        );
      }
      expect(h.fake.calls).toHaveLength(0);
    });

    test("list shows only this contact's appointments, with their live times", async () => {
      const a = harness(CONTACT_A);
      const mine = await book(a, "09:00");
      const b = sameCalendar(a, CONTACT_B);
      const theirs = await book(b, "14:00");
      const out = JSON.parse(
        (await a.tool("calendar_list_events").invoke({})) as string,
      ) as Array<{ id: string; start: string }>;
      expect(out.map((e) => e.id)).toEqual([String(mine.id)]);
      expect(out.map((e) => e.id)).not.toContain(String(theirs.id));
      expect(localHM(out[0]?.start ?? "")).toBe("09:00");
    });
  },
);

describe.skipIf(!dbUp)(
  "google calendar toolpack — create, invite and the agent policy",
  () => {
    test("a create writes the record with the contact and arms nothing else", async () => {
      const h = harness();
      const created = await book(h);
      expect(await rowOf(String(created.id))).toMatchObject({
        contactId: CONTACT_A,
        cancelledAt: null,
      });
    });

    test("Meet on by default: the reply carries the room", async () => {
      const h = harness();
      const out = JSON.parse(
        (await h.tool("calendar_create_event").invoke({
          summary: "Call",
          start: at("10:00"),
          end: at("11:00"),
        })) as string,
      ) as { meetLink?: string };
      expect(h.fake.callsTo("create_event")[0]?.args.addGoogleMeetUrl).toBe(
        true,
      );
      expect(out.meetLink).toMatch(/^https:\/\/meet\.google\.com\//);
    });

    test("contact mode: the contact's address is the one attendee, notified", async () => {
      const h = harness();
      await book(h, "10:00", {}, { inviteCustomer: "contact" });
      const args = h.fake.callsTo("create_event")[0]?.args ?? {};
      expect(args.attendees).toEqual([{ email: "ana@example.com" }]);
      expect(args.notificationLevel).toBe("ALL");
    });

    test("an invite Google holds for approval books once more without the guest, and says so", async () => {
      const h = harness();
      h.fake.refuse = (tool, args) =>
        tool === "create_event" && Array.isArray(args.attendees)
          ? "approval"
          : null;
      const out = await book(h, "10:00", {}, { inviteCustomer: "contact" });
      const creates = h.fake.callsTo("create_event");
      expect(creates).toHaveLength(2);
      expect(creates[1]?.args.attendees).toBeUndefined();
      expect(String(out.inviteNotSent)).toContain(
        "WITHOUT the calendar invite",
      );
      expect(out.invitedEmail).toBeUndefined();
      // One event, one record: the refused attempt left nothing behind.
      expect(h.fake.events).toHaveLength(1);
      expect(await rowOf(String(out.id))).toMatchObject({ cancelledAt: null });
    });

    test("every change names the Google account it went out as, so its answer reaches that approval", async () => {
      const h = harness();
      const who = { subject: "sub-1" };
      const created = JSON.parse(
        (await h
          .tool(
            "calendar_create_event",
            { createMeetLink: false, inviteCustomer: "contact" },
            who,
          )
          .invoke({
            summary: "Consulta",
            start: at("10:00"),
            end: at("11:00"),
          })) as string,
      ) as { id: string };
      const id = String(created.id);
      await h
        .tool("calendar_confirm_appointment", {}, who)
        .invoke({ eventId: id });
      await h
        .tool("calendar_update_event", {}, who)
        .invoke({ eventId: id, start: at("14:00"), end: at("15:00") });
      await h.tool("calendar_cancel_event", {}, who).invoke({ eventId: id });
      const changes = h.usage.filter((u) =>
        ["create_event", "update_event"].includes(u.record.tool),
      );
      expect(changes.map((u) => u.record.tool)).toEqual([
        "create_event",
        "update_event",
        "update_event",
        "update_event",
      ]);
      expect(changes.map((u) => u.account)).toEqual(
        changes.map(() => ({
          sub: "sub-1",
          email: "clinica@example.com",
          clientId: "client",
        })),
      );
    });

    test("a refused invite and the booking without the guest say which is which", async () => {
      const h = harness();
      h.fake.refuse = (tool, args) =>
        tool === "create_event" && Array.isArray(args.attendees)
          ? "approval"
          : null;
      await h
        .tool(
          "calendar_create_event",
          { createMeetLink: false, inviteCustomer: "contact" },
          { subject: "sub-1" },
        )
        .invoke({
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        });
      expect(
        h.usage
          .filter((u) => u.record.tool === "create_event")
          .map((u) => [u.record.outcome, u.account?.sub, u.guest]),
      ).toEqual([
        ["approval_required", "sub-1", "asked"],
        ["ok", "sub-1", "dropped"],
      ]);
    });

    test("a change that changes nothing is marked, since Google never asks about it", async () => {
      const h = harness();
      const who = { subject: "sub-1" };
      const { id } = await book(h);
      const update = h.tool("calendar_update_event", {}, who);
      const cancel = h.tool("calendar_cancel_event", {}, who);
      const eventId = String(id);
      const summary = String(h.fake.events[0]?.summary);
      await update.invoke({ eventId, summary });
      await update.invoke({ eventId, summary: "Outro" });
      await update.invoke({ eventId, summary: "Outro", description: "Sala 2" });
      await cancel.invoke({ eventId });
      expect(
        h.usage
          .filter((u) => u.record.tool === "update_event")
          .map((u) => [u.unchanged ?? false, u.write?.ok]),
      ).toEqual([
        [true, undefined],
        [false, true],
        [false, true],
        [false, true],
      ]);
    });

    // Measured live: a calendar owned outside the Workspace is held even for a get_event.
    test("a read Google holds for approval says it could not be read, never that a change was refused", async () => {
      const h = harness(755n);
      const { id } = await book(h);
      h.fake.refuse = (tool) =>
        tool === "get_event" || tool === "list_events" ? "approval" : null;
      const say = (name: string, args: Record<string, unknown>) =>
        h
          .tool(name)
          .invoke(args)
          .then(String, (e: unknown) => String(e));
      const said = {
        list: await say("calendar_list_events", {}),
        cancel: await say("calendar_cancel_event", { eventId: id }),
        availability: await say("calendar_check_availability", {
          timeMin: at("00:00"),
          timeMax: at("23:00"),
        }),
      };
      const got = Object.fromEntries(
        Object.entries(said).map(([k, v]) => [
          k,
          [
            v.includes("refused to change the calendar"),
            v.includes("refused to let this calendar be read"),
          ],
        ]),
      );
      expect(got).toEqual({
        list: [false, true],
        cancel: [false, true],
        availability: [false, true],
      });
      expect((await rowOf(String(id)))?.cancelledAt).toBeNull();
    });

    test("a write refused with no guest at all is a clear failure, recorded as the policy, not retried", async () => {
      const h = harness();
      const reported: string[] = [];
      h.fake.refuse = (tool) => (tool === "create_event" ? "approval" : null);
      const tool = googleCalendarMcpToolpack.build(
        sel({
          enabledTools: ["calendar_create_event"],
          config: { calendarIds: ["primary"], createMeetLink: false },
        }),
        h.ctx({ onSideEffectError: (e) => reported.push(e.phase) }),
      )[0];
      const msg = (await tool?.invoke({
        id: "call_1",
        name: "calendar_create_event",
        args: { summary: "x", start: at("10:00"), end: at("11:00") },
        type: "tool_call",
      })) as ToolMessage;
      expect(msg.status).toBe("error");
      expect(String(msg.content)).toContain("a person can approve it under");
      expect(h.fake.callsTo("create_event")).toHaveLength(1);
      expect(h.fake.events).toHaveLength(0);
      expect(
        h.usage.find((u) => u.record.tool === "create_event")?.write,
      ).toEqual({ ok: false, cause: "agent_policy" });
      expect(
        await suDb.appointment.count({
          where: { tenantId, threadId: h.threadId },
        }),
      ).toBe(0);
    });

    test("a refusal of the retry too fails the call once, with no loop and nothing booked", async () => {
      const h = harness();
      h.fake.refuse = (tool) => (tool === "create_event" ? "approval" : null);
      const out = (await h
        .tool(
          "calendar_create_event",
          {
            createMeetLink: false,
            inviteCustomer: "contact",
          },
          { readContactEmail: async () => "ana@example.com" },
        )
        .invoke({
          summary: "x",
          start: at("10:00"),
          end: at("11:00"),
        })) as string;
      expect(out).toContain("a person can approve it under");
      expect(h.fake.callsTo("create_event")).toHaveLength(2);
      expect(h.fake.events).toHaveLength(0);
    });

    test("a muted turn invites nobody", async () => {
      const muted = harness();
      await muted
        .tool(
          "calendar_create_event",
          { createMeetLink: false, inviteCustomer: "contact" },
          { muted: true, readContactEmail: async () => "ana@example.com" },
        )
        .invoke({ summary: "x", start: at("10:00"), end: at("11:00") });
      expect(
        muted.fake.callsTo("create_event")[0]?.args.attendees,
      ).toBeUndefined();
    });

    test("a booked time is refused with the day's real alternatives", async () => {
      const h = harness();
      h.fake.addEvent({ start: at("10:00"), end: at("11:00") });
      const out = (await h
        .tool("calendar_create_event", {
          createMeetLink: false,
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
        })
        .invoke({
          summary: "x",
          start: at("10:00"),
          end: at("11:00"),
        })) as string;
      expect(out).toContain("not a bookable appointment slot");
      expect(h.fake.callsTo("create_event")).toHaveLength(0);
    });
  },
);

describe.skipIf(!dbUp)(
  "google calendar toolpack — cancel, confirm and move",
  () => {
    test("cancel keeps the event, marks it, frees the slot and removes the guest; never delete_event", async () => {
      const h = harness();
      const created = await book(h, "10:00", {}, { inviteCustomer: "contact" });
      const id = String(created.id);
      const out = (await h
        .tool("calendar_cancel_event")
        .invoke({ eventId: id })) as string;
      expect(out).toContain("cancelled");
      const ev = h.fake.events.find((e) => e.id === id);
      expect(ev?.summary).toBe("[CANCELADO] Consulta");
      expect(ev?.availability).toBe("AVAILABILITY_FREE");
      expect(ev?.attendees ?? []).toEqual([]);
      expect(h.fake.calls.map((c) => c.tool)).not.toContain("delete_event");
      expect((await rowOf(id))?.cancelledAt).not.toBeNull();
      // The freed time is offered again.
      const slots = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string,
      ) as { slots: { start: string }[] };
      expect(slots.slots.map((s) => localHM(s.start))).toContain("10:00");
    });

    test("a muted turn moves and cancels an invited appointment without emailing the guest", async () => {
      const h = harness();
      const created = await book(h, "10:00", {}, { inviteCustomer: "contact" });
      const id = String(created.id);
      await h
        .tool("calendar_update_event", {}, { muted: true })
        .invoke({ eventId: id, start: at("14:00"), end: at("15:00") });
      await h
        .tool("calendar_cancel_event", {}, { muted: true })
        .invoke({ eventId: id });
      const levels = h.fake
        .callsTo("update_event")
        .map((c) => c.args.notificationLevel);
      expect(levels).toEqual(["NONE", "NONE"]);
      // The same calls in a turn that speaks tell the guest.
      const loud = harness();
      const other = String(
        (await book(loud, "10:00", {}, { inviteCustomer: "contact" })).id,
      );
      await loud.tool("calendar_cancel_event").invoke({ eventId: other });
      expect(
        loud.fake.callsTo("update_event").map((c) => c.args.notificationLevel),
      ).toEqual(["ALL"]);
    });

    test("a muted cancel that has to leave the guest on keeps the guest unemailed", async () => {
      const h = harness();
      const created = await book(h, "10:00", {}, { inviteCustomer: "contact" });
      h.fake.refuse = (tool, args) =>
        tool === "update_event" && Array.isArray(args.removedAttendeeEmails)
          ? "approval"
          : null;
      await h
        .tool("calendar_cancel_event", {}, { muted: true })
        .invoke({ eventId: String(created.id) });
      expect(
        h.fake.callsTo("update_event").map((c) => c.args.notificationLevel),
      ).toEqual(["NONE", "NONE"]);
    });

    test("a booking whose record could not be written tells the model the customer cannot manage it", async () => {
      const h = harness();
      const out = (await h
        .tool(
          "calendar_create_event",
          { createMeetLink: false },
          { appointmentBooked: async () => false },
        )
        .invoke({
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        })) as string;
      expect(JSON.parse(out).notRecorded).toContain("could not be saved");
      const moved = await book(h, "14:00");
      const again = (await h
        .tool(
          "calendar_update_event",
          {},
          { appointmentBooked: async () => false },
        )
        .invoke({
          eventId: String(moved.id),
          start: at("16:00"),
          end: at("17:00"),
        })) as string;
      expect(JSON.parse(again).notRecorded).toContain("could not be saved");
      // The move whose new record could not be written leaves the old one standing: the customer
      // still owns the appointment the calendar holds.
      expect((await rowOf(String(moved.id)))?.cancelledAt).toBeNull();
    });

    test("an accepted invite counts as an accepted write for the credential", async () => {
      const h = harness();
      await book(h, "10:00", {}, { inviteCustomer: "contact" });
      expect(h.usage.some((u) => u.write?.ok === true)).toBe(true);
    });

    test("cancel of an event the staff deleted in Google retires the record and says so", async () => {
      const h = harness();
      const created = await book(h);
      const id = String(created.id);
      h.fake.events.splice(0, h.fake.events.length);
      const out = (await h
        .tool("calendar_cancel_event")
        .invoke({ eventId: id })) as string;
      expect(out).toContain("no longer stands");
      expect(out).not.toContain("already cancelled");
      expect((await rowOf(id))?.cancelledAt).not.toBeNull();
    });

    // Measured live: on a calendar the account cannot read, get_event answers the same "could not be
    // found or has been deleted" as for a deleted event. Only list_events tells the two apart.
    describe("cancelling a booking Google cannot find", () => {
      const TEAM = "agenda-da-equipe@example.com";
      const CAL_NOT_FOUND =
        "The requested calendar could not be found or has been deleted.";
      const lost = async (
        h: Harness,
        contact: bigint,
        over: Partial<Parameters<typeof recordAppointment>[0]> = {},
      ) => {
        const id = `lost-${contact}-${process.pid}`;
        await recordAppointment({
          tenantId,
          threadId: h.threadId,
          externalId: id,
          startISO: at("10:00"),
          summary: "Consulta",
          calendarId: TEAM,
          contactId: contact,
          base: appDb,
          ...over,
        });
        return id;
      };
      const cancel = async (
        h: Harness,
        id: string,
        calendarIds = [TEAM],
        who: { account?: string | null; subject?: string | null } = {},
      ) => {
        const out = await h
          .tool("calendar_cancel_event", { calendarIds }, who)
          .invoke({ eventId: id })
          .then(String, (e: unknown) => String(e));
        return {
          cancelled: out.includes("no longer stands"),
          again: out.includes("Try again shortly"),
          stop: out.includes("Do not call this again"),
          standing: (await rowOf(id))?.cancelledAt === null,
        };
      };
      const DONE = {
        cancelled: true,
        again: false,
        stop: false,
        standing: false,
      };
      const UNSURE = {
        cancelled: false,
        again: false,
        stop: true,
        standing: true,
      };
      const unreadable = (h: Harness) => {
        h.fake.refuse = (tool) =>
          tool === "list_events" ? { isError: CAL_NOT_FOUND } : null;
      };

      test("booked before accounts were recorded and deleted by the team since: closed, as the calendar can be read", async () => {
        const h = harness(770n);
        expect(await cancel(h, await lost(h, 770n))).toEqual(DONE);
      });

      test("on a calendar the account cannot read: nothing is closed, whether or not the record names the account", async () => {
        const bare = harness(771n);
        unreadable(bare);
        const named = harness(772n);
        unreadable(named);
        expect({
          bare: await cancel(bare, await lost(bare, 771n)),
          named: await cancel(
            named,
            await lost(named, 772n, {
              credentialRef: "vault:1",
              googleAccount: "clinica@example.com",
            }),
          ),
        }).toEqual({ bare: UNSURE, named: UNSURE });
      });

      test("on the old id of a renamed primary calendar: nothing is closed, even if someone else's calendar answers there", async () => {
        const h = harness(773n);
        const id = await lost(h, 773n, {
          calendarId: "antigo@example.com",
          credentialRef: "vault:1",
          googleAccount: "antigo@example.com",
          googleSubject: "S-773",
        });
        expect(
          await cancel(h, id, ["antigo@example.com"], {
            account: "novo@example.com",
            subject: "S-773",
          }),
        ).toEqual(UNSURE);
      });

      // The credential still answers with the email of its consent, so nothing says it was renamed, and
      // the old address is someone else's readable calendar by now. `primary` is always the account's.
      test("on the account's own email: closed only when the event is not on its primary calendar either", async () => {
        const own = "clinica@example.com";
        const run = async (
          contact: bigint,
          stands: boolean,
          over: Partial<Parameters<typeof recordAppointment>[0]>,
        ) => {
          const h = harness(contact);
          const id = await lost(h, contact, { calendarId: own, ...over });
          if (stands)
            h.fake.addEvent({
              id,
              calendarId: "primary",
              summary: "Consulta",
              start: at("10:00"),
              end: at("11:00"),
            });
          return cancel(h, id, [own]);
        };
        const named = { credentialRef: "vault:1", googleAccount: own };
        expect({
          named: await run(784n, true, named),
          bare: await run(785n, true, {}),
          gone: await run(786n, false, named),
        }).toEqual({ named: UNSURE, bare: UNSURE, gone: DONE });
      });

      test("an answer about the calendar that cannot be used proves nothing", async () => {
        const run = async (contact: bigint, answer: unknown) => {
          const h = harness(contact);
          h.fake.refuse = (tool) =>
            tool === "list_events" ? { answer } : null;
          const got = await cancel(h, await lost(h, contact));
          return [got.cancelled, got.standing];
        };
        expect({
          none: await run(787n, null),
          text: await run(788n, "ok"),
          shape: await run(789n, { events: "x" }),
          empty: await run(790n, {}),
        }).toEqual({
          none: [false, true],
          text: [false, true],
          shape: [false, true],
          empty: [true, false],
        });
      });

      test('on "primary", which is another calendar under each account: closed only when the record names this one', async () => {
        const bare = harness(774n);
        const named = harness(775n);
        expect({
          bare: await cancel(
            bare,
            await lost(bare, 774n, { calendarId: "primary" }),
            ["primary"],
          ),
          named: await cancel(
            named,
            await lost(named, 775n, {
              calendarId: "primary",
              credentialRef: "vault:1",
              googleAccount: "clinica@example.com",
            }),
            ["primary"],
          ),
        }).toEqual({ bare: UNSURE, named: DONE });
      });

      test("Google failing while the calendar is checked is a failure to retry", async () => {
        const h = harness(776n);
        h.fake.refuse = (tool) =>
          tool === "list_events" ? { http: 503 } : null;
        expect(await cancel(h, await lost(h, 776n))).toEqual({
          cancelled: false,
          again: true,
          stop: false,
          standing: true,
        });
      });

      test("the record left open is not listed, takes no slot and stops no new booking, and is cancelled for good once the calendar is reachable", async () => {
        const h = harness(777n);
        const id = await lost(h, 777n);
        unreadable(h);
        const first = await cancel(h, id);
        h.fake.refuse = () => null;
        const config = { calendarIds: [TEAM], createMeetLink: false };
        const listed = (await h
          .tool("calendar_list_events", config)
          .invoke({})) as string;
        const free = (await h
          .tool("calendar_check_availability", {
            ...config,
            slotDurationMinutes: 60,
          })
          .invoke({ timeMin: at("10:00"), timeMax: at("11:00") })) as string;
        const rebooked = await book(h, "10:00", {}, config);
        h.fake.addEvent({
          id,
          calendarId: TEAM,
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        });
        const out = (await h
          .tool("calendar_cancel_event", config)
          .invoke({ eventId: id })) as string;
        expect({
          first,
          listed: listed.includes(id),
          free: (JSON.parse(free) as { slots: unknown[] }).slots.length > 0,
          rebooked: typeof rebooked.id,
          cancelled: out.includes("was cancelled"),
          mark: h.fake.events.find((e) => e.id === id)?.summary,
          standing: (await rowOf(id))?.cancelledAt === null,
        }).toEqual({
          first: UNSURE,
          listed: false,
          free: true,
          rebooked: "string",
          cancelled: true,
          mark: "[CANCELADO] Consulta",
          standing: false,
        });
      });
    });

    test("a guest Google will not let us remove: the slot is freed and the reply says the guest stayed", async () => {
      const h = harness();
      const created = await book(h, "10:00", {}, { inviteCustomer: "contact" });
      h.fake.refuse = (tool, args) =>
        tool === "update_event" && Array.isArray(args.removedAttendeeEmails)
          ? "approval"
          : null;
      const out = (await h
        .tool("calendar_cancel_event")
        .invoke({ eventId: String(created.id) })) as string;
      expect(out).toContain("guest could not be removed");
      expect(h.fake.events.find((e) => e.id === created.id)?.availability).toBe(
        "AVAILABILITY_FREE",
      );
    });

    test("confirm and move refuse an appointment already cancelled by marking, and retire its record", async () => {
      const h = harness();
      const created = await book(h, "10:00");
      const id = String(created.id);
      const ev = h.fake.events.find((e) => e.id === id);
      if (!ev) throw new Error("no event");
      ev.summary = "[CANCELADO] Consulta";
      ev.availability = "AVAILABILITY_FREE";
      const writesBefore = writesTo(h.fake).length;
      await h.tool("calendar_confirm_appointment").invoke({ eventId: id });
      await h
        .tool("calendar_update_event", {
          slotDurationMinutes: 60,
          slotGranularityMinutes: 60,
        })
        .invoke({ eventId: id, start: at("14:00"), end: at("15:00") });
      expect(writesTo(h.fake).length).toBe(writesBefore);
      expect(ev.summary).toBe("[CANCELADO] Consulta");
      expect((await rowOf(id))?.cancelledAt).not.toBeNull();
    });

    test("confirm prefixes the title once and records the confirmation locally", async () => {
      const h = harness();
      const created = await book(h);
      const id = String(created.id);
      await h.tool("calendar_confirm_appointment").invoke({ eventId: id });
      await h.tool("calendar_confirm_appointment").invoke({ eventId: id });
      expect(h.fake.events.find((e) => e.id === id)?.summary).toBe(
        "[CONFIRMADO] Consulta",
      );
      expect(h.fake.callsTo("update_event")).toHaveLength(1);
      expect((await rowOf(id))?.confirmedAt).not.toBeNull();
    });

    test("a move is judged and sends both ends; a rename is not judged", async () => {
      const h = harness();
      const created = await book(h, "10:00");
      const id = String(created.id);
      const cfg = { slotDurationMinutes: 60, slotGranularityMinutes: 60 };
      await h
        .tool("calendar_update_event", cfg)
        .invoke({ eventId: id, start: at("14:00"), end: at("15:00") });
      const move = h.fake.callsTo("update_event")[0]?.args ?? {};
      expect(move).toMatchObject({
        startTime: `${DAY}T14:00:00-03:00`,
        endTime: `${DAY}T15:00:00-03:00`,
      });
      expect(move).not.toHaveProperty("timeZone");
      expect(localHM((await rowOf(id))?.startIso ?? "")).toBe("14:00");
      const listsBefore = h.fake.callsTo("list_events").length;
      await h
        .tool("calendar_update_event", cfg)
        .invoke({ eventId: id, summary: "Retorno" });
      expect(h.fake.callsTo("list_events").length).toBe(listsBefore);
    });

    // The appointment being moved is not in its own way, and nobody else's time goes with it.
    const slots = { slotDurationMinutes: 60, slotGranularityMinutes: 30 };
    const moveTo = async (
      h: ReturnType<typeof harness>,
      id: string,
      from: string,
      to: string,
    ) =>
      String(
        await h
          .tool("calendar_update_event", slots)
          .invoke({ eventId: id, start: at(from), end: at(to) }),
      );

    test("a move inside its own hours does not land on an event that overlaps them", async () => {
      const h = harness();
      const id = String((await book(h, "10:00")).id);
      h.fake.addEvent({
        start: at("10:30"),
        end: at("11:00"),
        summary: "Outro",
      });
      const refused = await moveTo(h, id, "10:30", "11:30");
      expect(refused).not.toStartWith("{");
      expect(h.fake.callsTo("update_event")).toHaveLength(0);
      // Its own hour alone is free to it.
      expect(await moveTo(h, id, "09:30", "10:30")).toStartWith("{");
    });

    test("an appointment turned into a whole day does not free the day of the others", async () => {
      const h = harness();
      const id = String((await book(h, "10:00")).id);
      const ev = h.fake.events.find((e) => e.id === id);
      if (!ev) throw new Error("no event");
      ev.start = { date: DAY };
      ev.end = { date: "2099-06-23" };
      h.fake.addEvent({
        start: at("15:00"),
        end: at("16:00"),
        summary: "Outro",
      });
      expect(await moveTo(h, id, "15:00", "16:00")).not.toStartWith("{");
      expect(h.fake.callsTo("update_event")).toHaveLength(0);
      expect(await moveTo(h, id, "14:00", "15:00")).toStartWith("{");
    });

    // An account that sees only free and busy: the list may name no event.
    test("times without an id: only one block with exactly its own hours is its own", async () => {
      const h = harness();
      const id = String((await book(h, "10:00")).id);
      const blocks: Array<[string, string]> = [];
      h.fake.refuse = (tool) =>
        tool === "list_events"
          ? {
              answer: {
                events: blocks.map(([from, to]) => ({
                  status: "confirmed",
                  start: { dateTime: at(from) },
                  end: { dateTime: at(to) },
                })),
              },
            }
          : null;
      // Longer than its own: somebody else may be inside.
      blocks.push(["10:00", "11:30"]);
      expect(await moveTo(h, id, "10:30", "11:30")).not.toStartWith("{");
      blocks.splice(0, 1, ["10:00", "11:00"], ["10:00", "11:00"]);
      expect(await moveTo(h, id, "10:30", "11:30")).not.toStartWith("{");
      expect(h.fake.callsTo("update_event")).toHaveLength(0);
      blocks.pop();
      expect(await moveTo(h, id, "10:30", "11:30")).toStartWith("{");
    });
  },
);

describe.skipIf(!dbUp)(
  "google calendar toolpack — availability over list_events",
  () => {
    test("an opaque event takes its slot, a free one does not", async () => {
      const h = harness();
      h.fake.addEvent({ start: at("10:00"), end: at("11:00") });
      h.fake.addEvent({
        start: at("11:00"),
        end: at("12:00"),
        transparency: "transparent",
      });
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string,
      ) as { slots: { start: string }[]; timeZone: string };
      expect(out.slots.map((s) => localHM(s.start))).toEqual([
        "09:00",
        "11:00",
      ]);
      expect(out.timeZone).toBe(TZ);
    });

    test("a blocking calendar blocks with every event, an all-day transparent holiday included", async () => {
      const h = harness();
      h.fake.addEvent({
        calendarId: "feriados",
        start: DAY,
        end: "2099-06-23",
        transparency: "transparent",
      });
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            blockingCalendarIds: ["feriados"],
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string,
      ) as { slots: unknown[] };
      expect(out.slots).toEqual([]);
    });

    test("an all-day event is a day of its calendar's zone, not of the integration's", async () => {
      const h = harness();
      h.fake.calendars.push({
        id: "la@example.com",
        summary: "Los Angeles",
        timeZone: "America/Los_Angeles",
      });
      h.fake.addEvent({
        calendarId: "la@example.com",
        start: "2099-06-22",
        end: "2099-06-23",
      });
      // Monday in Los Angeles ends at 03:00 of Tuesday in New York.
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            calendarIds: ["la@example.com"],
            timeZone: "America/New_York",
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({
            timeMin: "2099-06-23T00:00:00-04:00",
            timeMax: "2099-06-23T04:00:00-04:00",
          })) as string,
      ) as { slots: { start: string }[] };
      expect(out.slots.map((x) => new Date(x.start).toISOString())).toEqual([
        "2099-06-23T07:00:00.000Z",
      ]);
    });

    test("a busy working-location block or birthday blocks: every event type is read", async () => {
      const h = harness();
      h.fake.addEvent({
        start: at("10:00"),
        end: at("11:00"),
        eventType: "WORKING_LOCATION",
      });
      h.fake.addEvent({
        start: at("11:00"),
        end: at("12:00"),
        eventType: "BIRTHDAY",
      });
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string,
      ) as { slots: { start: string }[] };
      expect(out.slots.map((x) => localHM(x.start))).toEqual(["09:00"]);
    });

    test("an appointment cancelled by marking does not block another calendar; an unmarked free closure does", async () => {
      const h = harness();
      h.fake.addEvent({
        calendarId: "feriados",
        summary: "[CANCELADO] Consulta",
        start: at("10:00"),
        end: at("11:00"),
        availability: "AVAILABILITY_FREE",
      });
      h.fake.addEvent({
        calendarId: "feriados",
        summary: "Fechado",
        start: at("11:00"),
        end: at("12:00"),
        availability: "AVAILABILITY_FREE",
      });
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            blockingCalendarIds: ["feriados"],
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string,
      ) as { slots: { start: string }[] };
      expect(out.slots.map((s) => localHM(s.start))).toEqual([
        "09:00",
        "10:00",
      ]);
    });

    test("a calendar Google refuses is excluded and named, never treated as free", async () => {
      const h = harness();
      h.fake.refuse = (tool, args) =>
        tool === "list_events" && args.calendarId === "b@example.com"
          ? { http: 403, body: {} }
          : null;
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            calendarIds: ["a@example.com", "b@example.com"],
            calendarLabels: { "b@example.com": "Dr. Bia" },
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("11:00") })) as string,
      ) as { slots: { calendarId: string }[]; unavailableCalendars?: string[] };
      expect(out.unavailableCalendars).toEqual(["Dr. Bia"]);
      expect(out.slots.every((s) => s.calendarId === "a@example.com")).toBe(
        true,
      );
    });

    test("a list Google answers in a shape that cannot be read is unavailable, never free; an empty one is free", async () => {
      const h = harness();
      const answer = (structuredContent: unknown, text = "{}") => ({
        http: 200,
        body: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text }],
            ...(structuredContent === undefined ? {} : { structuredContent }),
          },
        },
      });
      h.fake.refuse = (tool, args) => {
        if (tool !== "list_events") return null;
        if (args.calendarId === "text@example.com")
          return answer(undefined, "no events here");
        if (args.calendarId === "notimes@example.com")
          return answer({ events: [{ id: "x", summary: "Sem horário" }] });
        if (args.calendarId === "empty@example.com")
          return answer({ summary: "Vazia", timeZone: TZ });
        return null;
      };
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            calendarIds: [
              "text@example.com",
              "notimes@example.com",
              "empty@example.com",
            ],
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("11:00") })) as string,
      ) as { slots: { calendarId: string }[]; unavailableCalendars?: string[] };
      expect({
        unavailable: [...(out.unavailableCalendars ?? [])].sort(),
        slotCalendars: [...new Set(out.slots.map((x) => x.calendarId))],
      }).toEqual({
        unavailable: ["notimes@example.com", "text@example.com"],
        slotCalendars: ["empty@example.com"],
      });
    });

    test("an event whose time does not parse, or that ends before it starts, makes its calendar unavailable; a zero-length one does not", async () => {
      const h = harness();
      const one = (start: string, end: string) => ({
        http: 200,
        body: {
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: "{}" }],
            structuredContent: {
              timeZone: TZ,
              events: [
                { id: "x", start: { dateTime: start }, end: { dateTime: end } },
              ],
            },
          },
        },
      });
      h.fake.refuse = (tool, args) => {
        if (tool !== "list_events") return null;
        if (args.calendarId === "garbled@example.com")
          return one("amanhã cedo", at("10:00"));
        if (args.calendarId === "reversed@example.com")
          return one(at("10:00"), at("09:00"));
        if (args.calendarId === "instant@example.com")
          return one(at("09:30"), at("09:30"));
        return null;
      };
      const out = JSON.parse(
        (await h
          .tool("calendar_check_availability", {
            calendarIds: [
              "garbled@example.com",
              "reversed@example.com",
              "instant@example.com",
            ],
            slotDurationMinutes: 60,
            slotGranularityMinutes: 60,
          })
          .invoke({ timeMin: at("09:00"), timeMax: at("11:00") })) as string,
      ) as { slots: { calendarId: string }[]; unavailableCalendars?: string[] };
      expect({
        unavailable: [...(out.unavailableCalendars ?? [])].sort(),
        slotCalendars: [...new Set(out.slots.map((x) => x.calendarId))],
      }).toEqual({
        unavailable: ["garbled@example.com", "reversed@example.com"],
        slotCalendars: ["instant@example.com"],
      });
    });

    test("a blocking calendar with more pages than can be read refuses", async () => {
      const h = harness();
      for (let i = 0; i < 1001; i++) {
        h.fake.addEvent({
          calendarId: "feriados",
          start: at("09:00"),
          end: at("09:30"),
        });
      }
      const out = (await h
        .tool("calendar_check_availability", {
          blockingCalendarIds: ["feriados"],
        })
        .invoke({ timeMin: at("09:00"), timeMax: at("12:00") })) as string;
      expect(out).toContain("more events in this range than can be checked");
    });

    // Read as one day, the last date would be dropped in silence and its free times told as taken.
    for (const timeMin of ["2099-06-22", at("20:00")]) {
      test(`from ${timeMin} to the next date is refused, and the refusal says how to ask for one day`, async () => {
        const h = harness();
        const out = (await h
          .tool("calendar_check_availability")
          .invoke({ timeMin, timeMax: "2099-06-23" })) as string;
        expect(out).toContain("the same date in timeMin and timeMax");
        expect(h.fake.calls).toHaveLength(0);
      });
    }

    test("a range over 24h is refused before any call", async () => {
      const h = harness();
      const out = (await h.tool("calendar_check_availability").invoke({
        timeMin: at("00:00"),
        timeMax: "2099-06-24T00:00:00-03:00",
      })) as string;
      expect(out).toContain("24 hours");
      expect(h.fake.calls).toHaveLength(0);
    });

    test("Google refusing the token is an error result naming the connection, with no token in it", async () => {
      const h = harness();
      h.fake.refuse = () => ({ http: 401, body: {} });
      const tool = googleCalendarMcpToolpack.build(
        sel({
          enabledTools: ["calendar_check_availability"],
          config: { calendarIds: ["primary"] },
        }),
        h.ctx(),
      )[0];
      const msg = (await tool?.invoke({
        id: "c1",
        name: "calendar_check_availability",
        args: { timeMin: at("09:00"), timeMax: at("12:00") },
        type: "tool_call",
      })) as ToolMessage;
      expect(msg.status).toBe("error");
      expect(String(msg.content)).toContain("connection test");
      expect(String(msg.content)).not.toContain("tok_live");
    });
  },
);

describe.skipIf(!dbUp)(
  "google calendar toolpack — JSON and text/event-stream answers",
  () => {
    async function listIn(transport: "json" | "sse", refuse = false) {
      const h = harness();
      await book(h, "10:00");
      h.fake.transport = transport;
      if (refuse) {
        h.fake.refuse = (tool) =>
          tool === "get_event" ? { isError: "Backend unavailable." } : null;
      }
      const tool = googleCalendarMcpToolpack.build(
        sel({
          enabledTools: ["calendar_list_events"],
          config: { calendarIds: ["primary"] },
        }),
        h.ctx(),
      )[0];
      const msg = (await tool?.invoke({
        id: "c1",
        name: "calendar_list_events",
        args: {},
        type: "tool_call",
      })) as ToolMessage;
      const call = h.fake.callsTo("get_event").at(-1);
      return { msg, call, id: h.fake.events[0]?.id };
    }

    test("the same event read in either framing gives the same tool result", async () => {
      const json = await listIn("json");
      const sse = await listIn("sse");
      const strip = (m: ToolMessage, id?: string) =>
        String(m.content).replaceAll(String(id), "<id>");
      expect(sse.msg.status).not.toBe("error");
      expect(strip(sse.msg, sse.id)).toBe(strip(json.msg, json.id));
      expect(String(sse.msg.content)).toContain("Consulta");
    });

    test("a tool error is a failed tool call in either framing, never an empty list", async () => {
      for (const transport of ["json", "sse"] as const) {
        const { msg } = await listIn(transport, true);
        expect([transport, msg.status]).toEqual([transport, "error"]);
        expect(String(msg.content)).not.toBe("[]");
      }
    });

    test("every request carries the bearer, both Accept types and the protocol version", async () => {
      const { call } = await listIn("sse");
      const h = call?.headers;
      expect(h?.get("authorization")).toBe("Bearer tok_live");
      expect(h?.get("accept")).toContain("application/json");
      expect(h?.get("accept")).toContain("text/event-stream");
      expect(h?.get("mcp-protocol-version")).toBeTruthy();
    });
  },
);

describe.skipIf(!dbUp)("the Google account behind a credential", () => {
  test("comes with the token from the same read: the connected email, lowercased, or none", async () => {
    const entry = async (name: string, kind: string, secret: unknown) =>
      `vault:${
        (
          await suDb.vaultEntry.create({
            data: { tenantId, name, kind, secret: encryptJson(secret) },
            select: { id: true },
          })
        ).id
      }`;
    // Fresh for an hour, so no read reaches Google's token endpoint.
    const oauth = {
      clientId: "cid",
      clientSecret: "cs",
      accessToken: "fresh-token",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000,
    };
    const refs = {
      connected: await entry(`acct-1-${process.pid}`, "google_oauth", {
        ...oauth,
        email: " Clinica@Example.com ",
        sub: "1074",
      }),
      noEmail: await entry(`acct-2-${process.pid}`, "google_oauth", oauth),
      apiKey: await entry(`acct-3-${process.pid}`, "api_key", "sk-x"),
    };
    const read = (ref: string) =>
      resolveGoogleCredentialAccess(appDb, tenantId, ref);
    expect({
      connected: await read(refs.connected),
      noEmail: await read(refs.noEmail),
      apiKey: await read(refs.apiKey),
      missing: await read("vault:999999999"),
    }).toEqual({
      connected: {
        token: "fresh-token",
        account: "clinica@example.com",
        subject: "1074",
        clientId: "cid",
      },
      noEmail: {
        token: "fresh-token",
        account: null,
        subject: null,
        clientId: "cid",
      },
      apiKey: null,
      missing: null,
    });
  });
});
