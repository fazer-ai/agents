import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { parseStartMs } from "@/modules/appointments/context";
import { GOOGLE_CALENDAR_PROVIDER } from "@/modules/appointments/provider";
import type { GoogleCalendarPath } from "@/modules/integrations/google-calendar-paths";

// The record that a commitment exists in a conversation, and the ONLY thing the four readers of
// "is this conversation holding an appointment?" consult.
//
// A reminder job is not this record: a job exists only when something has to be SENT, so it is
// absent when reminders are off or the booking is sooner than every offset. Writing the record is
// unconditional; arming reminders is the conditional half, in reminders.ts.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export interface RecordAppointmentArgs {
  tenantId: bigint;
  // The per-conversation thread (`tenant:instance:convId`).
  threadId: string;
  // The system that owns the booking. Defaults to Google Calendar.
  provider?: string;
  // The booking's identity WITHIN that provider (a Google Calendar event id, a row id in the
  // operator's own system).
  externalId: string;
  // The start as the owning system stated it, offset included. Stored verbatim AND parsed.
  startISO: string;
  summary?: string | null;
  calendarId?: string | null;
  calendarLabel?: string | null;
  // The customer who booked it, from the turn's trusted context. Null leaves an existing owner as it
  // is: a re-statement from a path without a contact in scope must not orphan the appointment.
  contactId?: bigint | null;
  // The credential whose account holds the booking, and that account. Null leaves an existing one
  // as it is.
  credentialRef?: string | null;
  googleAccount?: string | null;
  googleSubject?: string | null;
  // The Google Calendar integration writing it. Absent leaves what the record says.
  googlePath?: GoogleCalendarPath;
  base?: PrismaClient;
}

// "unreadable-start" rather than a throw: the caller is a tool that already booked a real
// appointment, and the booking must not be undone because we could not judge its start. The caller
// reports it (prepare.ts binds a flowlog warn), and the appointment simply has no record: nothing
// can decide liveness from a start it cannot parse anyway.
export type RecordAppointmentResult = "recorded" | "unreadable-start";

// Upsert by (tenant, provider, externalId): a reschedule of the same booking MOVES the record rather
// than leaving a second one behind, and it CLEARS the tombstone, because the same appointment being
// re-booked is the appointment standing again. The provider is part of the key: two operator
// systems that both count from 1 must not overwrite each other's bookings.
export async function recordAppointment(
  args: RecordAppointmentArgs,
): Promise<RecordAppointmentResult> {
  const startMs = parseStartMs(args.startISO);
  if (!Number.isFinite(startMs)) return "unreadable-start";
  const base = args.base ?? basePrisma;
  const provider = args.provider ?? GOOGLE_CALENDAR_PROVIDER;
  const startAt = new Date(startMs);
  const data = {
    threadId: args.threadId,
    startAt,
    startIso: args.startISO,
    summary: args.summary ?? null,
    calendarId: args.calendarId ?? null,
    calendarLabel: args.calendarLabel ?? null,
    cancelledAt: null,
    legacyResetAt: null,
    endedAt: null,
    ...(args.credentialRef ? { credentialRef: args.credentialRef } : {}),
    ...(args.googleAccount ? { googleAccount: args.googleAccount } : {}),
    ...(args.googleSubject ? { googleSubject: args.googleSubject } : {}),
    ...(args.googlePath ? { googlePath: args.googlePath } : {}),
  };
  await runScopedOn(base, sysCtx(args.tenantId), async (db) => {
    const where = {
      tenantId_provider_externalId: {
        tenantId: args.tenantId,
        provider,
        externalId: args.externalId,
      },
    };
    const before = args.googleSubject
      ? await db.appointment.findUnique({
          where,
          select: {
            calendarId: true,
            googleAccount: true,
            googleSubject: true,
          },
        })
      : null;
    // NOTE: On the same calendar, the same account keeps the email it booked under: it is what tells
    // that the calendar was its primary one, once the account is renamed (renamedPrimary).
    if (
      before?.googleAccount &&
      before.googleSubject === args.googleSubject &&
      before.calendarId === data.calendarId
    )
      data.googleAccount = before.googleAccount;
    await db.appointment.upsert({
      where,
      create: {
        tenantId: args.tenantId,
        provider,
        externalId: args.externalId,
        contactId: args.contactId ?? null,
        ...data,
      },
      update:
        args.contactId != null ? { ...data, contactId: args.contactId } : data,
    });
  });
  return "recorded";
}

