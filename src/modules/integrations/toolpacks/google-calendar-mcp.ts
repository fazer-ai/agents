import type { StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import logger from "@/api/lib/logger";
import { acted, didNothing, type Outcome } from "@/graph/tools/call-scope";
import { failableTool, ToolFailure, toolFailure } from "@/graph/tools/failure";
import { clipText } from "@/lib/text";
import { xmlAttr } from "@/lib/xml";
import {
  type CreateAttempt,
  closeCreateAttempt,
  openCreateAttempt,
  unclaimedEvents,
} from "@/modules/appointments/create-attempts";
import {
  adoptAppointmentCredential,
  type CalendarCaller,
  calendarOf,
  closedAppointments,
  closedSince,
  hiddenFromOther,
  intendMcpWrite,
  isEnded,
  type LegacyClosedAppointment,
  legacyConflicts,
  markAppointmentConfirmed,
  markAppointmentsRead,
  markGooglePath,
  nextToRead,
  type OwnedAppointment,
  ownedAppointment,
  ownedAppointments,
  renameAppointment,
  renamedPrimary,
  type StandingAppointment,
  setAppointmentsEnded,
  settleLegacyClosedAppointment,
} from "@/modules/appointments/record";
import { readAppointmentReminderConfig } from "@/modules/appointments/settings";
import type { Schedule } from "@/modules/business-hours/hours";
import { CALENDAR_CONFIG_RANGES } from "@/modules/integrations/calendar-config-ranges";
import { MCP_CALENDAR_TYPE } from "@/modules/integrations/google-calendar-paths";
import {
  callGoogleMcpTool,
  type GoogleMcpCallRecord,
  type GoogleMcpFailure,
  type GoogleMcpResult,
} from "@/modules/integrations/google-mcp/client";
import { isEventItself } from "./calendar-copy";
import {
  bookingWindow,
  type CalendarSource,
  computeAggregatedSlots,
  judgeBooking,
  type Slot,
  zonedIso,
  zonedMidnightMs,
  zonedWallClock,
} from "./calendar-slots";
import {
  type IntegrationSelection,
  mutedToolpackCtx,
  registerToolpack,
  type Toolpack,
  type ToolpackCtx,
  type ToolSpec,
} from "./types";

// Google Calendar OUTBOUND toolpack, over Google's Calendar MCP server (`/mcp/v1self`), never the
// REST API. Events and availability on an ALLOWLIST of calendars from the instance config
// (`calendarIds`; `timeZone` too); a `calendarId` arg is validated against it, fail-closed. The
// vault OAuth bearer goes ONLY into the Authorization header. Per-CUSTOMER isolation is the local
// appointment record: a tool reaches an event only when a standing record of THIS contact names it
// (ctx.contactDbId, never a model arg), so an event with no record is invisible to every customer.
// Availability reads busy windows with list_events and exposes no event details.

const TIMEOUT_MS = 12_000;
// Generous bound: a page of 250 verbose events parses; a runaway response is still capped.
const MAX_RESPONSE_CHARS = 1_000_000;
const MAX_LIST_RESULTS = 25;
// Recorded appointments read live per listing, nearest the range first: each read is a Google call
// counted against the project's daily quota.
const MAX_LIST_READS = 50;
// How many bookings one listing looks for outside the calendar they were recorded on. Each takes a
// read of every allowed calendar, and past this many the list says one may be missing.
const MAX_TRACED = 10;
// Blocking-calendar fan-out bound: each configured blocking calendar costs one events.list request
// per availability call, so a runaway list would multiply latency + quota. Fail-closed above the
// cap (refuse, never silently check a subset).
const MAX_BLOCKING_CALENDARS = 10;

// Brazilian clinics are the default audience; absent an explicit config timeZone, anchor every timed
// event and availability read to São Paulo so the agent's "14:00" is unambiguous.
const DEFAULT_TIME_ZONE = "America/Sao_Paulo";

// Title prefix that marks a confirmed appointment (applied idempotently).
const CONFIRMED_PREFIX = "[CONFIRMADO] ";
// Title prefix of a cancelled appointment. The event is kept and freed instead of deleted: the
// MCP server's `/mcp/v1self` has no delete_event.
export const CANCELLED_PREFIX = "[CANCELADO] ";

// The allowlist of calendars the agent may operate on, bound to config. Empty/missing → [] (NO
// calendar): fail-closed, so the tools refuse until the operator explicitly picks a calendar, instead
// of silently falling back to the connected account's own "primary" (which would dump appointments on
// whoever connected the Google account). De-duplicated; path-encoded at call sites.
// A refusal as the tool's answer: a failure stays one, and text is a call that did nothing.
function refusedAs(refusal: string | ToolFailure): Outcome | ToolFailure {
  return typeof refusal === "string" ? didNothing(refusal) : refusal;
}

export function resolveAllowedCalendarIds(
  config: Record<string, unknown>,
): string[] {
  const raw = config.calendarIds;
  if (Array.isArray(raw)) {
    const ids = raw
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    if (ids.length > 0) return Array.from(new Set(ids));
  }
  return [];
}

// Calendars the agent must RESPECT but never operates on (holidays, closures, staff time off),
// designated by the operator in the instance config. Availability treats EVERY event on them as
// busy. De-duplicated; the active booking calendar is filtered out at the call site (its bookings
// already count as busy, and "blocking" semantics on the booking calendar would also turn its
// transparent events into blocks).
function resolveBlockingCalendarIds(config: Record<string, unknown>): string[] {
  const raw = config.blockingCalendarIds;
  if (!Array.isArray(raw)) return [];
  const ids = raw
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  return Array.from(new Set(ids));
}

// Whether calendar_create_event asks Google for a Meet room. ON by default: an agent that books a
// "call" must hand the customer a real meeting room, not the calendar page (htmlLink). Operators who
// use the calendar purely as a busy-block turn it off in the integration config. When the connected
// account cannot create Meet rooms, Google keeps the event and just omits the conference (no error).
function resolveCreateMeetLink(config: Record<string, unknown>): boolean {
  return config.createMeetLink !== false;
}

// Whether calendar_create_event invites the customer, and where the address comes from. OFF unless
// the operator picked a mode: an operator who never promised an invite must not start sending Google
// emails on upgrade. "contact" reads the contact's email from Chatwoot at call time; "agent" lets the
// model pass the address the customer gave in the conversation. Any other value is off.
type InviteMode = "contact" | "agent" | null;
function resolveInviteMode(config: Record<string, unknown>): InviteMode {
  const v = config.inviteCustomer;
  return v === "contact" || v === "agent" ? v : null;
}

// One address, shaped like one. A list ("a@x.com, b@y.com") fails the shape, which is the point: an
// event carries at most one invited customer.
const EMAIL_SHAPE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

// A muted turn (an observer's) never speaks to the customer, and Google's emails go out by a door
// the Chatwoot mute never sees. So on one, the create invites nobody and a move or a cancel notifies
// nobody: the calendar still changes, the platform just does not announce it (docs/chatwoot.md,
// "Observation").
function mutedTurn(ctx: ToolpackCtx): boolean {
  return mutedToolpackCtx(ctx);
}

// Friendly labels (calendar id → human name, e.g. "Dr. Ana"), captured when the operator picks
// calendars from the connected account. Best-effort: lets the model target a calendar by name and the
// tool description enumerate the allowed calendars. Missing labels fall back to the raw id.
function resolveCalendarLabels(
  config: Record<string, unknown>,
): Record<string, string> {
  const raw = config.calendarLabels;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

// Renders the allowed calendars for a tool description / error message: friendly name when known,
// otherwise the raw id.
function listAllowed(
  allowed: string[],
  labels: Record<string, string>,
): string {
  const list = allowed
    .map((id) => (labels[id] ? `"${labels[id]}"` : id))
    .join(", ");
  return `Allowed calendars: ${list} (pass calendarId by name or id).`;
}

// The calendar the model cannot choose: with EXACTLY ONE allowed calendar the binding is pinned, so
// there is nothing to pick — the tools drop the calendarId arg (calendarArgSchema) and the context
// block names the calendar instead of enumerating options (calendarContextXml). Null when the operator
// allowed none (the tools refuse at invoke time) or several (the model picks, fenced by pickCalendarId).
function pinnedCalendarId(allowed: string[]): string | null {
  return allowed.length === 1 ? (allowed[0] as string) : null;
}

// The calendars as an XML block, appended at the END of a tool's description. Pinned ⇒ the single
// <active_calendar> the tools operate on, so the agent can NAME it to the customer without a
// calendarId arg to pass. Several ⇒ the <allowed_calendars> the model picks from, each <calendar>
// carrying the friendly name (when known) and/or the raw id — both valid values for the arg. None ⇒
// "" (no block).
function calendarContextXml(
  allowed: string[],
  labels: Record<string, string>,
): string {
  const pinned = pinnedCalendarId(allowed);
  if (pinned) {
    return `<active_calendar${xmlAttr("name", labels[pinned])}${xmlAttr("id", pinned)}/>`;
  }
  if (allowed.length === 0) return "";
  const els = allowed.map(
    (id) => `  <calendar${xmlAttr("name", labels[id])}${xmlAttr("id", id)}/>`,
  );
  return `<allowed_calendars>\n${els.join("\n")}\n</allowed_calendars>`;
}

// A tool's schema as the MODEL sees it. Pinned ⇒ calendarId is REMOVED: an optional arg offered with
// no valid value in sight is an invitation to invent one (a support report had an agent passing the
// operator's own wording for the integration, which never reaches the runtime, and the tool refusing
// on the one calendar it could have used). Zod strips a residual key from an older turn before the
// body runs, so the pinned calendar is used either way. Several/none ⇒ the arg stays and
// pickCalendarId fences it.
function calendarArgSchema(
  schema: z.ZodObject<z.ZodRawShape>,
  allowed: string[],
): z.ZodTypeAny {
  return pinnedCalendarId(allowed) ? schema.omit({ calendarId: true }) : schema;
}

// The appointment length as the MODEL sees it, the same shape calendarArgSchema gives calendarId.
// Pinned ⇒ slotDurationMinutes is REMOVED: the console's "Let the AI choose" is what delegates the
// length, so a fixed one is a business rule the model must not restate per call — a 1h school visit
// was offered at 14:15 because the arg was still there to send. Zod strips a residual key from an
// older turn before the body runs, so the pinned length is used either way. Not pinned ⇒ the arg
// stays and the model chooses (a clinic whose appointments genuinely vary).
function slotDurationArgSchema(
  schema: z.ZodObject<z.ZodRawShape>,
  config: Record<string, unknown>,
): z.ZodObject<z.ZodRawShape> {
  return configuredSlotDuration(config) === null
    ? schema
    : schema.omit({ slotDurationMinutes: true });
}

// The configured appointment length as an XML element for calendar_check_availability: preset="true"
// with the pinned minutes when the operator fixed a duration, otherwise preset="false" (the model
// chooses per request via the slotDurationMinutes arg). Always non-empty.
function slotDurationXml(config: Record<string, unknown>): string {
  const pinned = configuredSlotDuration(config);
  return pinned === null
    ? `<slot_duration preset="false"/>`
    : `<slot_duration minutes="${pinned}" preset="true"/>`;
}

// Appends one or more XML context blocks to a tool's static description, at the very END, dropping any
// empty blocks. Keeps the static capability text and the live "current state" cleanly separated.
function withCalendarContext(base: string, ...blocks: string[]): string {
  const extra = blocks.filter((b) => b.trim());
  return extra.length ? `${base}\n\n${extra.join("\n")}` : base;
}

// Resolve which calendar a tool acts on from its optional arg + the allowlist. Fail-closed: no calendar
// configured is refused (never a silent "primary" default); an arg outside the allowlist is rejected;
// the arg may be a raw allowed id OR a known friendly name; with several allowed and no arg, the model
// is asked to choose.
function pickCalendarId(
  allowed: string[],
  labels: Record<string, string>,
  requested: string | undefined,
): { id: string } | { error: string } {
  if (allowed.length === 0) {
    return {
      error:
        "No calendar is configured for this integration. Pick at least one calendar in the integration settings before using the calendar tools.",
    };
  }
  const r = requested?.trim();
  if (r) {
    if (allowed.includes(r)) return { id: r };
    const lower = r.toLowerCase();
    const byLabel = allowed.find((id) => labels[id]?.toLowerCase() === lower);
    if (byLabel) return { id: byLabel };
    return {
      error: `Calendar "${r}" is not allowed for this integration. ${listAllowed(allowed, labels)}`,
    };
  }
  if (allowed.length === 1) return { id: allowed[0] as string };
  return {
    error: `Multiple calendars are configured; set calendarId. ${listAllowed(allowed, labels)}`,
  };
}

// Which calendars an AVAILABILITY query covers. Same fencing as pickCalendarId for an explicit arg,
// but no arg means EVERY allowed calendar, so one call answers "who is free first?". Booking,
// rescheduling and cancelling keep the single-calendar rule: they act on the professional chosen.
function pickAvailabilityCalendars(
  allowed: string[],
  labels: Record<string, string>,
  requested: string | undefined,
): { ids: string[] } | { error: string } {
  // NOTE: An explicit arg, and the empty-allowlist refusal, resolve exactly as every other calendar
  // tool resolves them; only the no-arg case below differs.
  if (requested?.trim() || allowed.length === 0) {
    const one = pickCalendarId(allowed, labels, requested);
    return "error" in one ? one : { ids: [one.id] };
  }
  return { ids: allowed };
}

function resolveTimeZone(config: Record<string, unknown>): string {
  const v = config.timeZone;
  return typeof v === "string" && v.trim() ? v.trim() : DEFAULT_TIME_ZONE;
}

// Slot sizing for availability, bound to config with sane clamps. The model MAY override the duration
// or granularity per call (e.g. a longer service); a missing/garbage value falls back to the config
// default, then the toolpack default.
const DEFAULT_SLOT_MINUTES = 30;
const DEFAULT_GRANULARITY_MINUTES = 15;
const MIN_GRAIN_MINUTES = CALENDAR_CONFIG_RANGES.slotDurationMinutes.min;
const MAX_SLOT_MINUTES = CALENDAR_CONFIG_RANGES.slotDurationMinutes.max;
const MAX_GRANULARITY_MINUTES =
  CALENDAR_CONFIG_RANGES.slotGranularityMinutes.max;
// Availability is queried one day at a time: cap the range so the (now unsampled) slot list stays small
// and the model pages through longer searches itself, a day per call. The day the clocks go back has 25
// hours.
const MAX_AVAILABILITY_RANGE_MS = 25 * 60 * 60 * 1000;
// list_events requests in flight at once for one availability read: one per calendar, so a clinic
// of fifty professionals does not open fifty connections to Google at the same instant.
const READ_CONCURRENCY = 8;
// Pages of list_events one calendar may take for one range before the read is refused: past it the
// range holds more events than can be checked, and a partial read could offer a booked slot.
const MAX_LIST_PAGES = 4;
// How many calendars ONE aggregate query may cover. `calendarIds` is an arbitrary-length array that
// nothing validates, and aggregation is where that array turns into outbound requests and into slot
// entries at once, so the bound belongs here rather than on each consequence separately: at 50 the
// fan-out is fifty reads, and the earliest start time (which is emitted whole, see
// computeAggregatedSlots) cannot approach MAX_SLOT_ENTRIES. Above it the query is REFUSED, the same
// fail-closed answer MAX_BLOCKING_CALENDARS gives to the same shape of problem, because an aggregate
// answer over more calendars than this is not one a customer could be read anyway. An explicit
// calendarId still reaches every calendar, at any allowlist size.
const MAX_AGGREGATE_CALENDARS = 50;
// Ceiling on slot entries in one tool result. One entry per (time, calendar) multiplies with the
// calendar count; this bounds it without collapsing the range (see computeAggregatedSlots). Sized so
// a realistic clinic (a handful of professionals over a working day) is never truncated at all.
const MAX_SLOT_ENTRIES = 250;

function clampMinutes(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.round(raw)
      : fallback;
  return Math.min(Math.max(n, min), max);
}

// The appointment length the config PINS, or null when the operator chose "let the AI decide" (no
// fixed value). When null, the model is expected to pass slotDurationMinutes per request; absent that,
// resolveSlotDuration falls back to the toolpack default.
function configuredSlotDuration(
  config: Record<string, unknown>,
): number | null {
  const v = config.slotDurationMinutes;
  return typeof v === "number" && Number.isFinite(v) && v > 0
    ? Math.round(v)
    : null;
}

function resolveSlotDuration(
  config: Record<string, unknown>,
  override?: number,
): number {
  return clampMinutes(
    override ?? configuredSlotDuration(config),
    MIN_GRAIN_MINUTES,
    MAX_SLOT_MINUTES,
    DEFAULT_SLOT_MINUTES,
  );
}

// The spacing between candidate start times is the OPERATOR's, always: it takes no argument, because
// unlike the duration there is no "let the AI choose" for it in the console — a config without the key
// means the operator never made the choice, not that they delegated it. A grid the model redefines per
// call offers a start time the business does not sell (a school running 1h visits on the half hour had
// 14:15 offered, and honoured, because the model sent granularityMinutes: 15).
function resolveSlotGranularity(config: Record<string, unknown>): number {
  return clampMinutes(
    config.slotGranularityMinutes,
    MIN_GRAIN_MINUTES,
    MAX_GRANULARITY_MINUTES,
    DEFAULT_GRANULARITY_MINUTES,
  );
}

function resolveMinLead(config: Record<string, unknown>): number {
  const { min, max } = CALENDAR_CONFIG_RANGES.minLeadMinutes;
  return clampMinutes(config.minLeadMinutes, min, max, 0);
}

// The integration's chosen availability schedule (a BusinessHours id), bound to config. Null ⇒ the
// availability tool treats the schedule as "always on".
function resolveBusinessHoursId(
  config: Record<string, unknown>,
): string | null {
  const v = config.businessHoursId;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// The service hours that bound the bookable slots. None configured, or none found, is always on, in
// the integration's timezone. Its timezone is the one the model reads and writes times in: the
// integration's own may differ, and an appointment answered in that one names another hour than the
// slot it was booked from.
async function resolveSchedule(
  config: Record<string, unknown>,
  ctx: ToolpackCtx,
): Promise<Schedule> {
  const id = resolveBusinessHoursId(config);
  const schedule = id ? await ctx.resolveBusinessHours?.(id) : null;
  return (
    schedule ?? {
      windows: [],
      exceptions: [],
      timezone: resolveTimeZone(config),
    }
  );
}

// One end of an event as an instant: a dateTime as written, an all-day date as its midnight in the
// calendar's zone. Null when it does not parse.
function timePoint(t: unknown, timeZone: string): number | null {
  if (!t || typeof t !== "object") return null;
  const o = t as Record<string, unknown>;
  if (typeof o.dateTime === "string") {
    const ms = Date.parse(o.dateTime);
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof o.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.date)) {
    const ms = zonedMidnightMs(o.date, timeZone);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

// The span an event OCCUPIES. Timed events parse as-is; an all-day `date` widens to local midnight
// in the calendar's timezone (Google's all-day end.date is already exclusive). Null for a
// zero-length event, which blocks nothing: an unreadable one never gets here, listRange refuses it.
//
// The all-day half is load-bearing: a holiday is the all-day shape.
function eventBusyWindow(
  ev: Record<string, unknown>,
  timeZone: string,
): { start: string; end: string } | null {
  const start = timePoint(ev.start, timeZone);
  const end = timePoint(ev.end, timeZone);
  if (start === null || end === null || end <= start) return null;
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  };
}

// Flattens a Calendar start/end object to a single string, as Google wrote it (dateTime or all-day
// date).
function flattenTime(t: unknown): string | null {
  if (!t || typeof t !== "object") return null;
  const o = t as Record<string, unknown>;
  if (typeof o.dateTime === "string") return o.dateTime;
  if (typeof o.date === "string") return o.date;
  return null;
}
// Which bookkeeping a call gets in the per-credential count. "write" is a Calendar change whose
// refusal says something about the credential (config health reads it); "invite" is the same
// change carrying a guest, whose refusal says only that inviting needs approval, and "without_guest"
// the write that repeats it after that refusal. "no_change" is an update to what the event already
// has, which Google runs without looking at any permission.
type CallKind = "read" | "write" | "invite" | "without_guest" | "no_change";

// One tools/call to Google's Calendar MCP server, counted against the integration's credential.
async function gcal(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  token: string,
  tool: string,
  args: Record<string, unknown>,
  kind: CallKind = "read",
  // Who the change goes out as, so its answer reaches that account's approval on record.
  caller?: CalendarCaller,
): Promise<GoogleMcpResult> {
  let record: GoogleMcpCallRecord | undefined;
  const assertSafe = ctx.assertSafe;
  const res = await callGoogleMcpTool({
    product: "calendar",
    tool,
    args,
    token,
    timeoutMs: TIMEOUT_MS,
    cap: MAX_RESPONSE_CHARS,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    ...(assertSafe
      ? {
          assertSafe: async (url: string) => {
            await assertSafe(url);
          },
        }
      : {}),
    onCall: (r) => {
      record = r;
    },
  });
  if (record) {
    // An accepted invite is an accepted write too, while a refused one says nothing about writes
    // without a guest, which is what the write-policy warning is about.
    const write =
      kind === "read" || (kind === "no_change" && res.ok)
        ? undefined
        : res.ok
          ? ({ ok: true } as const)
          : kind !== "invite" && res.kind === "approval_required"
            ? ({ ok: false, cause: "agent_policy" } as const)
            : undefined;
    ctx.onGoogleMcpUsage?.(sel.credentialRef, {
      record,
      ...(write ? { write } : {}),
      ...(kind === "invite" ? { guest: "asked" as const } : {}),
      ...(kind === "without_guest" ? { guest: "dropped" as const } : {}),
      ...(kind === "no_change" ? { unchanged: true } : {}),
      ...(caller && kind !== "read"
        ? {
            account: {
              sub: caller.googleSubject ?? null,
              email: caller.googleAccount,
              clientId: caller.oauthClientId ?? "",
            },
          }
        : {}),
    });
  }
  return res;
}

// What one tool call acts with: the bearer, and who it acts as (the integration's credential and
// the Google account that bearer belongs to). Resolved once per call, from one read of the
// credential, so a reconnect to another account in the middle of a call cannot record the booking
// under an account the event is not in.
interface Access {
  token: string | null;
  caller: CalendarCaller;
}

async function resolveAccess(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): Promise<Access> {
  const credentialRef = sel.credentialRef ?? null;
  if (!credentialRef) {
    return {
      token: null,
      caller: { credentialRef, googleAccount: null, googleSubject: null },
    };
  }
  if (ctx.resolveGoogleAccess) {
    const got = await ctx.resolveGoogleAccess(credentialRef);
    return {
      token: got?.token ?? null,
      caller: {
        credentialRef,
        googleAccount: got?.account ?? null,
        googleSubject: got?.subject ?? null,
        oauthClientId: got?.clientId ?? null,
      },
    };
  }
  return {
    token: await ctx.resolveCredential(credentialRef),
    caller: { credentialRef, googleAccount: null, googleSubject: null },
  };
}

const NOT_CONNECTED =
  "Google Calendar is not connected for this integration. Connect a Google account (Calendar scope) in the integration's credential.";

const NO_CONTACT =
  "This calendar action is only available inside a customer conversation (each customer only ever sees their own appointments). There is no contact in scope right now.";

const FOREIGN_EVENT =
  "That appointment is not associated with this customer, so it cannot be read or changed here.";

const ALTERED_EVENT =
  "That appointment has another title or another time in the calendar than the one this customer booked, so it could not be checked that it is still theirs. Nothing was changed, and calling this again gives the same answer. Do not book it again. Tell the customer the team will check it.";

// None of the calendars the integration allows holds the event any more. It was deleted, or moved to one
// it does not read, and Google answers the same for both.
export const NO_LONGER_STANDS =
  "That appointment no longer stands in the calendars this assistant reads, so there was nothing to change there. Whether it was cancelled is not known: do not tell the customer that it was. Say that it is no longer in the calendar and that the team will confirm it if they have any doubt.";

const CANCELLED_EVENT =
  "That appointment was already cancelled, so there is nothing to change.";

const OFF_LIST =
  "That appointment is on a calendar this integration no longer allows, so it cannot be changed here.";

export const PAST_EVENT =
  "That appointment's time has already passed, so there is nothing to change.";

// A closed record whose event stands: only a person in Google brings one back.
const BROUGHT_BACK =
  "That appointment was closed before, but its event stands in the calendar, so the team may have brought it back. Nothing was changed. Do not call this again for it now, the answer would be the same, and do not book it again. Tell the customer the team will confirm it.";

// The Workspace agent policy asked for a person's approval before a Calendar change, and an
// unattended agent has nobody to ask. Said to the model in full: nothing changed, and the customer
// must not be told otherwise.
// The refusal does not say why: a personal account has no admin, and a company account may have a
// policy, so the operator's sentence covers both.
const WRITE_NEEDS_APPROVAL =
  "Google refused to change the calendar: it requires a person's approval for this change, and this assistant cannot give it. Nothing was changed. Tell the customer it could not be done here and that the team will follow up. The operator opens the Google credential in the console, where a person can approve it under 'Calendar permissions', or uses a calendar shared with no one. On a Google Workspace account, the admin's policy for AI agents also decides.";

// The same refusal on a read: Google holds even a get_event on some calendars, one owned outside the
// Workspace among them. No change was asked for, so the model is not told that one was refused.
const READ_NEEDS_APPROVAL =
  "Google refused to let this calendar be read: it requires a person's approval for that, and this assistant cannot give it. Nothing was read or changed, and trying again gives the same answer. Tell the customer it could not be checked here and that the team will follow up. The operator fixes it by using a calendar the connected account owns. On a Google Workspace account, the admin's policy for AI agents also decides.";

// Not found, on a calendar this account cannot tell about: the event may still stand there.
const CANCEL_UNSURE =
  "Google did not find that appointment, but the connected account cannot tell whether it was removed: it may be on a calendar this account does not reach, or under a calendar id that has changed. It may still stand, so nothing was cancelled. Do not call this again for it now, the answer would be the same. Tell the customer the team will confirm the cancellation. The operator fixes it by checking which Google account is connected and which calendars are selected in the integration.";

// A create whose answer was lost and whose event could not be told apart from any other's.
const CREATE_UNSURE =
  "Google Calendar did not confirm this appointment: it may or may not have been booked. Do not call this tool again for it, and do not tell the customer that it was booked or that it failed. Tell the customer the team will check the calendar and confirm.";

// The same for a move or a confirmation.
const MISS_UNSURE =
  "Google did not find that appointment where it was booked, and that does not show it was removed: it may have been moved to another calendar, or be on one the connected account cannot read. It may still stand. Nothing was changed. Do not call this again for it now, the answer would be the same, and do not book it again. Tell the customer the team has to confirm it. The operator fixes it by checking which Google account is connected and which calendars are selected in the integration.";

// A move or a confirmation of a booking found standing on another allowed calendar.
const MOVED_EVENT =
  "The team moved that appointment to another calendar in Google, so it cannot be changed here and nothing was changed. It still stands. Do not call this again for it now, the answer would be the same, and do not book it again. Tell the customer the team will confirm it.";

// Another account than the one that booked it, with less access to the shared calendar.
const HIDDEN_EVENT =
  "The connected Google account sees that appointment without its details, so it cannot tell which one it is. Nothing was changed, and calling this again gives the same answer. Tell the customer the team will confirm it. The operator fixes it by giving the connected account full access to the calendar.";

const INVITE_NEEDS_APPROVAL =
  "Google requires a person's approval to invite this address, so the appointment was booked WITHOUT the calendar invite. Tell the customer no invite email is coming.";

const INVITE_BLOCKED =
  "A Google Workspace administrator's policy blocks this assistant from inviting this address, so the appointment was booked WITHOUT the calendar invite. Tell the customer no invite email is coming.";

const NOT_RECORDED =
  "The appointment stands in Google Calendar, but it could not be saved as this customer's, so you cannot list, move, confirm or cancel it later. Tell the customer it is booked, and that a staff member handles any change to it.";

const UNINVITE_NEEDS_APPROVAL =
  "the guest could not be removed from the event (Google requires a person's approval for it), so their calendar may still show the appointment, marked as cancelled";

const UNINVITE_BLOCKED =
  "the guest was not told: a Google Workspace administrator's policy blocks this assistant from removing them from the event, so their calendar may still show the appointment, marked as cancelled";

// A refusal that may be about the guest alone, which only the same change without the guest can tell.
// Google answered it, so the change did not happen: a lost answer is never one of these.
function guestRefusal(res: GoogleMcpResult): "approval" | "policy" | null {
  if (res.ok) return null;
  if (res.kind === "approval_required") return "approval";
  return res.kind === "admin_blocked" ? "policy" : null;
}

// What the model reads when Google answered with a failure. Each kind says whether retrying can help.
function failureFor(
  f: GoogleMcpFailure,
  action: string,
  kind: "read" | "write",
): ToolFailure {
  switch (f.kind) {
    case "unauthorized":
      return toolFailure(
        `Google rejected the connected account's credentials, so the calendar could not ${action}. The operator has to check the Google connection in the integration's credential; its connection test says which setup step is missing.`,
      );
    case "forbidden":
    case "admin_blocked":
      return toolFailure(
        `Google denied access to this calendar, so it could not ${action}. The connected account may have no access to it, or a Google Workspace policy blocks it.`,
      );
    case "approval_required":
      return toolFailure(
        kind === "read" ? READ_NEEDS_APPROVAL : WRITE_NEEDS_APPROVAL,
      );
    case "user_denied":
      return toolFailure(
        `The request was declined in Google, so the calendar could not ${action}.`,
      );
    case "rate_limited":
      return toolFailure(
        "Google Calendar is limiting requests right now. Try again shortly.",
      );
    case "unavailable":
      return toolFailure("Failed to reach Google Calendar. Try again shortly.");
    default:
      return toolFailure(
        `Google Calendar could not ${action}: ${clipText(f.message, 300)}`,
      );
  }
}

// get_event of a deleted event answers `isError` with this text, not `status: "cancelled"`.
const NOT_FOUND_RE = /could not be found|has been deleted|not found/i;
export function isNotFound(f: GoogleMcpFailure): boolean {
  return f.kind === "tool_error" && NOT_FOUND_RE.test(f.message);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

// An event object from a get/create/update answer, or null when the answer is not one.
// The event in a get_event answer. With `id`, only that event: an answer about another one, or no
// event at all, is unreadable, and nothing is taken from it (an account adopted, a record settled).
function eventOf(data: unknown, id?: string): Record<string, unknown> | null {
  const ev = asRecord(data);
  if (!ev || typeof ev.id !== "string") return null;
  return id === undefined || ev.id === id ? ev : null;
}

// The guests Google would email: every attendee that is not the calendar itself or a room.
function guestEmails(ev: Record<string, unknown>): string[] {
  const list = Array.isArray(ev.attendees) ? ev.attendees : [];
  const out: string[] = [];
  for (const a of list) {
    const r = asRecord(a);
    if (!r || typeof r.email !== "string") continue;
    if (r.self === true || r.organizer === true || r.resource === true)
      continue;
    out.push(r.email);
  }
  return out;
}

// The notification a change carries: guests are told, unless this turn may not speak.
function notificationLevel(
  ev: Record<string, unknown>,
  ctx: ToolpackCtx,
): Record<string, string> {
  if (guestEmails(ev).length === 0) return {};
  return { notificationLevel: mutedTurn(ctx) ? "NONE" : "ALL" };
}

// The Meet room of an event. Google's MCP server puts it at `conferenceData.videoEntryPoint.uri`,
// with the deprecated `conferenceUrl` beside it; it never sends the REST API's `hangoutLink`.
function meetLinkOf(ev: Record<string, unknown>): string | undefined {
  const video = asRecord(asRecord(ev.conferenceData)?.videoEntryPoint);
  if (typeof video?.uri === "string" && video.uri) return video.uri;
  if (typeof ev.conferenceUrl === "string" && ev.conferenceUrl)
    return ev.conferenceUrl;
  return undefined;
}

// Zod-optional but never optional in practice for the tools that ACT on one calendar: the arg is
// only EXPOSED when the integration allows several (calendarArgSchema), and then pickCalendarId
// requires one. The console's explanation of why it can be absent lives in the frontend, at
// `toolpackArgNote`.
const CALENDAR_ID_DESC =
  "Which calendar to act on: name or id of one of the calendars in `<allowed_calendars>`.";

// Availability is the ONE tool where omitting this is the default, and the arg description has to
// say so: the model decides whether to fill an optional field while reading the field, and "Which
// calendar to act on" there would read as an instruction to pick one.
const AVAILABILITY_CALENDAR_ID_DESC =
  'OPTIONAL, and usually omitted. Leave it out to search EVERY calendar in `<allowed_calendars>` at once, which is what answers "who is free first?" or "any <specialty> tomorrow?" in one call; each returned slot names the calendar that can take it. Pass it (name or id) ONLY when the customer has already chosen a professional, or when they asked about that one specifically.';

// A Calendar start/end as the model reads it: a timed one in the schedule's timezone, because Google
// answers in the calendar's own zone, which may be UTC. An all-day date stays a date.
function eventTime(t: unknown, timeZone: string): string | null {
  const raw = flattenTime(t);
  if (raw === null || !HAS_OFFSET_RE.test(raw)) return raw;
  try {
    return zonedIso(Date.parse(raw), timeZone);
  } catch {
    // NOTE: `timeZone` is free text in the config, and Intl throws on one it does not know. The
    // answer to a write already made cannot be lost to that.
    return raw;
  }
}

function projectEvent(ev: Record<string, unknown>, timeZone: string) {
  return {
    id: typeof ev.id === "string" ? ev.id : null,
    summary: typeof ev.summary === "string" ? ev.summary : null,
    start: eventTime(ev.start, timeZone),
    end: eventTime(ev.end, timeZone),
    htmlLink: typeof ev.htmlLink === "string" ? ev.htmlLink : undefined,
    // NOTE: the Meet room, THE link to hand the customer; htmlLink is only the event's calendar
    // page, useless to a lead without access to the calendar.
    meetLink: meetLinkOf(ev),
  };
}

// Runs `fn` over `items` with at most `n` in flight, keeping the input order in the result.
export async function mapPool<T, R>(
  items: T[],
  n: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, () => worker()),
  );
  return out;
}

// Tool input schemas (single source for both the runtime tool and the UI arg specs). Risk is
// declared in GCAL_TOOL_SPECS: reads are low, writing events is medium.
const LIST_EVENTS_SCHEMA = z.object({
  timeMin: z
    .string()
    .optional()
    .describe("Range start, ISO 8601 (e.g. 2026-06-20T00:00:00-03:00)."),
  timeMax: z
    .string()
    .optional()
    .describe("Range end, ISO 8601. A date alone includes that whole day."),
  maxResults: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      `Max appointments to return (default 10, max ${MAX_LIST_RESULTS}).`,
    ),
  calendarId: z.string().optional().describe(CALENDAR_ID_DESC),
});

const CHECK_AVAILABILITY_SCHEMA = z.object({
  timeMin: z
    .string()
    .describe(
      "Range start to search within, ISO 8601. Search at most 24h per call.",
    ),
  timeMax: z
    .string()
    .describe(
      "Range end to search within, ISO 8601. Must be within 24h of timeMin.",
    ),
  slotDurationMinutes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Appointment length in minutes. Pick it per request (e.g. 30 for a standard appointment, 60 for a longer one).",
    ),
  calendarId: z.string().optional().describe(AVAILABILITY_CALENDAR_ID_DESC),
});

