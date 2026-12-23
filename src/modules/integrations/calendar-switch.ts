import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import { decryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { fetchBounded } from "@/lib/outbound";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  type CalendarCaller,
  calendarOf,
  cancelledOverMcp,
  reachableAppointments,
} from "@/modules/appointments/record";
import { auditMutation } from "@/modules/audit/service";
import {
  ensureFreshGoogleAccessToken,
  type GoogleOAuthCredential,
} from "@/modules/vault/google-oauth";
import { readVaultRefId, vaultRefWhere } from "@/modules/vault/service";
import {
  type CalendarType,
  calendarPathOf,
  type GoogleCalendarPath,
  otherCalendarType,
} from "./google-calendar-paths";
import {
  APPROVABLE_TOOLS,
  approvalState,
  granteeOf,
  readApprovals,
} from "./google-mcp/approval-store";
import {
  type GoogleConnectionStep,
  testGoogleConnection,
} from "./google-mcp/connection-test";
import {
  CANCELLED_PREFIX,
  stillAsBooked,
} from "./toolpacks/google-calendar-mcp";

// Turning a Google Calendar integration into the other one, in either direction. The row keeps its
// id, so the tools granted to each agent and the whole configuration stay. An agent uses one of the
// two at a time, so the integrations of the same type that share an agent go together.
//
// To the MCP one, the account has to pass the connection test first, or the agent would lose the
// calendar. Back to the legacy one nothing is asked of Google, so nobody is ever stuck.

// What to fix, by the step the connection test stopped at. Any other step is worth another try.
const STEP_REFUSAL: Partial<
  Record<GoogleConnectionStep, (name: string) => AppError>
> = {
  reconnect: (name) =>
    new AppError(
      `"${name}" cannot switch yet: connect the Google account again on its credential`,
      409,
      "errors.googleSwitchReconnect",
      { name },
      "credentialRef",
    ),
  agent_flag: (name) =>
    new AppError(
      `"${name}" cannot switch yet: mark the OAuth client "Use this client for an AI-powered agent" in Google Cloud and wait a few minutes`,
      409,
      "errors.googleSwitchAgentFlag",
      { name },
      "credentialRef",
    ),
  enable_service: (name) =>
    new AppError(
      `"${name}" cannot switch yet: enable the Google Calendar MCP API in the Google Cloud project of its OAuth client`,
      409,
      "errors.googleSwitchEnableService",
      { name },
      "credentialRef",
    ),
  admin_policy: (name) =>
    new AppError(
      `"${name}" cannot switch yet: an administrator of the Google Workspace has to allow AI agents`,
      409,
      "errors.googleSwitchAdminPolicy",
      { name },
      "credentialRef",
    ),
  grant_calendar: (name) =>
    new AppError(
      `"${name}" cannot switch yet: connect the Google account again and grant the Google Calendar permission`,
      409,
      "errors.googleSwitchGrantCalendar",
      { name },
      "credentialRef",
    ),
};

const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars";
const TIMEOUT_MS = 12_000;
const MAX_EVENT_PAGES = 8;

export interface CalendarSwitchPlan {
  from: string;
  to: string;
  // Every integration that goes, the one asked for first.
  integrations: { id: string; name: string }[];
  // The agents that use them.
  agents: { id: string; name: string }[];
  // Those whose Google account has not allowed what the agent books, for the operator to confirm.
  missingApproval: { id: string; name: string; credentialId: string }[];
  // Calendars in the configuration that the MCP server does not list for the account.
  unreadableCalendars: {
    integrationId: string;
    integration: string;
    calendarId: string;
    label: string;
  }[];
  // Bookings ahead that the new integration cannot tie to a customer. null: Google did not say.
  bookingsWithoutCustomer: number | null;
  // Appointments ahead that the new integration cancelled on a blocking calendar. Their events stay
  // there, marked free, and the legacy one counts them as busy on the other calendars.
  cancelledStillBlocking: number;
}

export interface CalendarSwitchDeps {
  testConnection?: typeof testGoogleConnection;
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<void>;
  resolveToken?: (entryId: bigint) => Promise<string>;
}

