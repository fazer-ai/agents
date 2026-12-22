import { randomInt } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
import { getGlobalBranding } from "@/api/features/branding/branding.service";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import basePrisma from "@/api/lib/prisma";
import { requireDbId } from "@/lib/db-id";
import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { isNotFound } from "@/modules/integrations/toolpacks/google-calendar";
import {
  ensureFreshGoogleAccess,
  type GoogleOAuthCredential,
} from "@/modules/vault/google-oauth";
import { formatVaultRef } from "@/modules/vault/service";
import {
  APPROVABLE_TOOLS,
  type ApprovableTool,
  type ApprovalState,
  accountOf,
  approvalExpiry,
  approvalState,
  type GoogleGrantee,
  granteeOf,
  readApprovals,
  sameGoogleAccount,
  saveApproval,
} from "./approval-store";
import {
  callGoogleMcpTool,
  type GoogleApprovalPrompt,
  type GoogleMcpCallOptions,
  type GoogleMcpFailure,
  type GoogleMcpResult,
} from "./client";
import {
  type GoogleMcpUsageEvent,
  noteWriteWorked,
  recordGoogleMcpUsage,
} from "./usage";

// A person's approval of Google's MCP tools, from the credential's screen. Google only asks when a
// tool is really called, so asking to book means booking a test event, and answering "always allow"
// runs that call. Moving that same event asks for the second permission, the one moves and
// cancellations need, and the event is then removed by Google's own delete question. Every answer sent here is the choice a person clicked; nothing in this file picks one, and
// the routes refuse an API key. Google's `requestState` travels to the browser and back inside an
// encrypted envelope and is written nowhere.

const TIMEOUT_MS = 20_000;
const ENVELOPE_TTL_MS = 10 * 60_000;
// How long a call whose answer was lost may still be creating its event.
const IN_FLIGHT_MS = 2 * 60_000;
// Pages of 250 events within an hour of one calendar.
const SEARCH_PAGES = 10;
const EVENT_MS = 15 * 60_000;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export type ConsoleLanguage = "pt-BR" | "en";

export interface GoogleApprovalDeps {
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<void>;
  resolveAccess?: () => Promise<{
    accessToken: string;
    email: string | null;
    sub: string | null;
    clientId: string;
  }>;
  now?: () => Date;
  brandName?: () => Promise<string | null>;
}

export interface GoogleApprovalStatus {
  // The connected account, as the screen names it.
  account: string | null;
  // Which account and OAuth client this answer is about, opaque: a request sends it back, so a
  // person never approves for an account that replaced the one they were shown.
  connection: string;
  tools: {
    tool: ApprovableTool;
    state: ApprovalState;
    approvedAt: string | null;
    // Estimated from the click.
    expiresAt: string | null;
    refusedAt: string | null;
  }[];
  // Test events not known to be gone, whatever account they are in.
  events: {
    id: string;
    title: string;
    account: string | null;
    // The connected account is the one that holds it, so it can be deleted from here.
    reachable: boolean;
    // False while nobody knows whether Google created it.
    created: boolean;
    startsAt: string;
  }[];
}

// What a person is shown to decide. `envelope` goes back as it came.
export interface GoogleApprovalQuestion {
  status: "question";
  title: string;
  message: string;
  // The account the answer is for.
  account: string | null;
  envelope: string;
  expiresAt: string;
}

export interface GoogleApprovalFailed {
  status: "failed";
  // "admin_blocked": a Workspace admin policy blocks the action. "no_always": Google offers no
  // permanent permission for it. "expired": the question is no longer valid. "checking": an earlier
  // answer was lost and its event may still appear. "unknown": Google did not answer, so nobody
  // knows whether it ran. "unproven": Google shows the connected account neither the event nor its
  // absence. "changed": the event is not the test one as it was created. "answer_refused": Google
  // turned the answer down for no cause we know. "refused": anything else.
  reason:
    | "admin_blocked"
    | "no_always"
    | "expired"
    | "checking"
    | "unknown"
    | "unproven"
    | "changed"
    | "answer_refused"
    | "refused";
  // Google's own words.
  detail?: string;
}

export type GoogleApprovalRequestResult =
  | GoogleApprovalQuestion
  // An earlier "always allow" whose answer was lost had reached Google: it is on record now.
  | { status: "recovered"; eventId: string }
  // Google booked without asking: the calendar needs no approval, or one already stands.
  | { status: "not_asked"; eventId: string | null }
  | GoogleApprovalFailed;

export type GoogleChangeRequestResult =
  | GoogleApprovalQuestion
  // An earlier "always allow" whose answer was lost had reached Google: it is on record now.
  | { status: "recovered" }
  // Google moved the event without asking.
  | { status: "not_asked" }
  // The test event is already gone, so there is nothing to ask with.
  | { status: "removed" }
  | GoogleApprovalFailed;

export type GoogleApprovalAnswerResult =
  | { status: "approved"; eventId: string | null }
  // Google may have booked it anyway, when another permission took effect in between.
  | { status: "denied"; eventId: string | null }
  | GoogleApprovalFailed;

