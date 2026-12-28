import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { parseDbId } from "@/lib/db-id";
import { withEntityLock } from "@/lib/locks";
import { retryWhileTransactionNeverStarted } from "@/lib/pool-retry";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import {
  isOpenAt,
  nextOpenAt,
  parseSchedule,
  type Schedule,
} from "@/modules/business-hours/hours";
import {
  dedupeKeyStartsWith,
  OWES_TEAM,
  OWES_TEAM_ERROR,
  upsertJobRow,
} from "@/modules/scheduler/service";

// The answer a closed schedule still owes (`outOfHoursAction: "answer_at_opening"`): the message
// silenced out of hours arms one RESUME_AT_OPENING row per conversation for the next opening, and
// ./resume-job.ts answers it then. This half arms and re-times the rows, so the webhook, the
// schedule and the agent services can reach it without the turn's modules. docs/chatwoot.md,
// "Messages received out of hours".

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export function resumeDedupeKey(threadId: string): string {
  return `resume:${threadId}`;
}

// The row that opens for the team a conversation Chatwoot refused to open when the message arrived. Of
// the same kind, under a key of its own: no agent answers it, and it waits for no opening.
export function openForTeamDedupeKey(threadId: string): string {
  return `open:${threadId}`;
}

// Both rows: while either is on its way the customer is waiting for us.
export function owedDedupeKeys(threadId: string): string[] {
  return [resumeDedupeKey(threadId), openForTeamDedupeKey(threadId)];
}

const OPEN_RETRY_DELAY_MS = 30_000;

// When the conversation last came back to the bot, as the row was armed. The database stamps it whoever
// makes the move, the console, MCP or somebody in Chatwoot (trigger
// `conversations_silence_reset_on_bot_hold`), and `givenBackSince` compares it when the row runs.
const HELD_SINCE = "heldSince";

export interface BotHold {
  resetAt: string | null;
  claimUntil: string | null;
}

async function readBotHold(
  db: ScopedDb,
  conversationDbId: bigint,
): Promise<BotHold | null> {
  // The database's clock, which is the trigger's. Not the stamp alone: a person's reply writes it too, with
  // its own time, and one from before the row can be recorded after it.
  const [row] = await db.$queryRaw<{ at: Date; claimUntil: Date | null }[]>`
    SELECT GREATEST(silence_reset_at, now()) AS at,
           status_claim_until AS "claimUntil"
      FROM conversations
     WHERE id = ${conversationDbId}`;
  return row
    ? {
        resetAt: row.at.toISOString(),
        claimUntil: row.claimUntil?.toISOString() ?? null,
      }
    : null;
}

function heldSinceOf(payload: Record<string, unknown>): BotHold | null {
  const v = payload[HELD_SINCE] as Partial<BotHold> | null | undefined;
  if (typeof v !== "object" || v === null) return null;
  return { resetAt: v.resetAt ?? null, claimUntil: v.claimUntil ?? null };
}

// Whether the conversation left the bot and came back since the row began to owe it to the team: they
// had it already, and opening it again would undo whoever gave it back. An answer promised for the opening
// counts from its tries running out, since one given back before that is still owed it. An opening of ours that Chatwoot never took also comes back
// (the mirror said `open` until its claim ran out), so a claim with no version from Chatwoot, taken
// since, proves nothing and the hand-over goes on.
export async function givenBackSince(p: {
  tenantId: bigint;
  conversationDbId: bigint;
  openForTeam: boolean;
  heldSince: BotHold | null;
  owedSince: Date | null;
  base: PrismaClient;
}): Promise<boolean> {
  const from =
    p.openForTeam && p.heldSince
      ? p.heldSince.resetAt
      : p.owedSince?.toISOString();
  if (from === undefined) return false;
  const now = await runScopedOn(p.base, sysCtx(p.tenantId), (db) =>
    db.conversation.findUnique({
      where: { id: p.conversationDbId },
      select: {
        silenceResetAt: true,
        statusClaimUntil: true,
        statusClaimStampedAt: true,
      },
    }),
  );
  if (!now?.silenceResetAt) return false;
  if (from !== null && now.silenceResetAt <= new Date(from)) return false;
  const claim = now.statusClaimUntil?.toISOString() ?? null;
  return (
    claim === null ||
    now.statusClaimStampedAt !== null ||
    claim === p.heldSince?.claimUntil
  );
}