interface Row {
  id: bigint;
  name: string;
  catalogType: string;
  config: Prisma.JsonValue;
  credentialRef: string | null;
}

const ROW_SELECT = {
  id: true,
  name: true,
  catalogType: true,
  config: true,
  credentialRef: true,
} as const;

// The integrations that go: this one and, through every agent they share, the others of its type.
async function together(
  db: ScopedDb,
  id: bigint,
  target: CalendarType,
): Promise<{ rows: Row[]; agents: { id: bigint; name: string }[] }> {
  const first = await db.integrationInstance.findUnique({
    where: { id },
    select: ROW_SELECT,
  });
  if (!first)
    throw new NotFoundError(
      "integration instance not found",
      "errors.integrationInstanceNotFound",
    );
  const to = otherCalendarType(first.catalogType);
  if (!to)
    throw new AppError(
      "only a Google Calendar integration can be switched",
      400,
      "errors.integrationSwitchNotCalendar",
    );
  // A repeated request, or a screen opened before someone else switched, never takes it back.
  if (to !== target)
    throw new AppError(
      `"${first.name}" is already an integration of that type`,
      409,
      "errors.integrationSwitchAlready",
      { name: first.name },
    );
  const rows = new Map([[first.id, first]]);
  const agents = new Map<bigint, string>();
  const conflicted = new Set<string>();
  let next = [first.id];
  while (next.length > 0) {
    const using: {
      id: bigint;
      name: string;
      toolSelections: { integrationInstance: Row | null }[];
    }[] = await db.agent.findMany({
      where: {
        id: { notIn: [...agents.keys()] },
        toolSelections: { some: { integrationInstanceId: { in: next } } },
      },
      select: {
        id: true,
        name: true,
        toolSelections: {
          where: {
            integrationInstance: {
              catalogType: { in: [first.catalogType, to] },
            },
          },
          select: { integrationInstance: { select: ROW_SELECT } },
        },
      },
      orderBy: { id: "asc" },
    });
    next = [];
    for (const a of using) {
      agents.set(a.id, a.name);
      for (const { integrationInstance: i } of a.toolSelections) {
        if (!i) continue;
        if (i.catalogType === to) conflicted.add(a.name);
        else if (!rows.has(i.id)) {
          rows.set(i.id, i);
          next.push(i.id);
        }
      }
    }
  }
  if (conflicted.size > 0) {
    const names = [...conflicted].join(", ");
    throw new AppError(
      `these agents also use an integration of the other type: ${names}`,
      409,
      "errors.integrationSwitchAgentConflict",
      { agents: names },
    );
  }
  const taken = await db.integrationInstance.findFirst({
    where: {
      catalogType: to,
      name: { in: [...rows.values()].map((r) => r.name) },
    },
    select: { name: true },
  });
  if (taken)
    throw new AppError(
      `there is already an integration named "${taken.name}" of the other type`,
      409,
      "errors.integrationSwitchNameTaken",
      { name: taken.name },
    );
  return {
    rows: [...rows.values()],
    agents: [...agents].map(([agentId, name]) => ({ id: agentId, name })),
  };
}

function configuredCalendars(config: unknown): { id: string; label: string }[] {
  const c = (config ?? {}) as Record<string, unknown>;
  const labels = (c.calendarLabels ?? {}) as Record<string, unknown>;
  const ids = [c.calendarIds, c.blockingCalendarIds].flatMap((v) =>
    Array.isArray(v) ? v : [],
  );
  const clean = ids.flatMap((v) =>
    typeof v === "string" && v.trim() ? [v.trim()] : [],
  );
  return [...new Set(clean)].map((id) => ({
    id,
    label: typeof labels[id] === "string" ? (labels[id] as string) : id,
  }));
}

// The blocking calendars that close time on another calendar of the same integration.
function blockingOthers(config: unknown): string[] {
  const c = (config ?? {}) as Record<string, unknown>;
  const own = configuredCalendars({ calendarIds: c.calendarIds });
  return configuredCalendars({ calendarIds: c.blockingCalendarIds })
    .map((b) => b.id)
    .filter((id) => own.some((o) => o.id !== id));
}

