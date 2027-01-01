import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { isTurnInFlight } from "@/graph/inflight";
import { type AgentNudge, parseThreadId, runAgentNudge } from "@/graph/nudge";
import { isRepairableNudgeRefusal, nextNudgeRetry } from "@/graph/nudge-retry";
import type { RuntimeDeps } from "@/graph/runtime";
import { sanitizeErrorMessage } from "@/lib/redact";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { hasLiveAppointment } from "@/modules/appointments/reminders";
import { owedResumeAt } from "@/modules/availability/resume";
import {
  isOpenAt,
  NEXT_OPEN_SCAN_DAYS,
  nextOpenAt,
  parseSchedule,
} from "@/modules/business-hours/hours";
import { readChannelRedirectConfig } from "@/modules/channel-redirect/service";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { conversationIsGone } from "@/modules/chatwoot/conversation-gone";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import { pendingIncoming } from "@/modules/chatwoot/messages";
import {
  parseLiveConversation,
  shouldBotHandle,
} from "@/modules/chatwoot/normalize";
import type { OurBots } from "@/modules/chatwoot/our-bots";
import { reconcileMirrorFromLive } from "@/modules/chatwoot/reconcile";
import { STATUS_CLAIM_TTL_MS } from "@/modules/chatwoot/status-claim";
import { announceFailedTurn } from "@/modules/conversations/failure-note";
import { botsOn } from "@/modules/conversations/held";
import {
  RESPONDER_JOIN_SQL,
  responderBot,
  responderOf,
} from "@/modules/conversations/responder";
import { replyingAs } from "@/modules/debounce/owed";
import {
  readSelectionState,
  selectOpenMessages,
} from "@/modules/debounce/watermark";
import { emitDeadLetter } from "@/modules/flowlog/dead-letter";
import { readDebugModes } from "@/modules/flowlog/debug-mode";
import { emitFlowEvent } from "@/modules/flowlog/service";
import { appointmentPauseApplies } from "@/modules/followups/appointment-pause";
import {
  isFollowUpLive,
  ourSideHasSpoken,
} from "@/modules/followups/eligibility";
import { JOB_DEATH_LEVEL } from "@/modules/scheduler/lanes";
import {
  type ClaimedJob,
  enqueueJob,
  enqueueJobUnlessClaimed,
  jobNotRetiredSql,
  jobRetired,
  jobRetiredStrict,
} from "@/modules/scheduler/service";
import {
  type JobContext,
  type JobResult,
  registerJobHandler,
} from "@/modules/scheduler/worker";
import {
  readServiceWindowConfig,
  resolveTemplateChoice,
  type TemplateChoice,
} from "@/modules/service-window/service";
import {
  closesWithoutModel,
  type FollowUpStep,
  isNewFollowUpEpisode,
  lastActivityAt,
  laterStepCanStillSend,
  readFollowUpConfig,
  SILENCE_STARTED_AT_SQL,
  silenceStartedAt,
  stepDelayMinutes,
} from "./settings";
import { snoozedFollowUpHandler, sweepSnoozedFollowUps } from "./snoozed";
import { readSnoozedFollowUpConfig } from "./snoozed-settings";
import {
  type LastReplyDelivery,
  lastReplyDelivery,
  type Row,
  turnQueuedFor,
} from "./undelivered";

// Follow-up handlers for the scheduler. The SWEEP is coarse: it enqueues a FOLLOWUP per inactive,
// bot-handled conversation and re-arms itself. The FOLLOWUP is precise: it re-checks the gate
// (a human may have taken over), the per-agent inactivity threshold, and business hours
// (rescheduling to the next open window rather than messaging out of hours), then lets the agent
// DECIDE whether a proactive nudge is warranted (it may stay silent). Both run under the job's
// tenant scope.

const SWEEP_INTERVAL_MS = 60_000;
// Back-off when a turn for this conversation is executing right now: re-check shortly instead of
// nudging mid-turn. Anchored on lastEventAt, which the agent's own reply advances, so once the turn
// finishes the follow-up naturally measures inactivity from the reply.
const IN_FLIGHT_BACKOFF_MS = 30_000;
// Back-off when the conversation has a LIVE appointment (queued reminder OR one already fired with
// the start still ahead) and the agent pauses follow-ups during appointments: hold the sequence and
// re-check later rather than nudging or dying, so it resumes once the appointment passes / is
// cancelled. Coarse (1h) because the sweep already filters these out — this only catches a FOLLOWUP
// that was in flight before the booking.
const APPOINTMENT_BACKOFF_MS = 3_600_000;
// How long a follow-up the live gate declined waits before it is offered again. The
// decline stamps nothing, so the sweep would select the conversation on its next pass; parked for
// this long instead, the pass leaves the row alone. An hour rather than never, because the mirror the
// sweep read may be the stale half and the live gate is the only thing that repairs it.
const LIVE_DECLINE_BACKOFF_MS = 3_600_000;

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// Test seam: the snoozed selection, so a test can make it fail on its own.
export interface SweepSeams {
  sweepSnoozed?: typeof sweepSnoozedFollowUps;
}

