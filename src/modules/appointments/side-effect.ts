import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { sensitiveFailureCause } from "@/graph/tools/sensitive";
import { parseStartMs } from "@/modules/appointments/context";
import { GOOGLE_CALENDAR_PROVIDER } from "@/modules/appointments/provider";
import {
  recordAppointment,
  storedAppointmentStart,
} from "@/modules/appointments/record";
import {
  appointmentBooked,
  cancelAppointment,
} from "@/modules/appointments/reminders";
import { describeShape } from "@/modules/flowlog/shape";
import type { GoogleCalendarPath } from "@/modules/integrations/google-calendar-paths";
import type { SideEffectErrorReporter } from "@/modules/integrations/toolpacks/types";

// The two closures a TOOL calls to tell the platform that a booking now stands, or no longer does.
// Bound to one tenant and one conversation, handed to the Calendar toolpack and to any HTTP tool
// whose definition declares an appointment. This is where a failure becomes a REPORT: the tool call
// already succeeded for the model, so nothing here throws back into the turn. The report names the
// TOOL (the operator's fix lives in the definition that made the call) and the PHASE (record not
// written and start unreadable have different fixes, and the Logs page and alerts key on it).

export interface AppointmentBookedNotice {
  eventId: string;
  // WHO owns the booking, and WHICH tool is reporting it. Both absent means the Calendar toolpack.
  provider?: string;
  tool?: string;
  // The reporting tool is sensitive (docs/logs.md): a failure is reported without the event id, the
  // start or the error text, which can quote either.
  sensitive?: boolean;
  calendarId?: string | null;
  startISO: string;
  credentialRef: string | null;
  // The Google account the credential is connected to, for the record (record.ts).
  googleAccount?: string | null;
  googleSubject?: string | null;
  // Which Google Calendar integration made it, for the record.
  googlePath?: GoogleCalendarPath;
  reminders: { offsetsHours: number[]; askConfirmationOnLast: boolean } | null;
  summary: string | null;
  calendarLabel: string | null;
}

export interface AppointmentSideEffectDeps {
  tenantId: bigint;
  // The per-conversation thread (`tenant:instance:convId`, the one runAgentNudge parses), never the
  // per-contact-inbox memory thread.
  threadId: string;
  // The conversation's contact (Contact.id), the owner the Calendar tools check against. Null when
  // the conversation has none mirrored: the record is written without an owner.
  contactId?: bigint | null;
  base?: PrismaClient;
  // Absent (playground, tests): the failure stays a stdout log.
  report?: SideEffectErrorReporter;
  // Injectable so a test can make the write fail and check what the REPORT says.
  book?: typeof appointmentBooked;
  cancel?: typeof cancelAppointment;
  // The record alone, read and written again after a booking that threw.
  stored?: typeof storedAppointmentStart;
  record?: typeof recordAppointment;
  // WHETHER A BOOKING MADE ON THIS TURN MAY TOUCH CUSTOMER REMINDERS. Default true (every reactive
  // turn). False for an OBSERVATION: a reminder is a later job with its own client, so the turn's
  // mute never reaches it. The record is kept; reminders are left alone, neither armed nor cancelled.
  armReminders?: boolean;
}

export interface AppointmentSideEffects {
  // Resolves to whether the record stands afterwards. The Calendar tools reach a booking only
  // through it, so a false is a booking this customer can no longer manage, and the tool says so.
  booked: (a: AppointmentBookedNotice) => Promise<boolean>;
  cancel: (
    eventId: string,
    opts?: {
      provider?: string;
      tool?: string;
      sensitive?: boolean;
      unconfirmed?: boolean;
    },
  ) => Promise<void>;
}

type Report = Parameters<SideEffectErrorReporter>[0];

// A sensitive tool's report: the phase and the shape of each value, never the value, and a fixed
// error text in place of one that can quote it.
function filed(report: Report, sensitive: boolean | undefined): Report {
  if (!sensitive) return report;
  return {
    ...report,
    detail: Object.fromEntries(
      Object.entries(report.detail ?? {}).map(([k, v]) => [
        k,
        describeShape(v),
      ]),
    ),
    err: new Error(sensitiveFailureCause(report.err)),
  };
}

// The tool a report is filed against. `google_calendar` is the toolpack family name and the
// default; anything that can name itself does.
function reporter(tool: string | undefined): string {
  return tool ?? "google_calendar";
}