async function entryIdOf(
  db: ScopedDb,
  row: Row,
): Promise<{ id: bigint; secret: string }> {
  const entry =
    row.credentialRef && readVaultRefId(row.credentialRef) !== null
      ? await db.vaultEntry.findFirst({
          where: vaultRefWhere(row.credentialRef),
          select: { id: true, secret: true, kind: true },
        })
      : null;
  if (entry?.kind === "google_oauth") return entry;
  throw new AppError(
    `choose a connected Google account for "${row.name}" before switching`,
    409,
    "errors.integrationSwitchNoCredential",
    { name: row.name },
    "credentialRef",
  );
}

function openedCredential(secret: string): GoogleOAuthCredential | null {
  try {
    return decryptJson<GoogleOAuthCredential>(secret);
  } catch {
    return null;
  }
}

async function lacksApproval(
  db: ScopedDb,
  entry: { id: bigint },
  cred: GoogleOAuthCredential | null,
): Promise<boolean> {
  if (!cred) return true;
  const approvals = await readApprovals(db, entry.id, granteeOf(cred));
  const now = new Date();
  return APPROVABLE_TOOLS.some((tool) =>
    ["none", "held", "refused", "expired"].includes(
      approvalState(approvals.get(tool), now),
    ),
  );
}

const CONTACT_FROM_THREAD = Prisma.sql`
  c."tenant_id" = a."tenant_id"
  AND a."thread_id" = concat_ws(':', c."tenant_id", c."chatwoot_instance_id", c."chatwoot_conversation_id")
  AND c."contact_id" IS NOT NULL`;

// Fills the contact of the records that name none, from the conversation they were booked in: what
// the migration did once, for the rows a previous release still wrote while the deploy was going on.
async function fillContacts(db: ScopedDb): Promise<void> {
  await db.$executeRaw`
    UPDATE "appointments" AS a
    SET "contact_id" = c."contact_id"
    FROM "conversations" AS c
    WHERE a."contact_id" IS NULL AND ${CONTACT_FROM_THREAD}`;
}

// The events ahead that carry the legacy integration's stamp and that the MCP tools would not reach for
// any customer: no record names one, the record was closed, or it is another Google account's.
interface Stamped {
  ev: Record<string, unknown>;
  calendarId: string;
}

