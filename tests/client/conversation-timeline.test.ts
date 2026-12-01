import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import {
  buildTimeline,
  type ChannelFailure,
  failedDeliveries,
  failedDeliveryActionText,
  followUpBadgeText,
  type Message,
  type TrailEntry,
} from "@/client/pages/conversationTimeline";

// The badge says where a proactive turn came from, and a turn that recorded the message it sent
// badges exactly that message. A line without that record falls back to the time guess (the first
// outgoing message up to five minutes after the line).

const T0 = Date.parse("2026-09-24T12:00:00Z");

function msg(id: number, atMs: number, messageType = 1): Message {
  return {
    id,
    content: `m${id}`,
    messageType,
    createdAt: Math.floor(atMs / 1000),
    attachments: [],
  } as unknown as Message;
}

function entry(over: Partial<TrailEntry> & { id: string }): TrailEntry {
  return {
    kind: "followup",
    name: "followup",
    status: "ok",
    durationMs: null,
    step: null,
    args: null,
    output: null,
    errorMessage: null,
    turnDelivered: null,
    originRecorded: true,
    messageId: null,
    integrationName: null,
    at: new Date(T0).toISOString(),
    ...over,
  } as TrailEntry;
}

const markers = (tl: ReturnType<typeof buildTimeline>) =>
  tl.items.flatMap((i) => (i.kind === "trail" ? [i.entry.id] : []));

describe("which bubble a proactive turn badges", () => {
  test("a recorded event badges the message it sent, not the first outgoing one after it", async () => {
    const reply = msg(10, T0 + 30_000); // NOTE: an ordinary reply, inside the time guess window
    const sent = msg(11, T0 + 60_000);
    const tl = buildTimeline(
      [reply, sent],
      [
        entry({
          id: "e1",
          kind: "event",
          name: "GENERIC",
          messageId: 11,
          integrationName: "ERP da loja",
        }),
      ],
      3,
    );
    expect([...tl.followUpBadges.keys()]).toEqual(["m-11"]);
    expect(tl.followUpBadges.get("m-11")).toEqual({
      kind: "event",
      step: null,
      total: 3,
      integrationName: "ERP da loja",
    });
    expect(markers(tl)).toEqual([]);
  });

  test("an approved document's delivery badges the message that carried it", () => {
    const sent = msg(12, T0 + 20_000);
    const tl = buildTimeline(
      [sent],
      [
        entry({
          id: "a1",
          kind: "approval",
          name: "document_approval",
          messageId: 12,
        }),
      ],
      3,
    );
    expect(tl.followUpBadges.get("m-12")?.kind).toBe("approval");
    expect(markers(tl)).toEqual([]);
  });

  test("a recorded turn that sent nothing badges nothing, however close a reply is", async () => {
    const tl = buildTimeline(
      [msg(20, T0 + 10_000)],
      [entry({ id: "n1", kind: "event", name: "GENERIC", messageId: null })],
      3,
    );
    expect(tl.followUpBadges.size).toBe(0);
    // It is not lost: it stays a marker on the trail.
    expect(markers(tl)).toEqual(["n1"]);
  });

  test("a recorded message that is not in the loaded page falls back to a marker", async () => {
    const tl = buildTimeline(
      [msg(30, T0 + 10_000)],
      [entry({ id: "r1", kind: "redirect", messageId: 999 })],
      3,
    );
    expect(tl.followUpBadges.size).toBe(0);
    expect(markers(tl)).toEqual(["r1"]);
  });

  test("a line from before #846 keeps the time-window guess", async () => {
    const tl = buildTimeline(
      [msg(40, T0 - 60_000), msg(41, T0 + 20_000), msg(42, T0 + 400_000)],
      [
        entry({
          id: "old",
          kind: "followup",
          step: 2,
          originRecorded: false,
          messageId: null,
        }),
      ],
      3,
    );
    expect([...tl.followUpBadges.keys()]).toEqual(["m-41"]);
    expect(tl.followUpBadges.get("m-41")?.step).toBe(2);
  });

  // NOTE: A conversation can hold both kinds of line, and an older one's time guess must not take the
  // bubble a newer recorded line names.
  test("an old line's guess cannot take the bubble a recorded line names", async () => {
    const tl = buildTimeline(
      [msg(80, T0 + 60_000), msg(81, T0 + 120_000)],
      [
        entry({ id: "old", kind: "followup", originRecorded: false }),
        entry({
          id: "rec",
          kind: "event",
          messageId: 80,
          integrationName: "ERP",
          at: new Date(T0 + 55_000).toISOString(),
        }),
      ],
      3,
    );
    expect(tl.followUpBadges.get("m-80")?.kind).toBe("event");
    // The old line guesses the next free bubble in its window instead.
    expect(tl.followUpBadges.get("m-81")?.kind).toBe("followup");
    expect(markers(tl)).toEqual([]);
  });

  test("only the inactivity sequence anchors the 'complete' line", async () => {
    const tl = buildTimeline(
      [msg(60, T0 + 1_000), msg(61, T0 + 2_000)],
      [
        entry({ id: "f", kind: "followup", step: 3, messageId: 60 }),
        entry({
          id: "e",
          kind: "event",
          messageId: 61,
          at: new Date(T0 + 1_500).toISOString(),
        }),
      ],
      3,
    );
    expect(tl.followUpBadges.size).toBe(2);
    expect(tl.lastFollowUpKey).toBe("m-60");
  });

  test("a reminder stays a trail marker, as it always was", async () => {
    const tl = buildTimeline(
      [msg(70, T0 + 1_000)],
      [entry({ id: "rem", kind: "reminder", messageId: 70 })],
      3,
    );
    expect(tl.followUpBadges.size).toBe(0);
    expect(markers(tl)).toEqual(["rem"]);
  });
});