const CREATE_EVENT_SCHEMA = z.object({
  summary: z.string().min(1).describe("Event title."),
  start: z
    .string()
    .min(1)
    .describe(
      "Start, ISO 8601 datetime with an offset (e.g. 2026-06-20T14:00:00-03:00). A bare date is refused: an appointment occupies a slot, not a whole day.",
    ),
  end: z.string().min(1).describe("End, same format as start."),
  description: z.string().max(2000).optional().describe("Event details."),
  calendarId: z.string().optional().describe(CALENDAR_ID_DESC),
  attendeeEmail: z
    .string()
    .optional()
    .describe(
      "The customer's email address, exactly as they gave it in this conversation, to send them the calendar invite. One address only; omit it when the customer has not given one.",
    ),
});

const UPDATE_EVENT_SCHEMA = z.object({
  eventId: z.string().min(1).describe("The event id to update."),
  summary: z.string().min(1).optional().describe("New title."),
  start: z.string().optional().describe("New start, ISO 8601 with an offset."),
  end: z.string().optional().describe("New end, same format as start."),
  description: z.string().max(2000).optional().describe("New details."),
  calendarId: z.string().optional().describe(CALENDAR_ID_DESC),
});

const CANCEL_EVENT_SCHEMA = z.object({
  eventId: z
    .string()
    .min(1)
    .describe("The event id to cancel (e.g. from calendar_list_events)."),
  calendarId: z.string().optional().describe(CALENDAR_ID_DESC),
});

