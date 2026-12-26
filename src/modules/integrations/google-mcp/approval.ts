import { randomInt } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
import { getGlobalBranding } from "@/api/features/branding/branding.service";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { HTTP_IDLE_TIMEOUT_S } from "@/api/lib/http-idle";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { AppError, ConflictError, NotFoundError } from "@/lib/errors";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { isNotFound } from "@/modules/integrations/toolpacks/google-calendar-mcp";
import {
  askToReconnect,
  ensureFreshGoogleAccess,
  type GoogleOAuthCredential,
} from "@/modules/vault/google-oauth";
import { formatVaultRef } from "@/modules/vault/service";
import {
  APPROVABLE_TOOLS,
  type ApprovableTool,
  type ApprovalState,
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
  type GoogleMcpCallOptions,
  type GoogleMcpFailure,
  type GoogleMcpResult,
} from "./client";
import { type GoogleMcpUsageEvent, recordGoogleMcpUsage } from "./usage";

// A person's approval of Google's MCP tools, from the credential's screen. Google only asks when a
// tool is really called, so asking to book means booking a test event, and answering "always allow"
// runs that call. Moving that same event asks for the second permission, the one moves and
// cancellations need. The event stays in the calendar for the person to delete in Google: nothing
// here deletes one. An "always allow" is sent only when a person clicked it, and the routes refuse an
// API key. What the next step needs (Google's `requestState`, the event) travels to the browser and
// back inside an encrypted envelope and is written nowhere. An answer that gets lost is told as
// unknown and never looked up later.

// All a request may spend on Google, so that its own answer, the title of an event that may exist
// included, leaves before the server gives up on the connection.
const BUDGET_MS = Math.min(20_000, HTTP_IDLE_TIMEOUT_S * 1000 - 3000);
// Reading the event is quick, and the call after it needs the time.
const READ_MS = 5000;
// With less than this left nothing is sent: an answer would hardly come.
const LEAST_MS = 3000;
const ENVELOPE_TTL_MS = 10 * 60_000;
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
  // Milliseconds of a clock that only goes forward.
  tick?: () => number;
  brandName?: () => Promise<string | null>;
}