// THE START THIS APPOINTMENT IS CURRENTLY RECORDED AT, or null when nothing is recorded. Read by
// the record-only path: preserving the reminders already armed is right for a re-statement of the
// SAME booking and wrong for one that moved, because a reminder carries the time it was armed for
// and would announce the obsolete one.
export async function storedAppointmentStart(
  tenantId: bigint,
  externalId: string,
  base: PrismaClient = basePrisma,
  provider: string = GOOGLE_CALENDAR_PROVIDER,
): Promise<Date | null> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.findUnique({
      where: {
        tenantId_provider_externalId: { tenantId, provider, externalId },
      },
      select: { startAt: true, cancelledAt: true },
    }),
  );
  // NOTE: A cancelled record has no reminders left to protect, so it reads as nothing recorded.
  return row && !row.cancelledAt ? row.startAt : null;
}

// The appointment stopped standing. Never a delete: a cancelled appointment has to stay
// distinguishable from one that never existed, and the reminder handler still has rows pointing at
// it. Silent when there is no record: the caller cancels reminders whether or not one was written.
export async function cancelAppointmentRecord(
  tenantId: bigint,
  externalId: string,
  base: PrismaClient = basePrisma,
  provider: string = GOOGLE_CALENDAR_PROVIDER,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: {
        tenantId,
        provider,
        externalId,
        // One a /reset closed still stands in the calendar until this: from here on it is a cancel.
        OR: [{ cancelledAt: null }, { legacyResetAt: { not: null } }],
      },
      data: { cancelledAt: new Date(), legacyResetAt: null },
    }),
  );
}

// The appointments THIS conversation holds stop standing; returns how many records it reached. /reset
// is the caller, and the scope is the thread: a command that knows only the thread must not reach an
// appointment a later conversation now owns. What it does to a Google Calendar record follows the
// integration the agent uses. On the MCP one the record stays: it is what makes the customer the owner
// of a booking that still stands, and the tools reach the booking only through it. On the legacy one it
// closes, as it always did, since those tools find the event by its own stamp; `legacy_reset_at` lets
// the other integration tell it from a cancel. With no integration in use, the record's own path says.
export async function cancelThreadAppointmentRecords(
  tenantId: bigint,
  threadId: string,
  inUse: GoogleCalendarPath | null,
  base: PrismaClient = basePrisma,
): Promise<number> {
  const now = new Date();
  const live = { tenantId, threadId, cancelledAt: null };
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const { count } = await db.appointment.updateMany({
      where: { ...live, provider: { not: GOOGLE_CALENDAR_PROVIDER } },
      data: { cancelledAt: now },
    });
    if (inUse === "mcp") return count;
    const google = await db.appointment.updateMany({
      where: {
        ...live,
        provider: GOOGLE_CALENDAR_PROVIDER,
        ...(inUse === null
          ? { OR: [{ googlePath: null }, { googlePath: "rest" }] }
          : {}),
      },
      data: { cancelledAt: now, legacyResetAt: now },
    });
    return count + google.count;
  });
}

export async function markGooglePath(
  tenantId: bigint,
  externalId: string,
  path: GoogleCalendarPath,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: { tenantId, provider: GOOGLE_CALENDAR_PROVIDER, externalId },
      data: { googlePath: path },
    }),
  );
}

// Says the MCP integration is about to write on the event of this record. It is an intention: a write
// whose answer is lost leaves the mark, and the legacy one then asks Google what became of the event
// instead of trusting the record. The answer takes it back, for a write that surely did not happen.
export async function intendMcpWrite(
  tenantId: bigint,
  externalId: string,
  base: PrismaClient = basePrisma,
): Promise<() => Promise<void>> {
  const where = { tenantId, provider: GOOGLE_CALENDAR_PROVIDER, externalId };
  const before = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const row = await db.appointment.findFirst({
      where,
      select: { googlePath: true },
    });
    if (row && row.googlePath !== "mcp")
      await db.appointment.updateMany({ where, data: { googlePath: "mcp" } });
    return row;
  });
  return async () => {
    if (!before || before.googlePath === "mcp") return;
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.appointment.updateMany({
        where: { ...where, googlePath: "mcp" },
        data: { googlePath: before.googlePath },
      }),
    );
  };
}

export async function googlePathOf(
  tenantId: bigint,
  externalId: string,
  base: PrismaClient = basePrisma,
): Promise<GoogleCalendarPath> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.findFirst({
      where: { tenantId, provider: GOOGLE_CALENDAR_PROVIDER, externalId },
      select: { googlePath: true },
    }),
  );
  return row?.googlePath === "mcp" ? "mcp" : "rest";
}

// How long after its recorded start a closed record is still read in Google. The team may have moved the
// event to a later time, which the record does not know. One a /reset closed has no such limit: it is read
// until its event is found past or gone.
export const CLOSED_READ_DAYS = 30;
export const closedSince = (now: Date = new Date()): Date =>
  new Date(now.getTime() - CLOSED_READ_DAYS * 86_400_000);

