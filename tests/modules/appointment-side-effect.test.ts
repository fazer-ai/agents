import { describe, expect, test } from "bun:test";
import {
  type AppointmentBookedNotice,
  appointmentSideEffects,
} from "@/modules/appointments/side-effect";

// The boundary where a booking's side effect stops being an exception and becomes a line an operator
// reads. Every case here is a failure that the TOOL still reported as success to the model, so the
// only thing left to get right is the report, and a report that names the wrong tool sends the
// operator to an integration they may not even have configured.
//
// The writes are injected: the question is what the REPORT says, and a test that needed a broken
// database to ask it would not be asking it.

type Report = {
  tool: string;
  phase: string;
  detail?: Record<string, unknown>;
  message: string;
};

const NOTICE: AppointmentBookedNotice = {
  eventId: "ap_1",
  startISO: "2099-09-02T14:00:00-03:00",
  credentialRef: null,
  reminders: null,
  summary: null,
  calendarLabel: null,
};

function harness(
  over: {
    book?: () => Promise<{ record: string; remindersArmed: number }>;
    cancel?: () => Promise<void>;
    armReminders?: boolean;
    stored?: () => Promise<Date | null>;
    record?: () => Promise<string>;
  } = {},
) {
  const reports: Report[] = [];
  const bookCalls: Array<Record<string, unknown>> = [];
  const cancelCalls: Array<unknown[]> = [];
  let rewrites = 0;
  const fx = appointmentSideEffects({
    tenantId: 7n,
    threadId: "7:1:42",
    report: (e) =>
      reports.push({
        tool: e.tool,
        phase: e.phase,
        detail: e.detail,
        message: e.err instanceof Error ? e.err.message : String(e.err),
      }),
    book: (async (args: Record<string, unknown>) => {
      bookCalls.push(args);
      return over.book
        ? await over.book()
        : { record: "recorded", remindersArmed: 0 };
    }) as never,
    cancel: (async (...args: unknown[]) => {
      cancelCalls.push(args);
      if (over.cancel) await over.cancel();
    }) as never,
    stored: (async () => (over.stored ? await over.stored() : null)) as never,
    record: (async () => {
      rewrites += 1;
      return over.record ? await over.record() : "recorded";
    }) as never,
    ...(over.armReminders === undefined
      ? {}
      : { armReminders: over.armReminders }),
  });
  return { fx, reports, bookCalls, cancelCalls, rewrites: () => rewrites };
}