export interface GoogleApprovalStatus {
  // The connected account, as the screen names it.
  account: string | null;
  // Which account and OAuth client this answer is about, opaque: a request sends it back, so a
  // person never approves for an account that replaced the one they were shown.
  connection: string;
  // The title a request opened from this answer gives its test event. It is on screen before anything
  // is sent, so a cut connection cannot take it away, and it travels back inside `connection`.
  eventTitle: string;
  tools: {
    tool: ApprovableTool;
    state: ApprovalState;
    approvedAt: string | null;
    // Estimated from the click.
    expiresAt: string | null;
    refusedAt: string | null;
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

// The test event a request left in Google Calendar, for the person to delete there.
export interface GoogleTestEvent {
  // Ends with a code, to search for it.
  title: string;
  // Google's page of the event. null when Google did not say whether it created it.
  link: string | null;
  // The Google account that opens the link.
  account: string | null;
  // What the request for moving and cancelling takes, opaque. null when there is no event to move.
  handle: string | null;
}

export interface GoogleApprovalFailed {
  status: "failed";
  // "admin_blocked": a Workspace admin policy blocks the action. "no_always": Google offers no
  // permanent permission for it. "expired": the question is no longer valid. "unknown": Google did
  // not answer, so nobody knows whether it ran. "changed", "gone", "unproven": the test event was
  // edited, is not there, or could not be read, so nothing was sent. "answer_refused": Google turned
  // the answer down for no cause we know. "refused": anything else.
  reason:
    | "admin_blocked"
    | "no_always"
    | "expired"
    | "unknown"
    | "changed"
    | "gone"
    | "unproven"
    | "answer_refused"
    | "refused";
  // Google's own words. Absent when it gave no usable answer: that cause goes to the log.
  detail?: string;
  // The event Google may have created, when its answer got lost.
  event?: GoogleTestEvent;
}

export type GoogleApprovalRequestResult =
  | GoogleApprovalQuestion
  // Google booked without asking. It never asks on a calendar shared with no one, so this says
  // nothing about a saved permission.
  | { status: "not_asked"; event: GoogleTestEvent }
  | GoogleApprovalFailed;

export type GoogleChangeRequestResult =
  | GoogleApprovalQuestion
  // Google moved the event without asking.
  | { status: "not_asked" }
  | GoogleApprovalFailed;

export type GoogleApprovalAnswerResult =
  // `event`: the one the answer created, or the one it moved. null when somebody had approved it
  // since the question opened, and then nothing was sent.
  | { status: "approved"; event: GoogleTestEvent | null }
  | { status: "denied" }
  | GoogleApprovalFailed;

// Who may open a sealed blob, and until when.
interface Seal extends GoogleGrantee {
  v: 1;
  kind: "question" | "event";
  entryId: string;
  tenantId: string;
  userId: string;
  exp: number;
}

// The test event as Google last described it. `updated` is Google's time of its last change.
interface EventRef {
  calendarId: string;
  eventId: string;
  title: string;
  link: string | null;
  startsAt: string;
  updated: string;
}

interface Question {
  tool: ApprovableTool;
  args: Record<string, unknown>;
  requestState: string;
  choices: string[];
  language: ConsoleLanguage;
  // The title of the event the answer creates, or the event it moves.
  title: string;
  event?: EventRef;
}

function invalidEnvelope(): AppError {
  return new AppError(
    "invalid approval request",
    400,
    "errors.googleApprovalInvalid",
  );
}

function seal<T extends object>(
  c: Call,
  kind: Seal["kind"],
  data: T,
): { blob: string; exp: number } {
  const exp = clock(c).getTime() + ENVELOPE_TTL_MS;
  const by: Seal = {
    v: 1,
    kind,
    entryId: String(c.entryId),
    tenantId: String(c.ctx.tenantId),
    userId: String(c.ctx.userId),
    ...c.access.who,
    exp,
  };
  return { blob: encryptJson({ ...data, ...by }), exp };
}

function unseal<T extends object>(
  blob: string,
  kind: Seal["kind"],
  ctx: TenantContext,
  entryId: bigint,
): Seal & T {
  let e: Seal & T;
  try {
    e = decryptJson<Seal & T>(blob);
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

function tooSlow(): AppError {
  return new AppError(
    "Google took too long, and nothing was sent",
    504,
    "errors.googleApprovalTooSlow",
  );
}

// What the person was shown when they opened a request.
interface Shown extends GoogleGrantee {
  eventTitle: string;
}

function readShown(blob: string): Shown {
  let shown: Shown;
  try {
    shown = decryptJson<Shown>(blob);
  } catch {
    throw invalidEnvelope();
  }
  if (typeof shown?.eventTitle !== "string") throw invalidEnvelope();
  return shown;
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
  // What is left of the budget, in milliseconds.
  left: () => number;
}

async function openCall(
  ctx: TenantContext,
  entryId: bigint,
  language: ConsoleLanguage,
  base: PrismaClient,
  deps: GoogleApprovalDeps,
): Promise<Call> {
  const tick = deps.tick ?? (() => performance.now());
  const from = tick();
  let got: Awaited<ReturnType<typeof ensureFreshGoogleAccess>>;
  try {
    got = deps.resolveAccess
      ? await deps.resolveAccess()
      : await ensureFreshGoogleAccess(ctx, entryId, base);
  } catch (err) {
    if (err instanceof AppError) throw askToReconnect(err);
    // Google's token endpoint not answering. Nothing was sent to the calendar, and a bare 500 would
    // read on the screen as a call that may have run.
    logger.warn({ err }, "google approval: no token from Google");
    throw tooSlow();
  }
  return {
    left: () => BUDGET_MS - (tick() - from),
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

async function callGoogle(
  c: Call,
  tool: string,
  args: Record<string, unknown>,
  person?: GoogleMcpCallOptions["person"],
  write?: GoogleMcpUsageEvent["write"],
): Promise<GoogleMcpResult> {
  const left = Math.round(c.left());
  if (left < LEAST_MS) throw tooSlow();
  return callGoogleMcpTool({
    product: "calendar",
    tool,
    args,
    token: c.access.accessToken,
    endpoint: person ? "v1" : "v1self",
    // Only what a person reads is asked in their language: the rest is told apart by its text.
    language: person && c.language === "pt-BR" ? "pt-BR" : "en-US",
    timeoutMs: person ? left : Math.min(READ_MS, left),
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

// What a failure tells the person beyond its reason. Without an answer from Google the message is this
// app's own technical text, which is for whoever reads the log.
function words(f: GoogleMcpFailure): Pick<GoogleApprovalFailed, "detail"> {
  if (didNotRun(f)) return { detail: f.message };
  logger.warn(
    { kind: f.kind, httpStatus: f.httpStatus, cause: f.message },
    "google approval: no usable answer from Google",
  );
  return {};
}

function failed(f: GoogleMcpFailure): GoogleApprovalFailed {
  if (f.kind === "admin_blocked")
    return { status: "failed", reason: "admin_blocked", detail: f.message };
  return {
    status: "failed",
    reason: didNotRun(f) ? "refused" : "unknown",
    ...words(f),
  };
}

// Google's answer to a call that would have asked: its question, or why there is none to answer.
function asked(
  c: Call,
  f: GoogleMcpFailure,
  q: Pick<Question, "tool" | "args" | "title" | "event">,
): GoogleApprovalQuestion | GoogleApprovalFailed {
  if (!f.prompt) return failed(f);
  const { prompt } = f;
  if (!prompt.choices.includes("ALLOW_TOOL_ALWAYS"))
    return { status: "failed", reason: "no_always", detail: prompt.message };
  const { blob, exp } = seal<Question>(c, "question", {
    ...q,
    requestState: prompt.requestState,
    choices: prompt.choices,
    language: c.language,
  });
  return {
    status: "question",
    title: prompt.title,
    message: prompt.message,
    account: c.access.who.email,
    envelope: blob,
    expiresAt: new Date(exp).toISOString(),
  };
}

// The test event out of Google's answer to its creation. Without an id, or a time of its last change
// to compare later, there is nothing to move it by.
function createdEvent(
  c: Call,
  data: unknown,
  title: string,
  args: Record<string, unknown>,
): GoogleTestEvent {
  const d = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  const link = text(d.htmlLink);
  const eventId = text(d.id);
  const updated = text(d.updated);
  return {
    title,
    link,
    account: c.access.who.email,
    handle:
      eventId && updated
        ? seal<EventRef>(c, "event", {
            calendarId: String(args.calendarId),
            eventId,
            title,
            link,
            startsAt: String(args.startTime),
            updated,
          }).blob
        : null,
  };
}

// A creation whose answer got lost may have run: the person gets the title to look for it.
function lostEvent(
  c: Call,
  f: GoogleApprovalFailed,
  title: string,
): GoogleApprovalFailed {
  return f.reason === "unknown"
    ? {
        ...f,
        event: {
          title,
          link: null,
          account: c.access.who.email,
          handle: null,
        },
      }
    : f;
}

// Whether the test event is still as Google left it, asked right before each call that would move it:
// somebody may have turned it into a real one by hand. Google's time of the last change tells every
// edit but the reminders (measured), and it counts whole seconds. An edit between this read and the
// call, usually under a second, goes unseen.
async function untouched(
  c: Call,
  ev: EventRef,
): Promise<GoogleApprovalFailed | null> {
  const cur = await callGoogle(c, "get_event", {
    calendarId: ev.calendarId,
    eventId: ev.eventId,
  });
  if (cur.ok) {
    const e = (cur.data ?? {}) as Record<string, unknown>;
    return e.updated === ev.updated &&
      e.useDefaultReminders !== false &&
      !isFilled(e.overrideReminders)
      ? null
      : { status: "failed", reason: "changed" };
  }
  if (isNotFound(cur)) return { status: "failed", reason: "gone" };
  if (cur.kind === "admin_blocked") return failed(cur);
  return { status: "failed", reason: "unproven", ...words(cur) };
}

function isFilled(v: unknown): boolean {
  return v && typeof v === "object" ? Object.keys(v).length > 0 : !!v;
}

// What the audit says of the event, so that who closed the screen can still find it.
function trail(ev: Pick<GoogleTestEvent, "title" | "link">) {
  return { title: ev.title, link: ev.link };
}

function auditNotAsked(
  c: Call,
  tool: ApprovableTool,
  ev: Pick<GoogleTestEvent, "title" | "link">,
): Promise<unknown> {
  return runScopedOn(c.base, c.ctx, (db) =>
    auditMutation(db, c.ctx, {
      action: "google_approval.not_asked",
      target: formatVaultRef(c.entryId),
      after: { tool, account: c.access.who.email, event: trail(ev) },
    }),
  );
}

export async function readGoogleApprovalStatus(
  ctx: TenantContext,
  entryId: bigint,
  cred: GoogleOAuthCredential,
  language: ConsoleLanguage,
  base: PrismaClient = basePrisma,
  deps: Pick<GoogleApprovalDeps, "now" | "brandName"> = {},
): Promise<GoogleApprovalStatus> {
  const now = deps.now?.() ?? new Date();
  const brand =
    (deps.brandName
      ? await deps.brandName()
      : (await getGlobalBranding(base)).brandName) || "fazer.ai agents";
  const title = eventTitle(language, brand, newCode());
  const connected = !!(cred.accessToken && cred.refreshToken);
  const who = granteeOf(cred);
  return runScopedOn(base, ctx, async (db) => {
    const approvals: Awaited<ReturnType<typeof readApprovals>> = connected
      ? await readApprovals(db, entryId, who)
      : new Map();
    return {
      account: who.email,
      connection: encryptJson({ ...who, eventTitle: title } satisfies Shown),
      eventTitle: title,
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
    };
  });
}

// Opens Google's question for booking on `calendarId`. The question creates nothing. When Google has
// none to ask, it books the event instead.
export async function requestGoogleApproval(
  ctx: TenantContext,
  entryId: bigint,
  opts: { connection: string; calendarId: string; language: ConsoleLanguage },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleApprovalRequestResult> {
  const c = await openCall(ctx, entryId, opts.language, base, deps);
  const { eventTitle: title, ...shown } = readShown(opts.connection);
  const { who } = c.access;
  if (shown.clientId !== who.clientId || !sameGoogleAccount(shown, who))
    throw accountChanged();
  // Yesterday, on the hour, and free: it holds nobody's time while it is there.
  const startsAt = new Date(clock(c).getTime() - 86_400_000);
  startsAt.setUTCMinutes(0, 0, 0);
  const args = {
    calendarId: opts.calendarId,
    summary: title,
    ...slot(startsAt),
    availability: "AVAILABILITY_FREE",
    notificationLevel: "NONE",
  };
  const res = await callGoogle(c, "create_event", args, {}, { ok: true });
  if (res.ok) {
    const event = createdEvent(c, res.data, title, args);
    await auditNotAsked(c, "create_event", event);
    return { status: "not_asked", event };
  }
  const r = asked(c, res, { tool: "create_event", args, title });
  return r.status === "failed" ? lostEvent(c, r, title) : r;
}

// Opens Google's question for moving and cancelling, by moving the test event one slot: Google asks
// only about a call that would change something.
export async function requestGoogleChangeApproval(
  ctx: TenantContext,
  entryId: bigint,
  opts: { event: string; language: ConsoleLanguage },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleChangeRequestResult> {
  const sealed = unseal<EventRef>(opts.event, "event", ctx, entryId);
  const c = await openCall(ctx, entryId, opts.language, base, deps);
  if (!sameSeal(c, sealed)) return EXPIRED;
  const { calendarId, eventId, title, link, startsAt, updated } = sealed;
  const event = { calendarId, eventId, title, link, startsAt, updated };
  // Google may move it at once, without asking.
  const touched = await untouched(c, event);
  if (touched) return touched;
  const args = {
    calendarId,
    eventId,
    ...slot(new Date(Date.parse(startsAt) + EVENT_MS)),
    notificationLevel: "NONE",
  };
  const res = await callGoogle(c, "update_event", args, {}, { ok: true });
  if (res.ok) {
    await auditNotAsked(c, "update_event", event);
    return { status: "not_asked" };
  }
  return asked(c, res, { tool: "update_event", args, title, event });
}

// Whether a blob still speaks for the connected credential. Another account is refused, and another
// OAuth client or a late answer makes it expired: Google ties its question to the client that opened it.
function sameSeal(c: Call, e: Seal): boolean {
  if (!sameGoogleAccount(e, c.access.who)) throw accountChanged();
  return e.exp > clock(c).getTime() && e.clientId === c.access.who.clientId;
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

// Whether an approval on record was given after a question opened. Google would then run that
// question's call without looking at its answer, so the one on record stands, with its date and author.
async function approvedSince(
  db: ScopedDb,
  c: Call,
  e: Seal & Question,
): Promise<boolean> {
  const at = (await readApprovals(db, c.entryId, c.access.who)).get(
    e.tool,
  )?.approvedAt;
  return !!at && at.getTime() >= e.exp - ENVELOPE_TTL_MS;
}

// What a person clicked on Google's question. "always" runs the call that was asked about, and
// "deny" sends Google nothing: a question nobody answers has no effect (measured).
export async function answerGoogleApproval(
  ctx: TenantContext,
  entryId: bigint,
  opts: { envelope: string; choice: "always" | "deny" },
  base: PrismaClient = basePrisma,
  deps: GoogleApprovalDeps = {},
): Promise<GoogleApprovalAnswerResult> {
  const e = unseal<Question>(opts.envelope, "question", ctx, entryId);
  if (opts.choice === "deny") {
    await runScopedOn(base, ctx, (db) =>
      auditMutation(db, ctx, {
        action: "google_approval.deny",
        target: formatVaultRef(entryId),
        after: { tool: e.tool, choice: "deny", account: e.email },
      }),
    );
    return { status: "denied" };
  }
  const c = await openCall(ctx, entryId, e.language, base, deps);
  if (!sameSeal(c, e)) return EXPIRED;
  if (!e.choices.includes("ALLOW_TOOL_ALWAYS")) throw invalidEnvelope();
  // A second click, or another administrator's: sending it would only book or move once more.
  if (await runScopedOn(base, ctx, (db) => approvedSince(db, c, e)))
    return { status: "approved", event: null };
  const touched = e.event ? await untouched(c, e.event) : null;
  if (touched) return touched;
  const approvedAt = clock(c);
  const res = await callGoogle(
    c,
    e.tool,
    e.args,
    { answer: { requestState: e.requestState, choice: "ALLOW_TOOL_ALWAYS" } },
    { ok: true },
  );
  if (!res.ok) {
    const f = answerFailed(res);
    return e.event ? f : lostEvent(c, f, e.title);
  }
  const { who } = c.access;
  const event: GoogleTestEvent = e.event
    ? { ...trail(e.event), account: who.email, handle: null }
    : createdEvent(c, res.data, e.title, e.args);
  await runScopedOn(base, ctx, async (db) => {
    if (await approvedSince(db, c, e)) return;
    await saveApproval(
      db,
      tenantOf(ctx),
      entryId,
      e.tool,
      who,
      approvedAt,
      ctx.userId ?? null,
    );
    await auditMutation(db, ctx, {
      action: "google_approval.grant",
      target: formatVaultRef(entryId),
      after: {
        tool: e.tool,
        choice: "always",
        account: who.email,
        approvedAt: approvedAt.toISOString(),
        event: trail(event),
      },
    });
  });
  return { status: "approved", event };
}