// A record the MCP integration last wrote, which the legacy one has to bring its event up to date with.
export interface McpWrittenAppointment extends OwnedAppointment {
  // Closed, and not by a /reset.
  cancelled: boolean;
  // Closed by a /reset of the legacy integration, which leaves the booking standing.
  reset: boolean;
  startAt: Date;
  // Whether this caller's account is the one that booked it (reachedBy).
  reachable: boolean;
}

// This contact's records the MCP integration last wrote: the one `externalId` names, or the ones still
// worth bringing over. A cancelled one matters while its event could still come back to the customer as an
// appointment (CLOSED_READ_DAYS). The ones not read for longest come first.
export async function mcpWrittenAppointments(
  tenantId: bigint,
  contactId: bigint,
  caller: CalendarCaller,
  opts: { externalId?: string; limit: number },
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<McpWrittenAppointment[]> {
  const where = {
    tenantId,
    provider: GOOGLE_CALENDAR_PROVIDER,
    contactId,
    googlePath: "mcp",
    ...(opts.externalId
      ? { externalId: opts.externalId }
      : {
          OR: [
            { cancelledAt: null },
            { legacyResetAt: { not: null } },
            { startAt: { gt: closedSince(now) } },
          ],
        }),
  };
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const rows = await db.appointment.findMany({
      where,
      select: {
        ...OWNED_SELECT,
        id: true,
        startAt: true,
        cancelledAt: true,
        legacyResetAt: true,
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: opts.limit,
    });
    if (rows.length === 0) return [];
    const reached = new Set(
      (
        await db.appointment.findMany({
          where: {
            id: { in: rows.map((r) => r.id) },
            AND: [reachedBy(caller)],
          },
          select: { id: true },
        })
      ).map((r) => r.id),
    );
    return rows.map(({ id, cancelledAt, legacyResetAt, ...r }) => ({
      ...r,
      cancelled: cancelledAt !== null && legacyResetAt === null,
      reset: cancelledAt !== null && legacyResetAt !== null,
      reachable: reached.has(id),
    }));
  });
}

export interface OwnedAppointment {
  externalId: string;
  calendarId: string | null;
  startIso: string;
  summary: string | null;
  confirmedAt: Date | null;
  credentialRef: string | null;
  googleAccount: string | null;
  googleSubject: string | null;
}

// Who the Calendar tools are calling as: the integration's credential and the Google account it is
// connected to now, by email and by its stable id (`sub`). A null account is one the platform cannot
// tell (no email on the credential). A null subject is a credential connected before it was kept.
export interface CalendarCaller {
  credentialRef: string | null;
  googleAccount: string | null;
  googleSubject?: string | null;
  // The OAuth client the bearer was issued to. Ownership never looks at it.
  oauthClientId?: string | null;
}

// A standing record as a list needs it, with what says whether its event still has to be looked for.
export interface StandingAppointment extends OwnedAppointment {
  startAt: Date;
  endedAt: Date | null;
  updatedAt: Date;
}

const OWNED_SELECT = {
  externalId: true,
  calendarId: true,
  startIso: true,
  summary: true,
  confirmedAt: true,
  credentialRef: true,
  googleAccount: true,
  googleSubject: true,
} as const;

// The records a caller reaches. A record that names its Google account is reached only by that
// account: by its stable id when the record and the caller both have one (an email renamed by a
// Workspace admin still matches), by its email otherwise. A caller with an id never reaches, by
// email alone, a record that names another id. One that names no account is reached by the
// credential that booked it, or by any credential when it names none either (written before records
// named one). A shared calendar is the exception: its id is the same calendar under every account, so
// a record on one is reached by any, and whether that account may see the event is Google's answer.
const SHARED_CALENDAR = "@group.calendar.google.com";

export function onSharedCalendar(calendarId: string | null): boolean {
  return calendarId?.endsWith(SHARED_CALENDAR) ?? false;
}

function reachedBy(caller: CalendarCaller) {
  // An id with no email still names an account, so the credential alone does not reach it.
  const unnamed = { googleAccount: null, googleSubject: null };
  const byCredential = caller.credentialRef
    ? {
        ...unnamed,
        OR: [{ credentialRef: caller.credentialRef }, { credentialRef: null }],
      }
    : unnamed;
  const subject = caller.googleSubject ?? null;
  const ways = [
    ...(subject ? [{ googleSubject: subject }] : []),
    ...(caller.googleAccount
      ? [
          subject
            ? { googleAccount: caller.googleAccount, googleSubject: null }
            : { googleAccount: caller.googleAccount },
        ]
      : []),
    byCredential,
    { calendarId: { endsWith: SHARED_CALENDAR } },
  ];
  return { OR: ways };
}