export type GoogleRemovalRequestResult =
  | GoogleApprovalQuestion
  | { status: "removed" }
  | GoogleApprovalFailed;

export type GoogleRemovalAnswerResult =
  | { status: "removed" }
  | GoogleApprovalFailed;

interface Envelope {
  v: 1;
  kind: "approve" | "remove";
  tool: string;
  entryId: string;
  tenantId: string;
  userId: string;
  sub: string | null;
  email: string | null;
  clientId: string;
  args: Record<string, unknown>;
  requestState: string;
  choices: string[];
  language: ConsoleLanguage;
  // approve: the test event's code and title, and its start once the call ran. remove, and an
  // approval asked by moving the event: its row.
  code?: string;
  title?: string;
  startsAt?: string;
  eventRowId?: string;
  exp: number;
}

function invalidEnvelope(): AppError {
  return new AppError(
    "invalid approval request",
    400,
    "errors.googleApprovalInvalid",
  );
}

function openEnvelope(
  blob: string,
  kind: Envelope["kind"],
  ctx: TenantContext,
  entryId: bigint,
): Envelope {
  let e: Envelope;
  try {
    e = decryptJson<Envelope>(blob);
  } catch {
    // NOTE: The cause is dropped on purpose: nothing about the envelope may reach a log.
    throw invalidEnvelope();
  }
  if (
    e?.v !== 1 ||
    e.kind !== kind ||
    e.entryId !== String(entryId) ||
    e.tenantId !== String(ctx.tenantId) ||
    e.userId !== String(ctx.userId) ||
    typeof e.requestState !== "string" ||
    typeof e.exp !== "number"
  )
    throw invalidEnvelope();
  return e;
}

function accountChanged(): ConflictError {
  return new ConflictError(
    "the connected Google account changed",
    "errors.googleApprovalAccountChanged",
  );
}

function sameConnection(blob: string, who: GoogleGrantee): boolean {
  let shown: GoogleGrantee;
  try {
    shown = decryptJson<GoogleGrantee>(blob);
  } catch {
    throw invalidEnvelope();
  }
  return shown?.clientId === who.clientId && sameGoogleAccount(shown, who);
}

