import type { StructuredToolInterface } from "@langchain/core/tools";
import type { z } from "zod";
import logger from "@/api/lib/logger";
import { acted, didNothing, type Outcome } from "@/graph/tools/call-scope";
import {
  failableTool,
  type ToolFailure,
  toolFailure,
} from "@/graph/tools/failure";
import { fetchBounded } from "@/lib/outbound";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import {
  type CalendarCaller,
  calendarOf,
  type McpWrittenAppointment,
  markGooglePath,
  mcpWrittenAppointments,
  renameAppointment,
} from "@/modules/appointments/record";
import { isEventItself } from "./calendar-copy";
import { googleCalendarToolpack } from "./google-calendar";
import {
  CANCELLED_PREFIX,
  mapPool,
  NO_LONGER_STANDS,
  resolveAllowedCalendarIds,
} from "./google-calendar-mcp";
import {
  type IntegrationSelection,
  registerToolpack,
  type Toolpack,
  type ToolpackCtx,
} from "./types";

// What surrounds the legacy Google Calendar toolpack (google-calendar.ts, the REST API) so that an
// agent can come back to it from the MCP one. That pack finds a customer's events by a private stamp
// on the event, and the MCP server cannot write one. So before a tool looks at the customer's
// appointments, the events of the records the MCP integration last wrote get this customer's stamp,
// from the record's own contact. With no such record, which is every install that never switched,
// nothing here calls Google and the pack answers as it always did.

const GCAL_ORIGIN = "https://www.googleapis.com/calendar/v3";
const TIMEOUT_MS = 12_000;
const MAX_RESPONSE_CHARS = 100_000;
const CONCURRENCY = 8;
const MAX_ROWS = 50;
// The keys the legacy pack reads (google-calendar.ts, SECV4_CONTACT_KEY and SECV4_CONFIRMED_KEY).
const CONTACT_KEY = "secv4Contact";
const CONFIRMED_KEY = "secv4Confirmed";
const RATE_LIMITED = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
]);

const UNREACHED =
  "Failed to reach Google Calendar. Try again shortly, and do not say the customer has nothing booked.";
const UNCHECKED_LIST =
  "One of this customer's recorded appointments was changed by the team in Google, or could not be checked with the connected Google account, so this list may be missing it. It may still stand: do not say the customer has nothing booked, and do not book it again. If the one the customer means is not in this list, tell them the team has to confirm it.";
const UNCHECKED_ONE =
  "That appointment was changed by the team in Google, or could not be checked with the connected Google account. It may still stand, and nothing was changed. Do not call this again for it now, the answer would be the same, and do not book it again. Tell the customer the team has to confirm it.";

type Ev = Record<string, unknown>;
// "brought": the legacy pack can take it from here. "cancelled": the booking was cancelled. "gone": no
// allowed calendar holds it any more, and nothing says whether it was cancelled.
// "elsewhere": recorded on a calendar this integration does not have, so it may be another agent's.
type Settled =
  | "brought"
  | "cancelled"
  | "gone"
  | "elsewhere"
  | "unchecked"
  | "unreached";

const asRecord = (v: unknown): Ev | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Ev) : null;

async function call(
  ctx: ToolpackCtx,
  token: string,
  method: "GET" | "PATCH",
  calendarId: string,
  // null: the calendar's own list, asked only to know that it answers.
  eventId: string | null,
  body?: unknown,
): Promise<{ status: number; json: Ev | null }> {
  const path =
    eventId === null
      ? "?maxResults=1&fields=kind"
      : `/${encodeURIComponent(eventId)}${method === "PATCH" ? "?sendUpdates=none" : ""}`;
  const url = `${GCAL_ORIGIN}/calendars/${encodeURIComponent(calendarId)}/events${path}`;
  await (ctx.assertSafe ?? assertSafeOutboundUrl)(url);
  const { res, body: read } = await fetchBounded(
    url,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "agents",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
    },
    {
      timeoutMs: TIMEOUT_MS,
      cap: MAX_RESPONSE_CHARS,
      fetchImpl: ctx.fetchImpl ?? fetch,
    },
  );
  let json: Ev | null = null;
  try {
    json = asRecord(JSON.parse(read.text));
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

// Whether a refusal may pass on its own. Any other says the same thing on the next call.
function mayPass(res: { status: number; json: Ev | null }): boolean {
  if (res.status === 429 || res.status === 401 || res.status >= 500)
    return true;
  if (res.status !== 403) return false;
  const errors = asRecord(res.json?.error)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((e) => RATE_LIMITED.has(String(asRecord(e)?.reason)))
  );
}