export async function followUpSweepHandler(
  job: ClaimedJob,
  base: PrismaClient,
  seams: SweepSeams = {},
): Promise<JobResult> {
  const tenantId = job.tenantId;

  // Compute the minimum follow-up delay across enabled agents of this tenant to use as the sweep
  // cutoff. If no agent has follow-up enabled there is nothing to do — reschedule cheaply.
  const agents = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.agent.findMany({
      where: { enabled: true },
      select: { id: true, settings: true },
    }),
  );
  const configs = agents.map((a) => ({
    id: a.id,
    cfg: readFollowUpConfig(a.settings),
  }));
  // The snoozed ladder rides the same pass: one perpetual sweep row per tenant carries
  // both, so switching either on is what keeps the pass alive. Its own selection, its own job kind.
  const snoozedAgentIds = agents
    .filter((a) => readSnoozedFollowUpConfig(a.settings).enabled)
    .map((a) => a.id);
  // Its own transaction and its own failure: a snoozed selection that times out on every pass must
  // not take the inactivity follow-ups of every inbox down with it.
  const snoozedFailures = await sweepSnoozedOrCount(
    job,
    base,
    tenantId,
    snoozedAgentIds,
    seams.sweepSnoozed ?? sweepSnoozedFollowUps,
  );
  // What the next pass reads: when this one completed (the instance health signal, ../instance-health),
  // and how many passes in a row the snoozed selection has failed.
  const passPayload = { completedAt: Date.now(), snoozedFailures };
  // The sweep only ever STARTS a sequence (step 0), so its cutoff is the minimum FIRST-step delay
  // across enabled agents. Later steps are scheduled precisely by the handler, not the sweep.
  const enabledDelays = configs
    .filter(({ cfg }) => cfg.enabled)
    .map(({ cfg }) => cfg.steps[0])
    .filter((s): s is FollowUpStep => s !== undefined)
    .map((s) => stepDelayMinutes(s));
  if (enabledDelays.length === 0) {
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + SWEEP_INTERVAL_MS),
      payload: passPayload,
    };
  }
  const cutoffMin = Math.min(...enabledDelays);
  const sweptAt = Date.now();
  const cutoff = new Date(sweptAt - cutoffMin * 60_000);
  // The instant the appointment fence is judged against, passed in rather than left to SQL's
  // now(). Every DateTime column in this schema is `timestamp` without a zone (Prisma's default,
  // storing UTC), so comparing one to `now()` would cast it through the SESSION TimeZone — correct
  // only while that happens to be UTC. Every other due clause in this repo passes the instant the
  // same way.
  const now = new Date(sweptAt);

  // Agents the appointment fence does not apply to, asked of `appointmentPauseApplies` about
  // `cfg.steps[0]` HERE rather than as JSON predicates in the SQL, which would be a second reader of
  // the settings. Read one tick before the query; the handler re-checks fresh settings before
  // sending. `cfg.enabled` first so this list means what it says on its own.
  const unfencedAgentIds = configs
    .filter(
      ({ cfg }) => cfg.enabled && !appointmentPauseApplies(cfg, cfg.steps[0]),
    )
    .map(({ id }) => id);
  // Only agents whose follow-up is ON are swept: `follow_up_armed_at` is never cleared on the
  // way OFF, so the SQL alone would keep re-arming dropped jobs into the LIMIT. Same `cfg.enabled`
  // as the cutoff above; never empty here, thanks to the early return.
  const followUpAgentIds = configs
    .filter(({ cfg }) => cfg.enabled)
    .map(({ id }) => id);

  // Column-to-column comparison (lastInboundAt > lastFollowUpAt) requires raw SQL;
  // Prisma's query builder cannot express it. The filter mirrors the handler's watermark gate
  // so ineligible conversations are excluded before even enqueuing a FOLLOWUP job. The JOIN onto
  // the inbox's agent also drops conversations whose agent is in TEST mode but not yet activated
  // with /teste (isTestSilenced) — a silenced conversation must never get a proactive follow-up.
  const threads = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.$queryRaw<
      Array<{
        thread_id: string;
        agent_updated_at: Date;
        hours_updated_at: Date | null;
        other_episode: boolean;
        episode: string;
      }>
    >(
      followUpSweepSelectionSql({
        tenantId,
        followUpAgentIds,
        unfencedAgentIds,
        cutoff,
        now,
      }),
    ),
  );
  for (const t of threads) {
    // NOTE: Never over a CLAIMED row. Step 0 stays eligible until it stamps, after its
    // model call, and a pass inside that window superseded the run: its reschedule to the next step
    // was discarded and the ladder never reached the step that labels and resolves. The run in
    // flight IS the episode this arm would start.
    await enqueueJobUnlessClaimed({
      tenantId,
      kind: "FOLLOWUP",
      dedupeKey: `followup:${t.thread_id}`,
      runAt: new Date(),
      // NOTE: A CLOCK arms this: a re-arm of the same episode keeps its retry budget, or a failing
      // follow-up would get fresh attempts every minute forever. A row of an earlier episode is new
      // work, or its spent budget would dead-letter this episode on the first transient failure.
      rearm: t.other_episode ? "new-work" : "same-work",
      payload: { threadId: t.thread_id, episode: t.episode },
      // NOTE: Nor over a run its handler deferred on purpose (backoff, business hours, cadence), or
      // it would run every minute. Only a STEP-0 deferral of THIS episode, and only while the
      // configuration version it was computed from still holds; anything else is re-armed.
      leaveLaterRun: (row) =>
        isDeferralOfThisEpisode(
          row,
          t.episode,
          followUpConfigVersion(t.agent_updated_at, t.hours_updated_at),
        ),
      // NOTE: The sweep's own eligibility, asked again at the write: the batch is read before any of
      // it is armed, and a step 0 that ran meanwhile stamped the episode (ended or moved it on).
      stillWanted: (db) => episodeStillUnstamped(db, tenantId, t.thread_id),
      base,
    });
  }
  return {
    outcome: "reschedule",
    runAt: new Date(Date.now() + SWEEP_INTERVAL_MS),
    payload: passPayload,
  };
}