// The id of an account's primary calendar is its email, so a Workspace admin renaming the account
// renames that calendar, and the records booked before keep the old id. This answers the calendar's
// id now, or null when the record is not such a case. It is one only when the record and the caller
// name the same account id, never by email: the old address may belong to someone else by now. And
// only when the calendar is the email the record itself was booked under: a colleague's calendar,
// whose id is an email too, is not.
export function renamedPrimary(
  row: {
    calendarId: string | null;
    googleAccount: string | null;
    googleSubject: string | null;
  },
  caller: CalendarCaller,
): string | null {
  if (!row.googleSubject || row.googleSubject !== caller.googleSubject)
    return null;
  if (!row.googleAccount || row.calendarId !== row.googleAccount) return null;
  if (!caller.googleAccount || caller.googleAccount === row.googleAccount)
    return null;
  return caller.googleAccount;
}

// The calendar to ask Google about a record on: the one it names, or that one's id now, only when
// the integration allows it.
export function calendarOf(
  row: Parameters<typeof renamedPrimary>[0],
  caller: CalendarCaller,
  allowed: string[],
): string | null {
  const now = renamedPrimary(row, caller);
  return now && allowed.includes(now) ? now : row.calendarId;
}

// renamedPrimary for a caller that holds the event and the calendar id it was armed with, not the
// record (a reminder's job).
export async function renamedCalendarOf(
  tenantId: bigint,
  externalId: string,
  calendarId: string,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<string | null> {
  if (!caller.googleSubject) return null;
  const row = await placeOf(tenantId, externalId, calendarId, base);
  return row && renamedPrimary(row, caller);
}

function placeOf(
  tenantId: bigint,
  externalId: string,
  calendarId: string,
  base: PrismaClient,
) {
  return runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.findFirst({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId,
        calendarId,
      },
      select: { calendarId: true, googleAccount: true, googleSubject: true },
    }),
  );
}

// hiddenFromOther for a caller that holds only the event's id, a reminder: its record says whose it is.
export async function eventHiddenFrom(
  ev: Record<string, unknown>,
  tenantId: bigint,
  externalId: string,
  calendarId: string,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  if (typeof ev.summary === "string" || !onSharedCalendar(calendarId))
    return false;
  const row = await placeOf(tenantId, externalId, calendarId, base);
  return row !== null && hiddenFromOther(ev, row, caller);
}

// Whether the event a reminder read may be of another calendar than its booking's: the record names an
// account that is not the connected one, and the calendar is `primary`, which is whoever asks. Any other id
// names one calendar for everybody.
export async function readElsewhere(
  tenantId: bigint,
  externalId: string,
  calendarId: string,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  if (calendarId !== "primary") return false;
  const row = await placeOf(tenantId, externalId, calendarId, base);
  return row !== null && ofOtherAccount(row, caller);
}

// Whether an event came without its details to an account other than the one its record names. A
// shared calendar's record is reached by any account that can read the event there, and one that sees
// only that the time is taken cannot.
export function hiddenFromOther(
  ev: Record<string, unknown>,
  owned: {
    calendarId: string | null;
    googleAccount: string | null;
    googleSubject: string | null;
  },
  caller: CalendarCaller,
): boolean {
  if (typeof ev.summary === "string" || !onSharedCalendar(owned.calendarId))
    return false;
  return ofOtherAccount(owned, caller);
}

// Whether the record names an account, and it is not the caller's.
function ofOtherAccount(
  owned: { googleAccount: string | null; googleSubject: string | null },
  caller: CalendarCaller,
): boolean {
  if (owned.googleSubject && caller.googleSubject)
    return owned.googleSubject !== caller.googleSubject;
  return (
    owned.googleAccount !== null && owned.googleAccount !== caller.googleAccount
  );
}

// renamedPrimary as a query: the records it answers for when `calendars` holds the caller's current
// primary id.
function onRenamedPrimary(
  db: ScopedDb,
  calendars: string[],
  caller: CalendarCaller,
) {
  const { googleAccount, googleSubject } = caller;
  if (!googleSubject || !googleAccount || !calendars.includes(googleAccount))
    return [];
  return [
    {
      googleSubject,
      googleAccount: { not: googleAccount },
      calendarId: { equals: db.appointment.fields.googleAccount },
    },
  ];
}

