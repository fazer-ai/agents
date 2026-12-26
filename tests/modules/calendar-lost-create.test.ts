import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { RequestNotSentError } from "@/lib/outbound";
import {
  at as atDay,
  calendarSuite,
  listedIds,
  said,
} from "../utils/calendar-suite";
import type { FakeRefusal } from "../utils/fake-google-calendar-mcp";

// A create Google carried out whose answer never arrived. The event exists and nothing names its
// owner, so the tool looks for it at that time and takes it only when it can only be this one.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-lost"));
afterAll(() => s.stop());
// Every case books the same calendar and time, and one left unknown stands in the next one's way.
beforeEach(async () => {
  if (s.dbUp)
    await s.su.calendarCreateAttempt.deleteMany({
      where: { tenantId: s.tenantId() },
    });
});
// A day of its own: an attempt another suite leaves on the same calendar and hour would count here.
const at = (hm: string) => atDay(hm, "2099-07-13");
const ask = {
  summary: "Consulta",
  start: at("10:00"),
  end: at("11:00"),
};
type Harness = ReturnType<typeof s.harness>;
const losing =
  (how: FakeRefusal | null) =>
  (tool: string): FakeRefusal | null =>
    tool === "create_event" ? how : null;
const create = (
  h: Harness,
  over: Parameters<Harness["tool"]>[2] = {},
  config: Record<string, unknown> = {},
  args: Record<string, unknown> = ask,
) =>
  h
    .tool("calendar_create_event", { createMeetLink: false, ...config }, over)
    .invoke(args);