const privateOf = (ev: Ev, key: string): string | null => {
  const v = asRecord(asRecord(ev.extendedProperties)?.private)?.[key];
  return typeof v === "string" ? v : null;
};

// What a calendar says of an event that is not on it: one it never had, or that is hidden from this
// account, is a 404. One that was deleted there keeps answering, as cancelled (measured), and so does
// one moved to another calendar, by Google's reference.
const isMissing = (res: { status: number }) =>
  res.status === 404 || res.status === 410;
const hasLeft = (res: { status: number; json: Ev | null }) =>
  res.status === 200 && res.json?.status === "cancelled";

const titledCancelled = (ev: Ev) =>
  typeof ev.summary === "string" &&
  ev.summary.trim().startsWith(CANCELLED_PREFIX.trim());
// An event that is the booking, seen with its title and not cancelled.
const stands = (ev: Ev | null) =>
  ev !== null &&
  isEventItself(ev) &&
  ev.status !== "cancelled" &&
  typeof ev.summary === "string" &&
  !titledCancelled(ev);

// Brings one record's event up to date with the legacy pack.
async function bring(
  ctx: ToolpackCtx,
  access: { token: string; caller: CalendarCaller; allowed: string[] },
  stamp: string,
  row: McpWrittenAppointment,
): Promise<Settled> {
  const { token, caller, allowed } = access;
  const missed: Settled = row.cancelled ? "cancelled" : "unchecked";
  const recorded =
    calendarOf(row, caller, allowed) ??
    (allowed.length === 1 ? (allowed[0] as string) : null);
  if (recorded && !allowed.includes(recorded))
    return row.cancelled ? "cancelled" : "elsewhere";
  if (!row.reachable || !recorded) return missed;
  const get = (id: string) => call(ctx, token, "GET", id, row.externalId);
  const res = await get(recorded);
  const elsewhere = !isEventItself(res.json) || isMissing(res);
  // Cancelled, and not on its calendar: only the team brings such an event back, on another one.
  if (row.cancelled && (elsewhere || hasLeft(res))) {
    const reads = await mapPool(
      allowed.filter((id) => id !== recorded),
      CONCURRENCY,
      get,
    );
    return reads.some((r) => r.status === 200 && stands(r.json))
      ? "unchecked"
      : "cancelled";
  }
  // A guest's copy says the event is on some other calendar, and a 404 nothing about where it is.
  if (elsewhere) return missed;
  if (hasLeft(res)) {
    // Deleted, or moved by the team to another calendar, which keeps the id. One that was moved is not
    // followed: the legacy pack reads the calendar the model names, which is the recorded one, so the
    // team has to confirm it. It left for good only when every allowed calendar says it does not hold
    // the event. A 404 says it too on a calendar this account cannot see, so that one has to answer for
    // itself.
    const others = allowed.filter((id) => id !== recorded);
    const reads = await mapPool(others, CONCURRENCY, get);
    if (reads.some(mayPass)) return "unreached";
    if (!reads.every((r) => isMissing(r) || hasLeft(r))) return missed;
    const silent = others.filter((_, i) => isMissing(reads[i] as typeof res));
    const answers = await mapPool(silent, CONCURRENCY, (id) =>
      call(ctx, token, "GET", id, null),
    );
    if (answers.some(mayPass)) return "unreached";
    if (answers.some((r) => r.status !== 200)) return missed;
    if (!row.reset)
      await ctx.cancelAppointment?.(row.externalId, { unconfirmed: true });
    return "gone";
  }
  if (mayPass(res)) return "unreached";
  const ev = res.status === 200 ? res.json : null;
  if (!ev) return missed;
  const held = privateOf(ev, CONTACT_KEY);
  if (held !== null && held !== stamp) return missed;
  // Seen without its details: whose it is, and whether it was cancelled, cannot be told.
  if (typeof ev.summary !== "string" && row.summary !== null) return missed;
  const gone = titledCancelled(ev);
  // The team brought it back in Google.
  if (row.cancelled && !gone) return "unchecked";
  const patch = async (value: string | null) => {
    const out = await call(ctx, token, "PATCH", recorded, row.externalId, {
      extendedProperties: {
        private: {
          [CONTACT_KEY]: value,
          ...(value && row.confirmedAt
            ? { [CONFIRMED_KEY]: row.confirmedAt.toISOString() }
            : {}),
        },
      },
    });
    if (out.status >= 200 && out.status < 300) return "written" as const;
    return mayPass(out) ? ("unreached" as const) : ("unchecked" as const);
  };
  if (gone) {
    // The MCP integration keeps a cancelled event in the calendar, marked. With the stamp still on it,
    // the legacy pack would show it to the customer as an appointment.
    if (held !== null) {
      const out = await patch(null);
      if (out !== "written") return out;
    }
    if (!row.cancelled && !row.reset)
      await ctx.cancelAppointment?.(row.externalId);
    return "cancelled";
  }
  if (
    held === null ||
    (row.confirmedAt && privateOf(ev, CONFIRMED_KEY) === null)
  ) {
    const out = await patch(stamp);
    if (out !== "written") return out;
  }
  await markGooglePath(ctx.tenantId, row.externalId, "rest", ctx.base);
  return "brought";
}