function newCode(): string {
  return Array.from(
    { length: 5 },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join("");
}

function eventTitle(
  language: ConsoleLanguage,
  brand: string,
  code: string,
): string {
  return language === "pt-BR"
    ? `[CANCELADO] Teste de permissão: ${brand}, pode apagar (${code})`
    : `[CANCELLED] Permission test: ${brand}, safe to delete (${code})`;
}

// The event's fifteen minutes from `at`, as Google's tools take them.
function slot(at: Date): { startTime: string; endTime: string } {
  const text = (d: Date) => d.toISOString().replace(".000Z", "+00:00");
  return {
    startTime: text(at),
    endTime: text(new Date(at.getTime() + EVENT_MS)),
  };
}

interface Call {
  ctx: TenantContext;
  entryId: bigint;
  base: PrismaClient;
  deps: GoogleApprovalDeps;
  access: { accessToken: string; who: GoogleGrantee };
  language: ConsoleLanguage;
}

async function openCall(
  ctx: TenantContext,
  entryId: bigint,
  language: ConsoleLanguage,
  base: PrismaClient,
  deps: GoogleApprovalDeps,
): Promise<Call> {
  const got = deps.resolveAccess
    ? await deps.resolveAccess()
    : await ensureFreshGoogleAccess(ctx, entryId, base);
  return {
    ctx,
    entryId,
    base,
    deps,
    language,
    access: {
      accessToken: got.accessToken,
      who: { sub: got.sub, email: got.email, clientId: got.clientId },
    },
  };
}

function clock(c: Call): Date {
  return c.deps.now?.() ?? new Date();
}

function tenantOf(ctx: TenantContext): bigint {
  if (ctx.tenantId == null)
    throw new NotFoundError(
      "google_oauth credential not found",
      "errors.googleOAuthCredentialNotFound",
    );
  return ctx.tenantId;
}

function callGoogle(
  c: Call,
  tool: string,
  args: Record<string, unknown>,
  person?: GoogleMcpCallOptions["person"],
  write?: GoogleMcpUsageEvent["write"],
): Promise<GoogleMcpResult> {
  return callGoogleMcpTool({
    product: "calendar",
    tool,
    args,
    token: c.access.accessToken,
    endpoint: person ? "v1" : "v1self",
    // Only what a person reads is asked in their language: the rest is told apart by its text.
    language: person && c.language === "pt-BR" ? "pt-BR" : "en-US",
    timeoutMs: TIMEOUT_MS,
    ...(person ? { person } : {}),
    ...(c.deps.fetchImpl ? { fetchImpl: c.deps.fetchImpl } : {}),
    ...(c.deps.assertSafe ? { assertSafe: c.deps.assertSafe } : {}),
    onCall: (record) => {
      void recordGoogleMcpUsage(
        tenantOf(c.ctx),
        formatVaultRef(c.entryId),
        { record, ...(write && record.outcome === "ok" ? { write } : {}) },
        c.base,
        clock(c),
      );
    },
  });
}

// Google answered and did not run the tool. Anything else (no answer, one this client cannot read)
// leaves the event possibly created.
function didNotRun(f: GoogleMcpFailure): boolean {
  if (f.kind === "unavailable") return false;
  if (f.kind === "protocol")
    return f.httpStatus !== null && f.httpStatus >= 400 && f.httpStatus < 500;
  return true;
}

function failed(f: GoogleMcpFailure): GoogleApprovalFailed {
  if (f.kind === "admin_blocked")
    return { status: "failed", reason: "admin_blocked", detail: f.message };
  return {
    status: "failed",
    reason: didNotRun(f) ? "refused" : "unknown",
    detail: f.message,
  };
}

function question(
  c: Call,
  prompt: GoogleApprovalPrompt,
  rest: Omit<
    Envelope,
    | "v"
    | "entryId"
    | "tenantId"
    | "userId"
    | "sub"
    | "email"
    | "clientId"
    | "requestState"
    | "choices"
    | "language"
    | "exp"
  >,
): GoogleApprovalQuestion {
  const exp = clock(c).getTime() + ENVELOPE_TTL_MS;
  const envelope: Envelope = {
    v: 1,
    ...rest,
    entryId: String(c.entryId),
    tenantId: String(c.ctx.tenantId),
    userId: String(c.ctx.userId),
    ...c.access.who,
    requestState: prompt.requestState,
    choices: prompt.choices,
    language: c.language,
    exp,
  };
  return {
    status: "question",
    title: prompt.title,
    message: prompt.message,
    account: c.access.who.email,
    envelope: encryptJson(envelope),
    expiresAt: new Date(exp).toISOString(),
  };
}

function createdId(res: GoogleMcpResult): string | null {
  if (!res.ok || !res.data || typeof res.data !== "object") return null;
  const id = (res.data as { id?: unknown }).id;
  return typeof id === "string" && id ? id : null;
}

type EventRow = {
  id: bigint;
  code: string;
  title: string;
  calendarId: string;
  eventId: string | null;
  startsAt: Date;
  googleSubject: string | null;
  googleAccount: string | null;
  oauthClientId: string;
  approvesTool: string | null;
  clickedAt: Date | null;
  refusedAt: Date | null;
  createdBy: bigint | null;
  createdAt: Date;
};

const EVENT_SELECT = {
  id: true,
  code: true,
  title: true,
  calendarId: true,
  eventId: true,
  startsAt: true,
  googleSubject: true,
  googleAccount: true,
  oauthClientId: true,
  approvesTool: true,
  clickedAt: true,
  refusedAt: true,
  createdBy: true,
  createdAt: true,
} as const;

async function trackEvent(
  c: Call,
  ev: { code: string; title: string; calendarId: string; startsAt: Date },
  approvesTool: string | null,
): Promise<bigint> {
  const { who } = c.access;
  try {
    return await runScopedOn(c.base, c.ctx, async (db) => {
      const row = await db.googleApprovalEvent.create({
        data: {
          tenantId: tenantOf(c.ctx),
          vaultEntryId: c.entryId,
          ...ev,
          googleSubject: who.sub,
          googleAccount: who.email,
          oauthClientId: who.clientId,
          approvesTool,
          clickedAt: approvesTool ? clock(c) : null,
          createdBy: c.ctx.userId,
          createdAt: clock(c),
        },
        select: { id: true },
      });
      return row.id;
    });
  } catch (err) {
    // The code is unique per question, so a second row for it is a second click on the same one.
    if (isUniqueViolation(err))
      throw new ConflictError(
        "approval request already answered",
        "errors.googleApprovalAlreadyAnswered",
      );
    throw err;
  }
}

async function updateEvent(
  c: Call,
  id: bigint,
  data: Partial<
    Pick<EventRow, "eventId" | "startsAt" | "approvesTool" | "clickedAt">
  >,
): Promise<void> {
  await runScopedOn(c.base, c.ctx, (db) =>
    db.googleApprovalEvent.updateMany({ where: { id }, data }),
  );
}

async function nameEvent(
  c: Call,
  id: bigint,
  eventId: string | null,
): Promise<void> {
  if (eventId) await updateEvent(c, id, { eventId });
}

function dropEvent(c: Call, id: bigint): Promise<unknown> {
  return runScopedOn(c.base, c.ctx, (db) =>
    db.googleApprovalEvent.deleteMany({ where: { id } }),
  );
}

async function grantOn(
  db: ScopedDb,
  c: Call,
  tool: string,
  who: GoogleGrantee,
  at: Date,
  by: bigint | null,
  recovered?: { refusedAt: Date | null },
): Promise<void> {
  const tenantId = tenantOf(c.ctx);
  await saveApproval(
    db,
    tenantId,
    c.entryId,
    tool,
    who,
    at,
    by,
    recovered?.refusedAt,
  );
  if (recovered) await noteWriteWorked(db, tenantId, c.entryId, at);
  await auditMutation(db, c.ctx, {
    action: "google_approval.grant",
    target: formatVaultRef(c.entryId),
    after: {
      tool,
      choice: "always",
      account: who.email,
      approvedAt: at.toISOString(),
      // Who clicked. On a recovered approval the actor of this row is only who found it.
      approvedBy: by === null ? null : String(by),
      ...(recovered ? { recovered: true } : {}),
    },
  });
}

// The approval a lost answer turned out to have given, dated from its click.
async function recoverGrant(
  db: ScopedDb,
  c: Call,
  row: EventRow & { approvesTool: string },
): Promise<void> {
  const who = { ...accountOf(row), clientId: row.oauthClientId };
  const at = row.clickedAt ?? row.createdAt;
  const current = (await readApprovals(db, c.entryId, who)).get(
    row.approvesTool,
  );
  if (current?.approvedAt && current.approvedAt >= at) return;
  await grantOn(db, c, row.approvesTool, who, at, row.createdBy, {
    refusedAt: row.refusedAt,
  });
}

// A primary calendar's id is the account's email, and a rename of the account can hand that address
// to another calendar, before or after the credential reconnects. The event was made by the account
// connected now, so its primary calendar goes by the name that always means that one.
function calendarOf(row: EventRow): string {
  return row.calendarId.toLowerCase() === row.googleAccount
    ? "primary"
    : row.calendarId;
}

function instant(v: unknown): number {
  const at = (v as { dateTime?: unknown } | null | undefined)?.dateTime;
  return typeof at === "string" ? Date.parse(at) : Number.NaN;
}

// The fields of Google's event that are empty on the one this file creates and that a person can
// fill. A recurring event answers with its first occurrence's time, so only these tell a series.
export const PERSONS_FIELDS = [
  "description",
  "location",
  "attendees",
  "attachments",
  "recurrence",
  "recurringEventId",
  "originalStartTime",
  "conferenceData",
  "conferenceUrl",
  "colorId",
  "label",
  "taskId",
  "overrideReminders",
  "guestPermissions",
  "focusTimeProperties",
  "outOfOfficeProperties",
  "workingLocationProperties",
] as const;

function isFilled(v: unknown): boolean {
  return v && typeof v === "object" ? Object.keys(v).length > 0 : !!v;
}

// When the test event starts, or null when it is not as this file left it: anything a person changed
// makes it theirs, and it is not touched from here. One move this file makes is a slot of its own
// length away, and its answer can get lost, so the slot beside the one on record counts too.
function testEventStart(data: unknown, row: EventRow): number | null {
  if (!data || typeof data !== "object") return null;
  const e = data as Record<string, unknown>;
  const from = instant(e.start);
  const off = Math.abs(from - row.startsAt.getTime());
  return e.summary === row.title &&
    (off === 0 || off === EVENT_MS) &&
    instant(e.end) === from + EVENT_MS &&
    e.availability === "AVAILABILITY_FREE" &&
    (e.eventType ?? "DEFAULT") === "DEFAULT" &&
    (e.status ?? "confirmed") === "confirmed" &&
    (e.visibility ?? "default") === "default" &&
    e.useDefaultReminders !== false &&
    !PERSONS_FIELDS.some((k) => isFilled(e[k]))
    ? from
    : null;
}

// Reads every page of the event's own minutes. An answer that is not a list, or one that never
// ends, is no proof that the event is not there.
async function findByCode(
  c: Call,
  row: EventRow,
): Promise<{ id: string } | GoogleApprovalFailed | null> {
  const hits: { id: string; ours: boolean }[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < SEARCH_PAGES; page++) {
    const res = await callGoogle(c, "list_events", {
      calendarId: calendarOf(row),
      startTime: new Date(row.startsAt.getTime() - 20 * 60_000).toISOString(),
      endTime: new Date(row.startsAt.getTime() + 40 * 60_000).toISOString(),
      pageSize: 250,
      ...(pageToken ? { pageToken } : {}),
    });
    if (!res.ok) return failed(res);
    const list = eventList(res.data);
    if (!list) return { status: "failed", reason: "unknown" };
    for (const e of list.events) {
      const o = e as { id?: unknown; summary?: unknown } | null;
      if (
        typeof o?.id === "string" &&
        typeof o.summary === "string" &&
        o.summary.includes(`(${row.code})`)
      )
        hits.push({ id: o.id, ours: testEventStart(o, row) !== null });
    }
    pageToken = list.nextPageToken;
    if (pageToken) continue;
    if (hits.length === 0) return null;
    // A copy, or the event after somebody edited it: neither can be taken for the original.
    const [hit] = hits;
    return hit?.ours && hits.length === 1
      ? { id: hit.id }
      : { status: "failed", reason: "changed" };
  }
  return { status: "failed", reason: "unknown" };
}

// Google leaves `events` out of an empty list, so its absence is an empty page only in an object.
function eventList(
  data: unknown,
): { events: unknown[]; nextPageToken: string | null } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { events = [], nextPageToken } = data as {
    events?: unknown;
    nextPageToken?: unknown;
  };
  if (!Array.isArray(events)) return null;
  return {
    events,
    nextPageToken:
      typeof nextPageToken === "string" && nextPageToken ? nextPageToken : null,
  };
}