describe("what the badge says", () => {
  // The defaults, interpolated: the words a reader sees before any catalog is loaded.
  const t = ((_key: string, def: string, vars?: Record<string, unknown>) =>
    def.replace(/\{\{(\w+)\}\}/g, (_m, k: string) =>
      String(vars?.[k] ?? ""),
    )) as unknown as TFunction;
  const b = (over: Partial<Parameters<typeof followUpBadgeText>[0]>) =>
    followUpBadgeText(
      {
        kind: "followup",
        step: null,
        total: 3,
        integrationName: null,
        ...over,
      },
      t,
    );

  test("an event names its integration, or says it was external", () => {
    expect(b({ kind: "event", integrationName: "ERP da loja" })).toBe(
      "Event: ERP da loja",
    );
    expect(b({ kind: "event" })).toBe("External event");
  });

  test("an approved document's delivery says so, not that an external system spoke", () => {
    expect(b({ kind: "approval" })).toBe("Approved document");
  });

  test("a redirect follow-up has its own label", () => {
    expect(b({ kind: "redirect", step: 1 })).toBe("Redirect follow-up");
  });

  test("a snoozed reminder is numbered on its own, never out of the bot ladder's total", () => {
    expect(b({ kind: "snoozed", step: 2, total: 1 })).toBe(
      "Snoozed reminder 2",
    );
    expect(b({ kind: "snoozed" })).toBe("Snoozed reminder");
  });

  test("a snoozed reminder badges the message it sent", () => {
    const sent = msg(21, T0 + 30_000);
    const tl = buildTimeline(
      [sent],
      [entry({ id: "s1", kind: "snoozed", step: 2, messageId: 21 })],
      1,
    );
    expect([...tl.followUpBadges.values()]).toEqual([
      { kind: "snoozed", step: 2, total: 1, integrationName: null },
    ]);
    expect(markers(tl)).toEqual([]);
  });

  test("an inactivity follow-up keeps N/M", () => {
    expect(b({ step: 2 })).toBe("Follow-up 2/3");
    expect(b({})).toBe("Follow-up");
  });
});