// Every read of a contact's records goes through here. A release from before `contact_id` still writes
// while a deploy or a rollback goes on, so the records that name no contact, booked in a conversation
// of this one, are filled first. One whose conversation has another record naming someone else is left
// empty, since nothing says whose it is. The threads go in as values: joined, the tenant policy keeps the
// comparison out of the index and every unnamed record of the tenant is walked (docs/tenancy.md). The
// order keeps two reads at once from locking the same rows crosswise.
function ofContact<T>(
  tenantId: bigint,
  contactId: bigint,
  base: PrismaClient,
  read: (db: ScopedDb) => Promise<T>,
): Promise<T> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conversations = await db.conversation.findMany({
      where: { tenantId, contactId },
      select: { threadId: true },
    });
    const threads = conversations.map((c) => c.threadId);
    if (threads.length > 0)
      await db.$executeRaw`
        UPDATE "appointments" SET "contact_id" = ${contactId}
         WHERE "contact_id" IS NULL AND "id" IN (
           SELECT a."id" FROM "appointments" AS a
            WHERE a."tenant_id" = ${tenantId} AND a."thread_id" = ANY(${threads})
              AND a."contact_id" IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM "appointments" AS o
                 WHERE o."tenant_id" = a."tenant_id" AND o."thread_id" = a."thread_id"
                   AND o."contact_id" <> ${contactId})
            ORDER BY a."id" FOR UPDATE)`;
    return read(db);
  });
}

// The ones of these records that a customer can reach: they name a contact, or ofContact will find it.
export async function withContact<
  T extends { threadId: string; contactId: bigint | null },
>(db: ScopedDb, rows: T[]): Promise<T[]> {
  const threads = [
    ...new Set(rows.filter((r) => r.contactId === null).map((r) => r.threadId)),
  ];
  if (threads.length === 0) return rows;
  const found = await db.$queryRaw<{ thread_id: string }[]>`
    SELECT c."thread_id" FROM "conversations" AS c
     WHERE c."thread_id" = ANY(${threads}) AND c."contact_id" IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM "appointments" AS o
          WHERE o."tenant_id" = c."tenant_id" AND o."thread_id" = c."thread_id"
            AND o."contact_id" <> c."contact_id")`;
  const known = new Set(found.map((f) => f.thread_id));
  return rows.filter((r) => r.contactId !== null || known.has(r.threadId));
}

// THE Google Calendar appointment `externalId` when it is still standing AND belongs to this contact,
// or null. The Calendar tools' ownership gate: an event with no record (made by the staff, or before
// records existed) and a record of another contact answer the same null.
export async function ownedAppointment(
  tenantId: bigint,
  contactId: bigint,
  externalId: string,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<OwnedAppointment | null> {
  return ofContact(tenantId, contactId, base, (db) =>
    db.appointment.findFirst({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId,
        contactId,
        cancelledAt: null,
        AND: [reachedBy(caller)],
      },
      select: OWNED_SELECT,
    }),
  );
}

// The records of these events that the MCP integration reads as this caller, whoever the customer is:
// the standing ones, and those a /reset closed (`marked`), which it takes back only when the event is still
// as it was booked.
export async function reachableAppointments(
  db: ScopedDb,
  externalIds: string[],
  caller: CalendarCaller,
): Promise<
  Array<
    LegacyClosedAppointment & {
      threadId: string;
      contactId: bigint | null;
      marked: boolean;
    }
  >
> {
  const rows = await db.appointment.findMany({
    where: {
      provider: GOOGLE_CALENDAR_PROVIDER,
      externalId: { in: externalIds },
      AND: [
        {
          OR: [{ cancelledAt: null }, { legacyResetAt: { not: null } }],
        },
        reachedBy(caller),
      ],
    },
    select: {
      ...LEGACY_SELECT,
      threadId: true,
      contactId: true,
      cancelledAt: true,
    },
  });
  return rows.map(({ cancelledAt, ...r }) => ({
    ...r,
    marked: cancelledAt !== null,
  }));
}

// How many appointments ahead, recorded on these calendars, were cancelled through the MCP integration.
export async function cancelledOverMcp(
  db: ScopedDb,
  calendarIds: string[],
): Promise<number> {
  if (calendarIds.length === 0) return 0;
  return db.appointment.count({
    where: {
      provider: GOOGLE_CALENDAR_PROVIDER,
      googlePath: "mcp",
      calendarId: { in: calendarIds },
      cancelledAt: { not: null },
      legacyResetAt: null,
      // Cancelled once Google showed no event left.
      endedAt: null,
      startAt: { gt: new Date() },
    },
  });
}

// Every standing Google Calendar appointment of this contact recorded on these calendars. A record
// written without a calendar id belongs to whichever calendar the caller asks about only when it is
// the single one configured, which the caller decides by passing `includeUnplaced`.
export async function ownedAppointments(
  tenantId: bigint,
  contactId: bigint,
  calendarIds: string[],
  includeUnplaced: boolean,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<StandingAppointment[]> {
  return ofContact(tenantId, contactId, base, (db) =>
    db.appointment.findMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        contactId,
        cancelledAt: null,
        AND: [
          {
            OR: [
              { calendarId: { in: calendarIds } },
              ...(includeUnplaced ? [{ calendarId: null }] : []),
              ...onRenamedPrimary(db, calendarIds, caller),
            ],
          },
          reachedBy(caller),
        ],
      },
      select: {
        ...OWNED_SELECT,
        startAt: true,
        endedAt: true,
        updatedAt: true,
      },
      orderBy: { startAt: "asc" },
    }),
  );
}