// Arms the retry of an opening that failed. Throws when it cannot, so the caller says so.
export async function armOpenForTeam(params: {
  tenantId: bigint;
  threadId: string;
  conversationDbId: bigint;
  agentId: bigint;
  messageId: number;
  now: Date;
  base?: PrismaClient;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { tenantId, threadId, agentId, messageId, now } = params;
  await retryWhileTransactionNeverStarted(
    () =>
      runScopedOn(params.base ?? basePrisma, sysCtx(tenantId), async (db) => {
        const held = await readBotHold(db, params.conversationDbId);
        await upsertJobRow(db, {
          tenantId,
          kind: "RESUME_AT_OPENING",
          dedupeKey: openForTeamDedupeKey(threadId),
          runAt: new Date(now.getTime() + OPEN_RETRY_DELAY_MS),
          payload: {
            threadId,
            agentId: String(agentId),
            sinceMessageId: messageId,
            openForTeam: true,
            ...(held ? { [HELD_SINCE]: held } : {}),
          },
          rearm: "new-work",
        });
      }),
    { label: `open for team arm (thread=${threadId})`, sleep: params.sleep },
  );
}

// A night's conversations are spread over the first minutes of the opening, so their replies do not
// all leave together and the customers writing at that moment find the model free.
export const RESUME_SPREAD_MS = 5 * 60_000;

// FNV-1a: the same conversation gets the same place in the spread on every arm.
function spreadOf(threadId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < threadId.length; i++) {
    h = Math.imul(h ^ threadId.charCodeAt(i), 0x01000193) >>> 0;
  }
  return h % RESUME_SPREAD_MS;
}

// When this conversation is answered: the next opening plus its place in the spread, or the opening
// itself when the schedule closes again before that place. No schedule means open now. Null when the
// schedule never opens within the scan (`NEXT_OPEN_SCAN_DAYS`).
export function resumeRunAt(
  hours: Schedule | null,
  now: Date,
  threadId: string,
): Date | null {
  const opening =
    hours && hours.windows.length > 0 ? nextOpenAt(hours, now) : now;
  if (opening === null) return null;
  const spread = new Date(opening.getTime() + spreadOf(threadId));
  if (hours && hours.windows.length > 0 && !isOpenAt(hours, spread))
    return opening;
  return spread;
}

export interface ResumePayload {
  threadId: string;
  agentId: bigint;
  // The first message silenced since the conversation was last answered: nothing older is owed.
  sinceMessageId: number;
  // The last message the closed schedule silenced, promised an answer or not: a newer one met the
  // agent open. Null on a row that does not carry it.
  lastSilencedId: number | null;
  // Messages received after it that no answer was promised to: the setting or the agent was off.
  notOwed: number[];
  // The run opens the conversation for the team instead of answering it.
  openForTeam: boolean;
  // Read at the arming. Null on a row from before it was kept.
  heldSince: BotHold | null;
  // Set once the tries ran out: what is left is handing the conversation to the team.
  owed: OwedToTeam | null;
}

export interface OwedToTeam {
  since: Date;
  error: string | null;
  // The failure note already went out, so another try only opens the conversation.
  told: boolean;
  // A late try asked Chatwoot to open it, so an open conversation with nobody on it may be its work.
  opening: boolean;
}

function owedToTeamOf(payload: Record<string, unknown>): OwedToTeam | null {
  const at = payload[OWES_TEAM];
  if (typeof at !== "string") return null;
  const since = new Date(at);
  if (Number.isNaN(since.getTime())) return null;
  const error = payload[OWES_TEAM_ERROR];
  return {
    since,
    error: typeof error === "string" && error !== "" ? error : null,
    told: payload.teamTold === true,
    opening: payload.teamOpening === true,
  };
}

export function readResumePayload(
  payload: Record<string, unknown>,
): ResumePayload | null {
  const { threadId, agentId, sinceMessageId } = payload;
  if (
    typeof threadId !== "string" ||
    typeof agentId !== "string" ||
    typeof sinceMessageId !== "number"
  )
    return null;
  const id = parseDbId(agentId);
  return id === null
    ? null
    : {
        threadId,
        agentId: id,
        sinceMessageId,
        lastSilencedId: lastSilencedOf(payload),
        notOwed: notOwedOf(payload),
        openForTeam: payload.openForTeam === true,
        heldSince: heldSinceOf(payload),
        owed: owedToTeamOf(payload),
      };
}

function lastSilencedOf(payload: unknown): number | null {
  const v = (payload as { lastSilencedId?: unknown } | null)?.lastSilencedId;
  return typeof v === "number" ? v : null;
}