// A bubble the channel refused says so, with the channel's reason and what the agents did; a resend
// on the thread turns "scheduled" into "resent". A delivered bubble is not in the map at all.
describe("a refused bubble", () => {
  const t = ((_key: string, def: string) => def) as unknown as TFunction;
  const sent = (
    id: number,
    over: Partial<Pick<Message, "status" | "externalError" | "resendOf">> = {},
  ) =>
    ({
      ...msg(id, T0),
      status: "sent",
      externalError: null,
      resendOf: null,
      ...over,
    }) as Message;
  const failure = (
    messageId: number,
    action: ChannelFailure["action"],
    cls: ChannelFailure["class"] = "unknown",
    resend: ChannelFailure["resend"] = null,
  ): ChannelFailure => ({
    messageId,
    code: "131000",
    class: cls,
    action,
    resend,
    at: new Date(T0).toISOString(),
  });
  const refused = (id: number) =>
    sent(id, {
      status: "failed",
      externalError: "(#131000) Something went wrong",
    });

  test("only a failed message is marked, with the channel's reason", () => {
    const map = failedDeliveries([sent(1), refused(2)], []);
    expect([...map.keys()]).toEqual([2]);
    expect(map.get(2)).toEqual({
      reason: "(#131000) Something went wrong",
      failure: null,
      resent: false,
    });
  });

  test("a resend is scheduled until it is on the thread, then it reads as resent", () => {
    const line = [failure(2, "resend", "unknown", "pending")];
    const before = failedDeliveries([refused(2)], line).get(2);
    const after = failedDeliveries(
      [refused(2), sent(3, { resendOf: 2 })],
      line,
    ).get(2);
    expect(before && failedDeliveryActionText(before, t)).toBe(
      "Resend scheduled",
    );
    expect(after && failedDeliveryActionText(after, t)).toBe("Resent");
  });

  test("a resend refused in turn is marked too, and says it is not resent again", () => {
    const map = failedDeliveries(
      [refused(2), { ...refused(3), resendOf: 2 }],
      [failure(2, "resend"), failure(3, "not_resent")],
    );
    const original = map.get(2);
    const resend = map.get(3);
    expect(original && failedDeliveryActionText(original, t)).toBe("Resent");
    expect(resend && failedDeliveryActionText(resend, t)).toBe(
      "Not resent: it was already a resend",
    );
  });

  test("each action has its own words, and a person's message has none", () => {
    const text = (f: ChannelFailure | null) =>
      failedDeliveryActionText({ reason: null, failure: f, resent: false }, t);
    expect(text(null)).toBeNull();
    expect(text(failure(2, "text_fallback", "media", "pending"))).toBe(
      "Resend as text scheduled",
    );
    expect(text(failure(2, "no_text"))).toBe(
      "Not resent: there is no text to send in its place",
    );
    // The class decides the retry, not the cause: the channel's own reason names that.
    for (const cls of ["delivery", "account"] as const) {
      expect(text(failure(2, "none", cls))).toBe(
        "Not resent: the channel reported an error that a resend would not fix",
      );
    }
  });

  test("a resend reads as scheduled only while its job waits, and as once scheduled after", () => {
    const text = (f: ChannelFailure) =>
      failedDeliveryActionText({ reason: null, failure: f, resent: false }, t);
    // A job that ran may have sent or stood down, and the thread may not carry the replacement yet.
    expect(text(failure(2, "resend", "unknown", "ended"))).toBe(
      "A resend was scheduled",
    );
    expect(text(failure(2, "resend"))).toBe("A resend was scheduled");
    expect(text(failure(2, "text_fallback", "media", "ended"))).toBe(
      "A resend as text was scheduled",
    );
    expect(text(failure(2, "text_fallback", "media"))).toBe(
      "A resend as text was scheduled",
    );
  });

  test("the live page decides first: a status-less refusal with a reason is marked, a delivery is not", () => {
    const statusless = {
      ...sent(4),
      status: null,
      externalError: "(#131047) Re-engagement message",
    } as Message;
    const delivered = sent(5, { status: "delivered" });
    const read = sent(6, { status: "read" });
    const map = failedDeliveries(
      [statusless, delivered, read],
      [failure(5, "resend"), failure(6, "none")],
    );
    expect([...map.keys()]).toEqual([4]);
  });

  test("a replacement on the thread reads as resent even when its line is gone", () => {
    const map = failedDeliveries([refused(2), sent(3, { resendOf: 2 })], []);
    const original = map.get(2);
    expect(original && failedDeliveryActionText(original, t)).toBe("Resent");
  });

  test("a status-less message with no reason is not marked by an old line", () => {
    const bare = { ...sent(7), status: null } as Message;
    expect(failedDeliveries([bare], [failure(7, "none")]).size).toBe(0);
  });

  test("a replacement on the thread wins over a newer line that says nothing more was sent", () => {
    const original = failedDeliveries(
      [refused(2), sent(3, { resendOf: 2 })],
      [failure(2, "no_text")],
    ).get(2);
    expect(original && failedDeliveryActionText(original, t)).toBe("Resent");
    const asText = failedDeliveries(
      [refused(2), sent(3, { resendOf: 2 })],
      [failure(2, "text_fallback", "media", "ended")],
    ).get(2);
    expect(asText && failedDeliveryActionText(asText, t)).toBe(
      "Resent as text",
    );
  });

  test("a line marks a message whose loaded status is older than the refusal", () => {
    const map = failedDeliveries([sent(1), sent(2)], [failure(2, "none")]);
    expect([...map.keys()]).toEqual([2]);
    expect(map.get(2)?.reason).toBeNull();
  });
});