const CONFIRM_APPOINTMENT_SCHEMA = z.object({
  eventId: z
    .string()
    .min(1)
    .describe(
      "The event id to mark as confirmed (e.g. from calendar_list_events).",
    ),
  calendarId: z.string().optional().describe(CALENDAR_ID_DESC),
});

const GCAL_TOOL_SPECS: ToolSpec[] = [
  { name: "calendar_list_events", schema: LIST_EVENTS_SCHEMA },
  { name: "calendar_check_availability", schema: CHECK_AVAILABILITY_SCHEMA },
  { name: "calendar_create_event", schema: CREATE_EVENT_SCHEMA },
  { name: "calendar_update_event", schema: UPDATE_EVENT_SCHEMA },
  { name: "calendar_cancel_event", schema: CANCEL_EVENT_SCHEMA },
  {
    name: "calendar_confirm_appointment",
    schema: CONFIRM_APPOINTMENT_SCHEMA,
  },
];

// How many records closed by the previous release one list call settles, nearest first. The rest
// wait for the next call: each is one get_event.
const MAX_CLOSED_READS = 10;

function bareTitle(summary: string): string {
  let t = summary.trim();
  while (t.startsWith(CONFIRMED_PREFIX.trim()))
    t = t.slice(CONFIRMED_PREFIX.trim().length).trim();
  return t;
}

// Whether the event is still the booking the record was closed on. Google's MCP server does not return
// the private property that named the customer, so it is matched by what the record kept: the start,
// and the title when there was one. An event cancelled in the calendar stays closed. When the start or
// the title differs (`altered`), a booking the team changed and a slot given to someone else look the
// same, so the team is asked instead of the booking being lost in silence. `unreadable` is a start or a
// title that did not come, as for an account that sees a private event without its details.
export function stillAsBooked(
  ev: Record<string, unknown>,
  row: Pick<LegacyClosedAppointment, "startAt" | "summary">,
): "stands" | "changed" | "unreadable" | "altered" {
  const start = timePoint(ev.start, "UTC");
  if (start === null) return "unreadable";
  // NOTE: The cancel mark on the title is enough here, busy or not: reopening is the one direction
  // that must not guess.
  if (titledCancelled(ev)) return "changed";
  if (start !== row.startAt.getTime()) return "altered";
  const hidden =
    ev.visibility === "private" || ev.visibility === "confidential";
  if (typeof ev.summary !== "string" && (row.summary !== null || hidden))
    return "unreadable";
  const title = typeof ev.summary === "string" ? ev.summary : "";
  // NOTE: A record that kept no title can only be matched on an event that has none either: a titled
  // one may be the same slot given to someone else.
  if (row.summary === null) return title.trim() === "" ? "stands" : "altered";
  return bareTitle(title) === bareTitle(row.summary) ? "stands" : "altered";
}

// Which of the contact's other live bookings at a closed record's start still hold it. The team
// moves bookings in Google without touching their record, so the record's start alone would keep the
// closed one waiting for good: `elsewhere` are the ones Google shows moved to another time,
// cancelled, or marked cancelled here. One that could not be read still holds the start, and
// `unread` says that nothing else does, so the caller answers a failed read, not another booking.
async function holdingStart(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  row: LegacyClosedAppointment,
): Promise<{ elsewhere: bigint[]; unread: boolean; held: boolean }> {
  const { readable, othersHold } = await legacyConflicts(
    ctx.tenantId,
    row.externalId,
    access.caller,
    access.allowed,
    ctx.base,
  );
  const read = await mapPool(
    readable,
    READ_CONCURRENCY,
    async (o): Promise<"elsewhere" | "holds" | "unread" | "held"> => {
      try {
        const res = await gcal(sel, ctx, access.token, "get_event", {
          calendarId:
            calendarOf(o, access.caller, access.allowed) ?? calendarId,
          eventId: o.externalId,
        });
        // NOTE: Not found is no failed read: the credential may hold another Google account
        // (readOwnedEvent says why), so the booking stands, and trying again changes nothing.
        if (!res.ok) {
          if (res.kind === "approval_required") return "held";
          return isNotFound(res) ? "holds" : "unread";
        }
        const ev = eventOf(res.data, o.externalId);
        if (!ev) return "unread";
        // A guest's copy says nothing of when the booking is now.
        if (!isEventItself(ev)) return "holds";
        await adoptCredential(ctx, access.caller, ev, o);
        if (ev.status === "cancelled" || titledCancelled(ev))
          return "elsewhere";
        const start = timePoint(ev.start, "UTC");
        if (start === null) return "unread";
        return start === row.startAt.getTime() ? "holds" : "elsewhere";
      } catch {
        return "unread";
      }
    },
  );
  return {
    elsewhere: readable
      .filter((_, i) => read[i] === "elsewhere")
      .map((o) => o.id),
    unread: read.includes("unread") && !read.includes("holds") && !othersHold,
    held: read.includes("held") && !read.includes("holds") && !othersHold,
  };
}

const hasEnded = (
  sel: IntegrationSelection,
  ev: Record<string, unknown>,
): boolean => {
  const w = eventBusyWindow(ev, resolveTimeZone(sel.config));
  return w !== null && Date.parse(w.end) <= Date.now();
};

// Where the event of a closed record is now. A /reset closes a record and leaves its event standing, and
// the team brings back, moves and renames events in Google, so the record alone never says that nothing
// stands. The record is taken back (`reopened`) only when a /reset closed it and the event is still as it
// was booked. Any other event that stands ahead is left to the team, and one cancelled, past or on no
// allowed calendar takes the mark of the /reset off.
// `gone` needs an answer of every allowed calendar. Without one it is `unsure`, or `failed` when it may
// answer later, and `held` is a read Google keeps for a person's approval. `unproven` never will
// (beyondProof): the list no longer tells it, and the mark stays. Never throws.
type ClosedOutcome =
  | "reopened"
  | "waiting"
  | "altered"
  | "moved"
  | "back"
  | "cancelled"
  | "gone"
  | "past"
  | "unsure"
  | "unproven"
  | "failed"
  | "held";
type ClosedRecord = Awaited<ReturnType<typeof closedAppointments>>[number];

async function readClosed(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  row: ClosedRecord,
): Promise<ClosedOutcome> {
  const { token, caller } = access;
  const settle = (
    outcome: "reopen" | "keep",
    elsewhere?: bigint[],
  ): Promise<boolean> =>
    settleLegacyClosedAppointment(
      ctx.tenantId,
      row.externalId,
      outcome,
      caller,
      ctx.base,
      elsewhere,
    );
  const over = async (outcome: "cancelled" | "gone" | "past") => {
    if (row.marked) await settle("keep");
    return outcome;
  };
  const isPast = (ev: Record<string, unknown>) => hasEnded(sel, ev);
  try {
    const res = await gcal(sel, ctx, token, "get_event", {
      calendarId,
      eventId: row.externalId,
    });
    if (!res.ok && !isNotFound(res))
      return res.kind === "approval_required" ? "held" : "failed";
    const ev = res.ok ? eventOf(res.data, row.externalId) : null;
    if (res.ok && !ev) return "failed";
    if (!ev || !isEventItself(ev)) {
      const moved = await findMovedEvent(
        sel,
        ctx,
        access,
        calendarId,
        row.externalId,
        ev !== null,
      );
      if (moved === "unsure") return "unsure";
      if (moved === "cancelled") return over("cancelled");
      if (moved !== "none") return isPast(moved.ev) ? over("past") : "moved";
      const gone = await missIsProof(sel, ctx, access, calendarId, row);
      if (gone === "proof") return over("gone");
      if (gone !== "unsure") return "failed";
      return beyondProof(row) ? "unproven" : "unsure";
    }
    if (titledCancelled(ev)) return over("cancelled");
    if (ev.status === "cancelled") return over("gone");
    if (isPast(ev)) return over("past");
    if (!row.marked) return typeof ev.summary === "string" ? "back" : "unsure";
    const read = stillAsBooked(ev, row);
    if (read === "altered") return "altered";
    if (read !== "stands") return "failed";
    const others = await holdingStart(sel, ctx, access, calendarId, row);
    // NOTE: A reopen that waits on another live booking of the contact at that start is still open.
    if (await settle("reopen", others.elsewhere)) return "reopened";
    if (others.held) return "held";
    return others.unread ? "failed" : "waiting";
  } catch (err) {
    logger.warn({ err }, "gcal: reading a closed appointment failed");
    return "failed";
  }
}

// What a call by id answers for a closed record that was not taken back.
const CLOSED_REFUSAL: Record<
  Exclude<ClosedOutcome, "reopened" | "failed" | "held">,
  string
> = {
  waiting:
    "This customer already has another appointment at that time, so this older one was not reopened. Work with the other one.",
  altered: ALTERED_EVENT,
  moved: MOVED_EVENT,
  back: BROUGHT_BACK,
  cancelled: CANCELLED_EVENT,
  gone: NO_LONGER_STANDS,
  past: PAST_EVENT,
  unsure: MISS_UNSURE,
  unproven: MISS_UNSURE,
};

// What a list says of the closed records it read, so that a booking that stands is never left out without
// a word. Google is not named as sure of anything it did not say.
const CLOSED_NOTE: Partial<Record<ClosedOutcome, string>> = {
  failed:
    "Some of this customer's earlier bookings could not be checked with Google Calendar yet, so this list may be missing one. Call again shortly if the one you need is not here.",
  unsure:
    "An earlier booking of this customer, closed before, was not found where it was booked. Whether it still stands could not be checked, so it is not in this list. Do not say the customer has nothing booked, and do not book it again. If it is the one the customer means, tell them the team will check it.",
  moved:
    "An earlier booking of this customer stands on another calendar, where the team moved it, and it is not in this list. Do not say the customer has nothing booked, and do not book it again. If it is the one the customer means, tell them the team will confirm it.",
  back: "An appointment of this customer that was closed before stands in the calendar, so the team may have brought it back, and it is not in this list. Do not say the customer has nothing booked, and do not book it again. If it is the one the customer means, tell them the team will confirm it.",
  altered:
    "An earlier booking of this customer has another title or another time in the calendar now, so it could not be checked that it is still theirs and it is not in this list. Do not say the customer has nothing booked, and do not book it again. If it may be the one the customer means, tell them the team will check it.",
  held: "Google requires a person's approval to read some of this customer's earlier bookings, so this list may be missing one, and calling again gives the same answer. If the one the customer means is not here, tell them the team will check it.",
};

// The appointment an id names, when it is THIS customer's, and the calendar it lives on. The record
// decides both: an event with no standing record of this contact is foreign whatever the calendar
// says, and a record that names its calendar is acted on there, whatever calendar the model passed.
async function resolveOwned(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Access,
  eventId: string,
  allowed: string[],
  labels: Record<string, string>,
  requested: string | undefined,
): Promise<
  | { owned: OwnedAppointment; calendarId: string }
  | { refusal: string }
  | { failure: ToolFailure }
> {
  if (ctx.contactDbId == null) return { refusal: NO_CONTACT };
  // NOTE: Before the ownership lookup: with no credential there is no account to match, and every
  // booking that names one would read as someone else's.
  if (!access.token) return { failure: toolFailure(NOT_CONNECTED) };
  const { caller } = access;
  let owned = await ownedAppointment(
    ctx.tenantId,
    ctx.contactDbId,
    eventId,
    caller,
    ctx.base,
  );
  if (!owned) {
    const [closed] = await closedAppointments(
      ctx.tenantId,
      ctx.contactDbId,
      { externalId: eventId },
      caller,
      ctx.base,
    );
    if (!closed) return { refusal: FOREIGN_EVENT };
    const at = calendarOf(closed, caller, allowed) ?? pinnedCalendarId(allowed);
    if (!at) return { refusal: MISS_UNSURE };
    if (!allowed.includes(at)) return { refusal: OFF_LIST };
    const outcome = await readClosed(
      sel,
      ctx,
      { token: access.token, caller, allowed },
      at,
      closed,
    );
    if (outcome === "held")
      return { failure: toolFailure(READ_NEEDS_APPROVAL) };
    if (outcome === "failed")
      return {
        failure: toolFailure(
          "Google Calendar could not be read to check that appointment, so nothing was changed. Try again shortly.",
        ),
      };
    if (outcome !== "reopened") return { refusal: CLOSED_REFUSAL[outcome] };
    owned = await ownedAppointment(
      ctx.tenantId,
      ctx.contactDbId,
      eventId,
      caller,
      ctx.base,
    );
  }
  if (!owned) return { refusal: FOREIGN_EVENT };
  const recorded = calendarOf(owned, caller, allowed);
  if (recorded) {
    if (!allowed.includes(recorded)) {
      return { refusal: OFF_LIST };
    }
    return { owned, calendarId: recorded };
  }
  const pick = pickCalendarId(allowed, labels, requested);
  if ("error" in pick) return { refusal: pick.error };
  return { owned, calendarId: pick.id };
}