export function appointmentSideEffects(
  deps: AppointmentSideEffectDeps,
): AppointmentSideEffects {
  const book = deps.book ?? appointmentBooked;
  const drop = deps.cancel ?? cancelAppointment;
  const stored = deps.stored ?? storedAppointmentStart;
  const rewrite = deps.record ?? recordAppointment;
  const provider = (a: AppointmentBookedNotice) =>
    a.provider ?? GOOGLE_CALENDAR_PROVIDER;
  // After a failed booking: the record may still stand AT THIS START (the arming failed after it
  // was written), and when it does not, it is written once more on its own, without touching
  // reminders. A record at another start is the one a failed move left behind: it still names the
  // old time, which the prompt, the console and the follow-up pause would go on reading.
  // Except for a record-only move (an observation): there the failure was the retirement of the
  // old start's reminders, and the record keeps the old start on purpose so a retry sees the move
  // and retires them again (appointmentBooked). Rewriting it here would hide the move and leave
  // reminders for a time the customer no longer has.
  const recordStands = async (a: AppointmentBookedNotice) => {
    try {
      const at = await stored(deps.tenantId, a.eventId, deps.base, provider(a));
      if (at !== null && at.getTime() === parseStartMs(a.startISO)) {
        return true;
      }
      if (at !== null && deps.armReminders === false) return false;
      const again = await rewrite({
        tenantId: deps.tenantId,
        threadId: deps.threadId,
        provider: a.provider,
        externalId: a.eventId,
        startISO: a.startISO,
        summary: a.summary,
        calendarId: a.calendarId,
        calendarLabel: a.calendarLabel,
        contactId: deps.contactId ?? null,
        credentialRef: a.credentialRef ?? null,
        googleAccount: a.googleAccount ?? null,
        googleSubject: a.googleSubject ?? null,
        googlePath: a.googlePath,
        base: deps.base,
      });
      return again === "recorded";
    } catch {
      return false;
    }
  };
  return {
    async booked(a) {
      const tool = reporter(a.tool);
      try {
        const res = await book({
          tenantId: deps.tenantId,
          threadId: deps.threadId,
          provider: a.provider,
          eventId: a.eventId,
          startISO: a.startISO,
          summary: a.summary,
          calendarId: a.calendarId,
          calendarLabel: a.calendarLabel,
          credentialRef: a.credentialRef,
          googleAccount: a.googleAccount ?? null,
          googleSubject: a.googleSubject ?? null,
          googlePath: a.googlePath,
          contactId: deps.contactId ?? null,
          reminders: a.reminders,
          ...(a.sensitive ? { sensitive: true } : {}),
          // NOTE: NOT `reminders: null`, which means "the policy was switched off, retire what is
          // armed" and would have an observation cancelling the responder's reminders.
          ...(deps.armReminders === false ? { recordOnly: true } : {}),
          base: deps.base,
        });
        // NOTE: The booking exists in the owning system and the platform cannot judge its start, so
        // it holds no record at all. Reported rather than thrown: the appointment is real and
        // already made, and the operator's fix is the start PATH, not the booking.
        if (res.record === "unreadable-start") {
          if (a.sensitive) {
            logger.warn("appointment recorded with an unreadable start");
          } else {
            logger.warn(
              "appointment recorded with an unreadable start (event=%s start=%s)",
              a.eventId,
              a.startISO,
            );
          }
          deps.report?.(
            filed(
              {
                tool,
                phase: "appointment_record",
                detail: { eventId: a.eventId },
                err: new Error(`unreadable appointment start: ${a.startISO}`),
              },
              a.sensitive,
            ),
          );
        }
        return res.record === "recorded";
      } catch (e) {
        logger.warn(
          "appointment booked handling failed: %s",
          a.sensitive
            ? sensitiveFailureCause(e)
            : e instanceof Error
              ? e.message
              : String(e),
        );
        deps.report?.(
          filed(
            {
              tool,
              phase: "appointment_booked",
              detail: { eventId: a.eventId },
              err: e,
            },
            a.sensitive,
          ),
        );
        return recordStands(a);
      }
    },
    async cancel(eventId, opts) {
      try {
        await drop(
          deps.tenantId,
          eventId,
          deps.base,
          opts?.provider ?? GOOGLE_CALENDAR_PROVIDER,
          opts?.unconfirmed,
        );
      } catch (e) {
        logger.warn(
          "appointment cancel failed: %s",
          opts?.sensitive
            ? sensitiveFailureCause(e)
            : e instanceof Error
              ? e.message
              : String(e),
        );
        deps.report?.(
          filed(
            {
              tool: reporter(opts?.tool),
              phase: "appointment_cancel",
              detail: { eventId },
              err: e,
            },
            opts?.sensitive,
          ),
        );
      }
    },
  };
}