// Google confirmed that its event ended or is gone. Said before the start on the record, it is about
// another time: a release without the column moved the appointment and left it there.
export const isEnded = (
  r: Pick<StandingAppointment, "startAt" | "endedAt">,
): boolean => r.endedAt !== null && r.endedAt >= r.startAt;

// The records to read in Google when they do not all fit in one call. The ones `wanted` come first, and
// half of the places are kept for the others, the past ones not confirmed as ended: those nothing touched
// since their start, the latest first, then the ones touched longest ago. A list touches what it reads
// (markAppointmentsRead), so none waits forever. Any other write moves a record too, which only changes
// the order.
export function nextToRead<
  T extends Pick<StandingAppointment, "startAt" | "updatedAt">,
>(rows: T[], wanted: (row: T) => boolean, limit: number): T[] {
  const oldest = (a: T, b: T) => a.updatedAt.getTime() - b.updatedAt.getTime();
  const first = rows.filter(wanted).sort(oldest);
  const touched = (r: T) => r.updatedAt > r.startAt;
  const others = rows
    .filter((r) => !wanted(r))
    .sort((a, b) =>
      touched(a) !== touched(b)
        ? Number(touched(a)) - Number(touched(b))
        : touched(a)
          ? oldest(a, b)
          : b.startAt.getTime() - a.startAt.getTime(),
    )
    .slice(0, Math.max(limit - first.length, Math.floor(limit / 2)));
  return [...first.slice(0, limit - others.length), ...others];
}

// What Google just said of the events of standing records: ended or gone, or not after all. Only while the
// record still says what it said when they were read, so a move made meanwhile is not taken as ended.
export async function setAppointmentsEnded(
  tenantId: bigint,
  rows: Pick<OwnedAppointment, "externalId" | "startIso" | "calendarId">[],
  ended: boolean,
  base: PrismaClient = basePrisma,
): Promise<void> {
  if (rows.length === 0) return;
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        cancelledAt: null,
        OR: rows.map(({ externalId, startIso, calendarId }) => ({
          externalId,
          startIso,
          calendarId,
        })),
      },
      data: { endedAt: ended ? new Date() : null },
    }),
  );
}

// A record that does not yet name what booked it, once its event is read through this caller: from
// then on only this credential and this account reach it. Each field is filled only where empty.
export async function adoptAppointmentCredential(
  tenantId: bigint,
  externalId: string,
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const where = {
      tenantId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      externalId,
    };
    if (caller.credentialRef) {
      await db.appointment.updateMany({
        where: { ...where, credentialRef: null },
        data: { credentialRef: caller.credentialRef },
      });
    }
    if (caller.googleAccount) {
      await db.appointment.updateMany({
        where: { ...where, googleAccount: null },
        data: { googleAccount: caller.googleAccount },
      });
    }
    // NOTE: Only onto a record of this same account by email, or that names no email when the caller
    // has none either: the caller just reached it, and from now on an email rename does not lose it.
    if (caller.googleSubject) {
      await db.appointment.updateMany({
        where: {
          ...where,
          googleSubject: null,
          googleAccount: caller.googleAccount,
        },
        data: { googleSubject: caller.googleSubject },
      });
    }
  });
}

// A record closed with nothing saying it was cancelled, and that this contact still has to have settled
// (legacy_reset_at: set by the ownership migration, and by a /reset on the legacy integration). Read only by the Calendar tools,
// which settle it against the live event.
export interface LegacyClosedAppointment {
  externalId: string;
  calendarId: string | null;
  startAt: Date;
  summary: string | null;
  googleAccount: string | null;
  googleSubject: string | null;
}

const LEGACY_SELECT = {
  externalId: true,
  calendarId: true,
  startAt: true,
  summary: true,
  googleAccount: true,
  googleSubject: true,
} as const;