// The main sweep's selection, as the statement it runs, so a test can read the plan the database
// gives it under the tenant policy (tests/modules/scoped-index-plans.test.ts).
export function followUpSweepSelectionSql(args: {
  tenantId: bigint;
  followUpAgentIds: bigint[];
  unfencedAgentIds: bigint[];
  cutoff: Date;
  now: Date;
}): Prisma.Sql {
  const { tenantId, followUpAgentIds, unfencedAgentIds, cutoff, now } = args;
  // -1 stands in for the empty set. Prisma.join refuses an empty list, and an agent id is a
  // positive bigint, so the sentinel can never match a row — `<> ALL` then holds for everyone,
  // which is what "nobody is exempt" has to mean.
  const unfencedIdsSql = Prisma.sql`ARRAY[${Prisma.join(
    unfencedAgentIds.length > 0 ? unfencedAgentIds : [-1n],
  )}]::bigint[]`;
  const followUpIdsSql = Prisma.sql`ARRAY[${Prisma.join(followUpAgentIds)}]::bigint[]`;
  const silenceStart = Prisma.raw(`(${SILENCE_STARTED_AT_SQL})`);
  return Prisma.sql`
      SELECT c.thread_id,
             a.updated_at AS agent_updated_at,
             h.updated_at AS hours_updated_at,
             -- A row armed for another episode (or before episodes were written) spent its budget on
             -- that one, whether it ended DEAD or was retired by a reply with its attempts still
             -- counted, so the arm is new work, with a fresh budget. A DEAD row of THIS episode never
             -- gets here: the NOT EXISTS below keeps the conversation out.
             EXISTS (
               SELECT 1
                 FROM scheduler_jobs jd
                WHERE jd.tenant_id = c.tenant_id
                  AND jd.kind = 'FOLLOWUP'
                  AND jd.dedupe_key = k.dedupe_key
                  AND jd.payload->>'episode' IS DISTINCT FROM
                        (floor(extract(epoch from ${silenceStart}) * 1000))::bigint::text
             ) AS other_episode,
             -- The episode, as followUpEpisodeKey() writes it: the silence start in epoch ms.
             (floor(extract(epoch from ${silenceStart}) * 1000))::bigint::text
               AS episode
      FROM conversations c
      ${RESPONDER_JOIN_SQL}
      -- The schedule the handler reads (follow-up hours, else business hours), for the configuration
      -- version a deferral is compared against below.
      LEFT JOIN business_hours h
        ON h.id = COALESCE(a.follow_up_hours_id, a.business_hours_id)
      -- The dedupe key, built here beside the row and read bare by the lookups below: built inside a
      -- lookup it is a leaky expression over an outer reference, which PostgreSQL 17.12 keeps above the
      -- tenant policy as a Filter, and every candidate then walks scheduler_jobs (docs/tenancy.md).
      -- OFFSET 0 keeps the planner from folding the expression back into them.
      CROSS JOIN LATERAL (
        SELECT 'followup:' || c.thread_id AS dedupe_key OFFSET 0
      ) k
      WHERE c.tenant_id = ${tenantId}
        AND c.status = 'pending'
        -- NOTE: Bot-owned = anything but a human, mirroring shouldBotHandle: NULL (unassigned — Chatwoot
        -- < 4.16.2, Dialogflow-style hooks) AND 'AgentBot' (the NORMAL state since Chatwoot 4.16.2
        -- auto-assigns the connected bot at conversation creation). IS DISTINCT FROM because
        -- NULL <> 'User' evaluates to NULL.
        AND c.assignee_type IS DISTINCT FROM 'User'
        -- A foreign bot's AgentBot is deliberately NOT filtered here: the mirror's assignee can be
        -- stale (a lost assignment webhook), and the nudge's live gate is what reads Chatwoot and
        -- repairs it. What keeps that from costing a job cycle every minute is the handler's own
        -- backoff on a live decline (LIVE_DECLINE_BACKOFF_MS) together with the re-arm below leaving
        -- a deferred row alone (issue #796).
        AND c.inbox_id IS NOT NULL
        AND a.enabled = true
        AND a.id = ANY(${followUpIdsSql})
        -- The same arms isFollowUpLive has (followups/eligibility.ts): a monitoring agent chases
        -- nobody, and excluding it HERE is what keeps its silent conversations from filling the
        -- batch the handler would only drop — LIMIT below is over eligible rows or it is nothing.
        AND a.mode <> 'monitoring'
        AND (a.mode <> 'test' OR c.test_activated_at IS NOT NULL)
        -- Inactivity counts OUR reply too (issue #750): last_event_at comes from Chatwoot and only
        -- advances when the webhook for the message we sent comes back, and the conversation
        -- recovered from the backlog carries an old one. Without the floor it is selected as idle for
        -- days at the very instant the customer receives the answer. Mirrors lastActivityAt() in TS.
        -- And a proactive send that reached the customer (issue #816): movement, not a new silence.
        -- And the silence reset: a hand-back does not move Chatwoot's activity, so step 0
        -- would otherwise be overdue the instant the bot takes the conversation back.
        AND GREATEST(c.last_event_at, c.last_replied_at, c.last_proactive_at, c.silence_reset_at) < ${cutoff}
        -- WHEN THE CURRENT SILENCE BEGAN, and not "when the customer last spoke" (issue #750). The
        -- two disagree on exactly the conversation this sweep is for: a row the mirror created from
        -- an event that is not a message carries NO inbound instant, so the old form answered "no
        -- silence here" about a conversation whose silence had started minutes ago, with our own
        -- request for a document sitting in it. GREATEST ignores NULLs, and silenceStartedAt() is
        -- the same expression in TS, because the handler re-checks this and the console estimates
        -- from it: three readers of one question. The silence start below adds the silence reset (the
        -- conversation coming into the bot's hands, a person answering) to a silence this
        -- line says exists; the reset alone never opens one.
        AND GREATEST(c.last_inbound_at, c.last_replied_at) IS NOT NULL
        -- Mirrors ourSideHasSpoken (issue #652), whose header carries the measurement and why the OR
        -- is not redundancy. Asked here as well because this is the SELECTION: a conversation that
        -- can never be sent to must not hold a slot of the LIMIT below.
        AND (
          c.last_replied_message_id IS NOT NULL
          OR c.chatwoot_first_reply_at IS NOT NULL
          OR c.last_proactive_at IS NOT NULL
        )
        AND (
          c.last_follow_up_at IS NULL
          OR ${silenceStart} > c.last_follow_up_at
        )
        -- A FOLLOW-UP THAT DIED IN THIS EPISODE is not offered again (issue #796, found by the
        -- verifier). A row goes DEAD when its handler threw MAX_ATTEMPTS times (a model that keeps
        -- failing), and the death stamps nothing on the conversation, so the next pass re-armed it
        -- and the handler ran, and called the model, once a minute without end. Dated by the row's
        -- updated_at against when the current silence began: a death in an EARLIER episode does not
        -- keep a new one out, and either side speaking again opens that new episode.
        --
        -- WHICH episode the row died in is read from the row (its payload's episode, written when it
        -- was armed), not from when it died: a claim of the previous episode can die after the new
        -- silence began, and it spent none of this episode's budget. A row armed before the episode
        -- was written falls back to the death time.
        AND NOT EXISTS (
          SELECT 1
            FROM scheduler_jobs j
           WHERE j.tenant_id = c.tenant_id
             AND j.kind = 'FOLLOWUP'
             AND j.dedupe_key = k.dedupe_key
             AND j.status = 'DEAD'
             AND CASE
                   WHEN j.payload->>'episode' IS NOT NULL THEN
                     j.payload->>'episode'
                       = (floor(extract(epoch from ${silenceStart}) * 1000))::bigint::text
                   ELSE j.updated_at >= ${silenceStart}
                 END
          -- A correlated lookup by the (tenant_id, dedupe_key) index, not an anti-join over every job
          -- of the tenant (see the same fence in ./snoozed.ts).
          OFFSET 0
        )
        -- Activation fence: only conversations that became LIVE after follow-up was armed for this
        -- agent (Agent.followUpArmedAt, stamped on the effective OFF→ON transition and re-stamped
        -- on promotion to production). Without it, flipping an agent to production with follow-up
        -- on would blast every eligible conversation in the historical backlog at once.
        -- NULL = never armed → fail-safe skip.
        --
        -- DATED BY OUR OWN LAST REPLY, and the customer's only when we have never spoken (issue
        -- #750). The fence used to read c.last_inbound_at, which dates the SILENCE, and for a
        -- conversation the agent answered today on an old inbound the two dates disagree by the
        -- whole age of the conversation: the silence the ladder chases is the one WE opened by
        -- asking for a document, and it starts at our reply. Measured in production on 20/09/2026,
        -- an email inbox: 19 old conversations re-engaged, last_replied_message_id set on all 19,
        -- 13 left pending holding a request for documents — and not one entered this sweep,
        -- because every inbound predated the arming.
        --
        -- The fence's own purpose survives intact, which is why this is the right column and not a
        -- relaxation: on the historical backlog we have not spoken since arming either, so flipping
        -- an agent on still blasts nobody.
        --
        -- GREATEST and not COALESCE, which was the first shape of this and is a bug: on a
        -- conversation whose customer spoke AFTER arming but whose last reply of ours predates it,
        -- COALESCE would take the old reply and fence out a conversation that is eligible today.
        -- The question is "is the latest word here after the arming", and that is a max.
        --
        -- NULL on both sides is the row that predates the column and was never answered: GREATEST
        -- answers NULL, the IS NOT NULL clause above drops it, and nothing eligible today stops
        -- being eligible.
        --
        -- The nudge itself does NOT move last_replied_at (it never claims a reply burst), so a
        -- ladder cannot feed itself through this column: step 2 reads the same instant step 1 read,
        -- and only a real new word, the client's or ours, opens the next episode.
        AND a.follow_up_armed_at IS NOT NULL
        -- The last WORD, not the silence reset: a hand-back is not a dialogue that happened after
        -- arming, and the fence keeps the meaning it had.
        AND GREATEST(c.last_inbound_at, c.last_replied_at) >= a.follow_up_armed_at
        -- NOTE: Pause re-engagement while the conversation holds a LIVE appointment, unless this
        -- agent is exempt (unfencedAgentIds above, issue #103).
        --
        -- One predicate over one row, the same one loadAppointmentContext reads: not cancelled, and
        -- the start still ahead. It used to project the reminder JOBS here, with a hand-written CASE
        -- normalizing the payload's startISO that had to keep agreeing with parseStartMs in JS; the
        -- start is parsed once now, at write time, and both readers compare the column (issue #376).
        AND NOT (
          a.id <> ALL(${unfencedIdsSql})
          AND EXISTS (
            SELECT 1
              FROM appointments ap
             WHERE ap.tenant_id = c.tenant_id
               AND ap.thread_id = c.thread_id
               AND ap.cancelled_at IS NULL
               AND ap.start_at > ${now}
          )
        )
        -- Skip a conversation managed by a WhatsApp→chat redirect (channelRedirect): both the WIDGET
        -- inbox (its own REDIRECT_FOLLOWUP chases the chat) and the WhatsApp ENTRY inbox (the redirect
        -- re-sends the link and its cross-channel stage owns the WhatsApp re-engagement) are handled by
        -- the redirect itself, so the generic follow-up must not ALSO fire for either. Each id is
        -- guarded against NULL (not yet set) so this never spuriously excludes an unrelated conversation.
        -- Mirrored in followUpHandler (defense in depth) for a job enqueued before the config changed.
        AND NOT (
          coalesce(a.settings->'channelRedirect'->>'enabled', 'false') = 'true'
          AND (
            (
              a.settings->'channelRedirect'->>'widgetInboxId' IS NOT NULL
              AND (a.settings->'channelRedirect'->>'widgetInboxId')::int = i.chatwoot_inbox_id
            )
            OR (
              a.settings->'channelRedirect'->>'entryInboxId' IS NOT NULL
              AND (a.settings->'channelRedirect'->>'entryInboxId')::int = i.chatwoot_inbox_id
            )
          )
        )
      LIMIT 500
  `;
}

// Passes in a row whose snoozed selection failed before it is announced, as a job's retry budget is.
const SNOOZED_FAILURES_ANNOUNCED = 5;

