import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { at, calendarSuite, said } from "../utils/calendar-suite";
import type { FakeRefusal } from "../utils/fake-google-calendar-mcp";

// A Workspace administrator's policy that blocks only the invite. Simulated: Google was never seen
// giving this answer for a guest alone.

const s = await calendarSuite();
beforeAll(() => s.start("gcal-invite"));
afterAll(() => s.stop());
const guestly = (tool: string, args: Record<string, unknown>) =>
  (tool === "create_event" && Array.isArray(args.attendees)) ||
  (tool === "update_event" && Array.isArray(args.removedAttendeeEmails));

describe.skipIf(!s.dbUp)(
  "an administrator's policy that blocks only the guest",
  () => {
    const ask = { summary: "Consulta", start: at("10:00"), end: at("11:00") };
    const config = { createMeetLink: false, inviteCustomer: "contact" };

    test("the appointment is booked without the guest, and the reply says so", async () => {
      const h = s.harness(1n);
      h.fake.refuse = (tool, args) => (guestly(tool, args) ? "admin" : null);
      const out = JSON.parse(
        said(await h.tool("calendar_create_event", config).invoke(ask)),
      ) as Record<string, unknown>;
      expect(out.id).toBeString();
      expect(out.invitedEmail).toBeUndefined();
      expect(String(out.inviteNotSent)).toContain("administrator");
    });

    test("when the answer to the retry without the guest is lost too, no invite is promised and the operator still hears why", async () => {
      const seen: unknown[] = [];
      for (const [i, refusal] of (["admin", "approval"] as const).entries()) {
        const h = s.harness(BigInt(20 + i));
        h.fake.refuse = (tool, args): FakeRefusal | null =>
          tool !== "create_event"
            ? null
            : guestly(tool, args)
              ? refusal
              : "lost";
        const phases: string[] = [];
        const out = JSON.parse(
          said(
            await h
              .tool("calendar_create_event", config, {
                onSideEffectError: (r) => void phases.push(r.phase),
              })
              .invoke({
                summary: "Consulta",
                start: at("10:00", `2099-08-0${3 + i}`),
                end: at("11:00", `2099-08-0${3 + i}`),
              }),
          ),
        ) as Record<string, unknown>;
        seen.push([
          typeof out.id,
          out.invitedEmail,
          typeof out.inviteNotSent,
          phases,
        ]);
      }
      expect(seen).toEqual([
        ["string", undefined, "string", ["invite_blocked_by_admin"]],
        ["string", undefined, "string", ["invite_needs_approval"]],
      ]);
    });

    test("an invite whose answer was lost is never repeated without the guest", async () => {
      const h = s.harness(2n);
      h.fake.refuse = (tool, args): FakeRefusal | null =>
        guestly(tool, args) ? "lost" : null;
      await h.tool("calendar_create_event", config).invoke(ask);
      expect(h.fake.callsTo("create_event").length).toBe(1);
    });

    test("a policy that blocks every change is still a refusal, tried once more and no further", async () => {
      const h = s.harness(3n);
      h.fake.refuse = (tool) => (tool === "create_event" ? "admin" : null);
      const out = said(
        await h.tool("calendar_create_event", config).invoke(ask),
      );
      expect(out).toContain("policy blocks it");
      expect(h.fake.callsTo("create_event").length).toBe(2);
    });

    test("a cancel marks and frees the event, leaves the guest alone, and says the guest was not told", async () => {
      const h = s.harness(4n);
      const made = JSON.parse(
        said(await h.tool("calendar_create_event", config).invoke(ask)),
      ) as { id: string };
      h.fake.refuse = (tool, args) => (guestly(tool, args) ? "admin" : null);
      const out = said(
        await h.tool("calendar_cancel_event").invoke({ eventId: made.id }),
      );
      const ev = h.fake.events.find((e) => e.id === made.id);
      expect({
        title: ev?.summary,
        free: ev?.availability,
        guests: ev?.attendees?.map((a) => a.email),
        level: h.fake.callsTo("update_event").at(-1)?.args.notificationLevel,
        standing: (await s.row(made.id))?.standing,
      }).toEqual({
        title: "[CANCELADO] Consulta",
        free: "AVAILABILITY_FREE",
        guests: ["ana@example.com"],
        level: "NONE",
        standing: false,
      });
      expect(out).toContain("was not told");
    });
  },
);