describe.skipIf(!s.dbUp)("a create whose answer was lost", () => {
  for (const how of ["lost", "garbled"] as const) {
    test(`(${how}) the only event it can be becomes this customer's, and can be listed and cancelled`, async () => {
      const h = s.harness(how === "lost" ? 1n : 2n);
      h.fake.refuse = losing(how);
      const out = JSON.parse(said(await create(h))) as { id: string };
      h.fake.refuse = () => null;
      const listed = listedIds(await h.tool("calendar_list_events").invoke({}));
      const cancelled = said(
        await h.tool("calendar_cancel_event").invoke({ eventId: out.id }),
      );
      expect({
        listed,
        cancelled,
        creates: h.fake.callsTo("create_event").length,
      }).toEqual({
        listed: [out.id],
        cancelled: "The appointment was cancelled.",
        creates: 1,
      });
    });
  }

  const unsure = async (
    h: Harness,
    over: Parameters<Harness["tool"]>[2] = {},
    config: Record<string, unknown> = {},
  ) => {
    const reports: string[] = [];
    const out = said(
      await create(
        h,
        { ...over, onSideEffectError: (r) => void reports.push(r.phase) },
        config,
      ),
    );
    return { out, reports };
  };
  const expectUnsure = (r: { out: string; reports: string[] }) => {
    expect(r.out).toContain("may or may not have been booked");
    expect(r.out).toContain("Do not call this tool again");
    expect(r.out).not.toContain("Failed to reach");
    expect(r.reports).toEqual(["create_unconfirmed"]);
  };

  test("nothing found is not a failure: the event may still appear, so the answer is not known and the team hears of it", async () => {
    const h = s.harness(3n);
    h.fake.refuse = (tool) => {
      if (tool === "create_event") throw new Error("socket hang up");
      return null;
    };
    expectUnsure(await unsure(h));
  });

  test("a calendar that cannot be read afterwards leaves it unknown", async () => {
    const h = s.harness(4n);
    let sent = false;
    h.fake.refuse = (tool) => {
      if (tool === "create_event") {
        sent = true;
        return "lost";
      }
      return sent ? { http: 503 } : null;
    };
    expectUnsure(await unsure(h));
  });

  // What stands beside the lost event, and why it is no longer certain whose is whose.
  const beside: Array<[string, (h: Harness) => void]> = [
    [
      "another event with the same title and time",
      (h) => {
        const ev = h.fake.addEvent({ ...ask, id: `twin-${process.pid}` });
        ev.created = new Date().toISOString();
      },
    ],
  ];
  for (const [what, add] of beside) {
    test(`${what} leaves it unknown, and no record is written`, async () => {
      const h = s.harness(5n);
      h.fake.refuse = (tool) => {
        if (tool !== "create_event") return null;
        add(h);
        return "lost";
      };
      expectUnsure(await unsure(h));
      expect(
        await s.su.appointment.count({
          where: { tenantId: s.tenantId(), contactId: 5n },
        }),
      ).toBe(0);
    });
  }

  // One event only, that this create did not make.
  const notMine: Array<[string, Record<string, unknown>]> = [
    ["created before the request", { created: "2026-01-01T00:00:00Z" }],
    ["made by another account", { creator: { email: "outra@example.com" } }],
    ["with another title", { summary: "Outra" }],
    ["that ends at another time", { end: { dateTime: at("10:30") } }],
    ["that starts at another time", { start: { dateTime: at("10:30") } }],
    ["with no creation time", { created: undefined }],
    ["cancelled", { status: "cancelled" }],
    [
      "that is a guest's copy of one on another calendar",
      { organizer: { email: "drb@example.com" } },
    ],
  ];
  for (const [what, over] of notMine) {
    test(`an event ${what} is not taken for it`, async () => {
      const h = s.harness(6n);
      h.fake.refuse = (tool) => {
        if (tool !== "create_event") return null;
        const ev = h.fake.addEvent({ ...ask, id: `other-${process.pid}` });
        Object.assign(ev, {
          created: new Date().toISOString(),
          creator: { email: h.fake.account },
          ...over,
        });
        throw new Error("socket hang up");
      };
      expectUnsure(await unsure(h));
    });
  }

  test("an event that already has an owner is not taken", async () => {
    const h = s.harness(7n);
    const other = s.harness(8n, h.fake);
    h.fake.refuse = (tool) => {
      if (tool !== "create_event") return null;
      throw new Error("socket hang up");
    };
    const ev = h.fake.addEvent({ ...ask, availability: "AVAILABILITY_FREE" });
    ev.created = new Date(Date.now() + 60_000).toISOString();
    await other.own(ev);
    expectUnsure(await unsure(h));
    expect((await s.row(ev.id))?.contactId).toBe(8n);
  });

  test("two customers booking the same time and title at once: neither takes the other's event", async () => {
    const a = s.harness(9n);
    const b = s.harness(10n, a.fake);
    // Both have passed the availability check before either create leaves; one is made, neither answers.
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((r) => {
      open = r;
    });
    const inner = a.fake.fetchImpl;
    const gate = (async (u: string | URL | Request, i?: RequestInit) => {
      if (String(i?.body).includes('"create_event"')) {
        arrived += 1;
        const first = arrived === 1;
        if (arrived === 2) open();
        await both;
        if (first) await inner(u, i);
        throw new Error("socket hang up");
      }
      return inner(u, i);
    }) as unknown as typeof fetch;
    const [ra, rb] = await Promise.all([
      unsure(a, { fetchImpl: gate }),
      unsure(b, { fetchImpl: gate }),
    ]);
    expectUnsure(ra);
    expectUnsure(rb);
  });

  test("a create left unknown keeps the next customer from taking its event when it appears late", async () => {
    const a = s.harness(11n);
    a.fake.refuse = (tool) => {
      if (tool === "create_event") throw new Error("socket hang up");
      return null;
    };
    expectUnsure(await unsure(a));
    const b = s.harness(12n, a.fake);
    a.fake.refuse = (tool) => {
      if (tool !== "create_event") return null;
      // The first customer's event lands now; the second one's never does.
      const late = a.fake.addEvent({ ...ask, id: `late-${process.pid}` });
      Object.assign(late, {
        created: new Date().toISOString(),
        creator: { email: a.fake.account },
      });
      throw new Error("socket hang up");
    };
    expectUnsure(await unsure(b));
  });

  test("an answered create leaves nothing in the way of a later lost one at the same time", async () => {
    const a = s.harness(13n);
    const first = JSON.parse(said(await create(a))) as { id: string };
    await a.tool("calendar_cancel_event").invoke({ eventId: first.id });
    a.fake.refuse = losing("lost");
    const second = JSON.parse(said(await create(a))) as { id: string };
    expect(second.id).not.toBe(first.id);
  });

  test("a refused create, and one that never left, are failures as before and leave no trace", async () => {
    const h = s.harness(14n);
    h.fake.refuse = losing({ isError: "Bad start time" });
    const refused = said(await create(h));
    h.fake.refuse = losing(null);
    const unsent = (async (u: string | URL | Request, i?: RequestInit) => {
      if (String(i?.body).includes('"create_event"'))
        throw new RequestNotSentError("withdrawn");
      return h.fake.fetchImpl(u, i);
    }) as unknown as typeof fetch;
    const blocked = said(await create(h, { fetchImpl: unsent }));
    h.fake.refuse = losing("lost");
    const then = said(await create(h));
    expect(refused).toContain("Bad start time");
    expect(blocked).toContain("Failed to reach");
    expect(then).toContain('"id"');
  });
});