// The event as Google holds it now. One Google reports cancelled retires the local record (it is
// this customer's, the caller checked) and answers `gone`. One Google cannot find answers `gone` and
// leaves the record alone: a credential reconnected to another Google account cannot find any event
// of the first, and retiring on that would lose bookings that still stand. So does a guest's copy, which
// is not the booking: `copy` says the event is on some other calendar.
async function readOwnedEvent(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  token: string,
  calendarId: string,
  eventId: string,
  action: string,
  owned: OwnedAppointment,
  caller: CalendarCaller,
): Promise<
  | { ok: true; ev: Record<string, unknown> }
  | { ok: false; gone: true; cancelled: boolean; copy: boolean }
  | { ok: false; gone: false; failure: ToolFailure }
> {
  let res: GoogleMcpResult;
  try {
    res = await gcal(sel, ctx, token, "get_event", { calendarId, eventId });
  } catch (err) {
    logger.warn({ err }, "gcal: get_event failed");
    return {
      ok: false,
      gone: false,
      failure: toolFailure(
        "Failed to reach Google Calendar. Try again shortly.",
      ),
    };
  }
  if (!res.ok) {
    if (isNotFound(res))
      return { ok: false, gone: true, cancelled: false, copy: false };
    return { ok: false, gone: false, failure: failureFor(res, action, "read") };
  }
  const ev = eventOf(res.data, eventId);
  if (!isEventItself(ev))
    return { ok: false, gone: true, cancelled: false, copy: true };
  if (ev && hiddenFromOther(ev, owned, caller))
    return { ok: false, gone: false, failure: toolFailure(HIDDEN_EVENT) };
  if (ev) await adoptCredential(ctx, caller, ev, owned);
  // NOTE: An appointment titled as cancelled is as gone as a deleted one, whoever wrote the mark: a
  // confirm or a move on it would bring back a time the customer gave up.
  if (!ev || ev.status === "cancelled" || titledCancelled(ev)) {
    if (ev) {
      await ctx.cancelAppointment?.(eventId);
      return { ok: false, gone: true, cancelled: true, copy: false };
    }
    return {
      ok: false,
      gone: false,
      failure: toolFailure("Google Calendar returned an unexpected response."),
    };
  }
  return { ok: true, ev };
}

// What a record says of its event, standing or closed.
type RecordedEvent = Pick<
  OwnedAppointment,
  "externalId" | "calendarId" | "googleAccount" | "googleSubject"
>;

// What one tool call reads Google with. `answers` keeps whether each calendar can be read, so a list that
// looks for many events asks each calendar once.
interface Reading {
  token: string;
  caller: CalendarCaller;
  allowed: string[];
  answers?: Map<string, ReturnType<typeof askCalendar>>;
}

// Whether this account can read a calendar at all, which a "not found" for one event does not say.
function calendarAnswers(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
): ReturnType<typeof askCalendar> {
  const known = access.answers?.get(calendarId);
  if (known) return known;
  const asked = askCalendar(sel, ctx, access.token, calendarId);
  access.answers?.set(calendarId, asked);
  return asked;
}

async function askCalendar(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  token: string,
  calendarId: string,
): Promise<true | "not-found" | { failure: ToolFailure }> {
  let res: GoogleMcpResult;
  try {
    const now = Date.now();
    res = await gcal(sel, ctx, token, "list_events", {
      calendarId,
      startTime: new Date(now).toISOString(),
      endTime: new Date(now + 60_000).toISOString(),
      pageSize: 1,
    });
  } catch (err) {
    logger.warn(
      { err },
      "gcal: reading the calendar of a missing event failed",
    );
    return {
      failure: toolFailure(
        "Failed to reach Google Calendar. Try again shortly.",
      ),
    };
  }
  if (!res.ok)
    return isNotFound(res)
      ? "not-found"
      : { failure: failureFor(res, "read the calendar", "read") };
  // Google leaves `events` out of an empty list.
  const data = asRecord(res.data);
  if (!data || !Array.isArray(data.events ?? []))
    return {
      failure: failureFor(UNREADABLE_LIST, "read the calendar", "read"),
    };
  return true;
}

// Where an event its recorded calendar does not hold is now, among the other calendars the
// integration allows: the team moves a booking to another professional's calendar in Google, which
// keeps its id. `none` only when every one of them was read, and `restRead` says whether all the
// calendars besides the one that holds it were. `cancelled` is one found there marked as cancelled, with
// nothing standing on the others. A guest's copy is not the booking, and says nothing of
// where it is, so `none` is never the answer when the recorded calendar has one (`copy`).
async function findMovedEvent(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  eventId: string,
  copy: boolean,
): Promise<
  | { calendarId: string; ev: Record<string, unknown>; restRead: boolean }
  | "cancelled"
  | "none"
  | "unsure"