// An event whose creation got no answer, looked up by the code in its title. Found means the call
// ran, and so did the approval it carried.
async function settle(
  c: Call,
  row: EventRow,
): Promise<
  { found: string } | { gone: true } | { failure: GoogleApprovalFailed }
> {
  const hit = await findByCode(c, row);
  if (hit && "status" in hit) return { failure: hit };
  if (hit) {
    await runScopedOn(c.base, c.ctx, async (db) => {
      const { count } = await db.googleApprovalEvent.updateMany({
        where: { id: row.id, eventId: null },
        data: { eventId: hit.id },
      });
      if (count === 0 || !row.approvesTool) return;
      await recoverGrant(db, c, { ...row, approvesTool: row.approvesTool });
    });
    return { found: hit.id };
  }
  if (clock(c).getTime() - row.createdAt.getTime() < IN_FLIGHT_MS)
    return { failure: { status: "failed", reason: "checking" } };
  await dropEvent(c, row.id);
  return { gone: true };
}

export async function readGoogleApprovalStatus(
  ctx: TenantContext,
  entryId: bigint,
  cred: GoogleOAuthCredential,
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<GoogleApprovalStatus> {
  const connected = !!(cred.accessToken && cred.refreshToken);
  const who = granteeOf(cred);
  return runScopedOn(base, ctx, async (db) => {
    const approvals: Awaited<ReturnType<typeof readApprovals>> = connected
      ? await readApprovals(db, entryId, who)
      : new Map();
    const events = await db.googleApprovalEvent.findMany({
      where: { vaultEntryId: entryId },
      orderBy: { id: "asc" },
      select: EVENT_SELECT,
    });
    return {
      account: who.email,
      connection: encryptJson(who),
      tools: APPROVABLE_TOOLS.map((tool) => {
        const row = approvals.get(tool);
        const state = approvalState(row, now);
        return {
          tool,
          state,
          approvedAt: row?.approvedAt?.toISOString() ?? null,
          expiresAt: row?.approvedAt
            ? approvalExpiry(row.approvedAt).toISOString()
            : null,
          refusedAt:
            state === "refused" || state === "held"
              ? (row?.lastRefusedAt?.toISOString() ?? null)
              : null,
        };
      }),
      events: events.map((e) => ({
        id: String(e.id),
        title: e.title,
        account: e.googleAccount,
        reachable: connected && sameGoogleAccount(accountOf(e), who),
        created: e.eventId !== null,
        startsAt: e.startsAt.toISOString(),
      })),
    };
  });
}

// Opens Google's question for booking on `calendarId`. The question creates nothing; when Google
// has none to ask, the event it booked instead stays on record until it is deleted.
export async function requestGoogleApproval(
  ctx: TenantContext,
  entryId: bigint,
  opts: { connection: string; calendarId: string; language: ConsoleLanguage },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleApprovalRequestResult> {
  const c = await openCall(ctx, entryId, opts.language, base, deps);
  if (!sameConnection(opts.connection, c.access.who)) throw accountChanged();
  // An answer that got lost is settled first, so a second try never piles up a second event. Only
  // what can still be on its way to this calendar holds the request back: an event that is out of
  // reach or was edited stays listed for its own cleanup.
  const pending = await runScopedOn(base, ctx, (db) =>
    db.googleApprovalEvent.findMany({
      where: { vaultEntryId: entryId, eventId: null },
      select: EVENT_SELECT,
    }),
  );
  for (const row of pending) {
    // An answer sent through another OAuth client approved nothing for this one. Its event stays
    // listed, and is settled from there.
    if (
      row.oauthClientId !== c.access.who.clientId ||
      !sameGoogleAccount(accountOf(row), c.access.who) ||
      (!row.approvesTool && row.calendarId !== opts.calendarId)
    )
      continue;
    const r = await settle(c, row);
    if ("failure" in r) {
      const { reason } = r.failure;
      if (
        row.calendarId === opts.calendarId &&
        (reason === "checking" || reason === "unknown")
      )
        return r.failure;
      continue;
    }
    // The lost answer had worked, so asking again would only book a second event.
    if ("found" in r)
      return {
        status: row.approvesTool ? "recovered" : "not_asked",
        eventId: String(row.id),
      };
  }

  const brand =
    (deps.brandName
      ? await deps.brandName()
      : (await getGlobalBranding(base)).brandName) || "fazer.ai agents";
  const code = newCode();
  const title = eventTitle(opts.language, brand, code);
  // Yesterday, on the hour, and free: it holds nobody's time even if it is left behind.
  const startsAt = new Date(clock(c).getTime() - 86_400_000);
  startsAt.setUTCMinutes(0, 0, 0);
  const args = {
    calendarId: opts.calendarId,
    summary: title,
    ...slot(startsAt),
    availability: "AVAILABILITY_FREE",
    notificationLevel: "NONE",
  };
  const ev = { code, title, calendarId: opts.calendarId, startsAt };
  const rowId = await trackEvent(c, ev, null);
  const res = await callGoogle(c, "create_event", args, {}, { ok: true });
  if (res.ok) {
    await nameEvent(c, rowId, createdId(res));
    return { status: "not_asked", eventId: String(rowId) };
  }
  if (didNotRun(res)) await dropEvent(c, rowId);
  if (!res.prompt) return failed(res);
  if (!res.prompt.choices.includes("ALLOW_TOOL_ALWAYS"))
    return {
      status: "failed",
      reason: "no_always",
      detail: res.prompt.message,
    };
  return question(c, res.prompt, {
    kind: "approve",
    tool: "create_event",
    args,
    code,
    title,
    startsAt: startsAt.toISOString(),
  });
}

// Opens Google's question for moving and cancelling, by moving the test event one slot: Google asks
// only about a call that would change something, and the new time also tells later whether a lost
// answer went through.
export async function requestGoogleChangeApproval(
  ctx: TenantContext,
  entryId: bigint,
  eventRowId: bigint,
  opts: { language: ConsoleLanguage },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleChangeRequestResult> {
  const found = await findTestEvent(ctx, entryId, eventRowId, opts, base, deps);
  if ("status" in found) return found;
  const { c, row, eventId, start, recovered } = found;
  // The person was asked about booking for this account and client, so the second question is too.
  if (row.oauthClientId !== c.access.who.clientId) throw accountChanged();
  if (recovered) return { status: "recovered" };
  // Still where it was before the last click: that answer never ran, and the next move must not be
  // taken for it.
  if (start !== row.startsAt.getTime())
    await updateEvent(c, row.id, {
      startsAt: new Date(start),
      approvesTool: null,
    });
  const target = new Date(start + EVENT_MS);
  const args = {
    calendarId: calendarOf(row),
    eventId,
    ...slot(target),
    notificationLevel: "NONE",
  };
  const res = await callGoogle(c, "update_event", args, {}, { ok: true });
  if (res.ok) {
    await updateEvent(c, row.id, { startsAt: target });
    return { status: "not_asked" };
  }
  if (!res.prompt) return failed(res);
  if (!res.prompt.choices.includes("ALLOW_TOOL_ALWAYS"))
    return {
      status: "failed",
      reason: "no_always",
      detail: res.prompt.message,
    };
  return question(c, res.prompt, {
    kind: "approve",
    tool: "update_event",
    args,
    startsAt: target.toISOString(),
    eventRowId: String(row.id),
  });
}

async function openAnswer(
  ctx: TenantContext,
  entryId: bigint,
  kind: Envelope["kind"],
  envelope: string,
  base: PrismaClient,
  deps: GoogleApprovalDeps,
): Promise<{ c: Call; e: Envelope; expired: boolean }> {
  const e = openEnvelope(envelope, kind, ctx, entryId);
  const c = await openCall(ctx, entryId, e.language, base, deps);
  if (!sameGoogleAccount({ sub: e.sub, email: e.email }, c.access.who))
    throw accountChanged();
  // Google ties its question to the OAuth client that opened it.
  return {
    c,
    e,
    expired:
      e.exp <= clock(c).getTime() || e.clientId !== c.access.who.clientId,
  };
}

const EXPIRED: GoogleApprovalFailed = { status: "failed", reason: "expired" };

// Why an answer did not count. Google asking again proves the question was no longer the one open. A
// refusal of the answer itself proves nothing, so it only says that the request may have expired,
// and the refusals with a cause we know (the token, the service, an administrator) keep their own.
function answerFailed(f: GoogleMcpFailure): GoogleApprovalFailed {
  if (f.kind === "approval_required") return EXPIRED;
  const r = failed(f);
  return r.reason === "refused" &&
    (f.kind === "protocol" || f.kind === "tool_error")
    ? { ...r, reason: "answer_refused" }
    : r;
}

// The grant of an answered question. Google runs a call without looking at its answer when somebody
// else's took effect since the question opened, and then that one stands, with its date and author.
async function grantAnswered(
  db: ScopedDb,
  c: Call,
  e: Envelope,
  clickedAt: Date,
): Promise<void> {
  const { who } = c.access;
  const current = (await readApprovals(db, c.entryId, who)).get(e.tool);
  if (
    current?.approvedAt &&
    current.approvedAt.getTime() > e.exp - ENVELOPE_TTL_MS
  )
    return;
  await grantOn(db, c, e.tool, who, clickedAt, c.ctx.userId ?? null);
}

function auditDenial(c: Call, tool: string): Promise<unknown> {
  return runScopedOn(c.base, c.ctx, (db) =>
    auditMutation(db, c.ctx, {
      action: "google_approval.deny",
      target: formatVaultRef(c.entryId),
      after: { tool, choice: "deny", account: c.access.who.email },
    }),
  );
}

// The answer to the question that moving the test event opened. The event stays either way.
async function answerChange(
  c: Call,
  e: Envelope,
  choice: "always" | "deny",
): Promise<GoogleApprovalAnswerResult> {
  if (!e.eventRowId || !e.startsAt) throw invalidEnvelope();
  const row = await loadEvent(c, requireDbId(e.eventRowId));
  const target = new Date(e.startsAt);
  const eventId = String(row.id);
  const send = (picked: string, write?: { ok: true }) =>
    callGoogle(
      c,
      e.tool,
      e.args,
      { answer: { requestState: e.requestState, choice: picked } },
      write,
    );
  if (choice === "deny") {
    if (e.choices.includes("DENY_ONCE")) {
      const res = await send("DENY_ONCE");
      if (res.ok) await updateEvent(c, row.id, { startsAt: target });
    }
    await auditDenial(c, e.tool);
    return { status: "denied", eventId };
  }
  if (!e.choices.includes("ALLOW_TOOL_ALWAYS")) throw invalidEnvelope();
  const clickedAt = clock(c);
  await updateEvent(c, row.id, {
    startsAt: target,
    approvesTool: e.tool,
    clickedAt,
  });
  const res = await send("ALLOW_TOOL_ALWAYS", { ok: true });
  if (res.ok) {
    await runScopedOn(c.base, c.ctx, async (db) => {
      await db.googleApprovalEvent.updateMany({
        where: { id: row.id },
        data: { approvesTool: null },
      });
      await grantAnswered(db, c, e, clickedAt);
    });
    return { status: "approved", eventId };
  }
  if (didNotRun(res)) await updateEvent(c, row.id, { approvesTool: null });
  return answerFailed(res);
}

// Sends Google the choice a person clicked. "always" runs the call that was asked about.
export async function answerGoogleApproval(
  ctx: TenantContext,
  entryId: bigint,
  opts: { envelope: string; choice: "always" | "deny" },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleApprovalAnswerResult> {
  const { c, e, expired } = await openAnswer(
    ctx,
    entryId,
    "approve",
    opts.envelope,
    base,
    deps,
  );
  if (expired) return EXPIRED;
  if (e.tool === "update_event") return answerChange(c, e, opts.choice);
  const answer = (choice: string) => ({
    answer: { requestState: e.requestState, choice },
  });

  if (!e.code || !e.title || !e.startsAt) throw invalidEnvelope();
  const ev = {
    code: e.code,
    title: e.title,
    calendarId: String(e.args.calendarId),
    startsAt: new Date(e.startsAt),
  };

  if (opts.choice === "deny") {
    let eventId: string | null = null;
    if (e.choices.includes("DENY_ONCE")) {
      // The answer repeats the booking call, and Google runs it without looking at the answer when
      // another permission took effect since the question opened: the event is tracked all the same.
      const rowId = await trackEvent(c, ev, null);
      const res = await callGoogle(c, e.tool, e.args, answer("DENY_ONCE"));
      if (res.ok) {
        await nameEvent(c, rowId, createdId(res));
        eventId = String(rowId);
      } else if (didNotRun(res)) await dropEvent(c, rowId);
    }
    await auditDenial(c, e.tool);
    return { status: "denied", eventId };
  }

  if (!e.choices.includes("ALLOW_TOOL_ALWAYS")) throw invalidEnvelope();
  const clickedAt = clock(c);
  const rowId = await trackEvent(c, ev, e.tool);
  const res = await callGoogle(c, e.tool, e.args, answer("ALLOW_TOOL_ALWAYS"), {
    ok: true,
  });
  if (res.ok) {
    const eventId = createdId(res);
    await runScopedOn(base, ctx, async (db) => {
      await db.googleApprovalEvent.updateMany({
        where: { id: rowId },
        data: { ...(eventId ? { eventId } : {}), approvesTool: null },
      });
      await grantAnswered(db, c, e, clickedAt);
    });
    return { status: "approved", eventId: String(rowId) };
  }
  if (didNotRun(res)) await dropEvent(c, rowId);
  // Asked again: the answer no longer matched a question Google was waiting on.
  return answerFailed(res);
}

async function loadEvent(
  c: { ctx: TenantContext; entryId: bigint; base: PrismaClient },
  id: bigint,
): Promise<EventRow> {
  const row = await runScopedOn(c.base, c.ctx, (db) =>
    db.googleApprovalEvent.findFirst({
      where: { id, vaultEntryId: c.entryId },
      select: EVENT_SELECT,
    }),
  );
  if (!row)
    throw new NotFoundError(
      "approval test event not found",
      "errors.googleApprovalEventNotFound",
    );
  return row;
}

async function clearEvent(
  c: { ctx: TenantContext; entryId: bigint; base: PrismaClient },
  row: { id: bigint; title: string; googleAccount: string | null },
  how: "deleted" | "already_gone" | "dismissed",
): Promise<void> {
  await runScopedOn(c.base, c.ctx, async (db) => {
    const { count } = await db.googleApprovalEvent.deleteMany({
      where: { id: row.id },
    });
    if (count === 0) return;
    await auditMutation(db, c.ctx, {
      action: "google_approval_event.remove",
      target: formatVaultRef(c.entryId),
      before: { title: row.title, account: row.googleAccount },
      after: { result: how },
    });
  });
}

interface TestEvent {
  start: number;
  // Its time proves that a lost "always allow" for moving it went through, and that is on record now.
  recovered: boolean;
}

// Whether `eventId` is still the test event, asked of Google right before each step that changes it
// or leads to its deletion: somebody may have turned it into a real one by hand. Nothing is done on a
// doubt.
async function checkEvent(
  c: Call,
  row: EventRow,
  eventId: string,
): Promise<TestEvent | { status: "removed" } | GoogleApprovalFailed> {
  const calendarId = calendarOf(row);
  const cur = await callGoogle(c, "get_event", { calendarId, eventId });
  if (cur.ok) {
    const start = testEventStart(cur.data, row);
    if (start === null) return { status: "failed", reason: "changed" };
    const recovered =
      row.approvesTool === "update_event" && start === row.startsAt.getTime();
    if (recovered)
      await runScopedOn(c.base, c.ctx, async (db) => {
        const { count } = await db.googleApprovalEvent.updateMany({
          where: { id: row.id, approvesTool: "update_event" },
          data: { approvesTool: null },
        });
        if (count > 0)
          await recoverGrant(db, c, { ...row, approvesTool: "update_event" });
      });
    return { start, recovered };
  }
  // Google can hold even a read for approval, and then nobody has seen what the event is now.
  if (cur.kind === "approval_required")
    return { status: "failed", reason: "unproven", detail: cur.message };
  if (!isNotFound(cur)) return failed(cur);
  // Google words a deleted event and a calendar it does not show the same way, so the calendar is
  // read before the event is taken as gone.
  const seen = await callGoogle(c, "list_events", {
    calendarId,
    startTime: row.startsAt.toISOString(),
    endTime: new Date(row.startsAt.getTime() + 60_000).toISOString(),
    pageSize: 1,
  });
  if (!seen.ok)
    return isNotFound(seen)
      ? { status: "failed", reason: "unproven", detail: seen.message }
      : failed(seen);
  if (!eventList(seen.data)) return { status: "failed", reason: "unknown" };
  await clearEvent(c, row, "already_gone");
  return { status: "removed" };
}

// The test event of a row, read in Google as the connected account.
async function findTestEvent(
  ctx: TenantContext,
  entryId: bigint,
  eventRowId: bigint,
  opts: { language: ConsoleLanguage },
  base: PrismaClient,
  deps: GoogleApprovalDeps,
): Promise<
  | ({ c: Call; row: EventRow; eventId: string } & TestEvent)
  | { status: "removed" }
  | GoogleApprovalFailed
> {
  const row = await loadEvent({ ctx, entryId, base }, eventRowId);
  const c = await openCall(ctx, entryId, opts.language, base, deps);
  if (!sameGoogleAccount(accountOf(row), c.access.who))
    throw new ConflictError(
      "the event is in another Google account",
      "errors.googleApprovalWrongAccount",
    );
  let eventId = row.eventId;
  if (!eventId) {
    const r = await settle(c, row);
    if ("failure" in r) return r.failure;
    if ("gone" in r) return { status: "removed" };
    eventId = r.found;
  }
  const seen = await checkEvent(c, row, eventId);
  return "status" in seen ? seen : { c, row, eventId, ...seen };
}

// Opens Google's question for deleting a test event, or finds out it is already gone.
export async function requestGoogleEventRemoval(
  ctx: TenantContext,
  entryId: bigint,
  eventRowId: bigint,
  opts: { language: ConsoleLanguage },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleRemovalRequestResult> {
  const found = await findTestEvent(ctx, entryId, eventRowId, opts, base, deps);
  if ("status" in found) return found;
  const { c, row, eventId } = found;
  const calendarId = calendarOf(row);
  const args = { calendarId, eventId, notificationLevel: "NONE" };
  const res = await callGoogle(c, "delete_event", args, {});
  if (res.ok) {
    await clearEvent(c, row, "deleted");
    return { status: "removed" };
  }
  if (!res.prompt?.choices.includes("ALLOW_ONCE")) return failed(res);
  return question(c, res.prompt, {
    kind: "remove",
    tool: "delete_event",
    args,
    eventRowId: String(row.id),
  });
}

// Sends Google the "delete" a person clicked, once, for this event alone.
export async function answerGoogleEventRemoval(
  ctx: TenantContext,
  entryId: bigint,
  eventRowId: bigint,
  opts: { envelope: string },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleRemovalAnswerResult> {
  const { c, e, expired } = await openAnswer(
    ctx,
    entryId,
    "remove",
    opts.envelope,
    base,
    deps,
  );
  if (expired) return EXPIRED;
  if (e.eventRowId !== String(eventRowId)) throw invalidEnvelope();
  const row = await loadEvent(c, eventRowId);
  const seen = await checkEvent(c, row, String(e.args.eventId));
  if ("status" in seen) return seen;
  const res = await callGoogle(c, e.tool, e.args, {
    answer: { requestState: e.requestState, choice: "ALLOW_ONCE" },
  });
  if (!res.ok) return answerFailed(res);
  await clearEvent(c, row, "deleted");
  return { status: "removed" };
}

// The person says they deleted it in Google: the record goes, and Google is not asked.
export async function dismissGoogleApprovalEvent(
  ctx: TenantContext,
  entryId: bigint,
  eventRowId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  const at = { ctx, entryId, base };
  await clearEvent(at, await loadEvent(at, eventRowId), "dismissed");
}