// Runs the snoozed selection and returns how many passes in a row it has now failed (0 on success).
// A failure is logged every time and announced on the dead-letter stage once it has repeated
// SNOOZED_FAILURES_ANNOUNCED times, at the level of the follow-ups it stops arming.
async function sweepSnoozedOrCount(
  job: ClaimedJob,
  base: PrismaClient,
  tenantId: bigint,
  agentIds: bigint[],
  sweepSnoozed: typeof sweepSnoozedFollowUps,
): Promise<number> {
  try {
    await sweepSnoozed(base, tenantId, agentIds);
    return 0;
  } catch (err) {
    const before = job.payload.snoozedFailures;
    const failures = (typeof before === "number" ? before : 0) + 1;
    const error = err instanceof Error ? err.message : String(err);
    logger.warn(
      {
        error: sanitizeErrorMessage(err),
        tenantId: String(tenantId),
        failures,
      },
      "followUpSweep: the snoozed selection failed; inactivity follow-ups still run this pass",
    );
    if (failures >= SNOOZED_FAILURES_ANNOUNCED) {
      emitDeadLetter({
        tenantId,
        unit: "job",
        level: JOB_DEATH_LEVEL.SNOOZED_FOLLOWUP,
        error: `FOLLOWUP_SWEEP keeps failing to select snoozed conversations: no new snoozed follow-up will be armed for this tenant until it succeeds. Cause: ${error}`,
        detail: {
          kind: "FOLLOWUP_SWEEP",
          jobId: String(job.id),
          part: "snoozed",
          retrying: true,
        },
        base,
      });
    }
    return failures;
  }
}

// The sweep's "not yet followed up in this episode", read from the conversation row. The same
// comparison as its SQL above and as `isNewFollowUpEpisode`: no stamp, or someone spoke after it.
async function episodeStillUnstamped(
  db: ScopedDb,
  tenantId: bigint,
  threadId: string,
): Promise<boolean> {
  const silenceStart = Prisma.raw(`(${SILENCE_STARTED_AT_SQL})`);
  const rows = await db.$queryRaw<unknown[]>`
    SELECT 1 FROM conversations c
     WHERE c.tenant_id = ${tenantId}
       AND c.thread_id = ${threadId}
       AND ${silenceStart} IS NOT NULL
       AND (c.last_follow_up_at IS NULL
            OR ${silenceStart} > c.last_follow_up_at)`;
  return rows.length > 0;
}

// A STEP 0 THAT FINDS ITS EPISODE ALREADY FOLLOWED UP: something re-armed a ladder under way, and
// ending here leaves the conversation pending with nothing scheduled and never swept again. Logged
// as `dead_letter` (work nothing will bring back, which alert channels subscribe to) at `warn`,
// since the conversation is still there for the operator.
function announceLostLadder(
  job: ClaimedJob,
  base: PrismaClient,
  at: {
    conversationId: bigint;
    agentId: bigint;
    inboxId: bigint | null;
    threadId: string;
    fullDetail: boolean;
  },
): void {
  emitFlowEvent(
    {
      tenantId: job.tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: at.conversationId,
      agentId: at.agentId,
      inboxId: at.inboxId,
      threadId: at.threadId,
      fullDetail: at.fullDetail,
      base,
    },
    {
      stage: "dead_letter",
      level: "warn",
      status: "error",
      detail: {
        unit: "job",
        kind: job.kind,
        jobId: String(job.id),
        ...(job.dedupeKey ? { dedupeKey: job.dedupeKey } : {}),
      },
      errorMessage:
        "follow-up step 0 ran on an episode already followed up: the sequence ends before its last step",
    },
  );
}

// WHICH CONFIGURATION A DEFERRAL WAS COMPUTED FROM. The cadence and the
// business-hours deferrals are functions of the agent's settings and of its schedule, and a change to
// either makes the stored instant wrong. Both rows stamp `updated_at` on every write, so the pair is
// a version that moves whenever the inputs can have moved; an unrelated edit to the agent also moves
// it, which costs one extra handler pass and nothing else.
export function followUpConfigVersion(
  agentUpdatedAt: Date,
  hoursUpdatedAt: Date | null | undefined,
): string {
  return `${agentUpdatedAt.getTime()}:${hoursUpdatedAt?.getTime() ?? 0}`;
}

// The agent's own bot on the conversation's inbox, the one the failed-turn note posts as: another bot
// holding the conversation has it out of this agent's hands.
async function ourAgentBotIdOf(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
): Promise<OurBots> {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const { bot, handover } = await responderOf(
      db,
      {
        conversation: { tenantId, instanceId, conversationId },
        stored: "mirrored",
      },
      { botOn: instanceId },
    );
    return botsOn(db, instanceId, {
      botId: bot?.chatwootAgentBotId ?? null,
      handover,
    });
  });
}

// How long past the hand-over's status claim the retry runs, so the claim has run out by then.
const HANDOVER_RETRY_SLACK_MS = 5_000;

// The mirror brought to Chatwoot's word, answering who holds the conversation there, or `unread`
// when it was not: a read or a reconcile that fails, or a claim still alive, leaves the mirror as it
// was.
async function reconcileFromChatwoot(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
  deps?: RuntimeDeps,
): Promise<"bot" | "handed" | "gone" | "unread"> {
  let client: ChatwootClient | null = null;
  try {
    client = await loadChatwootClient(tenantId, instanceId, {
      base,
      ...(deps?.makeClient ? { makeClient: deps.makeClient } : {}),
    });
    const live = parseLiveConversation(
      await client.getConversation(conversationId),
    );
    if (!live) return "unread";
    const done = await reconcileMirrorFromLive({
      tenantId,
      instanceId,
      conversationId,
      live,
      base,
    });
    // NOTE: a claim still alive outranks Chatwoot's word, and the mirror keeps its `open`.
    if (done.refusedByStatusClaim || !done.state) return "unread";
    // The row as the reconcile left it, not the snapshot: a webhook newer than the read outranks it.
    const ourAgentBotId = await ourAgentBotIdOf(
      base,
      tenantId,
      instanceId,
      conversationId,
    );
    return shouldBotHandle(done.state, { ourAgentBotId }) ? "bot" : "handed";
  } catch (e) {
    if (client && (await conversationIsGone(client, conversationId, e)))
      return "gone";
    logger.warn(
      "followUpHandler: could not reconcile the conversation before a hand-over retry (conv=%s): %s",
      String(conversationId),
      e instanceof Error ? e.message : String(e),
    );
    return "unread";
  }
}