function notOwedOf(payload: unknown): number[] {
  const v = (payload as { notOwed?: unknown } | null)?.notOwed;
  return Array.isArray(v)
    ? v.filter((id): id is number => typeof id === "number")
    : [];
}

function sinceOf(payload: unknown): number | null {
  const v = (payload as { sinceMessageId?: unknown } | null)?.sinceMessageId;
  return typeof v === "number" ? v : null;
}

// Arms the conversation's answer. Several messages in one night share the row: it keeps the first
// message still owed and is re-timed by the last. Under a lock of its own, since two deliveries of one
// conversation run at once and each would keep only its own message.
export async function armResumeAtOpening(params: {
  tenantId: bigint;
  threadId: string;
  conversationDbId: bigint;
  agentId: bigint;
  messageId: number;
  hours: Schedule;
  now: Date;
  base?: PrismaClient;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Date | null> {
  const { tenantId, threadId, agentId, messageId, hours, now } = params;
  const base = params.base ?? basePrisma;
  const runAt = resumeRunAt(hours, now, threadId);
  if (runAt === null) return null;
  const dedupeKey = resumeDedupeKey(threadId);
  await retryWhileTransactionNeverStarted(
    () =>
      runScopedOn(base, sysCtx(tenantId), (db) =>
        withEntityLock(db, `resume-arm:${threadId}`, async () => {
          const row = await db.schedulerJob.findFirst({
            where: { kind: "RESUME_AT_OPENING", dedupeKey },
            select: { status: true, payload: true },
          });
          const owed =
            row && row.status !== "DONE" && row.status !== "DEAD"
              ? sinceOf(row.payload)
              : null;
          const held = await readBotHold(db, params.conversationDbId);
          await upsertJobRow(db, {
            tenantId,
            kind: "RESUME_AT_OPENING",
            dedupeKey,
            runAt,
            payload: {
              threadId,
              agentId: String(agentId),
              sinceMessageId:
                owed === null ? messageId : Math.min(owed, messageId),
              lastSilencedId: Math.max(
                messageId,
                (owed === null ? null : lastSilencedOf(row?.payload)) ?? 0,
              ),
              ...(owed === null ? {} : { notOwed: notOwedOf(row?.payload) }),
              ...(held ? { [HELD_SINCE]: held } : {}),
            },
            rearm: "new-work",
          });
        }),
      ),
    { label: `resume arm (thread=${threadId})`, sleep: params.sleep },
  );
  return runAt;
}

// When what this conversation is still waiting for runs, the answer or the hand-over to the team, or
// null when none is owed. A follow-up asks before it nudges: the customer is waiting for us, not
// silent.
export async function owedResumeAt(
  tenantId: bigint,
  threadId: string,
  base: PrismaClient = basePrisma,
): Promise<Date | null> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.schedulerJob.findFirst({
      where: {
        kind: "RESUME_AT_OPENING",
        dedupeKey: { in: owedDedupeKeys(threadId) },
        status: { in: ["PENDING", "CLAIMED"] },
      },
      orderBy: { runAt: "desc" },
      select: { runAt: true },
    }),
  );
  return row?.runAt ?? null;
}

// Both kinds of row still on their way, of the tenant in scope. By key prefix, which reaches an index
// under the tenant policy (`dedupeKeyStartsWith`): by `kind` alone the read walked the tenant's rows.
export function owedRowsSql(): Prisma.Sql {
  return Prisma.sql`
    SELECT payload
      FROM scheduler_jobs
     WHERE (${dedupeKeyStartsWith(resumeDedupeKey(""))}
            OR ${dedupeKeyStartsWith(openForTeamDedupeKey(""))})
       AND kind = 'RESUME_AT_OPENING'
       AND status IN ('PENDING', 'CLAIMED')`;
}

// The rows of these agents that wait for an opening, by the same prefix; the retry of a failed opening
// for the team does not wait for one.
export function waitingResumesSql(agentIds: readonly bigint[]): Prisma.Sql {
  return Prisma.sql`
    SELECT id, payload, run_at AS "runAt"
      FROM scheduler_jobs
     WHERE ${dedupeKeyStartsWith(resumeDedupeKey(""))}
       AND kind = 'RESUME_AT_OPENING'
       AND status = 'PENDING'
       AND last_error IS NULL
       AND payload->'agentId' IN (${Prisma.join(agentIds.map((id) => Prisma.sql`to_jsonb(${String(id)}::text)`))})`;
}

