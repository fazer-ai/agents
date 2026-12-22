import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import { fetchBounded } from "@/lib/outbound";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import type { TenantContext } from "@/lib/tenancy";
import { CANCELLED_PREFIX } from "@/modules/integrations/toolpacks/google-calendar";
import { ensureFreshGoogleAccess } from "@/modules/vault/google-oauth";
import type { GoogleGrantee } from "./approval-store";
import {
  callGoogleMcpTool,
  type GoogleMcpCallRecord,
  type GoogleMcpFailure,
  type GoogleMcpResult,
} from "./client";
import { type GoogleMcpUsageEvent, recordGoogleMcpUsage } from "./usage";

// The connection test of a google_oauth credential, for its screen: each thing Google can refuse is
// asked separately, and a refusal comes back with the one step that fixes it. Google's own answers
// do not say which step: an OAuth client without the AI agent flag gets the same `invalid_token` as a
// revoked token, so the test proves the token valid with Google's token endpoint before blaming the
// flag. The calls are counted like any other, so config health sees what the test saw.

const TIMEOUT_MS = 12_000;
const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
const INVITE_PROBE_EMAIL = "connection-test@example.com";
const PROBE_TITLE = "fazer.ai agents: connection test";
const MAX_CALENDAR_PAGES = 4;
const LEFT_BEHIND =
  "The test event could not be cancelled and is still in the calendar, in the past, titled";

// What the operator does next. `reconnect`: sign in with Google again on this credential.
// `agent_flag`: mark the OAuth client "for an AI-powered agent" in Google Cloud, then wait minutes.
// `enable_service`: enable calendarmcp.googleapis.com in the client's Cloud project. `admin_policy`:
// a Workspace admin allows AI agents. `grant_calendar`: reconnect granting the calendar scope.
// `write_policy`: the calendar is shared, or the Workspace agent policy asks for a person's review of
// writes. `invite_policy`: the same review, for guests outside the organization. `retry`: Google
// did not answer; nothing to change.
export type GoogleConnectionStep =
  | "reconnect"
  | "agent_flag"
  | "enable_service"
  | "admin_policy"
  | "grant_calendar"
  | "write_policy"
  | "invite_policy"
  | "retry";

export interface GoogleConnectionCheck {
  check: "token" | "calendar" | "write" | "invite";
  status: "ok" | "failed" | "skipped";
  step?: GoogleConnectionStep;
  // Google's own words on a refusal, for the operator who wants them.
  detail?: string;
}

export interface GoogleConnectionReport {
  // The agent can read the calendar and, when a calendar was named, write to it. An invite refusal
  // does not fail the test: the agent then books without the guest and says so.
  ok: boolean;
  checks: GoogleConnectionCheck[];
  calendars: { id: string; summary: string }[];
}

export interface GoogleConnectionTestDeps {
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<void>;
  resolveAccess?: () => ReturnType<typeof ensureFreshGoogleAccess>;
  now?: () => Date;
  recordUsage?: typeof recordGoogleMcpUsage;
}

function stepForFailure(f: GoogleMcpFailure): GoogleConnectionStep {
  switch (f.kind) {
    case "forbidden":
      return f.reason === "SERVICE_DISABLED" ||
        f.reason === "accessNotConfigured"
        ? "enable_service"
        : "grant_calendar";
    case "admin_blocked":
      return "admin_policy";
    default:
      return "retry";
  }
}

// Whether Google's token endpoint accepts the token: the half that tells a missing agent flag from
// a token that is simply no longer good. Null when the endpoint itself could not be asked.
async function tokenIsValid(
  token: string,
  deps: GoogleConnectionTestDeps,
): Promise<boolean | null> {
  try {
    await (deps.assertSafe ?? assertSafeOutboundUrl)(TOKENINFO_URL);
    const { res } = await fetchBounded(
      TOKENINFO_URL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ access_token: token }).toString(),
      },
      { timeoutMs: TIMEOUT_MS, cap: 64_000, fetchImpl: deps.fetchImpl },
    );
    if (res.status === 200) return true;
    if (res.status === 400 || res.status === 401) return false;
    return null;
  } catch {
    return null;
  }
}

function pastSlot(now: Date): { startTime: string; endTime: string } {
  const start = new Date(now.getTime() - 24 * 3_600_000);
  start.setUTCMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 15 * 60_000);
  const wall = (d: Date) => d.toISOString().slice(0, 19);
  return { startTime: wall(start), endTime: wall(end) };
}