// This contact's closed records that may still have a standing event: the one an id names, or the `limit`
// not read for longest on these calendars, the same calendar rule as ownedAppointments. `marked` is one a
// /reset closed.
export async function closedAppointments(
  tenantId: bigint,
  contactId: bigint,
  which:
    | { externalId: string }
    | { calendarIds: string[]; includeUnplaced: boolean; limit: number },
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
): Promise<Array<LegacyClosedAppointment & { marked: boolean }>> {
  const rows = await ofContact(tenantId, contactId, base, (db) =>
    db.appointment.findMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        contactId,
        cancelledAt: { not: null },
        AND: [
          reachedBy(caller),
          ...("externalId" in which
            ? [{ externalId: which.externalId }]
            : [
                {
                  OR: [
                    { legacyResetAt: { not: null } },
                    { startAt: { gt: closedSince() } },
                  ],
                },
                {
                  OR: [
                    { calendarId: { in: which.calendarIds } },
                    ...(which.includeUnplaced ? [{ calendarId: null }] : []),
                    ...onRenamedPrimary(db, which.calendarIds, caller),
                  ],
                },
              ]),
        ],
      },
      select: { ...LEGACY_SELECT, legacyResetAt: true },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: "limit" in which ? which.limit : 1,
    }),
  );
  return rows.map(({ legacyResetAt, ...r }) => ({
    ...r,
    marked: legacyResetAt !== null,
  }));
}

// These records are being read in Google now, so the next call starts with the others.
export async function markAppointmentsRead(
  tenantId: bigint,
  externalIds: string[],
  base: PrismaClient = basePrisma,
): Promise<void> {
  if (externalIds.length === 0) return;
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId: { in: externalIds },
      },
      data: { updatedAt: new Date() },
    }),
  );
}

type CalendarPlace = Pick<
  OwnedAppointment,
  "calendarId" | "googleAccount" | "googleSubject"
>;

// The names a record's calendar goes by, or null when it does not say which it is. A primary calendar
// has several: `primary`, its account's email, and the account itself, which an email rename does not
// change. A record that names no account is read as the caller's, who reached it.
function calendarNames(
  row: CalendarPlace,
  caller: CalendarCaller,
): string[] | null {
  if (row.calendarId === null) return null;
  const unnamed = row.googleAccount === null && row.googleSubject === null;
  const account = unnamed ? caller.googleAccount : row.googleAccount;
  const subject = unnamed ? caller.googleSubject : row.googleSubject;
  if (row.calendarId !== "primary" && row.calendarId !== account)
    return [row.calendarId];
  const names = [
    ...(account ? [account] : []),
    ...(subject ? [`sub:${subject}`] : []),
  ];
  return names.length > 0 ? names : ["primary"];
}

// Whether two bookings at one time are on one calendar, where a slot holds only one of them. On two
// they are two appointments: two children with two doctors. A calendar that cannot be told, another
// provider's booking included, counts as the same one.
function mayShareCalendar(
  row: CalendarPlace,
  other: CalendarPlace & { provider: string },
  caller: CalendarCaller,
): boolean {
  if (other.provider !== GOOGLE_CALENDAR_PROVIDER) return true;
  const a = calendarNames(row, caller);
  const b = calendarNames(other, caller);
  if (!a || !b) return true;
  // NOTE: A `primary` of an account nobody recorded may be any account's own calendar, never a shared
  // one, whose id says it is.
  if (a[0] === "primary") return !onSharedCalendar(other.calendarId);
  if (b[0] === "primary") return !onSharedCalendar(row.calendarId);
  return a.some((n) => b.includes(n));
}

const PLACE_SELECT = {
  provider: true,
  calendarId: true,
  googleAccount: true,
  googleSubject: true,
} as const;

// The other live bookings of a closed record's contact at its start, on its calendar: what would keep
// it from reopening. The caller reads the `readable` ones in Google, since a booking moved there keeps its
// old start here. Only this caller's own Google bookings on a calendar it may use are readable: the
// id another system wrote, a calendar off the list or another account's booking is never asked of
// Google. Those (`othersHold`) hold the start by their record alone.
export async function legacyConflicts(
  tenantId: bigint,
  externalId: string,
  caller: CalendarCaller,
  allowedCalendars: string[],
  base: PrismaClient = basePrisma,
): Promise<{
  readable: Array<
    {
      id: bigint;
      calendarId: string | null;
    } & Pick<
      OwnedAppointment,
      "externalId" | "credentialRef" | "googleAccount" | "googleSubject"
    >
  >;
  othersHold: boolean;
}> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const row = await db.appointment.findFirst({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId,
        legacyResetAt: { not: null },
      },
      select: { id: true, contactId: true, startAt: true, ...PLACE_SELECT },
    });
    if (!row || row.contactId === null)
      return { readable: [], othersHold: false };
    const conflicting = {
      tenantId,
      contactId: row.contactId,
      startAt: row.startAt,
      cancelledAt: null,
      id: { not: row.id },
    };
    const rivals = (
      await db.appointment.findMany({
        where: conflicting,
        select: { id: true, ...PLACE_SELECT },
      })
    )
      .filter((o) => mayShareCalendar(row, o, caller))
      .map((o) => o.id);
    const readable = await db.appointment.findMany({
      where: {
        ...conflicting,
        id: { in: rivals },
        provider: GOOGLE_CALENDAR_PROVIDER,
        AND: [
          reachedBy(caller),
          {
            OR: [
              { calendarId: { in: allowedCalendars } },
              { calendarId: null },
              ...onRenamedPrimary(db, allowedCalendars, caller),
            ],
          },
        ],
      },
      select: {
        id: true,
        externalId: true,
        calendarId: true,
        credentialRef: true,
        googleAccount: true,
        googleSubject: true,
      },
      take: 10,
    });
    return { readable, othersHold: rivals.length > readable.length };
  });
}