// The conversations still owed one of the two by an agent that is not the inbox's any more, of the tenant
// in scope. The pass after a change of agent asks (../conversations/held.ts): the row dies with the agent
// that armed it.
export async function threadsOwedByOthers(
  db: ScopedDb,
  agentId: bigint,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ payload: Prisma.JsonValue }[]>(
    owedRowsSql(),
  );
  return rows.flatMap((r) => {
    const p = readResumePayload(r.payload as Prisma.JsonObject);
    return p && p.agentId !== agentId ? [p.threadId] : [];
  });
}

// Leaves one message out of the answer that is waiting, if any: it arrived with the setting or the
// agent off, and turning either back on answers only what arrived while it was on. Best-effort, as the
// note that says so.
export async function excludeFromResume(params: {
  tenantId: bigint;
  threadId: string;
  messageId: number;
  base?: PrismaClient;
}): Promise<void> {
  const { tenantId, threadId, messageId } = params;
  try {
    await runScopedOn(params.base ?? basePrisma, sysCtx(tenantId), (db) =>
      withEntityLock(db, `resume-arm:${threadId}`, async () => {
        const row = await db.schedulerJob.findFirst({
          where: {
            kind: "RESUME_AT_OPENING",
            dedupeKey: resumeDedupeKey(threadId),
            status: "PENDING",
          },
          select: { id: true, payload: true },
        });
        if (!row) return;
        await db.schedulerJob.updateMany({
          where: { id: row.id, status: "PENDING" },
          data: {
            payload: {
              ...(row.payload as Prisma.JsonObject),
              lastSilencedId: Math.max(
                messageId,
                lastSilencedOf(row.payload) ?? 0,
              ),
              notOwed: [...new Set([...notOwedOf(row.payload), messageId])],
            },
          },
        });
      }),
    );
  } catch (err) {
    logger.warn(
      { err, tenantId: String(tenantId), messageId },
      "resume: could not leave a message out of the waiting answer",
    );
  }
}

const RETIME_BATCH = 100;

// Re-times the waiting answers of these agents after their schedule changed. An opening moved later
// needs nothing (the run finds the schedule closed and waits), but one moved earlier would leave the
// customer waiting for the old hour. A row in its retry backoff keeps it. Best-effort: the save that
// called this has already committed.
export async function retimeResumesOfAgents(
  tenantId: bigint,
  agentIds: readonly bigint[],
  base: PrismaClient = basePrisma,
  now: Date = new Date(),
): Promise<void> {
  if (agentIds.length === 0) return;
  try {
    const moves = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const rows = await db.$queryRaw<
        { id: bigint; payload: Prisma.JsonValue; runAt: Date }[]
      >(waitingResumesSql(agentIds));
      if (rows.length === 0) return [];
      const agents = await db.agent.findMany({
        where: { id: { in: [...agentIds] } },
        select: { id: true, businessHoursId: true },
      });
      const schedules = await db.businessHours.findMany({
        where: {
          id: {
            in: agents.flatMap((a) =>
              a.businessHoursId === null ? [] : [a.businessHoursId],
            ),
          },
        },
        select: { id: true, windows: true, exceptions: true, timezone: true },
      });
      const hoursOf = new Map(
        agents.map((a) => {
          const bh = schedules.find((s) => s.id === a.businessHoursId);
          return [a.id, bh ? parseSchedule(bh) : null] as const;
        }),
      );
      return rows.flatMap((row) => {
        const p = readResumePayload(row.payload as Prisma.JsonObject);
        // A row that owes the team the conversation waits for no opening.
        if (!p || p.owed !== null || !hoursOf.has(p.agentId)) return [];
        const runAt = resumeRunAt(
          hoursOf.get(p.agentId) ?? null,
          now,
          p.threadId,
        );
        return runAt === null || runAt.getTime() === row.runAt.getTime()
          ? []
          : [{ id: row.id, from: row.runAt, to: runAt }];
      });
    });
    // NOTE: a transaction per batch: a busy account has more waiting than one transaction's time.
    for (let i = 0; i < moves.length; i += RETIME_BATCH) {
      await runScopedOn(base, sysCtx(tenantId), async (db) => {
        for (const { id, from, to } of moves.slice(i, i + RETIME_BATCH)) {
          // NOTE: pinned to the row as read, so an arm or a claim that landed meanwhile keeps its own.
          await db.schedulerJob.updateMany({
            where: { id, status: "PENDING", runAt: from },
            data: { runAt: to },
          });
        }
      });
    }
  } catch (err) {
    logger.warn(
      { err, tenantId: String(tenantId) },
      "resume: could not re-time the answers waiting for a schedule that changed; they keep the previous opening",
    );
  }
}
