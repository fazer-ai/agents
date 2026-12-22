import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { readVaultRefId } from "@/modules/vault/service";
import {
  type AnswerLimits,
  type GoogleGrantee,
  noteToolAnswer,
} from "./approval-store";
import type { GoogleMcpCallRecord } from "./client";

// What this deployment asked of Google's MCP servers with each google_oauth credential, per UTC
// day: every call (Google's quota counts the failed ones too), the failures among them, and whether
// the latest Calendar write was refused by the Workspace agent policy. The credential screen and
// the agent's config health read it (docs/integrations.md, "Google Calendar").

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function utcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

// Why a Calendar write was refused, as config health names it. "agent_policy": Google asked for a
// person's approval (`-32021` or `input_required`), which an unattended agent cannot give.
export type GoogleWriteBlockCause = "agent_policy";

export interface GoogleMcpUsageEvent extends AnswerLimits {
  record: GoogleMcpCallRecord;
  // Set on a Calendar write: whether Google accepted it, or why it did not.
  write?: { ok: true } | { ok: false; cause: GoogleWriteBlockCause };
  // The Google account and OAuth client a Calendar change went out as, from the same read of the
  // credential as its bearer: that is whose approval the answer speaks for.
  account?: GoogleGrantee;
}

// What a call says about the credential's access: Google ran the tool (an answer, a tool error, or
// a request for approval all mean the token and the service were accepted), refused before running
// it, or neither (a timeout, a rate limit, an unreadable answer say nothing about the credential).
function accessOf(
  record: GoogleMcpCallRecord,
  now: Date,
):
  | { accessOkAt: Date }
  | { accessFailedAt: Date; accessFailure: string }
  | Record<string, never> {
  switch (record.outcome) {
    case "ok":
    case "tool_error":
    case "approval_required":
    case "approval_requested":
    case "user_denied":
      return { accessOkAt: now };
    case "unauthorized":
      return { accessFailedAt: now, accessFailure: "token_refused" };
    case "admin_blocked":
      return { accessFailedAt: now, accessFailure: "admin_blocked" };
    case "forbidden":
      return {
        accessFailedAt: now,
        accessFailure:
          record.reason === "SERVICE_DISABLED" ||
          record.reason === "accessNotConfigured"
            ? "service_disabled"
            : "access_denied",
      };
    default:
      return {};
  }
}