function maxOrNull(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

// The Chatwoot ids of the bots whose messages are this side's on the conversation (`botsOn`).
async function agentBotIdsOf(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
  answering: { agentId: bigint; handover: object | null },
): Promise<number[]> {
  const bots = await runScopedOn(base, sysCtx(tenantId), async (db) =>
    botsOn(db, instanceId, {
      botId:
        (await responderBot(db, instanceId, answering.agentId))
          ?.chatwootAgentBotId ?? null,
      handover: answering.handover,
    }),
  );
  return bots === null ? [] : typeof bots === "number" ? [bots] : [...bots];
}

// A deferral that does not depend on the configuration (a retry backoff, a turn in flight, a live
// decline) says so, and is kept whatever the configuration does.
const BACKOFF_DEFERRAL = "backoff";
// An appointment hold, which the sweep re-arms whenever it selects the conversation (see the hold).
const APPOINTMENT_HOLD = "appointment";

// The sweep enqueues step 0 without a stepIndex; the handler's reschedules carry one. A deferral is
// kept only when it says why it is safe to keep: a backoff, or a version that is still current. An
// unmarked one is re-armed once, and the handler recomputes it under the current configuration.
function isDeferralOfThisEpisode(
  {
    payload,
    lastError,
  }: { payload: Prisma.JsonValue; lastError: string | null },
  episode: string,
  configVersion: string,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const {
    stepIndex,
    deferredUnder,
    episode: deferredEpisode,
  } = payload as Record<string, unknown>;
  // NOTE: Armed for another episode: our own reply opens a new one without cancelling
  // the old deferral, and the new episode must not inherit its backoff or its retry count.
  if (deferredEpisode !== episode) return false;
  if (stepIndex !== undefined && stepIndex !== 0) return false;
  // The scheduler's own retry backoff: the handler threw, and `failJob` re-pended the row with the
  // error and a delay, leaving the payload as it was. `lastError` is what the scheduler itself reads
  // to tell a backoff from a stand-down (claimWhere), and pulling it back spent the whole budget one
  // attempt per pass instead of across the backoff (found by the acceptance run).
  if (lastError !== null) return true;
  return deferredUnder === BACKOFF_DEFERRAL || deferredUnder === configVersion;
}

// WHAT A FOLLOW-UP STEP SAYS IT IS. Pure, and separate from the handler for the reason the redirect
// ladder's own `chatFollowupNudge` is: "what do we say" is trivially testable and "when do we say it"
// is not, and the occasion the spend ceiling keys its refusal by is decided HERE.
export function inactivityNudge(params: {
  idleMin: number;
  instructions: string | null | undefined;
  // 1-based, the rung of the ladder that fired.
  step: number;
  // WHICH EPISODE OF SILENCE this step belongs to, since `source`, `kind` and `step` repeat across
  // episodes and two refusals would share one occasion key. When the silence began: the LATER of the
  // customer's last message and our last reply, as `isNewFollowUpEpisode` judges it. Null means
  // neither side ever spoke, which is one episode.
  episodeStartedAt: Date | null;
  // The step's own template outside the window, ahead of the kind's.
  template?: TemplateChoice;
}): AgentNudge {
  return {
    source: "followup",
    kind: "inactivity",
    template: params.template
      ? { kind: "followup", stepChoice: params.template }
      : { kind: "followup" },
    summary: `The customer has been inactive for about ${params.idleMin} minutes.`,
    instructions: params.instructions || undefined,
    step: params.step,
    occasionId: `episode:${params.episodeStartedAt?.toISOString() ?? "none"}`,
  };
}

// Spends the conversation's follow-up episode: the sweep does not arm it again until a new event.
async function endEpisode(
  base: PrismaClient,
  job: ClaimedJob,
  instanceId: bigint,
  conversationId: number,
  run?: JobContext,
): Promise<JobResult> {
  const tenantId = job.tenantId;
  const stamped = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.$executeRaw(Prisma.sql`
      UPDATE conversations
         SET last_follow_up_at = now()
       WHERE tenant_id = ${tenantId}
         AND chatwoot_instance_id = ${instanceId}
         AND chatwoot_conversation_id = ${conversationId}
         AND ${jobNotRetiredSql(job)}`),
  );
  if (stamped > 0) run?.commit();
  return { outcome: "done" };
}