describe("appointment side effects: what the report names", () => {
  test("a write that throws is reported against the tool that booked", async () => {
    const h = harness({
      book: async () => {
        throw new Error("scheduler unavailable");
      },
    });
    await h.fx.booked({ ...NOTICE, tool: "feegow_create_appointment" });
    expect(h.reports).toEqual([
      {
        tool: "feegow_create_appointment",
        phase: "appointment_booked",
        detail: { eventId: "ap_1" },
        message: "scheduler unavailable",
      },
    ]);
  });

  // The Calendar toolpack cannot name which of its tools called, so the FAMILY name is the default,
  // and it must stay the default, or the two integrations swap places in the Logs page.
  test("a caller that names no tool is still the Calendar toolpack", async () => {
    const h = harness({
      book: async () => {
        throw new Error("boom");
      },
    });
    await h.fx.booked(NOTICE);
    expect(h.reports[0]?.tool).toBe("google_calendar");
  });

  // A start the platform cannot judge yields NO record, so the pause, the console indicator and the
  // prompt block all behave as if there were no appointment. The operator's fix is the start path,
  // which is in the tool definition this names.
  test("an unreadable start is its own phase, named after the same tool", async () => {
    const h = harness({
      book: async () => ({ record: "unreadable-start", remindersArmed: 0 }),
    });
    await h.fx.booked({ ...NOTICE, tool: "feegow_create_appointment" });
    expect(h.reports[0]?.phase).toBe("appointment_record");
    expect(h.reports[0]?.tool).toBe("feegow_create_appointment");
    expect(h.reports[0]?.message).toContain("2099-09-02");
  });

  test("a cancel that throws is reported against the tool that cancelled", async () => {
    const h = harness({
      cancel: async () => {
        throw new Error("connection reset");
      },
    });
    await h.fx.cancel("ap_1", {
      provider: "feegow",
      tool: "feegow_cancel_appointment",
    });
    expect(h.reports).toEqual([
      {
        tool: "feegow_cancel_appointment",
        phase: "appointment_cancel",
        detail: { eventId: "ap_1" },
        message: "connection reset",
      },
    ]);
  });

  test("a close whose event no calendar held says so, and any other is a cancel", async () => {
    const h = harness();
    await h.fx.cancel("ev_1", { unconfirmed: true });
    await h.fx.cancel("ev_2");
    expect(h.cancelCalls.map((c) => c[4] ?? false)).toEqual([true, false]);
  });

  test("a cancel with no tool named is the Calendar toolpack", async () => {
    const h = harness({
      cancel: async () => {
        throw new Error("boom");
      },
    });
    await h.fx.cancel("ev_1");
    expect(h.reports[0]?.tool).toBe("google_calendar");
  });

  // The provider is half the appointment's identity, so it has to survive the wiring: a booking that
  // arrives here as "feegow" and is written as Google collides with Google's id space, and a cancel
  // that loses it reaches no record at all.
  test("the provider travels through, and defaults to Google on both sides", async () => {
    const h = harness();
    await h.fx.booked({ ...NOTICE, provider: "feegow" });
    await h.fx.booked({ ...NOTICE, eventId: "ev_2" });
    expect(h.bookCalls.map((c) => c.provider)).toEqual(["feegow", undefined]);

    await h.fx.cancel("ap_1", { provider: "feegow" });
    await h.fx.cancel("ev_2");
    expect(h.cancelCalls.map((c) => c[3])).toEqual([
      "feegow",
      "google_calendar",
    ]);
  });

  // Nothing here may throw into the turn: the tool already answered the model, and the booking is
  // real in a system this platform does not own.
  test("no failure reaches the caller, with or without a reporter", async () => {
    const thrower = { book: async () => Promise.reject(new Error("x")) };
    await expect(harness(thrower).fx.booked(NOTICE)).resolves.toBe(true);
    const silent = appointmentSideEffects({
      tenantId: 7n,
      threadId: "7:1:42",
      book: (async () => {
        throw new Error("x");
      }) as never,
      cancel: (async () => {
        throw new Error("x");
      }) as never,
      stored: (async () => {
        throw new Error("x");
      }) as never,
    });
    await expect(silent.booked(NOTICE)).resolves.toBe(false);
    await expect(silent.cancel("ap_1")).resolves.toBeUndefined();
  });
});

// A MUTED TURN MUST NOT ARM AN ALARM THAT RINGS LATER. The observer's transport refuses anything the
// customer would perceive, but a reminder is a job that runs on its own tick, resolves the inbox's
// RESPONDER and builds a client of its own, so the mute never reaches it.
describe("appointment side effects: who may arm a reminder", () => {
  const REMINDERS = { offsetsHours: [24, 2], askConfirmationOnLast: true };

  test("an observation records the booking, arming nothing and cancelling nothing", async () => {
    const h = harness({ armReminders: false });
    await h.fx.booked({ ...NOTICE, reminders: REMINDERS });
    // The record is still made: it is not the reminder, and an observer that books deserves to be
    // remembered as much as one that labels.
    expect(h.bookCalls).toHaveLength(1);
    expect(h.bookCalls[0]?.eventId).toBe("ap_1");
    // NOTE: NOT `reminders: null`: that is the "policy switched off" re-statement, and it RETIRES
    // what is already armed, so an observation restating the responder's appointment would cancel
    // the responder's reminders. The write is told to leave reminders alone entirely.
    expect(h.bookCalls[0]?.reminders).toEqual(REMINDERS);
    expect(h.bookCalls[0]?.recordOnly).toBe(true);
    expect(h.reports).toEqual([]);
  });

  test("an ordinary turn arms them, which is every caller that does not say otherwise", async () => {
    for (const over of [{}, { armReminders: true }]) {
      const h = harness(over);
      await h.fx.booked({ ...NOTICE, reminders: REMINDERS });
      expect(h.bookCalls[0]?.reminders).toEqual(REMINDERS);
      expect(h.bookCalls[0]?.recordOnly).toBeUndefined();
    }
  });
});