// Settles one: `reopen` when its event still stands as it was booked (the close was a /reset), and
// the record stands again, named after the credential and the account that read the event; `keep`
// when the event was read and is gone or changed, and the record stays closed for good. Either way
// the mark goes. The reopen is an update of the one row the id names (the record is unique per
// tenant, provider and id), so it can never leave two records on one event. Reminders are not
// re-armed: /reset retired them, and that stays. A reopen of a contact that already has a live
// booking at the same start waits instead, its mark kept. True only when the record was reopened.
export async function settleLegacyClosedAppointment(
  tenantId: bigint,
  externalId: string,
  outcome: "reopen" | "keep",
  caller: CalendarCaller,
  base: PrismaClient = basePrisma,
  // Live bookings of the contact at that start that a read of Google just found elsewhere (moved
  // there, or cancelled): they do not hold the start, whatever their record still says. By row, since
  // another provider's booking can carry the same external id.
  notHolding: bigint[] = [],
): Promise<boolean> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const where = {
      tenantId,
      provider: GOOGLE_CALENDAR_PROVIDER,
      externalId,
      cancelledAt: { not: null },
      legacyResetAt: { not: null },
    };
    if (outcome === "keep") {
      const { count } = await db.appointment.updateMany({
        where,
        data: { legacyResetAt: null },
      });
      return count > 0;
    }
    const row = await db.appointment.findFirst({
      where,
      select: {
        id: true,
        contactId: true,
        startAt: true,
        ...PLACE_SELECT,
      },
    });
    if (!row) return false;
    // NOTE: Two closed records of one contact at one start settle one after the other, so the check
    // below sees the first one reopened before it decides on the second.
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`appointment-settle:${tenantId}:${row.contactId ?? "-"}:${row.startAt.toISOString()}`})::bigint)`;
    // The same contact already holds a live booking on that calendar at that start (the team booked
    // it again by hand, or a later call did): this one is not reopened, so one slot never holds two.
    // The mark stays, at the back of the queue, rather than being cleared: the local start of that other
    // booking can be stale (the team may have moved it in Google), and once it stops standing at
    // this start the next read reopens this one. The unique (tenant, provider, external id) already
    // keeps two live rows off one event.
    const live =
      row.contactId === null
        ? []
        : await db.appointment.findMany({
            where: {
              tenantId,
              contactId: row.contactId,
              startAt: row.startAt,
              cancelledAt: null,
              id: { notIn: [row.id, ...notHolding] },
            },
            select: PLACE_SELECT,
          });
    if (live.some((o) => mayShareCalendar(row, o, caller))) {
      await db.appointment.updateMany({
        where,
        data: { legacyResetAt: new Date() },
      });
      return false;
    }
    const { count } = await db.appointment.updateMany({
      where,
      data: {
        cancelledAt: null,
        legacyResetAt: null,
        endedAt: null,
        ...(caller.credentialRef
          ? { credentialRef: caller.credentialRef }
          : {}),
        // The same account keeps the email it booked under (renamedPrimary reads it).
        ...(caller.googleAccount &&
        !(row.googleAccount && row.googleSubject === caller.googleSubject)
          ? { googleAccount: caller.googleAccount }
          : {}),
        ...(caller.googleSubject
          ? { googleSubject: caller.googleSubject }
          : {}),
      },
    });
    return count > 0;
  });
}

// The agent changed the title and nothing else. The start and the reminders are left alone. A record a
// /reset closed follows too: its title is what tells the event is still this booking.
export async function renameAppointment(
  tenantId: bigint,
  externalId: string,
  summary: string,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId,
        OR: [{ cancelledAt: null }, { legacyResetAt: { not: null } }],
      },
      data: { summary },
    }),
  );
}

// The customer confirmed attendance. Idempotent: a second confirmation keeps the first instant.
export async function markAppointmentConfirmed(
  tenantId: bigint,
  externalId: string,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.appointment.updateMany({
      where: {
        tenantId,
        provider: GOOGLE_CALENDAR_PROVIDER,
        externalId,
        confirmedAt: null,
      },
      data: { confirmedAt: new Date() },
    }),
  );
}