export async function followUpHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps?: RuntimeDeps,
  // The run's context: its signal goes to the nudge, and a stamp that lands commits it.
  run?: JobContext,
): Promise<JobResult> {
  const threadId =
    typeof job.payload.threadId === "string" ? job.payload.threadId : null;
  if (!threadId) return { outcome: "done" };
  const parsed = parseThreadId(threadId);
  if (!parsed || parsed.tenantId !== job.tenantId) return { outcome: "done" };
  const { instanceId, conversationId } = parsed;
  const tenantId = job.tenantId;

  // A hand-over whose toggle did not land, or was not confirmed, leaves the mirror's claim saying
  // `open` whatever Chatwoot says, and the liveness gate below would end the episode on it. The retry
  // runs past the claim's life and reconciles the mirror from Chatwoot first.
  // A hand-over still owed, carried past the reconcile: it is not a nudge, so it does not wait out the
  // inactivity cadence again.
  const retryingHandover = job.payload.handoverRetry === true;
  if (retryingHandover) {
    // A conversation gone from the mirror (its instance removed) has nothing to reconcile, and
    // a retry that waited for it would wait forever.
    const mirrored = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.findFirst({
        where: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
        select: { id: true },
      }),
    );
    if (!mirrored) return { outcome: "done" };
    const now = await reconcileFromChatwoot(
      base,
      tenantId,
      instanceId,
      conversationId,
      deps,
    );
    // NOTE: a reconcile that did not happen leaves the claim's `open` for the gate to end on, so the
    // retry waits for one instead.
    if (now === "unread") {
      return {
        outcome: "reschedule",
        runAt: new Date(Date.now() + IN_FLIGHT_BACKOFF_MS),
        payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
      };
    }
    // NOTE: the earlier hand-over did land: its episode is spent here, before the gate ends the run
    // on the conversation no longer being the bot's.
    // NOTE: a conversation deleted in Chatwoot has no hand-over left to make, now or later.
    if (now === "handed" || now === "gone")
      return endEpisode(base, job, instanceId, conversationId, run);
  }

  const ctx = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: {
        tenantId_chatwootInstanceId_chatwootConversationId: {
          tenantId,
          chatwootInstanceId: instanceId,
          chatwootConversationId: conversationId,
        },
      },
      select: {
        id: true,
        status: true,
        assigneeType: true,
        lastEventAt: true,
        lastInboundAt: true,
        lastFollowUpAt: true,
        inboxId: true,
        testActivatedAt: true,
        lastRepliedMessageId: true,
        lastHandledMessageId: true,
        // NOTE: The fence's own axis; see the note beside it below.
        lastRepliedAt: true,
        chatwootFirstReplyAt: true,
        lastProactiveAt: true,
        silenceResetAt: true,
      },
    });
    if (!conv?.inboxId) return null;
    const { agentId, inbox, handover } = await responderOf(
      db,
      {
        conversation: { tenantId, instanceId, conversationId },
        stored: conv.inboxId,
      },
      { inbox: { chatwootInboxId: true, provider: true } },
    );
    if (agentId === null) return null;
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: {
        enabled: true,
        mode: true,
        settings: true,
        businessHoursId: true,
        followUpHoursId: true,
        followUpArmedAt: true,
        updatedAt: true,
      },
    });
    if (!agent) return null;
    // Everything that can have changed since the job was armed (agent or follow-up off, human
    // or resolved, test not activated, a channelRedirect owning re-engagement on either inbox). The
    // predicate is shared with the console's follow-up indicator (see its header).
    const redirectCfg = readChannelRedirectConfig(agent.settings);
    const followUpCfg = readFollowUpConfig(agent.settings);
    if (
      !isFollowUpLive({
        agentEnabled: agent.enabled,
        followUpEnabled: followUpCfg.enabled,
        managedByRedirect:
          redirectCfg.enabled &&
          (redirectCfg.widgetInboxId === inbox.chatwootInboxId ||
            redirectCfg.entryInboxId === inbox.chatwootInboxId),
        agentMode: agent.mode,
        testActivatedAt: conv.testActivatedAt,
        status: conv.status,
        assigneeType: conv.assigneeType,
        // NOTE: Never decided from the mirror here: `agentNudge` runs with `ifNotOurs: "stop"`,
        // which GETs the real conversation before any model spend.
        mirrorHolder: "not-asked",
        // NOTE: The sweep never arms a conversation our side has not spoken in, but a row armed
        // before can still be PENDING; this is what drops it.
        ourSideHasSpoken: ourSideHasSpoken(conv),
      })
    ) {
      return null;
    }

    // Business hours gate: prefer followUpHoursId; fall back to businessHoursId; neither → no gate.
    const hoursId = agent.followUpHoursId ?? agent.businessHoursId;
    const hours = hoursId
      ? await db.businessHours.findUnique({
          where: { id: hoursId },
          select: {
            windows: true,
            exceptions: true,
            timezone: true,
            updatedAt: true,
          },
        })
      : null;
    return {
      conv,
      agentId,
      handover,
      whatsappProvider: inbox.provider,
      // Through the shared derivation: only the agent's own switch matters to a line this short.
      fullDetail: readDebugModes(agent.settings, null).fullDetail,
      followUpCfg,
      serviceWindowCfg: readServiceWindowConfig(agent.settings),
      hours,
      armedAt: agent.followUpArmedAt,
      configVersion: followUpConfigVersion(agent.updatedAt, hours?.updatedAt),
    };
  });
  if (!ctx) return { outcome: "done" };

  // Which step of the sequence this job is. The sweep enqueues step 0 (no stepIndex); each fired step
  // reschedules the SAME row with the next index. Out-of-range (config shrank) → end the sequence.
  const steps = ctx.followUpCfg.steps;
  const stepIndex =
    typeof job.payload.stepIndex === "number" &&
    Number.isInteger(job.payload.stepIndex)
      ? job.payload.stepIndex
      : 0;
  const step = steps[stepIndex];
  if (!step) return { outcome: "done" };
  const isLast = stepIndex === steps.length - 1;

  // NOTE: Hold the follow-up while this conversation has a LIVE appointment, re-checking later
  // instead of nudging or ending the sequence, so it resumes once the appointment passes. BELOW the
  // step resolution, because the pair that decides is (agent, step).
  if (appointmentPauseApplies(ctx.followUpCfg, step)) {
    const blockedByAppointment = await hasLiveAppointment(
      tenantId,
      threadId,
      base,
    );
    if (blockedByAppointment) {
      return {
        outcome: "reschedule",
        runAt: new Date(Date.now() + APPOINTMENT_BACKOFF_MS),
        // NOTE: Never kept by the sweep: it selects a conversation only when no live appointment
        // holds it (or the agent is exempt), so a selected one's hold has lifted and must not be
        // waited out. While the appointment is live the sweep does not reach it.
        payload: { ...job.payload, deferredUnder: APPOINTMENT_HOLD },
      };
    }
  }

  const { lastFollowUpAt, lastInboundAt, lastEventAt } = ctx.conv;

  // Episode gate (defense in depth + covers a job already CLAIMED when the client replied). True when
  // the conversation is at the START of a fresh episode of silence — either it was never followed up,
  // or the client has spoken since the last follow-up. Shared with the sweep SQL + the detail estimate.
  const newEpisode = isNewFollowUpEpisode(
    lastFollowUpAt,
    lastInboundAt,
    ctx.conv.lastRepliedAt,
    ctx.conv.silenceResetAt,
  );
  if (stepIndex === 0) {
    // Step 0 (sequence start) only proceeds for a fresh episode — the sweep's SQL filter already
    // enforces this; re-checking here blocks a stale step-0 job on an already-handled conversation.
    if (!newEpisode) {
      announceLostLadder(job, base, {
        conversationId: ctx.conv.id,
        agentId: ctx.agentId,
        inboxId: ctx.conv.inboxId,
        threadId,
        fullDetail: ctx.fullDetail,
      });
      return { outcome: "done" };
    }
    // Activation fence (mirrors the sweep SQL): a sequence only STARTS for an episode that began
    // after follow-up was armed. Catches a step-0 job enqueued before a re-arm (disable → re-enable)
    // and any agent never armed (NULL → fail-safe). Later steps are exempt: an in-flight sequence
    // legitimately outlives a re-arm.
    // Same axis as the sweep's SQL, and it has to be: our reply when we have one, the client's
    // message when we do not.
    const fenceAt = silenceStartedAt(
      lastInboundAt,
      ctx.conv.lastRepliedAt,
      null,
    );
    if (ctx.armedAt == null || fenceAt == null || fenceAt < ctx.armedAt) {
      return { outcome: "done" };
    }
  } else if (newEpisode) {
    // A later step but the client spoke (or the watermark vanished): the episode is over. The inbound
    // webhook already cancels the PENDING job; a new period of silence restarts at step 0.
    return { outcome: "done" };
  }

  // Cadence: step 0 measures inactivity from the last conversation activity; later steps measure from
  // when the previous step fired (lastFollowUpAt). Not due yet → reschedule precisely, marking the
  // configuration the instant was computed from so the sweep can tell when it no longer holds.
  const anchor =
    stepIndex === 0
      ? lastActivityAt(
          lastEventAt,
          ctx.conv.lastRepliedAt,
          ctx.conv.lastProactiveAt,
          ctx.conv.silenceResetAt,
        )
      : lastFollowUpAt;
  const notDueYet = (later?: Date): JobResult | null => {
    const from = later && (!anchor || later > anchor) ? later : anchor;
    if (!from) return null;
    const dueAt = from.getTime() + stepDelayMinutes(step) * 60_000;
    if (Date.now() >= dueAt) return null;
    return {
      outcome: "reschedule",
      runAt: new Date(dueAt),
      payload: { ...job.payload, deferredUnder: ctx.configVersion },
    };
  };
  if (!retryingHandover) {
    const wait = notDueYet();
    if (wait) return wait;
  }

  // Stamps `lastFollowUpAt` (the column /reset clears) unless the job was retired, returning
  // whether it landed so a caller can stop the sequence. ONE statement, since /reset retires the job
  // BEFORE clearing the column, so a separate read could find the job live and write after the clear.
  // The condition is the scheduler's own `jobNotRetiredSql`; an absent row still stamps.
  const stampUnlessRetired = async (): Promise<boolean> => {
    const stamped = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.$executeRaw(Prisma.sql`
        UPDATE conversations
           SET last_follow_up_at = now()
         WHERE id = ${ctx.conv.id}
           AND ${jobNotRetiredSql(job)}`),
    );
    // NOTE: the stamp is the step being spent: the sweep and the next step anchor on it, and a step-0
    // retry reads it as the episode already handled. A run past its deadline has to write the
    // outcome that follows it, or the sequence ends here.
    if (stamped > 0) run?.commit();
    return stamped > 0;
  };

  // A message received out of hours is still waiting for its answer at the opening, so the silence is
  // ours: a nudge would talk over that answer, and a last step that resolves would cancel it.
  if (!retryingHandover) {
    const answerAt = await owedResumeAt(tenantId, threadId, base);
    if (answerAt !== null) {
      return {
        outcome: "reschedule",
        runAt: new Date(
          Math.max(answerAt.getTime(), Date.now()) + IN_FLIGHT_BACKOFF_MS,
        ),
        payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
      };
    }
  }

  // Business hours: reschedule into the next open window rather than messaging out of hours (the step
  // index is preserved, and the configuration version marked, as for the cadence above).
  if (ctx.hours) {
    const hours = parseSchedule(ctx.hours);
    const now = new Date();
    if (hours.windows.length > 0 && !isOpenAt(hours, now)) {
      const next = nextOpenAt(hours, now);
      if (next) {
        return {
          outcome: "reschedule",
          runAt: next,
          payload: { ...job.payload, deferredUnder: ctx.configVersion },
        };
      }
      // Nothing opens within the scan horizon — a schedule closed for a year, which before date
      // exceptions could not be expressed at all (a weekly grid always repeats inside the scan). There
      // is no instant to defer to, so the episode is abandoned WITH A STAMP, exactly like the
      // retry-exhaustion path below: a bare `done` leaves the episode untouched, the sweep matches it
      // again on the next pass, and every eligible conversation re-enters this scan once a minute
      // forever. The stamp keeps the sweep away until the customer speaks again.
      logger.warn(
        "followUpHandler: schedule never opens within %d days — abandoning the episode at step %d (thread=%s)",
        NEXT_OPEN_SCAN_DAYS,
        stepIndex,
        threadId,
      );
      await stampUnlessRetired();
      return { outcome: "done" };
    }
  }

  // A turn for this conversation is executing right now (a webhook turn in flight). Firing a nudge
  // now would race the agent's own reply, so back off briefly and re-check — by then the turn has
  // finished and advanced lastEventAt past the delay (or the client spoke and the episode is over).
  if (isTurnInFlight(threadId)) {
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + IN_FLIGHT_BACKOFF_MS),
      payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
    };
  }

  // The reply the customer is silent about, asked before any model spend. One the channel refused
  // never reached them, so a nudge about it is a question about nothing: while its resend is queued
  // the step waits for it, and once nothing more will send it the conversation goes to the team, as
  // a turn the agent could not complete does. docs/tts.md, "An inactivity follow-up never nudges".

  // A reply recorded with no handled watermark after it (the write after the send failed) still
  // answered its customer message, so that message marks where the reply starts too.
  const handledThrough = maxOrNull(
    ctx.conv.lastHandledMessageId,
    ctx.conv.lastRepliedMessageId,
  );
  // The flush's own answer to "is this customer message still owed a reply", so the follow-up
  // waits for exactly the turns the flush would run.
  const stillOpen = async (
    rows: Row[],
  ): Promise<{ open: Set<number>; settled: Set<number> }> => {
    const agentBotIds = await agentBotIdsOf(base, tenantId, instanceId, ctx);
    const state = await readSelectionState({
      tenantId,
      conversationDbId: ctx.conv.id,
      messageIds: pendingIncoming(rows, null).map((m) => m.id),
      as: replyingAs(ctx),
      base,
    });
    const open = new Set(
      selectOpenMessages({
        page: rows,
        scalarFloor: handledThrough,
        state,
        purpose: "reply",
        managedBotId: agentBotIds.length > 0 ? agentBotIds : null,
        whatsappProvider: ctx.whatsappProvider,
      }).map((m) => m.id),
    );
    return { open, settled: new Set([...state.claimed, ...state.dispensed]) };
  };
  // Whether work on record can still run a turn for the customer messages the read found waiting.
  const turnQueued = (messageIds: number[]) =>
    turnQueuedFor({
      tenantId,
      instanceId,
      chatwootConversationId: conversationId,
      threadId,
      messageIds,
      base,
    });
  let delivery: LastReplyDelivery;
  try {
    delivery = await lastReplyDelivery({
      tenantId,
      instanceId,
      chatwootConversationId: conversationId,
      agentBotIds: await agentBotIdsOf(base, tenantId, instanceId, ctx),
      handledThrough,
      whatsappProvider: ctx.whatsappProvider,
      stillOpen,
      turnQueued,
      base,
      ...(deps?.makeClient ? { deps: { makeClient: deps.makeClient } } : {}),
    });
  } catch (e) {
    logger.warn(
      "followUpHandler: could not tell whether the last reply arrived (thread=%s): %s",
      threadId,
      e instanceof Error ? e.message : String(e),
    );
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + IN_FLIGHT_BACKOFF_MS),
      payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
    };
  }
  if (delivery.state === "conversation_gone") {
    logger.info(
      "followUpHandler: the conversation no longer exists in Chatwoot; the follow-up ends (thread=%s)",
      threadId,
    );
    return endEpisode(base, job, instanceId, conversationId, run);
  }
  // NOTE: a customer message Chatwoot has and the mirror has not reached yet: the turn it starts
  // ends this episode, and the next run reads that from the mirror.
  if (delivery.state === "customer_spoke") {
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + IN_FLIGHT_BACKOFF_MS),
      payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
    };
  }
  if (delivery.state === "resend_pending") {
    return {
      outcome: "reschedule",
      runAt: delivery.until,
      payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
    };
  }
  if (delivery.state === "undelivered") {
    const lost = delivery;
    await announceFailedTurn({
      tenantId,
      instanceId,
      chatwootConversationId: conversationId,
      // NOTE: asked again right before the hand-over: a /reset that retired this run withdrew the
      // episode, and a resend or a new reply that landed since is the conversation answered after all.
      assess: async () => {
        try {
          if (await jobRetiredStrict(job, base))
            return { path: "direct", fence: "superseded" };
          const again = await lastReplyDelivery({
            tenantId,
            instanceId,
            chatwootConversationId: conversationId,
            agentBotIds: await agentBotIdsOf(base, tenantId, instanceId, ctx),
            handledThrough,
            whatsappProvider: ctx.whatsappProvider,
            stillOpen,
            turnQueued,
            base,
            ...(deps?.makeClient
              ? { deps: { makeClient: deps.makeClient } }
              : {}),
          });
          return {
            path: "direct",
            fence:
              again.state === "undelivered" &&
              again.messageId === lost.messageId
                ? "clear"
                : "superseded",
          };
        } catch {
          return { path: "direct", fence: "unknown" };
        }
      },
      // NOTE: pinned to the customer message the reply answered: a newer one mirrored meanwhile is a
      // turn still owed, and the hand-over stands down for it.
      aboutMessageId: lost.assessedThrough,
      replyLost: true,
      retriesItself: true,
      error: new Error(
        `the channel refused the agent's last reply (code ${lost.code ?? "unknown"}) and it was not resent`,
      ),
      base,
      ...(deps?.makeClient ? { deps: { makeClient: deps.makeClient } } : {}),
    });
    // NOTE: a hand-over that happened spends the episode, and the stamp keeps the sweep from arming
    // it again until the customer speaks. Happened is Chatwoot no longer having the bot hold it, not
    // the note: the note can be posted, or coalesced, with the toggle refused. One that did not (the
    // reply landed meanwhile, a read or the toggle failed) is asked again shortly, unless the run
    // was retired.
    if (
      (await reconcileFromChatwoot(
        base,
        tenantId,
        instanceId,
        conversationId,
        deps,
      )) === "handed"
    ) {
      await stampUnlessRetired();
      return { outcome: "done" };
    }
    if (await jobRetired(job, base)) return { outcome: "done" };
    // NOTE: the attempt may have left the mirror's claim saying `open`, which only a retry reconciles,
    // so the marker is written even past the run's deadline.
    run?.commit();
    return {
      outcome: "reschedule",
      runAt: new Date(
        Date.now() + STATUS_CLAIM_TTL_MS + HANDOVER_RETRY_SLACK_MS,
      ),
      payload: {
        ...job.payload,
        deferredUnder: BACKOFF_DEFERRAL,
        handoverRetry: true,
      },
    };
  }
  // NOTE: a retry that found the reply answered after all is a nudge again, and waits like one. The
  // marker stays on every deferral before this point, since the hand-over is still owed there.
  if (retryingHandover) {
    const { handoverRetry: _retry, ...payload } = job.payload;
    job = { ...job, payload };
    const wait = notDueYet();
    if (wait) return wait;
  }
  // NOTE: a resend that landed after the anchor (a delayed one, or one the mirror has not seen) is
  // the reply the customer got, and the delay counts from it.
  if (delivery.state === "delivered" && delivery.repliedAt) {
    const wait = notDueYet(delivery.repliedAt);
    if (wait) return wait;
  }

  const idleMin = lastEventAt
    ? Math.round((Date.now() - lastEventAt.getTime()) / 60_000)
    : stepDelayMinutes(step);
  const nudgeOutcome = await runAgentNudge({
    signal: run?.signal,
    runKey: `job:${job.id}`,
    tenantId,
    threadId,
    nudge: inactivityNudge({
      idleMin,
      instructions: step.instructions,
      step: stepIndex + 1,
      episodeStartedAt: silenceStartedAt(
        lastInboundAt,
        ctx.conv.lastRepliedAt,
        ctx.conv.silenceResetAt,
      ),
      template: step.template,
    }),
    // Deterministic, system-applied actions for this step (fire even if the agent stays silent);
    // resolve is honored only on the LAST step (settings already strips it from earlier ones).
    postActions: {
      assignLabels:
        step.assignLabels && step.assignLabels.length > 0
          ? step.assignLabels
          : undefined,
      resolve: isLast && step.resolve === true,
    },
    postActionsOnly: closesWithoutModel(step, isLast),
    // The follow-up turns' own model, when the agent sets one (settings.followUpModel).
    followUpModel: true,
    // NOTE: An inactivity follow-up must verify the LIVE conversation state before posting: the mirror can
    // be stale forever (a lost resolve webhook has no reconciliation), and following up a resolved
    // conversation was the community-reported incident this gate exists for.
    ifNotOurs: "stop",
    // NOTE: And the live gate is not enough on its own, because it asks about OWNERSHIP and /reset can
    // give ownership back. A follow-up already inside the model call has passed the first probe; the
    // operator resets, which returns the conversation to the agent, and the second probe then finds
    // it bot-owned again and posts a nudge from the episode that was just erased. The tombstone is
    // the question the hand-back cannot answer yes to.
    stillWanted: async ({ strict }) =>
      !(await (strict ? jobRetiredStrict(job, base) : jobRetired(job, base))),
    base,
    deps,
  });

  // NOTE: Live gate: no longer bot-owned in Chatwoot, or the run was retired: no watermark, no next
  // step. A resolved or human-held conversation ends here; one another bot holds still looks
  // eligible to the sweep, so it is parked for LIVE_DECLINE_BACKOFF_MS and asked again then.
  if (nudgeOutcome === "stale") {
    if (await jobRetired(job, base)) return { outcome: "done" };
    // Asked of the mirror AFTER the gate reconciled it, the same two columns the sweep selects on:
    // only a conversation the next pass would select again is parked.
    const after = await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.conversation.findUnique({
        where: { id: ctx.conv.id },
        select: { status: true, assigneeType: true },
      }),
    );
    if (after?.status !== "pending" || after.assigneeType === "User")
      return { outcome: "done" };
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + LIVE_DECLINE_BACKOFF_MS),
      payload: { ...job.payload, deferredUnder: BACKOFF_DEFERRAL },
    };
  }
  // NOTE: Nothing was posted, for a reason that may not hold next time (the shared predicate names the
  // three). Retry the SAME step later instead of stamping a follow-up that never happened, but
  // bounded (NUDGE_RETRY_LIMIT): on exhaustion, abandon the episode with a stamp so the sweep stays
  // away until the customer speaks again. Dead-lettering alone would loop, because the sweep
  // re-enqueues any conversation with no stamp.
  if (isRepairableNudgeRefusal(nudgeOutcome)) {
    const retry = nextNudgeRetry(job.payload);
    if (!retry.retry) {
      logger.warn(
        "followUpHandler: giving up on step %d after %d %s retries (thread=%s) — stamping without posting",
        stepIndex,
        retry.attempt,
        nudgeOutcome,
        threadId,
      );
      await stampUnlessRetired();
      return { outcome: "done" };
    }
    return {
      outcome: "reschedule",
      runAt: retry.runAt,
      // A retry backoff is not derived from the configuration, so it is marked as a backoff and not
      // with a version: the sweep leaves it alone even after a settings change, which is what keeps
      // the retry count.
      payload: {
        ...job.payload,
        nudgeRetries: retry.attempt,
        deferredUnder: BACKOFF_DEFERRAL,
      },
    };
  }

  // Watermark: stamp regardless of whether the nudge sent or stayed silent, so the next step's
  // cadence anchors here and the episode-interruption check works. A retire that landed while the
  // nudge ran ends the episode here instead — no stamp, and no next step.
  if (!(await stampUnlessRetired())) return { outcome: "done" };

  // NOTE: The outside-window fallback note ENDS the sequence unless a later step sends another
  // template: without one every further step is equally undeliverable (only a customer reply reopens the 24h
  // window, and that reply ends the episode anyway). One explained note is the operator's cue — N
  // would be noise. Any configured resolve on the unreached last step deliberately does NOT run: the
  // conversation stays visible in the operator's queue instead of being silently closed.
  if (
    nudgeOutcome === "noted-window" &&
    !laterStepCanStillSend(
      steps,
      stepIndex,
      (s) =>
        s.template ??
        resolveTemplateChoice(ctx.serviceWindowCfg, { kind: "followup" }),
    )
  ) {
    return { outcome: "done" };
  }

  // Advance to the next step on the SAME job row (reschedule carries the new stepIndex), or end.
  const nextIndex = stepIndex + 1;
  const nextStep = steps[nextIndex];
  if (nextStep) {
    return {
      outcome: "reschedule",
      runAt: new Date(Date.now() + stepDelayMinutes(nextStep) * 60_000),
      // The episode rides along, so a later step that dies is still dated to this one.
      payload: {
        threadId,
        stepIndex: nextIndex,
        ...(typeof job.payload.episode === "string"
          ? { episode: job.payload.episode }
          : {}),
      },
    };
  }
  return { outcome: "done" };
}

