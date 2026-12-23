import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { asSuperAdminOn, runScopedOn, type TenantContext } from "@/lib/tenancy";
import { GOOGLE_CALENDAR_PROVIDER } from "@/modules/appointments/provider";

// The Calendar creates on their way to Google. Google's answer can be lost after it made the event,
// and the event names no customer, so the only way to tell whose it is, is to know that no other
// create of the platform could have made it. The row is written before the request and removed once
// the answer is known and recorded, so one that is there is a create still open or never settled.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// How long a create nobody knows the outcome of keeps others from taking an event at its time. Google
// may finish a request after the client stopped waiting, and nothing says how long after: an hour is
// far past any request, and the only cost of a long one is an answer left to the team.
const UNSETTLED_FOR_MS = 60 * 60_000;

export interface CreateAttempt {
  id: bigint;
  tenantId: bigint;
  calendarKey: string | null;
  startAt: Date;
}

// `calendarKey` names the calendar the same way for every caller. Null when this one cannot: then it
// may be any calendar, for this create and for the others that look at it.
export async function openCreateAttempt(
  args: { tenantId: bigint; calendarKey: string | null; startAt: Date },
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<CreateAttempt> {
  const { id } = await runScopedOn(base, sysCtx(args.tenantId), async (db) => {
    await db.calendarCreateAttempt.deleteMany({
      where: {
        tenantId: args.tenantId,
        createdAt: { lt: new Date(now.getTime() - UNSETTLED_FOR_MS) },
      },
    });
    return db.calendarCreateAttempt.create({
      data: { ...args, createdAt: now },
      select: { id: true },
    });
  });
  return { ...args, id };
}

// Never throws: the booking is made and recorded by then, and a row left behind only makes a lost
// create at the same time go to the team for an hour.
export async function closeCreateAttempt(
  attempt: CreateAttempt,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, sysCtx(attempt.tenantId), (db) =>
    db.calendarCreateAttempt.deleteMany({
      where: { id: attempt.id, tenantId: attempt.tenantId },
    }),
  ).catch((err) =>
    logger.warn({ err }, "removing a calendar create attempt failed"),
  );
}

// Of the events found where a lost create should be, the ones no record names; null when another
// create of the platform is open or unsettled at that calendar and time, since one of them may be
// its event. Every tenant is asked: two may book on one Google calendar.
//
// The attempts are read BEFORE the records, and after the caller read the calendar: another create
// writes its attempt before its request and removes it after its record, so one that made any of
// these events is seen either as an attempt or as the event's owner.
export async function unclaimedEvents(
  attempt: CreateAttempt,
  eventIds: string[],
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<string[] | null> {
  return asSuperAdminOn(base, async (db) => {
    const others = await db.calendarCreateAttempt.count({
      where: {
        id: { not: attempt.id },
        startAt: attempt.startAt,
        createdAt: { gte: new Date(now.getTime() - UNSETTLED_FOR_MS) },
        ...(attempt.calendarKey === null
          ? {}
          : {
              OR: [{ calendarKey: attempt.calendarKey }, { calendarKey: null }],
            }),
      },
    });
    if (others > 0) return null;
    const owned = await db.appointment.findMany({
      where: {
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId: { in: eventIds },
      },
      select: { externalId: true },
    });
    const taken = new Set(owned.map((o) => o.externalId));
    return eventIds.filter((id) => !taken.has(id));
  });
}