async function bringAll(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  externalId?: string,
): Promise<{
  rows: McpWrittenAppointment[];
  settled: Settled[];
  more: boolean;
}> {
  const none = { rows: [], settled: [], more: false };
  if (ctx.contactDbId == null || !sel.credentialRef) return none;
  const unknown: CalendarCaller = {
    credentialRef: sel.credentialRef,
    googleAccount: null,
  };
  const read = (caller: CalendarCaller) =>
    mcpWrittenAppointments(
      ctx.tenantId,
      ctx.contactDbId as bigint,
      caller,
      { externalId, limit: MAX_ROWS + 1 },
      ctx.base,
    );
  // The credential is opened only when there is something to bring.
  if ((await read(unknown)).length === 0) return none;
  const got = ctx.resolveGoogleAccess
    ? await ctx.resolveGoogleAccess(sel.credentialRef)
    : null;
  const token = got?.token ?? (await ctx.resolveCredential(sel.credentialRef));
  // The pack says it in its own words.
  if (!token) return none;
  const caller: CalendarCaller = {
    credentialRef: sel.credentialRef,
    googleAccount: got?.account ?? null,
    googleSubject: got?.subject ?? null,
  };
  const all = await read(caller);
  const rows = all.slice(0, MAX_ROWS);
  const stamp = `${ctx.tenantId}:${ctx.contactDbId}`;
  const allowed = resolveAllowedCalendarIds(sel.config);
  const settled = await mapPool(rows, CONCURRENCY, (row) =>
    bring(ctx, { token, caller, allowed }, stamp, row).catch((err): Settled => {
      logger.warn(
        { err },
        "gcal: bringing an appointment to the legacy pack failed",
      );
      return "unreached";
    }),
  );
  return { rows, settled, more: all.length > MAX_ROWS };
}

// The pack re-states the record only on a move, and the MCP integration tells a booking a /reset closed
// by its title. The answer of an edit that went through is the event.
async function keepTitle(
  ctx: ToolpackCtx,
  eventId: string,
  done: Outcome,
): Promise<void> {
  let ev: Ev | null = null;
  try {
    ev = typeof done === "string" ? asRecord(JSON.parse(done)) : null;
  } catch {
    // A refusal, in words.
  }
  if (ev?.id !== eventId || typeof ev.summary !== "string") return;
  await renameAppointment(ctx.tenantId, eventId, ev.summary, ctx.base).catch(
    (err) => {
      logger.warn({ err }, "gcal: saving the appointment's title failed");
      ctx.onSideEffectError?.({
        tool: "calendar_update_event",
        phase: "appointment_record",
        detail: { eventId },
        err,
      });
    },
  );
}

type Inner = StructuredToolInterface & {
  func: (
    input: unknown,
    runManager: undefined,
    config: unknown,
  ) => Promise<unknown>;
};