> {
  const { token, caller, allowed } = access;
  const known = new Set([calendarKeyOf(calendarId, caller) ?? calendarId]);
  const others = allowed.filter((id) => {
    const key = calendarKeyOf(id, caller) ?? id;
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  const reads = await mapPool(
    others,
    READ_CONCURRENCY,
    async (
      id,
    ): Promise<Record<string, unknown> | "cancelled" | "none" | "unsure"> => {
      try {
        const res = await gcal(sel, ctx, token, "get_event", {
          calendarId: id,
          eventId,
        });
        if (res.ok) {
          const ev = eventOf(res.data, eventId);
          if (!ev || !isEventItself(ev)) return "unsure";
          if (ev.status === "cancelled") return "none";
          if (titledCancelled(ev)) return "cancelled";
          // Without its title it cannot be told from one already cancelled.
          if (typeof ev.summary !== "string") return "unsure";
          return ev;
        }
        if (!isNotFound(res)) return "unsure";
        return (await calendarAnswers(sel, ctx, access, id)) === true
          ? "none"
          : "unsure";
      } catch (err) {
        logger.warn({ err }, "gcal: looking for a moved event failed");
        return "unsure";
      }
    },
  );
  const found = reads.flatMap((ev, i) =>
    typeof ev === "string" ? [] : [{ calendarId: others[i] as string, ev }],
  );
  if (found.length === 1 && found[0])
    return { ...found[0], restRead: !reads.includes("unsure") };
  if (found.length > 0 || reads.includes("unsure")) return "unsure";
  if (reads.includes("cancelled")) return "cancelled";
  return copy ? "unsure" : "none";
}

// Where a booking stands, for a listing: on another allowed calendar, cancelled or gone, or not known.
async function traceMissing(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  owned: RecordedEvent,
  copy: boolean,
): Promise<
  { calendarId: string; ev: Record<string, unknown> } | "gone" | "unsure"
> {
  const moved = await findMovedEvent(
    sel,
    ctx,
    access,
    calendarId,
    owned.externalId,
    copy,
  );
  if (moved === "cancelled") return "gone";
  if (moved !== "none") return moved;
  const gone = await missIsProof(sel, ctx, access, calendarId, owned);
  return gone === "proof" ? "gone" : "unsure";
}

// Where the events of standing records are that the list did not read: recorded on the other calendars, or
// past the ones it reads at once. `moved` stand on the calendar being listed now, `here` were recorded on
// it. `seen` hears what each event says, or null when it is gone.
async function readStanding(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  rows: StandingAppointment[],
  seen: (row: StandingAppointment, ev: Record<string, unknown> | null) => void,
): Promise<{
  moved: Array<Record<string, unknown>>;
  here: Array<Record<string, unknown>>;
  unsure: boolean;
}> {
  const { token, caller, allowed } = access;
  const moved: Array<Record<string, unknown>> = [];
  const here: Array<Record<string, unknown>> = [];
  let unsure = false;
  await mapPool(rows, READ_CONCURRENCY, async (row) => {
    try {
      const recorded = calendarOf(row, caller, allowed) ?? calendarId;
      const res = await gcal(sel, ctx, token, "get_event", {
        calendarId: recorded,
        eventId: row.externalId,
      });
      const ev = res.ok ? eventOf(res.data, row.externalId) : null;
      if (res.ok ? !ev : !isNotFound(res)) {
        unsure = true;
        return;
      }
      if (ev && isEventItself(ev)) {
        if (hiddenFromOther(ev, row, caller)) {
          unsure = true;
          return;
        }
        await adoptCredential(ctx, caller, ev, row);
        const over = ev.status === "cancelled" || titledCancelled(ev);
        seen(row, over ? null : ev);
        if (!over && recorded === calendarId) here.push(ev);
        return;
      }
      const at = await traceMissing(sel, ctx, access, recorded, row, res.ok);
      if (at === "unsure") unsure ||= !beyondProof(row);
      else seen(row, at === "gone" ? null : at.ev);
      if (typeof at !== "string" && at.calendarId === calendarId)
        moved.push(at.ev);
    } catch (err) {
      logger.warn({ err }, "gcal: looking for a standing event failed");
      unsure = true;
    }
  });
  return { moved, here, unsure };
}

// What to answer when a move, a confirmation or an older booking's check does not find its event:
// that it no longer stands, only when that is proven.
async function answerMissing(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  owned: RecordedEvent,
  copy: boolean,
): Promise<string | ToolFailure> {
  const moved = await findMovedEvent(
    sel,
    ctx,
    access,
    calendarId,
    owned.externalId,
    copy,
  );
  if (moved === "cancelled") return CANCELLED_EVENT;
  if (moved !== "none")
    return moved !== "unsure" && moved.restRead ? MOVED_EVENT : MISS_UNSURE;
  const gone = await missIsProof(sel, ctx, access, calendarId, owned);
  if (gone === "proof") return NO_LONGER_STANDS;
  return gone === "unsure" ? MISS_UNSURE : gone.failure;
}

// On `primary`, of an account the record does not name: "not found" there may be another account's answer.
export const unnamedPrimary = (row: RecordedEvent): boolean =>
  row.googleAccount === null &&
  row.googleSubject === null &&
  (row.calendarId ?? "primary") === "primary";

// One Google does not find and never will prove gone. Past CLOSED_READ_DAYS it is no longer told, or its
// customer would hear of it on every list, forever.
export const beyondProof = (row: RecordedEvent & { startAt: Date }): boolean =>
  unnamedPrimary(row) && row.startAt <= closedSince();

// Whether "not found" for a record's event proves it was removed. Google answers get_event with the
// same text for a deleted event and for a calendar the account cannot read (measured live), so the
// calendar itself is read. Two ids prove nothing even when they answer: `primary` is another calendar
// under each account, unless the record names this one, and the old id of a renamed primary calendar
// may be someone else's by now. The account's own email may be such an old id too, since the
// credential keeps the email of its consent: there, `primary` has to miss the event as well.
async function missIsProof(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: Reading,
  calendarId: string,
  owned: RecordedEvent,
): Promise<"proof" | "unsure" | { failure: ToolFailure }> {
  const { token, caller } = access;
  const renamed = renamedPrimary(owned, caller);
  if (renamed && renamed !== calendarId) return "unsure";
  if (unnamedPrimary(owned)) return "unsure";
  const answers = await calendarAnswers(sel, ctx, access, calendarId);
  if (answers !== true)
    return answers === "not-found" ? "unsure" : { failure: answers.failure };
  if (calendarId !== caller.googleAccount) return "proof";
  let res: GoogleMcpResult;
  try {
    res = await gcal(sel, ctx, token, "get_event", {
      calendarId: "primary",
      eventId: owned.externalId,
    });
  } catch (err) {
    logger.warn({ err }, "gcal: reading the primary calendar failed");
    return {
      failure: toolFailure(
        "Failed to reach Google Calendar. Try again shortly.",
      ),
    };
  }
  if (!res.ok)
    return isNotFound(res)
      ? "proof"
      : { failure: failureFor(res, "read the calendar", "read") };
  return eventOf(res.data, owned.externalId)?.status === "cancelled"
    ? "proof"
    : "unsure";
}

// A record that does not yet name its credential or account, whose event this call just read, is
// this caller's.
async function adoptCredential(
  ctx: ToolpackCtx,
  caller: CalendarCaller,
  ev: Record<string, unknown>,
  owned: Pick<
    OwnedAppointment,
    "externalId" | "credentialRef" | "googleAccount" | "googleSubject"
  >,
): Promise<void> {
  // NOTE: An event that comes without its title may be seen through a limited access to a shared
  // calendar. Binding to that account would lock out the one that booked it.
  if (typeof ev.summary !== "string") return;
  if (
    (owned.credentialRef || !caller.credentialRef) &&
    (owned.googleAccount || !caller.googleAccount) &&
    (owned.googleSubject || !caller.googleSubject)
  )
    return;
  await adoptAppointmentCredential(
    ctx.tenantId,
    owned.externalId,
    caller,
    ctx.base,
  );
}

function buildListEventsTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  return failableTool(
    async (input: {
      timeMin?: string;
      timeMax?: string;
      maxResults?: number;
      calendarId?: string;
    }) => {
      if (ctx.contactDbId == null) return didNothing(NO_CONTACT);
      const { token, caller } = await resolveAccess(sel, ctx);
      if (!token) return toolFailure(NOT_CONNECTED);
      const pick = pickCalendarId(allowed, labels, input.calendarId);
      if ("error" in pick) return didNothing(pick.error);
      const calendarId = pick.id;
      const { timezone } = await resolveSchedule(sel.config, ctx);
      const minMs = input.timeMin
        ? rangeBoundMs(input.timeMin, timezone, "start")
        : null;
      const maxMs = input.timeMax
        ? rangeBoundMs(input.timeMax, timezone, "end")
        : null;
      if (
        (minMs !== null && Number.isNaN(minMs)) ||
        (maxMs !== null && Number.isNaN(maxMs))
      ) {
        return didNothing("timeMin and timeMax must be ISO 8601 timestamps.");
      }
      const limit = Math.min(
        Math.max(input.maxResults ?? 10, 1),
        MAX_LIST_RESULTS,
      );
      // The candidates come from THIS contact's records, never from the calendar: a listing of the
      // calendar would be the other customers' appointments to filter out. The range is applied to
      // the live event, because staff can move an appointment in Google without touching the record,
      // and the recorded start only orders the reads, nearest the range first.
      const unplaced = pinnedCalendarId(allowed) === calendarId;
      const access: Reading = { token, caller, allowed, answers: new Map() };
      // Closed records of every allowed calendar, whichever one is listed: the team may have moved the
      // event to this one. One past the batch, to know whether any are left for a later call.
      const closed = await closedAppointments(
        ctx.tenantId,
        ctx.contactDbId,
        {
          calendarIds: allowed,
          includeUnplaced: unplaced,
          limit: MAX_CLOSED_READS + 1,
        },
        caller,
        ctx.base,
      );
      const read = closed.slice(0, MAX_CLOSED_READS);
      await markAppointmentsRead(
        ctx.tenantId,
        read.map((row) => row.externalId),
        ctx.base,
      );
      const outcomes = new Set<ClosedOutcome>(
        await mapPool(read, READ_CONCURRENCY, (row) =>
          readClosed(
            sel,
            ctx,
            access,
            calendarOf(row, caller, allowed) ?? calendarId,
            row,
          ),
        ),
      );
      if (closed.length > read.length) outcomes.add("failed");
      const all = await ownedAppointments(
        ctx.tenantId,
        ctx.contactDbId,
        [calendarId],
        unplaced,
        caller,
        ctx.base,
      );
      const distance = (iso: string) => {
        const ms = Date.parse(iso);
        if (Number.isNaN(ms)) return 0;
        if (minMs !== null && ms < minMs) return minMs - ms;
        if (maxMs !== null && ms >= maxMs) return ms - maxMs;
        return 0;
      };
      // Asked for: ahead, or inside the range. Any other is looked for until Google confirms that its event
      // ended or is gone (`ended_at`), since the team may have moved it to a later time.
      const bounded = minMs !== null || maxMs !== null;
      const wanted = (r: StandingAppointment) =>
        Date.parse(r.startIso) > Date.now() ||
        (bounded && distance(r.startIso) === 0);
      const pending = (r: StandingAppointment) => wanted(r) || !isEnded(r);
      const rows = all
        .map((r) => ({ r, d: distance(r.startIso) }))
        .sort(
          (a, b) => Number(pending(b.r)) - Number(pending(a.r)) || a.d - b.d,
        )
        .slice(0, MAX_LIST_READS)
        .map(({ r }) => r);
      const ended: StandingAppointment[] = [];
      const notEnded: StandingAppointment[] = [];
      const seen = (
        r: StandingAppointment,
        ev: Record<string, unknown> | null,
      ) => {
        const over = ev === null || hasEnded(sel, ev);
        if (over !== isEnded(r)) (over ? ended : notEnded).push(r);
      };
      // The ones to read now. One left for a later call is told, unless it was tried and is beyond proof.
      const readNow = async (from: StandingAppointment[], left: () => void) => {
        const now = nextToRead(from, wanted, MAX_TRACED);
        await markAppointmentsRead(
          ctx.tenantId,
          now.map((r) => r.externalId),
          ctx.base,
        );
        if (
          from.some(
            (r) =>
              !now.includes(r) && !(beyondProof(r) && r.updatedAt > r.startAt),
          )
        )
          left();
        return now;
      };
      const missing = new Map<StandingAppointment, boolean>();
      let live: Array<Record<string, unknown> | null>;
      let hidden = false;
      try {
        live = await mapPool(rows, READ_CONCURRENCY, async (r) => {
          const res = await gcal(sel, ctx, token, "get_event", {
            calendarId,
            eventId: r.externalId,
          });
          if (res.ok) {
            const ev = eventOf(res.data, r.externalId);
            if (!isEventItself(ev)) {
              if (pending(r)) missing.set(r, true);
              return null;
            }
            if (ev && hiddenFromOther(ev, r, caller)) {
              hidden = true;
              return null;
            }
            if (ev) await adoptCredential(ctx, caller, ev, r);
            // NOTE: Another event, or none, in the answer: the list has to say one is missing.
            else outcomes.add("failed");
            if (!ev) return null;
            if (ev.status !== "cancelled" && !titledCancelled(ev)) {
              seen(r, ev);
              return ev;
            }
          } else if (!isNotFound(res)) {
            throw res;
          } else {
            // NOTE: Not found never retires the record: the credential may now hold another Google
            // account (readOwnedEvent says why). It is looked for below, never dropped in silence.
            if (pending(r)) missing.set(r, false);
            return null;
          }
          // NOTE: Cancelled in the calendar: the record stops standing here too, or it keeps its
          // reminders and keeps holding a place in this nearest-50 window.
          await ctx.cancelAppointment?.(r.externalId);
          return null;
        });
      } catch (err) {
        if (err && typeof err === "object" && "kind" in err) {
          return failureFor(
            err as GoogleMcpFailure,
            "list the appointments",
            "read",
          );
        }
        logger.warn({ err }, "gcal: list events request failed");
        return toolFailure(
          "Failed to reach Google Calendar. Try again shortly.",
        );
      }
      const movedTo = new Map<string, string>();
      const movedEvents: Array<Record<string, unknown>> = [];
      const addMoved = (ev: Record<string, unknown>, to: string) => {
        if (typeof ev.id !== "string" || movedTo.has(ev.id)) return;
        movedTo.set(ev.id, labels[to] ?? to);
        movedEvents.push(ev);
      };
      let unfound = false;
      // One at a time: each trace already reads the other calendars at once.
      for (const row of await readNow([...missing.keys()], () => {
        unfound = true;
      })) {
        const at = await traceMissing(
          sel,
          ctx,
          access,
          calendarOf(row, caller, allowed) ?? calendarId,
          row,
          missing.get(row) === true,
        );
        if (at === "unsure") unfound ||= !beyondProof(row);
        else seen(row, at === "gone" ? null : at.ev);
        if (typeof at !== "string") addMoved(at.ev, at.calendarId);
      }
      const hereKey = calendarKeyOf(calendarId, caller) ?? calendarId;
      const otherCalendars = allowed.filter(
        (id) => (calendarKeyOf(id, caller) ?? id) !== hereKey,
      );
      const mine = new Set(all.map((r) => r.externalId));
      const recordedElsewhere =
        otherCalendars.length === 0
          ? []
          : await ownedAppointments(
              ctx.tenantId,
              ctx.contactDbId,
              otherCalendars,
              false,
              caller,
              ctx.base,
            );
      const unread = [
        ...all.filter((r) => !rows.includes(r)),
        ...recordedElsewhere.filter((r) => !mine.has(r.externalId)),
      ].filter(pending);
      const found = await readStanding(
        sel,
        ctx,
        access,
        calendarId,
        await readNow(unread, () => outcomes.add("failed")),
        seen,
      );
      for (const ev of found.moved) addMoved(ev, calendarId);
      if (found.unsure) unfound = true;
      await noteEnded(ctx, ended, true);
      await noteEnded(ctx, notEnded, false);
      const owned = [...live, ...found.here, ...movedEvents]
        .filter((e): e is Record<string, unknown> => e !== null)
        .filter((e) => {
          const w = eventBusyWindow(e, resolveTimeZone(sel.config));
          if (!w) return true;
          if (minMs !== null && Date.parse(w.end) <= minMs) return false;
          if (maxMs !== null && Date.parse(w.start) >= maxMs) return false;
          return true;
        })
        .sort(
          (a, b) =>
            liveStartMs(a, resolveTimeZone(sel.config)) -
            liveStartMs(b, resolveTimeZone(sel.config)),
        )
        .slice(0, limit);
      const listed = owned.map((ev) => {
        const to = movedTo.get(String(ev.id));
        return {
          ...projectEvent(ev, timezone),
          ...(to ? { movedTo: to } : {}),
        };
      });
      const notes = [
        ...(all.some((r) => !rows.includes(r) && pending(r))
          ? [
              `Only the ${MAX_LIST_READS} recorded appointments nearest this range were checked. Narrow the range if the one you need is missing.`,
            ]
          : []),
        ...[...outcomes].flatMap((o) => CLOSED_NOTE[o] ?? []),
        ...(unfound
          ? [
              "Google did not find one of this customer's recorded appointments where it was booked, or a calendar could not be read, and that does not show it was removed: it may still stand. Do not say the customer has nothing booked, and do not book it again. If the one the customer means is not in this list, tell them the team has to confirm it.",
            ]
          : []),
        ...(listed.some((e) => "movedTo" in e)
          ? [
              "The team moved the appointment that has movedTo to that calendar in Google. It still stands and can be cancelled here, but any other change to it has to be confirmed by the team.",
            ]
          : []),
        ...(hidden
          ? [
              "The connected Google account sees one of this customer's appointments without its details, so it is not in this list, and calling again gives the same answer. Do not say the customer has nothing booked. Tell them the team will check it.",
            ]
          : []),
      ];
      return acted(
        JSON.stringify(
          notes.length > 0
            ? { appointments: listed, note: notes.join(" ") }
            : listed,
        ),
      );
    },
    {
      name: "calendar_list_events",
      description: withCalendarContext(
        `List THIS customer's own appointments on the calendar in a time range (each customer only ever sees their own). Holidays, closures, staff events and other customers' bookings are NEVER visible here, so an empty result does NOT mean the calendar is free; use calendar_check_availability to know what is actually bookable. Returns each appointment's id, summary, start and end. Use ISO 8601 timestamps (with offset) for the range.`,
        calendarContextXml(allowed, labels),
      ),
      schema: calendarArgSchema(LIST_EVENTS_SCHEMA, allowed),
    },
  );
}

// The live start as a number, for ordering a listing; an unreadable start sorts last.
function liveStartMs(ev: Record<string, unknown>, timeZone: string): number {
  const ms = Date.parse(eventBusyWindow(ev, timeZone)?.start ?? "");
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

// A busy interval, as both the booking-calendar reader and the blocking-calendar reader express it.
type BusyWindow = { start: string; end: string };

// Google's list_events returns only DEFAULT, OUT_OF_OFFICE, FOCUS_TIME and FROM_GMAIL when no
// type is named, so a busy working-location block or birthday would never be read. Whether each
// one takes its time is then decided by its own availability, like any other event.
const EVERY_EVENT_TYPE = [
  "DEFAULT",
  "OUT_OF_OFFICE",
  "FOCUS_TIME",
  "WORKING_LOCATION",
  "BIRTHDAY",
  "FROM_GMAIL",
];

// An IANA zone this runtime can compute with: a calendar's zone Google sends but Intl does not
// know is not one to read dates in.
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Whether an event names when it happens. A zero-length event does, and takes no time.
function hasTimes(ev: Record<string, unknown>): boolean {
  const start = timePoint(ev.start, "UTC");
  const end = timePoint(ev.end, "UTC");
  // NOTE: A zero-length event is Google's and legitimate (it blocks nothing). One that ends before
  // it starts, or whose time does not parse, cannot be judged, and skipping it would offer its slot.
  return start !== null && end !== null && end >= start;
}

const UNREADABLE_LIST: GoogleMcpFailure = {
  ok: false,
  kind: "protocol",
  message: "Google Calendar returned an unexpected response.",
  httpStatus: null,
};

// Every event of one calendar overlapping a range, page by page. `tooMany` when the range holds
// more than MAX_LIST_PAGES pages: reading only part of it could offer a slot that is taken.
async function listRange(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  token: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
  timeZone: string,
): Promise<
  // `timeZone` is the calendar's own, which is the zone its all-day dates are days of.
  | { ok: true; events: Record<string, unknown>[]; timeZone: string }
  | { ok: false; failure: GoogleMcpFailure }
  | { ok: false; tooMany: true }
> {
  const events: Record<string, unknown>[] = [];
  let calendarZone = timeZone;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await gcal(sel, ctx, token, "list_events", {
      calendarId,
      // NOTE: No `timeZone` argument, here or in the writes: Google's MCP server ignores the offset
      // when one is given, which makes the repeated hour of a DST fallback ambiguous.
      startTime: zonedIso(Date.parse(timeMin), timeZone),
      endTime: zonedIso(Date.parse(timeMax), timeZone),
      eventType: EVERY_EVENT_TYPE,
      pageSize: 250,
      orderBy: "startTime",
      ...(pageToken ? { pageToken } : {}),
    });
    if (!res.ok) return { ok: false, failure: res };
    // Google leaves `events` out of an empty list, so its absence is an empty range. What
    // cannot be read (no object, `events` not a list, a live entry without times) makes the calendar
    // unreadable instead: read as free, it would offer a slot that is taken.
    const data = asRecord(res.data);
    const listed = data?.events ?? [];
    const page = Array.isArray(listed) ? listed.map(asRecord) : null;
    if (
      !data ||
      !page ||
      page.some((r) => !r || (r.status !== "cancelled" && !hasTimes(r)))
    ) {
      return { ok: false, failure: UNREADABLE_LIST };
    }
    for (const r of page) if (r) events.push(r);
    if (typeof data.timeZone === "string" && isValidTimeZone(data.timeZone))
      calendarZone = data.timeZone;
    if (typeof data.nextPageToken !== "string" || !data.nextPageToken) {
      return { ok: true, events, timeZone: calendarZone };
    }
    pageToken = data.nextPageToken;
  }
  return { ok: false, tooMany: true };
}

// Whether an event on a BOOKING calendar takes its time: Google's own "Busy". An event marked free
// (a freed cancellation, an all-day note) leaves the slot open, as the calendar shows it.
// An appointment the cancel tool kept and freed: marked and free together. A free event without
// the mark is an ordinary transparent closure, which a blocking calendar must still count.
function cancelledHere(ev: Record<string, unknown>): boolean {
  return (
    typeof ev.summary === "string" &&
    ev.summary.startsWith(CANCELLED_PREFIX) &&
    (ev.availability === "AVAILABILITY_FREE" ||
      ev.transparency === "transparent")
  );
}

// The mark on the title alone, busy or not: for the customer's own booking it is the cancellation, as
// it is for the reminder. Staff may write it by hand and leave the event busy, and then the calendar
// still shows the time taken, so what frees an hour stays cancelledHere.
function titledCancelled(ev: Record<string, unknown>): boolean {
  return (
    typeof ev.summary === "string" &&
    ev.summary.trim().startsWith(CANCELLED_PREFIX.trim())
  );
}

// An invitation the calendar's owner turned down: Google keeps the event on the calendar, and its own
// free/busy leaves the hour free.
function declinedByOwner(ev: Record<string, unknown>): boolean {
  const list = Array.isArray(ev.attendees) ? ev.attendees : [];
  return list.some((a) => {
    const r = asRecord(a);
    return r?.self === true && r.responseStatus === "declined";
  });
}

function takesTime(ev: Record<string, unknown>): boolean {
  if (ev.status === "cancelled") return false;
  if (declinedByOwner(ev)) return false;
  if (ev.transparency === "transparent") return false;
  if (ev.availability === "AVAILABILITY_FREE") return false;
  return true;
}

// The availability read, shared by the tool that answers "when can I come?" and the tools that
// WRITE the answer down, so both judge a requested time against the same busy windows.
// `timeZone` is the calendar's own, which its all-day events are days of.
type ReadCalendar = CalendarSource & { timeZone: string };

// The time of the appointment being moved, taken out of what its calendar holds, and nothing else: the
// hours of somebody else's event inside it stay taken. By id, so never by cutting its window. A calendar
// whose times come without one (an account that sees only free and busy) gives a single block with
// exactly its hours, and any other block may hold somebody else's.
function withoutOwn(
  taken: Array<{ ev: Record<string, unknown>; window: BusyWindow }>,
  moving: Record<string, unknown>,
  timeZone: string,
): BusyWindow[] {
  const others = taken.filter(
    ({ ev }) => ev.id !== moving.id && ev.recurringEventId !== moving.id,
  );
  // One that takes no time is not in the list, and a block with its hours is somebody else's.
  const own = takesTime(moving) ? eventBusyWindow(moving, timeZone) : null;
  const alike =
    own && others.length === taken.length
      ? others.filter(
          ({ ev, window }) =>
            typeof ev.id !== "string" &&
            window.start === own.start &&
            window.end === own.end,
        )
      : [];
  const mine = alike.length === 1 ? alike[0] : null;
  return others.filter((t) => t !== mine).map((t) => t.window);
}

type BusySources =
  | { ok: true; sources: ReadCalendar[]; unreadable: string[] }
  | { ok: false; refusal: string | ToolFailure };

async function readBusySources(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  calendarIds: string[],
  labels: Record<string, string>,
  timeMin: string,
  timeMax: string,
  timeZone: string,
  token: string,
  moving: Record<string, unknown> | null = null,
): Promise<BusySources> {
  // A calendar that could not be read is dropped, never carried with an empty busy list: empty busy
  // means "free all day", and offering a professional whose bookings we cannot see is a double
  // booking. Dropping it only under-offers, and the caller is told which ones went missing so the
  // reply can say so instead of pretending the clinic is smaller than it is.
  const reads = await mapPool(calendarIds, READ_CONCURRENCY, async (id) => {
    try {
      return await listRange(sel, ctx, token, id, timeMin, timeMax, timeZone);
    } catch (err) {
      logger.warn({ err }, "gcal: availability read failed");
      return {
        ok: false as const,
        failure: {
          ok: false as const,
          kind: "unavailable" as const,
          message: "request failed",
          httpStatus: null,
        },
      };
    }
  });
  const sources: ReadCalendar[] = [];
  const unreadable: string[] = [];
  let firstFailure: GoogleMcpFailure | null = null;
  for (const [i, r] of reads.entries()) {
    const id = calendarIds[i] as string;
    if (!r.ok) {
      unreadable.push(labels[id] ?? id);
      if ("failure" in r && !firstFailure) firstFailure = r.failure;
      continue;
    }
    const taken = r.events.flatMap((ev) => {
      const window = takesTime(ev) ? eventBusyWindow(ev, r.timeZone) : null;
      return window ? [{ ev, window }] : [];
    });
    // In the zone its busy window was built in: an all-day event is a day of the calendar's zone.
    const busy = moving
      ? withoutOwn(taken, moving, r.timeZone)
      : taken.map((t) => t.window);
    sources.push({
      calendarId: id,
      calendarLabel: labels[id] ?? null,
      busy,
      timeZone: r.timeZone,
    });
  }
  // NOTE: Nothing readable at all: an empty slot list would read as "fully booked", which sends the
  // customer away from a clinic that is open. Say we could not check instead, with Google's reason.
  if (sources.length === 0) {
    if (firstFailure && calendarIds.length === 1) {
      return {
        ok: false,
        refusal: failureFor(firstFailure, "read the availability", "read"),
      };
    }
    return {
      ok: false,
      refusal: toolFailure(
        `Availability cannot be verified right now: no configured calendar could be read (${unreadable.join(", ")}).${firstFailure ? ` ${failureFor(firstFailure, "read the availability", "read").message}` : ""}`,
      ),
    };
  }
  return { ok: true, sources, unreadable };
}

type BlockingRead =
  | { ok: true; windows: Array<{ id: string; windows: BusyWindow[] }> }
  | { ok: false; refusal: string | ToolFailure };

// Blocking calendars (holidays, closures) count as busy whatever Google calls them: all-day events
// (the typical holiday shape) default to "Free", which is exactly the calendar the operator expects
// to block. Only start/end are kept (no titles or attendees reach the model). Fail-closed: a
// blocking calendar we cannot read could be hiding a closure, so refusing beats offering a slot the
// operator explicitly blocked.
async function readBlockingWindows(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  blockingIds: string[],
  sources: CalendarSource[],
  timeMin: string,
  timeMax: string,
  timeZone: string,
  token: string,
): Promise<BlockingRead> {
  // Which blocking calendars have to be READ. A blocker is skipped only when the query covers
  // nothing but that same calendar: its own bookings already arrive as a booking source, and reading
  // it as a blocker would turn its transparent events into blocks of itself. With siblings in the
  // query it MUST be read, because a calendar can be operable and still carry closures its siblings
  // have to respect.
  const out: Array<{ id: string; windows: BusyWindow[] }> = [];
  const blocking = blockingIds.filter((id) =>
    sources.some((s) => s.calendarId !== id),
  );
  if (blocking.length > MAX_BLOCKING_CALENDARS) {
    return {
      ok: false,
      refusal: `Too many blocking calendars are configured (${blocking.length}; the limit is ${MAX_BLOCKING_CALENDARS}), so availability cannot be verified. Reduce the blocking calendars in the integration settings.`,
    };
  }
  if (blocking.length === 0) return { ok: true, windows: out };
  let reads: Awaited<ReturnType<typeof listRange>>[];
  try {
    reads = await mapPool(blocking, READ_CONCURRENCY, (id) =>
      listRange(sel, ctx, token, id, timeMin, timeMax, timeZone),
    );
  } catch (err) {
    logger.warn({ err }, "gcal: blocking calendars request failed");
    return {
      ok: false,
      refusal: toolFailure(
        "Failed to read a blocking calendar (holidays/closures), so availability cannot be verified right now. Try again shortly.",
      ),
    };
  }
  for (const [i, r] of reads.entries()) {
    if (!r.ok) {
      if ("tooMany" in r) {
        return {
          ok: false,
          refusal:
            "A blocking calendar has more events in this range than can be checked at once, so availability cannot be verified right now. Try a narrower range.",
        };
      }
      return {
        ok: false,
        refusal: toolFailure(
          `A blocking calendar (holidays/closures) could not be read, so availability cannot be verified right now. ${failureFor(r.failure, "read it", "read").message}`,
        ),
      };
    }
    const windows: BusyWindow[] = [];
    for (const ev of r.events) {
      if (ev.status === "cancelled" || cancelledHere(ev)) continue;
      const w = eventBusyWindow(ev, r.timeZone);
      if (w) windows.push(w);
    }
    out.push({ id: blocking[i] as string, windows });
  }
  return { ok: true, windows: out };
}

// Everything that counts as busy for ONE calendar over one range: its own bookings plus every
// blocking calendar except itself.
function busyForSource(
  source: CalendarSource,
  blockingWindows: Array<{ id: string; windows: BusyWindow[] }>,
): BusyWindow[] {
  return [
    ...source.busy,
    ...blockingWindows
      .filter((b) => b.id !== source.calendarId)
      .flatMap((b) => b.windows),
  ];
}

// What Google showed of these events, noted on their records. A note that fails never fails the call:
// the calendar already holds the answer, and a later read notes it again.
async function noteEnded(
  ctx: ToolpackCtx,
  rows: Parameters<typeof setAppointmentsEnded>[1],
  ended: boolean,
): Promise<void> {
  try {
    await setAppointmentsEnded(ctx.tenantId, rows, ended, ctx.base);
  } catch (err) {
    logger.warn({ err }, "gcal: noting whether an event ended failed");
  }
}

function buildCheckAvailabilityTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  const timeZone = resolveTimeZone(sel.config);
  const minLeadMinutes = resolveMinLead(sel.config);
  const blockingIds = resolveBlockingCalendarIds(sel.config);
  return failableTool(
    async (input: {
      timeMin: string;
      timeMax: string;
      slotDurationMinutes?: number;
      calendarId?: string;
    }) => {
      const schedule = await resolveSchedule(sel.config, ctx);
      const minMs = rangeBoundMs(input.timeMin, schedule.timezone, "start");
      const maxMs = rangeBoundMs(input.timeMax, schedule.timezone, "end");
      if (Number.isNaN(minMs) || Number.isNaN(maxMs) || maxMs <= minMs) {
        return didNothing(
          "Invalid range: provide ISO 8601 timeMin and timeMax, with timeMax after timeMin.",
        );
      }
      if (maxMs - minMs > MAX_AVAILABILITY_RANGE_MS) {
        return didNothing(
          `Please search at most 24 hours at a time. Narrow the range to a single day and call again for other days.${ALL_DAY_RE.test(input.timeMax.trim()) ? " A date alone as timeMax includes that whole day, so one day is the same date in timeMin and timeMax." : ""}`,
        );
      }
      // As instants, so nothing below reads a bound without an offset in the server's timezone.
      const timeMin = new Date(minMs).toISOString();
      const timeMax = new Date(maxMs).toISOString();
      const { token } = await resolveAccess(sel, ctx);
      if (!token) return toolFailure(NOT_CONNECTED);
      const pick = pickAvailabilityCalendars(allowed, labels, input.calendarId);
      if ("error" in pick) return didNothing(pick.error);
      const calendarIds = pick.ids;
      if (calendarIds.length > MAX_AGGREGATE_CALENDARS) {
        return didNothing(
          `Too many calendars are configured to search at once (${calendarIds.length}; the limit is ${MAX_AGGREGATE_CALENDARS}). Pass calendarId to check one calendar, or reduce the calendars in the integration settings.`,
        );
      }
      const read = await readBusySources(
        sel,
        ctx,
        calendarIds,
        labels,
        timeMin,
        timeMax,
        timeZone,
        token,
      );
      if (!read.ok) return refusedAs(read.refusal);
      const { sources, unreadable } = read;
      const blocked = await readBlockingWindows(
        sel,
        ctx,
        blockingIds,
        sources,
        timeMin,
        timeMax,
        timeZone,
        token,
      );
      if (!blocked.ok) return refusedAs(blocked.refusal);
      const blockingWindows = blocked.windows;
      const slots = computeAggregatedSlots({
        timeMin,
        timeMax,
        now: new Date(),
        schedule,
        sources: sources.map((src) => ({
          ...src,
          busy: busyForSource(src, blockingWindows),
        })),
        slotMinutes: resolveSlotDuration(sel.config, input.slotDurationMinutes),
        granularityMinutes: resolveSlotGranularity(sel.config),
        minLeadMinutes,
        // NOTE: Only when aggregating. The multiplication this bounds does not exist with one calendar,
        // and capping a single-calendar result would shorten a list operators already rely on.
        maxSlots:
          sources.length > 1 ? MAX_SLOT_ENTRIES : Number.POSITIVE_INFINITY,
      });
      // NOTE: A list of bookable start times (start/end ISO + a human label), each tagged with the calendar
      // that can take it. Empty ⇒ nothing free in range. `coveredUntil` appears only when the entry
      // ceiling stopped the search early, and is the timeMin to continue from.
      return acted(
        JSON.stringify({
          slots: slots.slots,
          timeZone: schedule.timezone,
          ...(slots.coveredUntil ? { coveredUntil: slots.coveredUntil } : {}),
          ...(unreadable.length > 0
            ? { unavailableCalendars: unreadable }
            : {}),
        }),
      );
    },
    {
      name: "calendar_check_availability",
      description: withCalendarContext(
        `Return ALL bookable appointment start times within a range, already honoring the service hours, existing bookings and any operator-designated blocking calendars such as holidays or closures (no appointment details are exposed). Each slot has start and end (local time in the returned timeZone, with its UTC offset), a human-readable label with that same local time, and the calendarId (plus calendarLabel) that can actually take it. With several calendars configured, OMIT calendarId to search all of them at once and answer "who is available first?" in a single call; pass calendarId only to restrict the search to one. Offer these to the customer and confirm one before creating the appointment, then pass that slot's start, end and calendarId unchanged when booking. If \`unavailableCalendars\` comes back, those calendars could not be read and their slots are missing from the list. If \`coveredUntil\` comes back, the search stopped early and that timestamp is the FIRST start time it did not cover: the list is NOT the whole range, so never conclude that later times are unavailable, and call again with timeMin set to that value to continue. Pass ISO 8601 timestamps for the range, and search AT MOST 24 hours per call (one day at a time — call again for other days). The configured appointment length is shown in \`<slot_duration>\` below — when preset="false", choose it yourself per request and pass slotDurationMinutes (e.g. 30 for a standard appointment, 60 for a longer one); when preset="true" the length is fixed by the business and there is no arg to change it. Offer the returned start times EXACTLY as they come back: never round them, shift them or invent times in between.`,
        slotDurationXml(sel.config),
        calendarContextXml(allowed, labels),
      ),
      schema: calendarArgSchema(
        slotDurationArgSchema(CHECK_AVAILABILITY_SCHEMA, sel.config),
        allowed,
      ),
    },
  );
}

