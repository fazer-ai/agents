import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { recordAppointment } from "@/modules/appointments/record";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  type CalendarHarness,
  calendarHarness,
} from "./calendar-toolpack-harness";
import type { FakeEvent, FakeGoogleCalendar } from "./fake-google-calendar-mcp";

// What every suite that drives the Calendar tools on the test database needs: the two clients, a
// tenant of its own, and the seeds the platform's own writes would have left.

export const DAY = "2099-06-22";
// A made-up shared calendar: the id's ending is what says a calendar is no account's own.
export const SHARED_CALENDAR = "clinica@group.calendar.google.com";
// Two more of the kind, for a booking the team moves from one calendar to another.
export const ROOM_CALENDAR = "sala@group.calendar.google.com";
export const HOUSE_CALENDAR = "casa@group.calendar.google.com";
export const at = (hm: string, day = DAY) => `${day}T${hm}:00-03:00`;

export interface CalendarSuite {
  dbUp: boolean;
  tenantId: () => bigint;
  su: PrismaClient;
  app: PrismaClient;
  start: (slug: string) => Promise<void>;
  stop: () => Promise<void>;
  harness: (contact: bigint, fake?: FakeGoogleCalendar) => CalendarHarness;
  // A record the previous release's /reset closed, with the event still standing in the fake.
  closedBefore: (
    h: CalendarHarness,
    ev: FakeEvent,
    over?: { summary?: string | null; startISO?: string },
  ) => Promise<void>;
  row: (externalId: string) => Promise<{
    standing: boolean;
    marked: boolean;
    summary: string | null;
    contactId: bigint | null;
    calendarId: string | null;
  } | null>;
}

export async function calendarSuite(): Promise<CalendarSuite> {
  const appUrl = process.env.TEST_APP_DATABASE_URL;
  const suUrl = process.env.MIGRATION_DATABASE_URL;
  let su: PrismaClient | undefined;
  let app: PrismaClient | undefined;
  let dbUp = false;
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
  const suDb = su as PrismaClient;
  const appDb = app as PrismaClient;
  let tenantId = 0n;
  return {
    dbUp,
    su: suDb,
    app: appDb,
    tenantId: () => tenantId,
    async start(slug) {
      if (!dbUp) return;
      const t = await suDb.tenant.create({
        data: { name: slug, slug: `${slug}-${process.pid}` },
      });
      tenantId = t.id;
    },
    async stop() {
      if (dbUp) await suDb.tenant.delete({ where: { id: tenantId } });
    },
    harness(contactDbId, fake) {
      const h = calendarHarness({ tenantId, db: appDb, contactDbId, fake });
      if (!fake) h.fake.idPrefix = `ev-${tenantId}-${contactDbId}-`;
      return h;
    },
    async closedBefore(h, ev, over = {}) {
      await recordAppointment({
        tenantId,
        threadId: h.threadId,
        externalId: ev.id,
        startISO: over.startISO ?? ev.start.dateTime ?? "",
        summary: over.summary === undefined ? ev.summary : over.summary,
        calendarId: ev.calendarId,
        contactId: h.contactDbId,
        base: appDb,
      });
      const closedAt = new Date("2026-12-01T12:00:00Z");
      await suDb.appointment.updateMany({
        where: { tenantId, externalId: ev.id },
        data: { cancelledAt: closedAt, legacyResetAt: closedAt },
      });
    },
    async row(externalId) {
      const r = await suDb.appointment.findFirst({
        where: { tenantId, externalId },
      });
      return (
        r && {
          standing: r.cancelledAt === null,
          marked: r.legacyResetAt !== null,
          summary: r.summary,
          contactId: r.contactId,
          calendarId: r.calendarId,
        }
      );
    },
  };
}

// What a tool answered, a failure included: a graph tool returns a ToolMessage for one.
export function said(out: unknown): string {
  if (typeof out === "string") return out;
  const content = (out as { content?: unknown })?.content;
  return typeof content === "string" ? content : JSON.stringify(out);
}

export function listedIds(out: unknown): string[] {
  const text = said(out);
  const start = text.indexOf("[");
  if (!text.trimStart().startsWith("[")) {
    const o = JSON.parse(text.slice(text.indexOf("{"))) as {
      appointments?: Array<{ id: string }>;
    };
    return (o.appointments ?? []).map((e) => e.id);
  }
  return (JSON.parse(text.slice(start)) as Array<{ id: string }>).map(
    (e) => e.id,
  );
}