let registered = false;
export function registerFollowUpHandlers(): void {
  if (registered) return;
  registerJobHandler("FOLLOWUP_SWEEP", (job, base) =>
    followUpSweepHandler(job, base),
  );
  // NOTE: wrapped, because the handler's third parameter is a test seam and not the JobContext.
  registerJobHandler("FOLLOWUP", (job, base, ctx) =>
    followUpHandler(job, base, undefined, ctx),
  );
  registerJobHandler("SNOOZED_FOLLOWUP", (job, base, ctx) =>
    snoozedFollowUpHandler(job, base, undefined, ctx),
  );
  registered = true;
}

// Bootstraps the per-tenant sweep (idempotent — one live row per tenant). Called when an agent
// with follow-up enabled is saved, AND for every tenant at boot via ensureAllTenantSweeps. A sweep
// with no enabled agents is cheap (it just reschedules itself).
export async function ensureTenantSweep(
  tenantId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await enqueueJob({
    tenantId,
    kind: "FOLLOWUP_SWEEP",
    dedupeKey: "sweep",
    // NOTE: One perpetual row per tenant: this call bootstraps or self-heals it, and every pass
    // reschedules itself, so there is only ever one unit of work. Its budget is cleared by each
    // completed pass; clearing it HERE would mean a restart loop, or an operator
    // saving an agent, resetting the count of a sweep that is genuinely broken.
    rearm: "same-work",
    runAt: new Date(Date.now() + SWEEP_INTERVAL_MS),
    base,
  });
}