const ALL_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

// The instant a Calendar start/end names, or null when it names a whole DAY or nothing readable.
//
// A value WITHOUT an offset is a local wall clock, and the zone that resolves it has to be the zone
// the model reads times in, the schedule's. `Date.parse` would read it in the SERVER's zone instead,
// so a UTC deployment serving a São Paulo calendar books "18:00" as 15:00.
function timedInstantMs(value: string, timeZone: string): number | null {
  const v = value.trim();
  if (ALL_DAY_RE.test(v)) return null;
  if (HAS_OFFSET_RE.test(v)) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  // A wall clock the timezone SKIPS (the spring-forward hour) names no instant. Refusing it is the
  // same rule as everywhere else here: this tool does not guess a timestamp, and an explicit offset
  // is always available to say exactly which side of the shift was meant.
  const { ms, exists } = zonedWallClock(v, timeZone);
  return exists && !Number.isNaN(ms) ? ms : null;
}

// One end of a listing's range: an instant as written, or a wall clock or a date in the zone the times
// the model reads are in. A date alone is the whole day: its first instant opens the range, and the
// next day's closes it. NaN when it is neither. An hour the zone skips still bounds a range.
function rangeBoundMs(
  value: string,
  timeZone: string,
  edge: "start" | "end",
): number {
  const v = value.trim();
  if (ALL_DAY_RE.test(v)) {
    return edge === "start"
      ? zonedMidnightMs(v, timeZone)
      : zonedWallClock(`${v}T24:00:00`, timeZone).ms;
  }
  if (HAS_OFFSET_RE.test(v)) return Date.parse(v);
  return zonedWallClock(v, timeZone).ms;
}

// A Calendar start/end the booking rule can judge: a real instant, not an all-day date. All-day is
// refused rather than exempted, since availability never offers a whole day and an exemption would
// be the one write that skips the rule.
const NOT_A_TIMED_EVENT =
  "An appointment needs a start and end time, not a whole day. Pass ISO 8601 timestamps with an offset (e.g. 2026-06-20T14:00:00-03:00).";
const UNREADABLE_TIME =
  "Start and end must be ISO 8601 timestamps with an offset (e.g. 2026-06-20T14:00:00-03:00).";

// The requested time is not one availability would have offered. The times that ARE bookable travel
// with the refusal: a bare "unavailable" makes the agent apologise and end the turn, while a list of
// real starts lets it propose one, and they cost nothing extra because the read that answered the
// question already covered the whole day.
function notBookableMessage(alternatives: Slot[]): string {
  if (alternatives.length === 0) {
    return "That time is not a bookable appointment slot, and nothing else is bookable that day. Call calendar_check_availability for another day and offer the customer a time from it.";
  }
  // The exact start/end travel with the label, in the same shape calendar_check_availability
  // returns. A label alone carries no year and no offset, and across a DST fallback two different
  // slots wear the same one — so a refusal that only named them would be asking the model to
  // reconstruct a timestamp this very tool refuses to guess at.
  return `That time is not a bookable appointment slot. These are: ${JSON.stringify(
    alternatives,
  )}. Offer one to the customer and pass its start and end back unchanged.`;
}

// The availability read failed, so whether the time is free is unknown. Writing anyway is the double
// booking this rule exists to prevent, so the write is refused and the reason is carried through.
function unverifiableMessage(
  refusal: string | ToolFailure,
): string | ToolFailure {
  const detail = refusal instanceof ToolFailure ? refusal.message : refusal;
  const text = `The appointment was not saved: availability cannot be verified right now. ${detail}`;
  return refusal instanceof ToolFailure ? toolFailure(text) : text;
}

// Judges a requested appointment against the same availability the read tool answers with, for ONE
// calendar over the local day that holds it. `moving` is the appointment being moved: its own booking
// comes back as busy, and a reschedule that did not leave it out would collide with itself.
async function judgeWrite(opts: {
  sel: IntegrationSelection;
  ctx: ToolpackCtx;
  token: string;
  calendarId: string;
  labels: Record<string, string>;
  timeZone: string;
  blockingIds: string[];
  schedule: Schedule;
  start: string;
  end: string;
  // The appointment being moved, whose own time is not in its way.
  moving: Record<string, unknown> | null;
}): Promise<{ ok: true } | { ok: false; refusal: string | ToolFailure }> {
  const startMs = timedInstantMs(opts.start, opts.schedule.timezone);
  const endMs = timedInstantMs(opts.end, opts.schedule.timezone);
  if (startMs === null || endMs === null) {
    const wholeDay =
      ALL_DAY_RE.test(opts.start.trim()) || ALL_DAY_RE.test(opts.end.trim());
    return {
      ok: false,
      refusal: wholeDay ? NOT_A_TIMED_EVENT : UNREADABLE_TIME,
    };
  }
  if (endMs <= startMs) {
    return {
      ok: false,
      refusal: "The appointment must end after it starts.",
    };
  }
  // The appointment length the operator sells: pinned by config when there is one, otherwise the
  // length the model asked for. Both go through resolveSlotDuration so the write is judged against
  // the very same clamping the availability answer was built with. Resolved BEFORE the read,
  // because it is what bounds the range the read asks Google for.
  const preset = configuredSlotDuration(opts.sel.config);
  const slotMinutes = resolveSlotDuration(
    opts.sel.config,
    preset === null ? (endMs - startMs) / 60_000 : undefined,
  );
  const window = bookingWindow(
    startMs,
    slotMinutes * 60_000,
    opts.schedule.timezone,
  );
  const read = await readBusySources(
    opts.sel,
    opts.ctx,
    [opts.calendarId],
    opts.labels,
    window.timeMin,
    window.timeMax,
    opts.timeZone,
    opts.token,
    opts.moving,
  );
  if (!read.ok)
    return { ok: false, refusal: unverifiableMessage(read.refusal) };
  const blocked = await readBlockingWindows(
    opts.sel,
    opts.ctx,
    opts.blockingIds,
    read.sources,
    window.timeMin,
    window.timeMax,
    opts.timeZone,
    opts.token,
  );
  if (!blocked.ok) {
    return { ok: false, refusal: unverifiableMessage(blocked.refusal) };
  }
  const source = read.sources[0] as ReadCalendar;
  const busy = busyForSource(source, blocked.windows);
  const verdict = judgeBooking({
    startMs,
    endMs,
    now: new Date(),
    schedule: opts.schedule,
    busy,
    slotMinutes,
    granularityMinutes: resolveSlotGranularity(opts.sel.config),
    minLeadMinutes: resolveMinLead(opts.sel.config),
  });
  if (verdict.bookable) return { ok: true };
  return { ok: false, refusal: notBookableMessage(verdict.alternatives) };
}