async function countWithoutCustomer(
  ctx: TenantContext,
  rows: { row: Row; entryId: bigint; caller: CalendarCaller }[],
  base: PrismaClient,
  deps: CalendarSwitchDeps,
): Promise<number | null> {
  const seen: {
    caller: CalendarCaller;
    allowed: string[];
    ids: Map<string, Stamped>;
  }[] = [];
  try {
    for (const { row, entryId, caller } of rows) {
      const stamped = new Map<string, Stamped>();
      const { calendarIds } = (row.config ?? {}) as Record<string, unknown>;
      const ids = configuredCalendars({ calendarIds });
      seen.push({ caller, allowed: ids.map((c) => c.id), ids: stamped });
      if (ids.length === 0) continue;
      const token = deps.resolveToken
        ? await deps.resolveToken(entryId)
        : await ensureFreshGoogleAccessToken(ctx, entryId, base);
      for (const { id } of ids) {
        let pageToken: string | undefined;
        for (let n = 0; ; n++) {
          if (n === MAX_EVENT_PAGES) return null;
          const url = `${EVENTS_URL}/${encodeURIComponent(id)}/events?${new URLSearchParams(
            {
              singleEvents: "true",
              timeMin: new Date().toISOString(),
              maxResults: "2500",
              fields:
                "nextPageToken,items(id,summary,start,visibility,extendedProperties/private)",
              ...(pageToken ? { pageToken } : {}),
            },
          )}`;
          await (deps.assertSafe ?? assertSafeOutboundUrl)(url);
          const { res, body } = await fetchBounded(
            url,
            {
              method: "GET",
              headers: {
                Authorization: `Bearer ${token}`,
                "User-Agent": "agents",
              },
              redirect: "error",
            },
            {
              timeoutMs: TIMEOUT_MS,
              cap: 2_000_000,
              fetchImpl: deps.fetchImpl ?? fetch,
            },
          );
          if (res.status !== 200) return null;
          const page = JSON.parse(body.text) as {
            nextPageToken?: string;
            items?: {
              id?: string;
              summary?: string;
              start?: unknown;
              visibility?: string;
              extendedProperties?: { private?: { secv4Contact?: string } };
            }[];
          };
          for (const ev of page.items ?? [])
            if (
              ev.id &&
              // One cancelled through the MCP integration stays in the calendar, marked.
              !ev.summary?.startsWith(CANCELLED_PREFIX.trim()) &&
              ev.extendedProperties?.private?.secv4Contact?.startsWith(
                `${ctx.tenantId}:`,
              )
            )
              stamped.set(ev.id, { ev, calendarId: id });
          pageToken = page.nextPageToken;
          if (!pageToken) break;
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "calendar switch: counting the bookings failed");
    return null;
  }
  const missing = new Set(seen.flatMap((s) => [...s.ids.keys()]));
  await runScopedOn(base, ctx, async (db) => {
    for (const { caller, allowed, ids } of seen) {
      if (ids.size === 0) continue;
      const reached = (await reachableAppointments(db, [...ids.keys()], caller))
        // One closed with the mark comes back only as it was booked, where it was booked. The tools leave
        // any other to the team.
        .filter((r) => {
          if (!r.marked) return true;
          const at = ids.get(r.externalId);
          const recorded = calendarOf(r, caller, allowed);
          return (
            at !== undefined &&
            (recorded === null || recorded === at.calendarId) &&
            stillAsBooked(at.ev, r) === "stands"
          );
        })
        .map((r) => r.id);
      // One whose contact the switch itself fills in (fillContacts) is not missing.
      const known = await db.$queryRaw<{ external_id: string }[]>`
        SELECT a."external_id" FROM "appointments" AS a
        WHERE a."id" = ANY(${reached})
          AND (a."contact_id" IS NOT NULL
            OR EXISTS (SELECT 1 FROM "conversations" AS c WHERE ${CONTACT_FROM_THREAD}))`;
      for (const k of known) missing.delete(k.external_id);
    }
  });
  return missing.size;
}

// What the switch would do, or the refusal it would answer with. Changes nothing.
export async function planCalendarSwitch(
  ctx: TenantContext,
  id: bigint,
  to: CalendarType,
  base: PrismaClient = basePrisma,
  deps: CalendarSwitchDeps = {},
): Promise<CalendarSwitchPlan> {
  return (await review(ctx, id, to, base, deps)).plan;
}

async function review(
  ctx: TenantContext,
  id: bigint,
  to: CalendarType,
  base: PrismaClient,
  deps: CalendarSwitchDeps,
): Promise<{ plan: CalendarSwitchPlan; reviewed: Row[] }> {
  const found = await runScopedOn(base, ctx, async (db) => {
    const { rows, agents } = await together(db, id, to);
    const checked = [];
    if (calendarPathOf(to) === "mcp")
      for (const row of rows) {
        const entry = await entryIdOf(db, row);
        const cred = openedCredential(entry.secret);
        const who = cred && granteeOf(cred);
        checked.push({
          row,
          entryId: entry.id,
          caller: {
            credentialRef: row.credentialRef,
            googleAccount: who?.email ?? null,
            googleSubject: who?.sub ?? null,
          },
          lacks: await lacksApproval(db, entry, cred),
        });
      }
    const cancelledStillBlocking =
      calendarPathOf(to) === "rest"
        ? await cancelledOverMcp(
            db,
            rows.flatMap((r) => blockingOthers(r.config)),
          )
        : 0;
    return { rows, agents, checked, cancelledStillBlocking };
  });
  const { rows, agents, checked, cancelledStillBlocking } = found;
  const named = (r: Row) => ({ id: String(r.id), name: r.name });
  const plan: CalendarSwitchPlan = {
    from: (rows[0] as Row).catalogType,
    to,
    integrations: rows.map(named),
    agents: agents.map((a) => ({ id: String(a.id), name: a.name })),
    missingApproval: checked
      .filter((c) => c.lacks)
      .map((c) => ({ ...named(c.row), credentialId: String(c.entryId) })),
    unreadableCalendars: [],
    bookingsWithoutCustomer: 0,
    cancelledStillBlocking,
  };
  if (checked.length === 0) return { plan, reviewed: rows };
  const readable = new Map<bigint, Set<string>>();
  for (const { row, entryId } of checked) {
    let ids = readable.get(entryId);
    if (!ids) {
      const report = await (deps.testConnection ?? testGoogleConnection)(
        ctx,
        entryId,
        {},
        base,
      );
      if (!report.ok) throw notReady(row.name, report.checks);
      ids = new Set(report.calendars.map((c) => c.id));
      readable.set(entryId, ids);
    }
    for (const c of configuredCalendars(row.config))
      if (c.id !== "primary" && !ids.has(c.id))
        plan.unreadableCalendars.push({
          integrationId: String(row.id),
          integration: row.name,
          calendarId: c.id,
          label: c.label,
        });
  }
  plan.bookingsWithoutCustomer = await countWithoutCustomer(
    ctx,
    checked,
    base,
    deps,
  );
  return { plan, reviewed: rows };
}

function notReady(
  name: string,
  checks: { step?: GoogleConnectionStep }[],
): AppError {
  const step = checks.find((c) => c.step)?.step;
  const refusal = step && STEP_REFUSAL[step];
  if (refusal) return refusal(name);
  return new AppError(
    `Google did not answer the connection test of "${name}", try again in a moment`,
    409,
    "errors.googleSwitchRetry",
    { name },
    "credentialRef",
  );
}

export async function switchCalendarIntegration(
  ctx: TenantContext,
  id: bigint,
  // `to` is the type the caller means to end on. `confirmed`: the operator saw which integrations lack
  // the write permission and goes on.
  opts: { to: CalendarType; confirmed?: boolean },
  base: PrismaClient = basePrisma,
  deps: CalendarSwitchDeps = {},
): Promise<CalendarSwitchPlan> {
  const { plan, reviewed } = await review(ctx, id, opts.to, base, deps);
  if (plan.missingApproval.length > 0 && !opts.confirmed) {
    const names = plan.missingApproval.map((i) => i.name).join(", ");
    throw new AppError(
      `the write permission was not given for: ${names}. Give it on the Google credential, or confirm to switch anyway`,
      409,
      "errors.integrationSwitchApproval",
      { names },
    );
  }
  const ids = reviewed.map((r) => r.id);
  await runScopedOn(base, ctx, async (db) => {
    await db.$queryRaw`
      SELECT 1 FROM "integration_instances" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE`;
    // Asked again under the lock: an agent saved meanwhile may have tied another one in, and the
    // account tested may no longer be the one in use.
    const { rows } = await together(db, id, opts.to);
    const same =
      rows.length === reviewed.length &&
      reviewed.every((seen) => {
        const now = rows.find((r) => r.id === seen.id);
        return (
          now?.catalogType === seen.catalogType &&
          now.credentialRef === seen.credentialRef
        );
      });
    if (!same)
      throw new AppError(
        "the integrations changed while the switch was being reviewed",
        409,
        "errors.integrationSwitchChanged",
      );
    const path = calendarPathOf(plan.to) as GoogleCalendarPath;
    if (path === "mcp") await fillContacts(db);
    await db.integrationInstance.updateMany({
      where: { id: { in: ids } },
      data: { catalogType: plan.to },
    });
    for (const r of rows)
      await auditMutation(db, ctx, {
        action: "integration.update",
        target: `integration:${r.id}`,
        before: { catalogType: plan.from, name: r.name },
        after: { catalogType: plan.to, name: r.name },
      });
  });
  return plan;
}