describe("appointment side effects of a sensitive tool", () => {
  test("an unreadable start and a failed cancel are reported without the id, the start or the error text", async () => {
    const h = harness({
      book: async () => ({ record: "unreadable-start", remindersArmed: 0 }),
      cancel: async () => {
        throw new Error("no such event ap_1");
      },
    });
    await h.fx.booked({ ...NOTICE, tool: "agenda", sensitive: true });
    await h.fx.cancel("ap_1", { tool: "agenda", sensitive: true });
    expect(h.reports.map((r) => r.phase)).toEqual([
      "appointment_record",
      "appointment_cancel",
    ]);
    for (const r of h.reports) {
      expect(r.detail).toEqual({ eventId: "string(4)" });
      expect(r.message).toBe("failed (sensitive tool, detail not recorded)");
    }
    expect(JSON.stringify(h.reports)).not.toContain("ap_1");
    expect(JSON.stringify(h.reports)).not.toContain("2099-09-02");
  });

  test("without the flag the same reports keep their values", async () => {
    const h = harness({
      book: async () => ({ record: "unreadable-start", remindersArmed: 0 }),
    });
    await h.fx.booked({ ...NOTICE, tool: "agenda" });
    expect(h.reports[0]?.detail).toEqual({ eventId: "ap_1" });
    expect(h.reports[0]?.message).toContain("2099-09-02");
  });
});

describe("appointment side effects: whether the record stands", () => {
  const throws = async () => {
    throw new Error("connection reset");
  };

  test("a booking that recorded says so", async () => {
    expect(await harness().fx.booked(NOTICE)).toBe(true);
  });

  test("an unreadable start leaves no record, and says so", async () => {
    const h = harness({
      book: async () => ({ record: "unreadable-start", remindersArmed: 0 }),
    });
    expect(await h.fx.booked(NOTICE)).toBe(false);
  });

  test("arming failed after the record landed: the record stands and is not written again", async () => {
    const h = harness({
      book: throws,
      stored: async () => new Date("2099-09-02T17:00:00Z"),
    });
    expect(await h.fx.booked(NOTICE)).toBe(true);
    expect(h.rewrites()).toBe(0);
  });

  test("a move whose record still holds the old start is written once more, and says when it cannot be", async () => {
    const old = async () => new Date("2099-09-01T17:00:00Z");
    const retried = harness({ book: throws, stored: old });
    const stuck = harness({ book: throws, stored: old, record: throws });
    expect({
      retried: await retried.fx.booked(NOTICE),
      rewrites: retried.rewrites(),
      stuck: await stuck.fx.booked(NOTICE),
    }).toEqual({ retried: true, rewrites: 1, stuck: false });
  });

  // An observation (no reminders armed here) moved the booking and the old start's reminders could
  // not be retired: the record keeps the old start, so the next observation sees the move again.
  test("a record-only move whose cleanup failed keeps the old start for the retry", async () => {
    const h = harness({
      book: throws,
      armReminders: false,
      stored: async () => new Date("2099-09-01T17:00:00Z"),
    });
    expect({
      stands: await h.fx.booked(NOTICE),
      rewrites: h.rewrites(),
    }).toEqual({ stands: false, rewrites: 0 });
  });

  test("the record failed: it is written once more on its own", async () => {
    const h = harness({ book: throws });
    expect(await h.fx.booked(NOTICE)).toBe(true);
    expect(h.rewrites()).toBe(1);
    expect(h.reports.map((r) => r.phase)).toEqual(["appointment_booked"]);
  });

  test("the record cannot be written at all: the booking is reported as not recorded", async () => {
    const h = harness({ book: throws, record: throws });
    expect(await h.fx.booked(NOTICE)).toBe(false);
  });
});