// Whether a write that did not answer with an event may have happened all the same. A refusal Google
// gave, or a request that never left, wrote nothing.
function mayHaveWritten(res: GoogleMcpResult): boolean {
  if (res.ok) return eventOf(res.data) === null;
  if (res.unsent) return false;
  if (res.kind === "unavailable") return true;
  return (
    res.kind === "protocol" &&
    !(res.httpStatus !== null && res.httpStatus >= 400 && res.httpStatus < 500)
  );
}

// Every change to an event goes through here: its record says so before Google is asked
// (intendMcpWrite), and stops saying it only when the change surely did not happen.
async function gcalUpdate(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  token: string,
  args: Record<string, unknown>,
  kind: CallKind,
  caller: CalendarCaller,
): Promise<GoogleMcpResult> {
  const failed = (err: unknown) =>
    logger.warn({ err }, "gcal: marking a record about to be written failed");
  const undo = await intendMcpWrite(
    ctx.tenantId,
    String(args.eventId),
    ctx.base,
  ).catch(failed);
  const res = await gcal(sel, ctx, token, "update_event", args, kind, caller);
  if (undo && !res.ok && !mayHaveWritten(res)) await undo().catch(failed);
  return res;
}

// One name per calendar, whoever calls: a primary calendar's id is its account's email. Null when the
// account of a `primary` is not known.
function calendarKeyOf(
  calendarId: string,
  caller: CalendarCaller,
): string | null {
  const id = calendarId === "primary" ? caller.googleAccount : calendarId;
  return id?.toLowerCase() ?? null;
}

// The event a create made when its answer was lost, or null when that cannot be told. An event carries
// nothing that says which create made it, so it is taken only when it is the one event at that time
// with that title, made by this account since the request left, that no record names, and with no
// other create of the platform open or unsettled there. Finding none proves nothing: Google may
// still be making it.
async function findLostCreate(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  access: { token: string; caller: CalendarCaller },
  attempt: CreateAttempt,
  want: {
    calendarId: string;
    summary: string;
    startMs: number;
    endMs: number;
    sentAt: number;
    timeZone: string;
  },
): Promise<Record<string, unknown> | null> {
  try {
    const read = await listRange(
      sel,
      ctx,
      access.token,
      want.calendarId,
      new Date(want.startMs).toISOString(),
      new Date(want.endMs).toISOString(),
      want.timeZone,
    );
    if (!read.ok) return null;
    // Google writes `created` in whole seconds.
    const since = Math.floor(want.sentAt / 1000) * 1000;
    const like = read.events.filter((ev) => {
      const creator = asRecord(ev.creator)?.email;
      return (
        typeof ev.id === "string" &&
        ev.status !== "cancelled" &&
        isEventItself(ev) &&
        typeof ev.summary === "string" &&
        ev.summary.trim() === want.summary.trim() &&
        timePoint(ev.start, "UTC") === want.startMs &&
        timePoint(ev.end, "UTC") === want.endMs &&
        typeof ev.created === "string" &&
        Date.parse(ev.created) >= since &&
        (typeof creator !== "string" ||
          access.caller.googleAccount === null ||
          creator.toLowerCase() === access.caller.googleAccount.toLowerCase())
      );
    });
    if (like.length === 0) return null;
    const free = await unclaimedEvents(
      attempt,
      like.map((ev) => ev.id as string),
      ctx.base,
    );
    if (free?.length !== 1) return null;
    return like.find((ev) => ev.id === free[0]) ?? null;
  } catch (err) {
    logger.warn({ err }, "gcal: looking for a lost create failed");
    return null;
  }
}

// The address the create invites, or why none. A missing or unreadable address never blocks the
// booking: the slot is what the customer asked for, and the reply says nobody was invited so the
// agent does not promise an email that will not come.
async function resolveInvitee(
  mode: InviteMode,
  agentEmail: string | null,
  ctx: ToolpackCtx,
): Promise<{ email: string | null; notSent: string | null }> {
  if (mode === null) return { email: null, notSent: null };
  if (mode === "agent") {
    return agentEmail
      ? { email: agentEmail, notSent: null }
      : { email: null, notSent: "no attendeeEmail was given" };
  }
  let email: string | null;
  try {
    email = (await ctx.readContactEmail?.())?.trim() || null;
  } catch (err) {
    logger.warn({ err }, "gcal: contact email read failed");
    return {
      email: null,
      notSent: "the contact's email could not be read from Chatwoot",
    };
  }
  // Google refuses the whole insert over a malformed attendee, so an address that is not one books
  // the slot without an invite instead of losing it.
  return email && EMAIL_SHAPE.test(email)
    ? { email, notSent: null }
    : { email: null, notSent: "the contact has no email address" };
}

// The create's arguments as the model sees them: attendeeEmail exists only in "agent" mode, so in
// the other modes a prompt has nowhere to put an address.
function createArgSchema(allowed: string[], mode: InviteMode): z.ZodTypeAny {
  const schema =
    mode === "agent"
      ? CREATE_EVENT_SCHEMA
      : CREATE_EVENT_SCHEMA.omit({ attendeeEmail: true });
  return calendarArgSchema(schema, allowed);
}

function inviteDescription(mode: InviteMode): string {
  if (mode === "contact")
    return " The customer is invited at the email on their contact record and Google emails them the invite (invitedEmail in the reply); when the reply has inviteNotSent, nobody was invited, so do not promise an invite. To invite an address the customer just gave, save it on the contact first, then create the appointment.";
  if (mode === "agent")
    return " Pass attendeeEmail with the email the customer gave in this conversation and Google emails them the invite (invitedEmail in the reply). Without it, nobody is invited.";
  return "";
}
// The timed instants of a start/end pair that judgeWrite already accepted.
function instantsOf(
  start: string,
  end: string,
  timeZone: string,
): { startMs: number; endMs: number } | null {
  const startMs = timedInstantMs(start, timeZone);
  const endMs = timedInstantMs(end, timeZone);
  return startMs === null || endMs === null ? null : { startMs, endMs };
}

function buildCreateEventTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  const timeZone = resolveTimeZone(sel.config);
  const meetEnabled = resolveCreateMeetLink(sel.config);
  const blockingIds = resolveBlockingCalendarIds(sel.config);
  const inviteMode = mutedTurn(ctx) ? null : resolveInviteMode(sel.config);
  return failableTool(
    async (input: {
      summary: string;
      start: string;
      end: string;
      description?: string;
      calendarId?: string;
      attendeeEmail?: string;
    }) => {
      if (ctx.contactDbId == null) return didNothing(NO_CONTACT);
      // Checked before anything leaves, so a refused address books nothing. The arg only exists in
      // "agent" mode (createArgSchema), so in the others it never reaches here.
      const agentEmail = input.attendeeEmail?.trim() || null;
      if (agentEmail !== null && !EMAIL_SHAPE.test(agentEmail)) {
        ctx.onNoEffect?.("calendar_create_event");
        return toolFailure(
          "attendeeEmail must be one email address. Nothing was booked; ask the customer for their email again, or book without it.",
        );
      }
      const { token, caller } = await resolveAccess(sel, ctx);
      if (!token) return toolFailure(NOT_CONNECTED);
      const pick = pickCalendarId(allowed, labels, input.calendarId);
      if ("error" in pick) return didNothing(pick.error);
      const calendarId = pick.id;
      const schedule = await resolveSchedule(sel.config, ctx);
      const judged = await judgeWrite({
        sel,
        ctx,
        token,
        calendarId,
        labels,
        timeZone,
        blockingIds,
        schedule,
        start: input.start,
        end: input.end,
        moving: null,
      });
      if (!judged.ok) return refusedAs(judged.refusal);
      const at = instantsOf(input.start, input.end, schedule.timezone);
      if (!at) return didNothing(UNREADABLE_TIME);
      const invite = await resolveInvitee(inviteMode, agentEmail, ctx);
      const args: Record<string, unknown> = {
        calendarId,
        summary: input.summary,
        startTime: zonedIso(at.startMs, schedule.timezone),
        endTime: zonedIso(at.endMs, schedule.timezone),
        ...(input.description ? { description: input.description } : {}),
        ...(meetEnabled ? { addGoogleMeetUrl: true } : {}),
      };
      let invitedEmail = invite.email;
      let inviteNotSent = invite.notSent;
      let dropped: ReturnType<typeof guestRefusal> = null;
      let res: GoogleMcpResult | null = null;
      const attempt = await openCreateAttempt(
        {
          tenantId: ctx.tenantId,
          calendarKey: calendarKeyOf(calendarId, caller),
          startAt: new Date(at.startMs),
        },
        ctx.base,
      );
      const sentAt = Date.now();
      try {
        res = invite.email
          ? await gcal(
              sel,
              ctx,
              token,
              "create_event",
              {
                ...args,
                attendees: [{ email: invite.email }],
                notificationLevel: "ALL",
              },
              "invite",
              caller,
            )
          : await gcal(sel, ctx, token, "create_event", args, "write", caller);
        // Google asks for a person's approval to invite (an external guest, under the
        // Workspace agent policy), or an administrator blocks it, and the whole create is refused.
        // The slot is what the customer asked for, so it is booked once more without the guest, and
        // the reply says no invite went out. One retry, never a loop: a refusal without a guest is
        // the policy blocking writes at all.
        dropped = invite.email ? guestRefusal(res) : null;
        if (dropped) {
          // Before the request: its answer can be lost too, and its event has no guest either way.
          invitedEmail = null;
          inviteNotSent =
            dropped === "policy" ? INVITE_BLOCKED : INVITE_NEEDS_APPROVAL;
          res = await gcal(
            sel,
            ctx,
            token,
            "create_event",
            args,
            "without_guest",
            caller,
          );
        }
      } catch (err) {
        logger.warn({ err }, "gcal: create event request failed");
      }
      let data = res?.ok ? eventOf(res.data) : null;
      if (!data && res && !res.ok && !mayHaveWritten(res)) {
        await closeCreateAttempt(attempt, ctx.base);
        return failureFor(res, "create the appointment", "write");
      }
      if (!data) {
        data = await findLostCreate(sel, ctx, { token, caller }, attempt, {
          calendarId,
          summary: input.summary,
          startMs: at.startMs,
          endMs: at.endMs,
          sentAt,
          timeZone: schedule.timezone,
        });
        // NOTE: The attempt stays open on purpose: the event may still appear, and until this create
        // is too old for that, no other one may take what shows up here for its own.
        if (!data) {
          ctx.onSideEffectError?.({
            tool: "calendar_create_event",
            phase: "create_unconfirmed",
            detail: { calendarId, start: args.startTime },
            err: new Error(
              "Google did not confirm the appointment, so it may or may not be in the calendar; check it and tell the customer",
            ),
          });
          return toolFailure(CREATE_UNSURE);
        }
      }
      // Reported once the appointment stands, whether its answer came or it was found.
      if (dropped)
        ctx.onSideEffectError?.({
          tool: "calendar_create_event",
          phase:
            dropped === "policy"
              ? "invite_blocked_by_admin"
              : "invite_needs_approval",
          detail: { calendarId },
          err: new Error(
            dropped === "policy"
              ? "A Workspace administrator's policy blocks inviting this guest; booked without the invite"
              : "Google requires approval to invite this guest; booked without the invite",
          ),
          level: "info",
        });
      const eventId = data.id as string;
      // NOTE: room creation is usually synchronous, but Google may answer with it still pending;
      // one cheap re-read closes that gap (no polling: if it is STILL pending, the reply simply
      // carries no meetLink and the event stands).
      if (meetEnabled && !meetLinkOf(data)) {
        try {
          const re = await gcal(sel, ctx, token, "get_event", {
            calendarId,
            eventId,
          });
          const rec = re.ok ? eventOf(re.data) : null;
          if (rec && meetLinkOf(rec)) data = rec;
        } catch (err) {
          logger.warn({ err }, "gcal: meet-link re-read failed");
        }
      }
      // Tell the platform an appointment now stands here. The reminder POLICY comes from THIS
      // integration's config; the RECORD is written either way, because ownership, the follow-up
      // pause, the console indicator and the agent's prompt read it.
      const startISO = eventTime(data.start, schedule.timezone) ?? input.start;
      const apptCfg = readAppointmentReminderConfig(sel.config);
      let recorded = true;
      if (ctx.appointmentBooked && startISO) {
        recorded =
          (await ctx.appointmentBooked({
            eventId,
            calendarId,
            startISO,
            credentialRef: sel.credentialRef,
            googleAccount: caller.googleAccount,
            googleSubject: caller.googleSubject ?? null,
            reminders: apptCfg.enabled
              ? {
                  offsetsHours: apptCfg.offsetsHours,
                  askConfirmationOnLast: apptCfg.askConfirmationOnLast,
                }
              : null,
            summary:
              typeof data.summary === "string" ? data.summary : input.summary,
            calendarLabel: labels[calendarId] ?? null,
          })) !== false;
      }
      // NOTE: An event with no record still reads as nobody's, so its attempt stays for its hour.
      if (recorded) await closeCreateAttempt(attempt, ctx.base);
      return acted(
        JSON.stringify({
          ...projectEvent(data, schedule.timezone),
          ...(invitedEmail ? { invitedEmail } : {}),
          ...(inviteNotSent ? { inviteNotSent } : {}),
          ...(!recorded ? { notRecorded: NOT_RECORDED } : {}),
        }),
      );
    },
    {
      name: "calendar_create_event",
      description: withCalendarContext(
        `Create an appointment for THIS customer on the calendar (it is recorded as theirs, so only they can later see or change it). Provide a summary plus start and end, as ISO 8601 with an offset (e.g. 2026-06-20T14:00:00-03:00). The requested time is CHECKED against the same availability calendar_check_availability answers with — the service hours, the appointment length, the start times the business offers, the minimum notice and the existing bookings — and a time that tool would not have offered is refused, with the bookable times of that day in the refusal so you can offer one instead. So book a slot exactly as availability returned it: never round it, shift it or invent a time in between. Returns the created appointment's id and links${meetEnabled ? "; share meetLink (the Google Meet room) with the customer — htmlLink is only the calendar page" : ""}.${inviteDescription(inviteMode)}`,
        calendarContextXml(allowed, labels),
      ),
      schema: createArgSchema(allowed, inviteMode),
    },
  );
}

function buildUpdateEventTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  const timeZone = resolveTimeZone(sel.config);
  const blockingIds = resolveBlockingCalendarIds(sel.config);
  return failableTool(
    async (input: {
      eventId: string;
      summary?: string;
      start?: string;
      end?: string;
      description?: string;
      calendarId?: string;
    }) => {
      if (
        input.summary === undefined &&
        input.description === undefined &&
        input.start === undefined &&
        input.end === undefined
      ) {
        return didNothing(
          "No fields provided. Set at least one of summary, start, end or description.",
        );
      }
      // Ownership gate: the local record must name this event as THIS customer's, so the agent can
      // never edit another customer's (or a staff-created) appointment by guessing an id.
      // NOTE: No contact, no appointment to act on: refused before the credential is touched.
      if (ctx.contactDbId == null) return didNothing(NO_CONTACT);
      const access = await resolveAccess(sel, ctx);
      const own = await resolveOwned(
        sel,
        ctx,
        access,
        input.eventId,
        allowed,
        labels,
        input.calendarId,
      );
      if ("failure" in own) return own.failure;
      if ("refusal" in own) return didNothing(own.refusal);
      const { calendarId } = own;
      const { token, caller } = access;
      if (!token) return toolFailure(NOT_CONNECTED);
      const cur = await readOwnedEvent(
        sel,
        ctx,
        token,
        calendarId,
        input.eventId,
        "read the appointment",
        own.owned,
        caller,
      );
      if (!cur.ok) {
        if (!cur.gone) return cur.failure;
        if (cur.cancelled) return didNothing(CANCELLED_EVENT);
        return refusedAs(
          await answerMissing(
            sel,
            ctx,
            { token, caller, allowed },
            calendarId,
            own.owned,
            cur.copy,
          ),
        );
      }
      const ownerEv = cur.ev;
      const schedule = await resolveSchedule(sel.config, ctx);
      const args: Record<string, unknown> = {
        calendarId,
        eventId: input.eventId,
      };
      if (input.summary !== undefined) args.summary = input.summary;
      if (input.description !== undefined) args.description = input.description;
      // A move is judged by the same rule a create is, and only a move. "A move" is the INSTANTS
      // differing, not the fields being present: a caller resending the current times while
      // renaming would otherwise be refused for a past time, the minimum notice, or since-changed
      // service hours.
      const currentStart = flattenTime(ownerEv.start);
      const currentEnd = flattenTime(ownerEv.end);
      const nextStart = input.start ?? currentStart;
      const nextEnd = input.end ?? currentEnd;
      const at = (v: string | null) =>
        v === null ? null : timedInstantMs(v, schedule.timezone);
      // Two values are the same time when they resolve to the same INSTANT, or, for a shape that
      // has no instant (a legacy all-day date), when they are the same string.
      const sameTime = (a: string | null, b: string | null) => {
        if (a === b) return true;
        const ai = at(a);
        return ai !== null && ai === at(b);
      };
      const moved =
        (input.start !== undefined || input.end !== undefined) &&
        (!sameTime(nextStart, currentStart) || !sameTime(nextEnd, currentEnd));
      if (moved) {
        if (nextStart === null || nextEnd === null) {
          return toolFailure(
            "Google Calendar did not return the appointment's current times, so the new time cannot be checked. Try again shortly.",
          );
        }
        const judged = await judgeWrite({
          sel,
          ctx,
          token,
          calendarId,
          labels,
          timeZone,
          blockingIds,
          schedule,
          start: nextStart,
          end: nextEnd,
          // The appointment being moved: its own booking comes back as busy, and leaving it in
          // place would make every reschedule collide with itself. Read from the EVENT, not from
          // the request, so a legacy all-day appointment contributes the days it really occupies.
          moving: ownerEv,
        });
        if (!judged.ok) return refusedAs(judged.refusal);
        const next = instantsOf(nextStart, nextEnd, schedule.timezone);
        if (!next) return didNothing(UNREADABLE_TIME);
        // NOTE: Both ends, always: update_event keeps the duration when given only a start, which
        // would silently move the end the caller did not mention.
        args.startTime = zonedIso(next.startMs, schedule.timezone);
        args.endTime = zonedIso(next.endMs, schedule.timezone);
      }
      // Re-states the appointment at a time, on the record and its reminders. False when it could not.
      const restate = async (
        startISO: string,
        summary: string | null,
      ): Promise<boolean> => {
        const apptCfg = readAppointmentReminderConfig(sel.config);
        return (
          (await ctx.appointmentBooked?.({
            eventId: input.eventId,
            calendarId,
            startISO,
            credentialRef: sel.credentialRef,
            googleAccount: caller.googleAccount,
            googleSubject: caller.googleSubject ?? null,
            reminders: apptCfg.enabled
              ? {
                  offsetsHours: apptCfg.offsetsHours,
                  askConfirmationOnLast: apptCfg.askConfirmationOnLast,
                }
              : null,
            summary,
            calendarLabel: labels[calendarId] ?? null,
          })) !== false
        );
      };
      // A move whose answer was lost left the event at the asked time and the record, with its
      // reminders, at the old one. Asking again is what settles it.
      const liveStart = eventTime(ownerEv.start, schedule.timezone);
      const recordIsBehind =
        !moved &&
        (input.start !== undefined || input.end !== undefined) &&
        liveStart !== null &&
        !!ctx.appointmentBooked &&
        !sameTime(liveStart, own.owned.startIso);
      if (Object.keys(args).length === 2) {
        const said =
          "The appointment already has those times, and nothing else was given to change.";
        if (!recordIsBehind || !liveStart) return acted(said);
        const saved = await restate(
          liveStart,
          typeof ownerEv.summary === "string" ? ownerEv.summary : null,
        );
        return acted(saved ? said : `${said} ${NOT_RECORDED}`);
      }
      const rewrites = (field: "summary" | "description") =>
        args[field] !== undefined && args[field] !== (ownerEv[field] ?? "");
      let res: GoogleMcpResult;
      try {
        res = await gcalUpdate(
          sel,
          ctx,
          token,
          { ...args, ...notificationLevel(ownerEv, ctx) },
          moved || rewrites("summary") || rewrites("description")
            ? "write"
            : "no_change",
          caller,
        );
      } catch (err) {
        logger.warn({ err }, "gcal: update event request failed");
        return toolFailure(
          "Failed to reach Google Calendar. Try again shortly.",
        );
      }
      if (!res.ok) return failureFor(res, "update the appointment", "write");
      // An accepted change whose answer carries no event is the event read before it, with what
      // was asked on top: the old title and times would be saved back otherwise.
      const data = eventOf(res.data) ?? {
        ...ownerEv,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(moved
          ? {
              start: { dateTime: args.startTime },
              end: { dateTime: args.endTime },
            }
          : {}),
      };
      // The title is part of what tells an event is still this booking (stillAsBooked), and what the
      // prompt shows. A failure here leaves the old one on the record, never the edit undone. Judged
      // against the record, not the event: a retry finds the event already renamed.
      if (
        !moved &&
        !recordIsBehind &&
        input.summary !== undefined &&
        input.summary !== own.owned.summary
      ) {
        await renameAppointment(
          ctx.tenantId,
          input.eventId,
          typeof data.summary === "string" ? data.summary : input.summary,
          ctx.base,
        ).catch((err) => {
          logger.warn({ err }, "gcal: saving the appointment's title failed");
          ctx.onSideEffectError?.({
            tool: "calendar_update_event",
            phase: "appointment_record",
            detail: { eventId: input.eventId },
            err,
          });
        });
      }
      // A reschedule re-states the appointment against the new time. The booking notice retires
      // the old reminders itself and rewrites the record in place, so the record that makes this
      // customer the owner is never retired in between. Only with no notice to send are the
      // reminders retired here.
      let recorded = true;
      if (moved || recordIsBehind) {
        const newStartISO =
          eventTime(data.start, schedule.timezone) ?? nextStart;
        if (!newStartISO || !ctx.appointmentBooked) {
          await ctx.cancelAppointment?.(input.eventId);
        } else {
          recorded = await restate(
            newStartISO,
            typeof data.summary === "string"
              ? data.summary
              : (input.summary ?? null),
          );
        }
      }
      return acted(
        JSON.stringify({
          ...projectEvent(data, schedule.timezone),
          ...(!recorded ? { notRecorded: NOT_RECORDED } : {}),
        }),
      );
    },
    {
      name: "calendar_update_event",
      description: withCalendarContext(
        `Reschedule or edit THIS customer's appointment (by its id, e.g. from calendar_list_events). Only an appointment belonging to this customer can be changed. Provide ONLY the fields to change; times use the same ISO 8601 format as create. A new start or end is checked against availability exactly as a create is, so a time it would not have offered is refused — an edit that leaves the time alone is never checked.`,
        calendarContextXml(allowed, labels),
      ),
      schema: calendarArgSchema(UPDATE_EVENT_SCHEMA, allowed),
    },
  );
}

function buildCancelEventTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  return failableTool(
    async (input: { eventId: string; calendarId?: string }) => {
      // NOTE: No contact, no appointment to act on: refused before the credential is touched.
      if (ctx.contactDbId == null) return didNothing(NO_CONTACT);
      const access = await resolveAccess(sel, ctx);
      const own = await resolveOwned(
        sel,
        ctx,
        access,
        input.eventId,
        allowed,
        labels,
        input.calendarId,
      );
      if ("failure" in own) return own.failure;
      if ("refusal" in own) return didNothing(own.refusal);
      let { calendarId } = own;
      const { token, caller } = access;
      if (!token) return toolFailure(NOT_CONNECTED);
      let cur = await readOwnedEvent(
        sel,
        ctx,
        token,
        calendarId,
        input.eventId,
        "read the appointment",
        own.owned,
        caller,
      );
      if (!cur.ok && cur.gone && !cur.cancelled) {
        const moved = await findMovedEvent(
          sel,
          ctx,
          { token, caller, allowed },
          calendarId,
          input.eventId,
          cur.copy,
        );
        if (moved === "unsure") return didNothing(CANCEL_UNSURE);
        if (moved === "cancelled") {
          await ctx.cancelAppointment?.(input.eventId);
          return acted("The appointment was already cancelled.");
        }
        if (moved !== "none") {
          calendarId = moved.calendarId;
          cur = { ok: true, ev: moved.ev };
        }
      }
      // NOTE: Removed in Google already: the appointment is gone either way. The record is retired
      // here, since the customer asked for it to stop standing, which readOwnedEvent never does on a
      // not-found. Only once the calendars show the event is really gone: retiring one that still
      // stands loses it for the customer.
      if (!cur.ok) {
        if (!cur.gone) return cur.failure;
        if (!cur.cancelled) {
          const gone = await missIsProof(
            sel,
            ctx,
            { token, caller, allowed },
            calendarId,
            own.owned,
          );
          if (gone === "unsure") return didNothing(CANCEL_UNSURE);
          if (gone !== "proof") return gone.failure;
        }
        // No event is left behind to block its hour (cancelledOverMcp).
        await noteEnded(ctx, [own.owned], !cur.cancelled);
        await ctx.cancelAppointment?.(input.eventId);
        return acted(
          cur.cancelled
            ? "The appointment was already cancelled."
            : NO_LONGER_STANDS,
        );
      }
      // The event is kept, marked and freed: the slot opens for availability, the history stays
      // in the calendar, and Google's v1self server has no delete_event to call anyway.
      const summary = typeof cur.ev.summary === "string" ? cur.ev.summary : "";
      const marked = summary.startsWith(CANCELLED_PREFIX)
        ? summary
        : `${CANCELLED_PREFIX}${summary}`;
      const base: Record<string, unknown> = {
        calendarId,
        eventId: input.eventId,
        summary: marked,
        availability: "AVAILABILITY_FREE",
      };
      const guests = guestEmails(cur.ev);
      let guestNote: string | null = null;
      let res: GoogleMcpResult;
      try {
        res =
          guests.length > 0
            ? await gcalUpdate(
                sel,
                ctx,
                token,
                {
                  ...base,
                  removedAttendeeEmails: guests,
                  ...notificationLevel(cur.ev, ctx),
                },
                "invite",
                caller,
              )
            : await gcalUpdate(sel, ctx, token, base, "write", caller);
        // The same one retry as the create: removing a guest can need the approval that
        // inviting one did, or be blocked by an administrator. The slot is freed regardless, and the
        // reply says the guest stayed. Under a policy against the guest nothing is sent to them.
        const refusal = guests.length > 0 ? guestRefusal(res) : null;
        if (refusal) {
          res = await gcalUpdate(
            sel,
            ctx,
            token,
            {
              ...base,
              ...(refusal === "policy"
                ? { notificationLevel: "NONE" }
                : notificationLevel(cur.ev, ctx)),
            },
            "without_guest",
            caller,
          );
          if (res.ok)
            guestNote =
              refusal === "policy" ? UNINVITE_BLOCKED : UNINVITE_NEEDS_APPROVAL;
        }
      } catch (err) {
        logger.warn({ err }, "gcal: cancel event request failed");
        return toolFailure(
          "Failed to reach Google Calendar. Try again shortly.",
        );
      }
      if (!res.ok) return failureFor(res, "cancel the appointment", "write");
      await noteEnded(ctx, [own.owned], false);
      await ctx.cancelAppointment?.(input.eventId);
      return acted(
        guestNote
          ? `The appointment was cancelled and its time freed, but ${guestNote}.`
          : "The appointment was cancelled.",
      );
    },
    {
      name: "calendar_cancel_event",
      description: withCalendarContext(
        `Cancel THIS customer's appointment by its id (e.g. from calendar_list_events): the event stays in the calendar marked as cancelled and its time is freed. Only an appointment belonging to this customer can be cancelled.`,
        calendarContextXml(allowed, labels),
      ),
      schema: calendarArgSchema(CANCEL_EVENT_SCHEMA, allowed),
    },
  );
}

function buildConfirmAppointmentTool(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface {
  const allowed = resolveAllowedCalendarIds(sel.config);
  const labels = resolveCalendarLabels(sel.config);
  return failableTool(
    async (input: { eventId: string; calendarId?: string }) => {
      // NOTE: No contact, no appointment to act on: refused before the credential is touched.
      if (ctx.contactDbId == null) return didNothing(NO_CONTACT);
      const access = await resolveAccess(sel, ctx);
      const own = await resolveOwned(
        sel,
        ctx,
        access,
        input.eventId,
        allowed,
        labels,
        input.calendarId,
      );
      if ("failure" in own) return own.failure;
      if ("refusal" in own) return didNothing(own.refusal);
      const { calendarId } = own;
      const { token, caller } = access;
      if (!token) return toolFailure(NOT_CONNECTED);
      const cur = await readOwnedEvent(
        sel,
        ctx,
        token,
        calendarId,
        input.eventId,
        "read the appointment",
        own.owned,
        caller,
      );
      if (!cur.ok) {
        if (!cur.gone) return cur.failure;
        if (cur.cancelled) return didNothing(CANCELLED_EVENT);
        return refusedAs(
          await answerMissing(
            sel,
            ctx,
            { token, caller, allowed },
            calendarId,
            own.owned,
            cur.copy,
          ),
        );
      }
      const currentSummary =
        typeof cur.ev.summary === "string" ? cur.ev.summary : "";
      if (!currentSummary.startsWith(CONFIRMED_PREFIX)) {
        let res: GoogleMcpResult;
        try {
          res = await gcalUpdate(
            sel,
            ctx,
            token,
            {
              calendarId,
              eventId: input.eventId,
              summary: `${CONFIRMED_PREFIX}${currentSummary}`,
              // NOTE: A title change on the clinic's side; the guest is not emailed about it.
              ...(guestEmails(cur.ev).length > 0
                ? { notificationLevel: "NONE" }
                : {}),
            },
            "write",
            caller,
          );
        } catch (err) {
          logger.warn({ err }, "gcal: confirm event request failed");
          return toolFailure(
            "Failed to reach Google Calendar. Try again shortly.",
          );
        }
        if (!res.ok) return failureFor(res, "confirm the appointment", "write");
      }
      await markAppointmentConfirmed(ctx.tenantId, input.eventId, ctx.base);
      return acted("The appointment was marked as confirmed.");
    },
    {
      name: "calendar_confirm_appointment",
      description: withCalendarContext(
        `Mark THIS customer's appointment as CONFIRMED after they confirm they will attend (by its id, e.g. from calendar_list_events). Prefixes the event title with [CONFIRMADO] and records the confirmation. Only an appointment belonging to this customer can be confirmed.`,
        calendarContextXml(allowed, labels),
      ),
      schema: calendarArgSchema(CONFIRM_APPOINTMENT_SCHEMA, allowed),
    },
  );
}

const TOOL_BUILDERS: Record<
  string,
  (sel: IntegrationSelection, ctx: ToolpackCtx) => StructuredToolInterface
> = {
  calendar_list_events: buildListEventsTool,
  calendar_check_availability: buildCheckAvailabilityTool,
  calendar_create_event: buildCreateEventTool,
  calendar_update_event: buildUpdateEventTool,
  calendar_cancel_event: buildCancelEventTool,
  calendar_confirm_appointment: buildConfirmAppointmentTool,
};

// Every record this pack books or retires says so, as gcalUpdate does for one it changes: its events
// lack the private property the legacy integration finds a customer's bookings by, and a cancelled one
// still stands in the calendar, marked.
function writingAsMcp(raw: ToolpackCtx): ToolpackCtx {
  const { appointmentBooked, cancelAppointment } = raw;
  return {
    ...raw,
    ...(appointmentBooked
      ? {
          appointmentBooked: (a) =>
            appointmentBooked({ ...a, googlePath: "mcp" }),
        }
      : {}),
    ...(cancelAppointment
      ? {
          cancelAppointment: async (eventId) => {
            await markGooglePath(raw.tenantId, eventId, "mcp", raw.base).catch(
              (err) =>
                logger.warn({ err }, "gcal: marking a cancelled record failed"),
            );
            await cancelAppointment(eventId);
          },
        }
      : {}),
  };
}

export const googleCalendarMcpToolpack: Toolpack = {
  catalogType: MCP_CALENDAR_TYPE,
  toolSpecs: GCAL_TOOL_SPECS,
  build(sel, raw) {
    const ctx = writingAsMcp(raw);
    const out: StructuredToolInterface[] = [];
    for (const name of sel.enabledTools) {
      const builder = TOOL_BUILDERS[name];
      if (builder) out.push(builder(sel, ctx));
    }
    return out;
  },
};

registerToolpack(googleCalendarMcpToolpack);