function eventIdOf(r: GoogleMcpResult): string | null {
  if (!r.ok || !r.data || typeof r.data !== "object") return null;
  const id = (r.data as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

// The write and the invite are tried only when the caller names a calendar: each creates an event in
// the past and then cancels it the way the agent does (title marked, time freed, guest removed),
// since the tools never delete. The invite goes to a reserved example.com address, with no email.
export async function testGoogleConnection(
  ctx: TenantContext,
  entryId: bigint,
  opts: { calendarId?: string },
  base: PrismaClient = basePrisma,
  deps: GoogleConnectionTestDeps = {},
): Promise<GoogleConnectionReport> {
  const written: Promise<void>[] = [];
  const report = await runChecks(ctx, entryId, opts, base, deps, written);
  // The screen reads the credential's state again with the report in hand.
  await Promise.all(written);
  return report;
}

async function runChecks(
  ctx: TenantContext,
  entryId: bigint,
  opts: { calendarId?: string },
  base: PrismaClient,
  deps: GoogleConnectionTestDeps,
  // What each call left to be recorded.
  written: Promise<void>[],
): Promise<GoogleConnectionReport> {
  const checks: GoogleConnectionCheck[] = [];
  const report = (
    ok: boolean,
    calendars: GoogleConnectionReport["calendars"] = [],
  ) => ({
    ok,
    checks,
    calendars,
  });
  const credentialRef = `vault:${entryId}`;
  // Who the calls go out as. A held change speaks for that account's approval on record, as the agent's
  // own do. An accepted one does not: Google never asks on a calendar shared with no one, so it would
  // clear a refusal that still stands on the others.
  let who: GoogleGrantee | undefined;
  const record = (
    rec: GoogleMcpCallRecord,
    about: Pick<GoogleMcpUsageEvent, "write" | "account" | "guest"> = {},
  ) => {
    const tenantId = ctx.tenantId;
    if (tenantId != null)
      written.push(
        (deps.recordUsage ?? recordGoogleMcpUsage)(
          tenantId,
          credentialRef,
          { record: rec, ...about },
          base,
        ),
      );
  };
  const call = (
    tool: string,
    args: Record<string, unknown>,
    token: string,
    // NOTE: "invite" is a write that carries a guest. Google can hold it for approval under a
    // policy that lets guestless writes through, so it never speaks for the write policy.
    kind: "read" | "write" | "invite",
  ) =>
    callGoogleMcpTool({
      product: "calendar",
      tool,
      args,
      token,
      timeoutMs: TIMEOUT_MS,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.assertSafe ? { assertSafe: deps.assertSafe } : {}),
      onCall: (rec) =>
        record(rec, {
          ...(kind === "write" && rec.outcome === "ok"
            ? { write: { ok: true } }
            : kind === "write" && rec.outcome === "approval_required"
              ? { write: { ok: false, cause: "agent_policy" } }
              : {}),
          ...(kind === "invite" ? { guest: "asked" } : {}),
          ...(rec.outcome === "approval_required" && who
            ? { account: who }
            : {}),
        }),
    });

  let token: string;
  try {
    const { accessToken, ...account } = deps.resolveAccess
      ? await deps.resolveAccess()
      : await ensureFreshGoogleAccess(ctx, entryId, base);
    token = accessToken;
    who = account;
  } catch (err) {
    // Only a refusal of the stored grant (or no grant at all) means reconnecting. Google's
    // token endpoint failing or not answering is worth a second try first.
    const refused =
      err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500;
    checks.push({
      check: "token",
      status: "failed",
      step: refused ? "reconnect" : "retry",
      detail: err instanceof Error ? err.message : String(err),
    });
    return report(false);
  }

  const listed = await call("list_calendars", { pageSize: 250 }, token, "read");
  if (!listed.ok) {
    if (listed.kind === "unauthorized") {
      const valid = await tokenIsValid(token, deps);
      // NOTE: A token endpoint that did not answer settles nothing: neither the token nor the
      // agent flag is named until a second try reads it.
      checks.push(
        valid === null
          ? { check: "token", status: "skipped" }
          : {
              check: "token",
              status: valid ? "ok" : "failed",
              ...(valid ? {} : { step: "reconnect" as const }),
            },
      );
      checks.push({
        check: "calendar",
        status: "failed",
        step: valid === null ? "retry" : valid ? "agent_flag" : "reconnect",
        detail: listed.message,
      });
      return report(false);
    }
    checks.push({ check: "token", status: "ok" });
    checks.push({
      check: "calendar",
      status: "failed",
      step: stepForFailure(listed),
      detail: listed.message,
    });
    return report(false);
  }
  checks.push({ check: "token", status: "ok" });
  checks.push({ check: "calendar", status: "ok" });
  // The selector offers every calendar the integration picker offers, page by page and as bounded.
  const raw: unknown[] = [];
  let page: GoogleMcpResult = listed;
  for (let n = 1; ; n++) {
    if (!page.ok) {
      // NOTE: A later page failing is a failed read too: a partial selector can hide the very
      // calendar the operator came to test.
      checks[checks.length - 1] = {
        check: "calendar",
        status: "failed",
        step: stepForFailure(page),
        detail: page.message,
      };
      return report(false);
    }
    const data = page.data as {
      calendars?: unknown;
      nextPageToken?: unknown;
    } | null;
    if (Array.isArray(data?.calendars)) raw.push(...data.calendars);
    const next = data?.nextPageToken;
    if (typeof next !== "string" || !next || n >= MAX_CALENDAR_PAGES) break;
    page = await call(
      "list_calendars",
      { pageSize: 250, pageToken: next },
      token,
      "read",
    );
  }
  const calendars = raw.flatMap((c) => {
    const o = c as { id?: unknown; summary?: unknown };
    return typeof o.id === "string"
      ? [
          {
            id: o.id,
            summary: typeof o.summary === "string" ? o.summary : o.id,
          },
        ]
      : [];
  });

  const calendarId = opts.calendarId;
  if (!calendarId) {
    checks.push({ check: "write", status: "skipped" });
    checks.push({ check: "invite", status: "skipped" });
    return report(true, calendars);
  }

  const slot = { ...pastSlot(deps.now?.() ?? new Date()), timeZone: "UTC" };
  const cancel = (eventId: string, removeGuest: boolean) =>
    call(
      "update_event",
      {
        calendarId,
        eventId,
        summary: `${CANCELLED_PREFIX}${PROBE_TITLE}`,
        availability: "AVAILABILITY_FREE",
        ...(removeGuest
          ? {
              removedAttendeeEmails: [INVITE_PROBE_EMAIL],
              notificationLevel: "NONE",
            }
          : {}),
      },
      token,
      removeGuest ? "invite" : "write",
    );

  const created = await call(
    "create_event",
    { calendarId, summary: PROBE_TITLE, ...slot },
    token,
    "write",
  );
  if (!created.ok) {
    checks.push({
      check: "write",
      status: "failed",
      step:
        created.kind === "approval_required" || created.kind === "user_denied"
          ? "write_policy"
          : stepForFailure(created),
      detail: created.message,
    });
    checks.push({ check: "invite", status: "skipped" });
    return report(false, calendars);
  }
  const probeId = eventIdOf(created);
  if (!probeId) {
    checks.push({
      check: "write",
      status: "failed",
      detail: `Google created the test event without returning its id. ${LEFT_BEHIND} "${PROBE_TITLE}": delete it by hand.`,
    });
    checks.push({ check: "invite", status: "skipped" });
    return report(false, calendars);
  }
  const freed = await cancel(probeId, false);
  if (!freed.ok) {
    checks.push({
      check: "write",
      status: "failed",
      step:
        freed.kind === "approval_required"
          ? "write_policy"
          : stepForFailure(freed),
      detail: `${freed.message} ${LEFT_BEHIND} "${PROBE_TITLE}": delete it by hand.`,
    });
    checks.push({ check: "invite", status: "skipped" });
    return report(false, calendars);
  }
  checks.push({ check: "write", status: "ok" });

  const invited = await call(
    "create_event",
    {
      calendarId,
      summary: PROBE_TITLE,
      ...slot,
      attendees: [{ email: INVITE_PROBE_EMAIL }],
      notificationLevel: "NONE",
    },
    token,
    "invite",
  );
  if (!invited.ok) {
    checks.push({
      check: "invite",
      status: "failed",
      step:
        invited.kind === "approval_required" || invited.kind === "user_denied"
          ? "invite_policy"
          : stepForFailure(invited),
      detail: invited.message,
    });
    return report(true, calendars);
  }
  // Removing the guest is an update on an event with a guest, which Google can hold for approval
  // even after the invite went through, so the invite counts only once the event is cleaned up.
  const inviteId = eventIdOf(invited);
  const uninvited = inviteId ? await cancel(inviteId, true) : null;
  if (!uninvited?.ok) {
    const step = !uninvited
      ? null
      : uninvited.kind === "approval_required" ||
          uninvited.kind === "user_denied"
        ? ("invite_policy" as const)
        : stepForFailure(uninvited);
    checks.push({
      check: "invite",
      status: "failed",
      ...(step ? { step } : {}),
      detail: `${uninvited ? `${uninvited.message} ` : "Google created the test event without returning its id. "}${LEFT_BEHIND} "${PROBE_TITLE}", with the test guest: delete it by hand.`,
    });
    return report(true, calendars);
  }
  checks.push({ check: "invite", status: "ok" });
  return report(true, calendars);
}