// Arms the follow-up sweep for every existing tenant (called once at boot). The sweep is normally
// self-perpetuating (each run reschedules itself), but its single row can be lost — a DB reset, an
// external truncate, the destructive test suite against a shared DB — after which follow-ups would
// silently stop for the whole tenant until an agent is next saved. Re-arming at boot makes the
// sweep self-heal on restart. Idempotent (enqueueJob upserts one live row per tenant). Mirrors
// ensureAllFlowlogSweeps; a tenant created later is swept after its first agent save or the next
// restart.
export async function ensureAllTenantSweeps(
  base: PrismaClient = basePrisma,
): Promise<void> {
  const tenants = await asSuperAdminOn(base, (db) =>
    db.tenant.findMany({ select: { id: true } }),
  );
  // NOTE: per-tenant, best-effort. The list and the writes are not one transaction, so a tenant
  // deleted in between makes its enqueue fail on the FK — and a bare loop would abort there, leaving
  // EVERY tenant after it unswept until the next restart, silently. One tenant's failure must not
  // cost the rest their self-heal, so it is logged and the loop continues.
  for (const t of tenants) {
    try {
      await ensureTenantSweep(t.id, base);
    } catch (err) {
      logger.warn(
        { tenantId: String(t.id), err },
        "follow-up sweep re-arm failed for tenant; continuing",
      );
    }
  }
}