// Counts one call. Never throws: a count that cannot be written must not fail the tool call that
// already happened, so a failure is logged and dropped.
export async function recordGoogleMcpUsage(
  tenantId: bigint,
  credentialRef: string | null,
  event: GoogleMcpUsageEvent,
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<void> {
  const vaultEntryId = credentialRef ? readVaultRefId(credentialRef) : null;
  if (vaultEntryId === null) return;
  const { outcome, tool, endpoint } = event.record;
  const failed = outcome !== "ok" && outcome !== "approval_requested" ? 1 : 0;
  const access = accessOf(event.record, now);
  const write =
    event.write === undefined
      ? {}
      : event.write.ok
        ? { writeOkAt: now }
        : { writeBlockedAt: now, writeBlockCause: event.write.cause };
  try {
    await runScopedOn(base, sysCtx(tenantId), async (db) => {
      // The foreign key does not check the tenant, so RLS on the entry is what keeps a
      // reference to another tenant's credential from being counted here.
      const own = await db.vaultEntry.findFirst({
        where: { id: vaultEntryId },
        select: { id: true },
      });
      if (!own) return;
      await db.googleMcpCallCount.upsert({
        where: {
          tenantId_vaultEntryId_day: {
            tenantId,
            vaultEntryId,
            day: utcDay(now),
          },
        },
        create: {
          tenantId,
          vaultEntryId,
          day: utcDay(now),
          calls: 1,
          failures: failed,
          ...write,
          ...access,
        },
        update: {
          calls: { increment: 1 },
          failures: { increment: failed },
          ...write,
          ...access,
        },
      });
      // Only the agent's endpoint says whether a saved approval holds: on `v1` the person answers.
      if (
        event.account &&
        endpoint === "v1self" &&
        (outcome === "ok" || outcome === "approval_required")
      )
        await noteToolAnswer(
          db,
          tenantId,
          vaultEntryId,
          tool,
          event.account,
          outcome === "ok" ? "ok" : "refused",
          now,
          event,
        );
    });
  } catch (err) {
    logger.warn({ err }, "google mcp: call count not written");
  }
}

// A Calendar write proven later to have worked at `at`, when its own answer got lost. No call is
// counted: the one that made it already was.
export async function noteWriteWorked(
  db: Pick<ScopedDb, "googleMcpCallCount">,
  tenantId: bigint,
  vaultEntryId: bigint,
  at: Date,
): Promise<void> {
  const key = { tenantId, vaultEntryId, day: utcDay(at) };
  const row = await db.googleMcpCallCount.findUnique({
    where: { tenantId_vaultEntryId_day: key },
    select: { writeOkAt: true },
  });
  if (row?.writeOkAt && row.writeOkAt >= at) return;
  await db.googleMcpCallCount.upsert({
    where: { tenantId_vaultEntryId_day: key },
    create: { ...key, calls: 0, failures: 0, writeOkAt: at },
    update: { writeOkAt: at },
  });
}

export interface GoogleMcpUsageDay {
  day: string;
  calls: number;
  failures: number;
}

// The last `days` UTC days of one credential, newest first, days without calls left out.
export async function readGoogleMcpUsage(
  ctx: TenantContext,
  vaultEntryId: bigint,
  days: number,
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<GoogleMcpUsageDay[]> {
  const from = new Date(utcDay(now).getTime() - (days - 1) * 86_400_000);
  const rows = await runScopedOn(base, ctx, (db) =>
    db.googleMcpCallCount.findMany({
      where: { vaultEntryId, day: { gte: from } },
      orderBy: { day: "desc" },
      select: { day: true, calls: true, failures: true },
    }),
  );
  return rows.map((r) => ({
    day: r.day.toISOString().slice(0, 10),
    calls: r.calls,
    failures: r.failures,
  }));
}

// The credential's standing problem with Google, oldest-resolved first by how an operator fixes it:
// "token_refused" (Google rejects the token: the OAuth client lacks the AI agent flag, or the
// account must reconnect), "service_disabled" (the MCP service is off in the Cloud project),
// "admin_blocked" (a Workspace admin policy blocks agents), "access_denied" (another 403: a scope
// not granted or an API off), and "agent_policy" (Calendar writes need a person's approval).
export type GoogleCredentialProblem =
  | "token_refused"
  | "service_disabled"
  | "admin_blocked"
  | "access_denied"
  | GoogleWriteBlockCause;

export interface GoogleCredentialIssue {
  vaultEntryId: bigint;
  problem: GoogleCredentialProblem;
  at: Date;
}

// How far back a refusal still counts as the credential's current state.
export const PROBLEM_WINDOW_DAYS = 7;

const ACCESS_PROBLEMS = new Set<string>([
  "token_refused",
  "service_disabled",
  "admin_blocked",
  "access_denied",
]);

type Latest = { failed: Date | null; why: string | null; ok: Date | null };

function newer(
  cur: Latest,
  failed: Date | null,
  why: string | null,
  ok: Date | null,
): void {
  if (failed && (!cur.failed || failed > cur.failed)) {
    cur.failed = failed;
    cur.why = why;
  }
  if (ok && (!cur.ok || ok > cur.ok)) cur.ok = ok;
}

function standing(s: Latest): string | null {
  return s.failed && (!s.ok || s.failed > s.ok) ? s.why : null;
}

// The credentials among `vaultEntryIds` whose latest call in the window was refused with no answered
// call after it, and those whose latest Calendar write was refused with no accepted write after it.
// An access problem wins over a write refusal: no write can be judged while every call is refused.
export async function readGoogleCredentialIssues(
  db: Pick<PrismaClient, "googleMcpCallCount">,
  tenantId: bigint,
  vaultEntryIds: bigint[],
  now: Date = new Date(),
): Promise<GoogleCredentialIssue[]> {
  if (vaultEntryIds.length === 0) return [];
  const from = new Date(
    utcDay(now).getTime() - (PROBLEM_WINDOW_DAYS - 1) * 86_400_000,
  );
  const rows = await db.googleMcpCallCount.findMany({
    where: {
      tenantId,
      vaultEntryId: { in: vaultEntryIds },
      day: { gte: from },
    },
    select: {
      vaultEntryId: true,
      writeBlockedAt: true,
      writeBlockCause: true,
      writeOkAt: true,
      accessFailedAt: true,
      accessFailure: true,
      accessOkAt: true,
    },
  });
  const byEntry = new Map<bigint, { access: Latest; write: Latest }>();
  for (const r of rows) {
    const cur = byEntry.get(r.vaultEntryId) ?? {
      access: { failed: null, why: null, ok: null },
      write: { failed: null, why: null, ok: null },
    };
    newer(cur.access, r.accessFailedAt, r.accessFailure, r.accessOkAt);
    newer(cur.write, r.writeBlockedAt, r.writeBlockCause, r.writeOkAt);
    byEntry.set(r.vaultEntryId, cur);
  }
  const out: GoogleCredentialIssue[] = [];
  for (const [vaultEntryId, s] of byEntry) {
    const access = standing(s.access);
    if (access && ACCESS_PROBLEMS.has(access) && s.access.failed) {
      out.push({
        vaultEntryId,
        problem: access as GoogleCredentialProblem,
        at: s.access.failed,
      });
      continue;
    }
    if (standing(s.write) === "agent_policy" && s.write.failed) {
      out.push({ vaultEntryId, problem: "agent_policy", at: s.write.failed });
    }
  }
  return out;
}