function around(
  sel: IntegrationSelection,
  ctx: ToolpackCtx,
  inner: StructuredToolInterface,
): StructuredToolInterface {
  const run = (input: unknown, config: unknown) =>
    (inner as Inner).func(input, undefined, config) as Promise<Outcome>;
  const listing = inner.name === "calendar_list_events";
  return failableTool(
    async (
      input: { eventId?: string; start?: string },
      config,
    ): Promise<Outcome | ToolFailure> => {
      let got: Awaited<ReturnType<typeof bringAll>>;
      try {
        got = await bringAll(sel, ctx, listing ? undefined : input.eventId);
      } catch (err) {
        logger.warn({ err }, "gcal: reading the records to bring failed");
        return toolFailure(UNREACHED);
      }
      if (got.settled.includes("unreached")) return toolFailure(UNREACHED);
      if (!listing) {
        const [one] = got.settled;
        if (one === "unchecked" || one === "elsewhere")
          return didNothing(UNCHECKED_ONE);
        if (one === "gone")
          return inner.name === "calendar_cancel_event"
            ? acted(NO_LONGER_STANDS)
            : didNothing(NO_LONGER_STANDS);
        if (one === "cancelled")
          return inner.name === "calendar_cancel_event"
            ? acted("The appointment was already cancelled.")
            : didNothing(
                "That appointment was cancelled, so there is nothing to change.",
              );
        const done = await run(input, config);
        if (
          inner.name === "calendar_update_event" &&
          input.start === undefined &&
          input.eventId
        )
          await keepTitle(ctx, input.eventId, done);
        return done;
      }
      const out = await run(input, config);
      // A past booking that cannot be checked changes nothing the customer may ask for now.
      const unchecked =
        got.more ||
        got.rows.some(
          (r, i) =>
            got.settled[i] === "unchecked" && r.startAt.getTime() > Date.now(),
        );
      if (got.rows.length === 0 || typeof out !== "string") return out;
      try {
        const listed = JSON.parse(out);
        if (!Array.isArray(listed)) return out;
        // One the MCP integration cancelled on a calendar the team had moved it to keeps the stamp there,
        // and the pack takes it for an appointment.
        const mine = new Set(got.rows.map((r) => r.externalId));
        const appointments = listed.filter((e) => {
          const ev = asRecord(e);
          return !(ev && mine.has(String(ev.id)) && titledCancelled(ev));
        });
        if (unchecked)
          return acted(JSON.stringify({ appointments, note: UNCHECKED_LIST }));
        if (appointments.length < listed.length)
          return acted(JSON.stringify(appointments));
      } catch {
        // A refusal in words, which says why there is no list.
      }
      return out;
    },
    {
      name: inner.name,
      description: inner.description,
      schema: inner.schema as z.ZodTypeAny,
    },
  );
}

const LOOKS_AT_BOOKINGS = new Set([
  "calendar_list_events",
  "calendar_update_event",
  "calendar_cancel_event",
  "calendar_confirm_appointment",
]);

// The record also names the Google account, which the pack does not know: it is what the MCP
// integration matches a booking by after a switch.
function naming(sel: IntegrationSelection, raw: ToolpackCtx): ToolpackCtx {
  const { appointmentBooked, resolveGoogleAccess } = raw;
  if (!appointmentBooked) return raw;
  return {
    ...raw,
    appointmentBooked: async (a) => {
      const got = sel.credentialRef
        ? await resolveGoogleAccess?.(sel.credentialRef).catch(() => null)
        : null;
      return appointmentBooked({
        ...a,
        googlePath: "rest",
        googleAccount: got?.account ?? null,
        googleSubject: got?.subject ?? null,
      });
    },
  };
}

export const googleCalendarLegacyToolpack: Toolpack = {
  ...googleCalendarToolpack,
  build(sel, raw) {
    const ctx = naming(sel, raw);
    return googleCalendarToolpack
      .build(sel, ctx)
      .map((t) => (LOOKS_AT_BOOKINGS.has(t.name) ? around(sel, ctx, t) : t));
  },
};

// NOTE: After the pack registered itself on import, under the same type: this one is the one that runs.
registerToolpack(googleCalendarLegacyToolpack);
