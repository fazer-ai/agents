import type { PoolClass } from "@/lib/pool-class";
import type { FlowLevel } from "@/modules/flowlog/stages";
import type { SchedulerJobKind } from "@/modules/scheduler/service";

// Which drain each job kind belongs to. A lane is justified by CADENCE or by BUDGET, never by
// duration: the shared tick drains concurrently, so a kind that is merely slow needs no lane.
// CADENCE: its latency is felt at a different timescale than the shared tick's (DEBOUNCE).
// BUDGET: it must be capped against a resource the shared lane does not cap (MEMORY_COMPACT takes
// permits from the model semaphore a customer's turn queues on). OBSERVE is both: a cadence of its
// own, and a cap of its own because its rows follow traffic.
// The map is exhaustive over SchedulerJobKind, so a new kind does not compile until it is placed.

export type SchedulerLane = "shared" | "debounce" | "compaction" | "observe";

export const JOB_LANE: Record<SchedulerJobKind, SchedulerLane> = {
  FOLLOWUP: "shared",
  FOLLOWUP_SWEEP: "shared",
  WEBHOOK_RETRY: "shared",
  RAG_INGEST: "shared",
  HEARTBEAT: "shared",
  FLOWLOG_SWEEP: "shared",
  APPOINTMENT_REMINDER: "shared",
  REDIRECT_FOLLOWUP: "shared",
  // Cadence: a flush that waits a full scheduler interval is a customer watching a reply not arrive.
  DEBOUNCE: "debounce",
  // Budget: fires for every agent on every closed attendance, against the model semaphore a
  // customer's turn queues on, so its batch is sized to a fraction of that budget.
  MEMORY_COMPACT: "compaction",
  // Budget: a summary of another inbox's conversation, on the same model semaphore as compaction.
  OTHER_INBOX_SUMMARY: "compaction",
  // Shared: a turn drains the ingestion it needs before invoking (../../graph/ingest-job.ts,
  // drainPendingIngest), so cadence does not matter, and the debounce worker can be switched off
  // (DEBOUNCE_WORKER_ENABLED), which would leave a kind parked in that lane never drained.
  INGEST_MESSAGE: "shared",
  INGEST_FALLBACK: "shared",
  // Shared: it is a sweep, and neither reason applies. Its cadence is minutes by design (a delivery
  // is not stranded until nothing has moved it for ten), and the work it does is one indexed query
  // per tenant — the arming it may do costs nothing, and the flush that follows is a DEBOUNCE job
  // that gets claimed on its own lane with its own budget.
  DELIVERY_SWEEP: "shared",
  // Shared, for the same reasons: a cadence of minutes, a few Chatwoot reads per bound inbox, and the
  // recoveries it arms are claimed as kinds of their own.
  RECONCILE_SWEEP: "shared",
  // Shared, and neither reason applies: one HTTP round trip to Langfuse per tenant per period, at
  // a cadence of minutes by design. The ceiling's gate reads the row it writes, so a late poll
  // costs staleness, which the row reports, and never a customer's turn.
  SPEND_CEILING_POLL: "shared",
  // Shared, and neither reason applies: one round per account every few minutes at most, whose model
  // calls take the shared lane's provider concurrency like any other proactive spend.
  OCCURRENCE_ROUND: "shared",
  // The monitor's listing of the inboxes no agent receives (occurrences/sweep.ts): a few Chatwoot
  // reads per monitor per cadence, and no model call.
  OCCURRENCE_SWEEP: "shared",
  DASHBOARD_LOG_FACTS_BACKFILL: "shared",
  LEDGER_SUMS: "shared",
  // Shared, and neither reason applies. Cadence: the message it answers has been unanswered for at
  // least the sweep's staleness window, so a wait of one shared tick is not what the customer feels.
  // Budget: it does spend the model, but the cap that needs is the shared lane's own provider
  // concurrency (below), not a tick of its own — a lane would give it a budget INDEPENDENT of the
  // turns a live customer is queueing for, which is the opposite of what a recovery should get.
  DELIVERY_RECOVERY: "shared",
  // Shared, and neither reason applies — for the opposite mix of reasons to its neighbour above.
  // Cadence: what it recovers is a status, and the conversation has already been sitting in the
  // wrong one for the sweep's whole staleness window, so a shared tick changes nothing a person
  // notices. Budget: it spends no model at all, only two or three Chatwoot calls, and the shared
  // lane's provider concurrency is not the resource that bounds those.
  TAKEOVER_RECOVERY: "shared",
  // Shared, for the takeover recovery's reasons: the reply has already been missing for the sweep's
  // staleness window. It spends no model of the agent's turn: one Chatwoot read, the reply's media
  // read once (`JOB_SPENDS_PROVIDER`), and one enqueue. Retrying against
  // a Chatwoot that is down is `JOB_RETRY_BASE_MS`'s question, not the lane's.
  HUMAN_REPLY_RECOVERY: "shared",
  // Cadence AND a cap of its own. Cadence: an observer's verdict is read while the conversation is
  // happening, so a row that waits a whole shared interval lands on a conversation that has moved
  // on; the scheduler drains this lane on a fast tick of its own (./worker.ts, runObserveTick),
  // started with the scheduler itself, so there is no flag an install can leave off. Cap: on the
  // traffic share it waited behind every ingestion row armed before it and could not keep up with a
  // busy inbox. It still runs under the shared lane's provider concurrency, the same semaphore, so a
  // busy inbox's observers cannot starve the replies on it.
  OBSERVE: "observe",
  // Shared: one Chatwoot send per rejected attachment, rare, and the customer already waited out
  // the channel's own failure report, so a tick's wait adds nothing felt.
  MEDIA_TEXT_FALLBACK: "shared",
  // Shared: one per knowledge source, every ten minutes, one paginated fetch and a reconcile. What
  // it creates is embedded by RAG_INGEST jobs, which are the ones that spend.
  KNOWLEDGE_SOURCE_SYNC: "shared",
  // Shared, for the DELIVERY_SWEEP reasons: a cadence of minutes by design, since a delivery is not
  // stranded until nothing has moved it for five, and one indexed query per tenant.
  INBOUND_SWEEP: "shared",
  // Shared, for the DELIVERY_RECOVERY reasons: the event already waited out the sweep's staleness
  // window, and what it may spend is a model turn, capped by the shared lane's provider concurrency.
  INBOUND_REDISPATCH: "shared",
  // Shared: a delayed judgement of one conversation, a handful of Chatwoot reads and no model.
  NOTHING_TO_ANSWER: "shared",
  // Shared, and neither reason applies. Cadence: the proposal waits in SCREENING for a person who
  // reads the queue in minutes, not seconds. Budget: one model call per proposal, under the shared
  // lane's provider concurrency like any other recovery-shaped call.
  SUGGESTION_REVIEW: "shared",
  CLIENT_ANON_SWEEP: "shared",
  // One UPDATE over the tenant's overdue requests, at a cadence of hours by design.
  DOCUMENT_APPROVAL_EXPIRY: "shared",
  DOCUMENT_APPROVAL_OUTCOME: "shared",
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: "shared",
  // One turn per conversation at the opening, under the shared lane's provider concurrency: a morning
  // backlog waits its turn instead of taking the slots of the customers writing now.
  RESUME_AT_OPENING: "shared",
  // Shared for what the console measures, with a drain of its own (./worker.ts, runHeldTick): the shared
  // tick claims nothing until its batch ends, and one inbox that hangs would spend the ten minutes the
  // customers of every other inbox have.
  HELD_CONVERSATIONS: "shared",
  HANDOVER_REQUEST: "shared",
};

// Which pool each kind's handler draws its connections from (src/lib/pool-class.ts). "main" is the
// pool of customer turns; "background" is the pool of work nobody is waiting on this second, sized on
// its own (BACKGROUND_POOL_MAX) so a burst of it, or background transactions stuck behind a lock,
// cannot take the connections a customer reply needs. The scheduler's own claims and outcome writes
// stay on the main pool: one short statement per job, and a DEBOUNCE claim must never wait behind a
// background job. Exhaustive, so a new kind does not compile until it is placed.
export const JOB_POOL: Record<SchedulerJobKind, PoolClass> = {
  // Main: the flush IS the customer's turn.
  DEBOUNCE: "main",
  // Main: it answers a customer whose message was stranded and who has been waiting at least the
  // sweep's staleness window; behind a stuck background pool that customer would wait on unbounded.
  // It cannot flood the main pool: it is provider-spending, so it runs under the shared lane's
  // provider concurrency, a fraction of the model budget.
  DELIVERY_RECOVERY: "main",
  // Main, for the DELIVERY_RECOVERY reasons: a lost inbound event re-dispatched, which may run the
  // agent's turn for a customer who already waited, under the same provider bound.
  INBOUND_REDISPATCH: "main",
  // Main: the text a customer receives in place of an attachment the channel refused; they already
  // waited out the channel's failure report.
  MEDIA_TEXT_FALLBACK: "main",
  // Background: proactive messages at a scheduled time. Nobody is waiting on them this second, and a
  // sweep can arm many at once, which is the burst that must not take the turns' connections.
  FOLLOWUP: "background",
  SNOOZED_FOLLOWUP: "background",
  // Background, though a customer is waiting: a whole night opens at once, and that burst is what must
  // not take the live turns' connections.
  RESUME_AT_OPENING: "background",
  REDIRECT_FOLLOWUP: "background",
  APPOINTMENT_REMINDER: "background",
  // Background: it tells the customer what a person decided, minutes after the decision.
  DOCUMENT_APPROVAL_OUTCOME: "background",
  // Background: a turn drains the ingestion it needs before invoking (../../graph/ingest-drain.ts),
  // inline and on the turn's own pool (RunClaimedOptions.poolClass), so the scheduler's run is the
  // backstop.
  INGEST_MESSAGE: "background",
  INGEST_FALLBACK: "background",
  // Background: sweeps, retention, compaction, the observer, syncs and polls. None answers anyone.
  FOLLOWUP_SWEEP: "background",
  WEBHOOK_RETRY: "background",
  RAG_INGEST: "background",
  HEARTBEAT: "background",
  FLOWLOG_SWEEP: "background",
  MEMORY_COMPACT: "background",
  // A summary no turn waits on: the turn lists the conversation as pending until it lands.
  OTHER_INBOX_SUMMARY: "background",
  // The sweep itself; the stored deliveries it admits run on main (src/modules/chatwoot/delivery-queue.ts).
  DELIVERY_SWEEP: "background",
  RECONCILE_SWEEP: "background",
  SPEND_CEILING_POLL: "background",
  OCCURRENCE_ROUND: "background",
  OCCURRENCE_SWEEP: "background",
  DASHBOARD_LOG_FACTS_BACKFILL: "background",
  LEDGER_SUMS: "background",
  // Background: it repairs a conversation's status; no reply is sent.
  TAKEOVER_RECOVERY: "background",
  // Background: it reads a page of messages and arms an ingest job; no reply is sent.
  HUMAN_REPLY_RECOVERY: "background",
  OBSERVE: "background",
  KNOWLEDGE_SOURCE_SYNC: "background",
  INBOUND_SWEEP: "background",
  NOTHING_TO_ANSWER: "background",
  SUGGESTION_REVIEW: "background",
  DOCUMENT_APPROVAL_EXPIRY: "background",
  // Background: it deletes anonymous conversations nobody touched for days; no reply is sent.
  CLIENT_ANON_SWEEP: "background",
  HELD_CONVERSATIONS: "background",
  HANDOVER_REQUEST: "background",
};

// Whether ONE job of this kind spends capacity at an external provider the rest of the product also
// queues for. Separate from the lane: the lane says which tick drains it, this says how many may run
// at once inside that tick (sharedProviderConcurrency), so twenty due follow-ups cannot hold every
// model permit while a customer's reply waits. RAG_INGEST is here because `embedTexts` bypasses the
// model semaphore, so nothing else bounds its embedding batches. A kind marked false is bounded only
// by the batch size, so HEARTBEAT and the sweeps never queue behind a nudge.
export const JOB_SPENDS_PROVIDER: Record<SchedulerJobKind, boolean> = {
  FOLLOWUP: true,
  APPOINTMENT_REMINDER: true,
  REDIRECT_FOLLOWUP: true,
  RAG_INGEST: true,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  DEBOUNCE: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  // No model, no embedding: it appends to a checkpointer channel and writes one row.
  INGEST_MESSAGE: false,
  INGEST_FALLBACK: false,
  // It reads and writes rows and emits log lines. Answering the stranded message would make this
  // true, which is why the sweep arms a DELIVERY_RECOVERY per lost row and that kind carries the spend.
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  // It asks Langfuse, not a model provider: no tokens, no embeddings.
  SPEND_CEILING_POLL: false,
  // Its model calls (canonical names, grouping) queue for the same provider as a customer's turn.
  OCCURRENCE_ROUND: true,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  // It runs the delivery path, which runs a real agent turn: a model call, and whatever tools the
  // turn decides to use. The whole reason it is a kind of its own rather than work the sweep does
  // inline.
  DELIVERY_RECOVERY: true,
  // Not folded into DELIVERY_RECOVERY: it re-runs only the takeover (a fence, a claim, a toggle and
  // a reconcile) and never reaches a model, so it must not take a permit from the semaphore a
  // customer's turn queues on.
  TAKEOVER_RECOVERY: false,
  // It reads one page of messages, reads the reply's media with the inbox's reader (speech-to-text,
  // vision) and arms an ingest job: those reads queue for the same providers as a customer's turn.
  HUMAN_REPLY_RECOVERY: true,
  // One model call per tick, on the agent's own model.
  OBSERVE: true,
  // One Chatwoot send, no model.
  MEDIA_TEXT_FALLBACK: false,
  // A fetch and database writes; the embedding it causes is spent by the RAG_INGEST jobs it arms.
  KNOWLEDGE_SOURCE_SYNC: false,
  // It reads rows and arms jobs. Re-dispatching inline would make this true, and that is why it
  // arms an INBOUND_REDISPATCH instead, the same split as DELIVERY_SWEEP and DELIVERY_RECOVERY.
  INBOUND_SWEEP: false,
  // It runs `processInboundDelivery`, which for a payment or an operator event runs the agent's
  // nudge turn: a model call. Most re-dispatches are a conversion recorded in one query, but the
  // flag is about what ONE job may do.
  INBOUND_REDISPATCH: true,
  NOTHING_TO_ANSWER: false,
  SUGGESTION_REVIEW: true,
  CLIENT_ANON_SWEEP: false,
  DOCUMENT_APPROVAL_EXPIRY: false,
  DOCUMENT_APPROVAL_OUTCOME: true,
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: true,
  RESUME_AT_OPENING: true,
  // Its last phase may run a turn (the new agent answering what the change interrupted).
  HELD_CONVERSATIONS: true,
  HANDOVER_REQUEST: false,
};

// How many OBSERVE rows one SHARED tick claims, when it is the one draining the lane (a caller of
// `runSchedulerTick` with no fast drain beside it; `startScheduler` runs the drain and the shared
// tick then leaves the lane alone): enough to keep the provider bound busy for about one
// tick. An observation is two short model calls (a few seconds), so about four rounds of `concurrency`
// fit in the 15s default interval; a tick that overruns SKIPS the next one (the worker's non-overlap
// guard), so claiming more halves the rate. The rounds are the WHOLE tick's: provider-spending rows
// already claimed (`alreadyGated`) take slots from them. Never below one round, so a tick full of
// follow-ups still moves the labels.
export function observeClaimLimit(
  concurrency: number,
  alreadyGated = 0,
): number {
  const bound = Math.max(1, concurrency);
  return Math.max(bound, 4 * bound - alreadyGated);
}

// How many provider-spending jobs the shared lane may run at once, out of the model budget. NEVER
// the whole of it, and never zero: the same arithmetic the compaction lane uses (see
// compactionConcurrency), for the same reason — nobody is waiting on a proactive nudge, somebody is
// always waiting on the turn it would starve. A floor of 1 keeps the lane alive at a budget of 1,
// where the alternative is proactive work that never runs at all.
export function sharedProviderConcurrency(budget: number): number {
  return Math.max(1, Math.min(Math.floor(budget / 4), Math.max(1, budget - 1)));
}

// How many summaries the compaction lane may run at once, out of the model budget (../memory/worker.ts,
// defaultBatchSize).
export function compactionConcurrency(budget: number): number {
  return Math.min(Math.max(1, Math.floor(budget / 4)), Math.max(0, budget - 1));
}

// How many HELD_CONVERSATIONS jobs run at once, out of the model budget, and how many of them one tenant
// may hold: an agent on many inboxes arms one job for each, and all of them hang together when its
// provider does. One more than the shared lane's provider work, and four at least, with one never the
// same tenant's as the rest. A run holds one model call at a time, so on a small budget there are fewer:
// with the shared lane's and the compaction's, they leave a call for a live reply from five on. At four
// there are two all the same, since with one slot a tenant that hangs holds every other's. Below that one
// runs at a time, as in the shared lane: with none, its customers would never be answered or handed over.
export function heldSlots(budget: number): {
  slots: number;
  perTenant: number;
} {
  const shared = sharedProviderConcurrency(budget);
  const slots = Math.max(
    budget >= 4 ? 2 : 1,
    Math.min(
      Math.max(4, shared + 1),
      budget - 1 - shared - compactionConcurrency(budget),
    ),
  );
  return { slots, perTenant: Math.max(1, slots - 1) };
}

// Whether a finished job's row is DELETED rather than marked DONE. Almost nothing wants this: a DONE
// row records that the work happened, and most kinds key their dedupeKey to a recurring unit (a
// conversation's follow-up, a thread's compaction), so re-arming reuses it. INGEST_MESSAGE's key
// names ONE MESSAGE (or a burst's second message would overwrite the first), so its rows follow
// traffic and nothing reuses them: left DONE they would wait for JOB_DONE_RETENTION_MS below.
export const JOB_DELETE_ON_DONE: Record<SchedulerJobKind, boolean> = {
  FOLLOWUP: false,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  RAG_INGEST: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  APPOINTMENT_REMINDER: false,
  REDIRECT_FOLLOWUP: false,
  DEBOUNCE: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  INGEST_MESSAGE: true,
  // Its key names one message too. A redelivery after it ran arms it again, which only arms an append
  // the ingest dedupe refuses.
  INGEST_FALLBACK: true,
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  SPEND_CEILING_POLL: false,
  OCCURRENCE_ROUND: false,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  // Same reason as INGEST_MESSAGE, and the same shape: the key names ONE ledger row — it has to, or
  // a second stranded delivery would overwrite the first — so nothing ever reuses the row and the
  // count is bounded by how many deliveries have ever been stranded. What the record of the work is
  // here is the ledger row itself, which is terminal either way.
  DELIVERY_RECOVERY: true,
  // Same key, same shape, same answer: it names ONE ledger row, nothing reuses it, and the row that
  // records the work is the ledger row.
  TAKEOVER_RECOVERY: true,
  // Same key, same shape, same answer: it names ONE ledger row, nothing reuses it, and the record of
  // the work is the ledger row plus the ingest job it arms.
  HUMAN_REPLY_RECOVERY: true,
  // The key names ONE CONVERSATION (`observe:<thread>`), like DEBOUNCE's, and the row is re-armed by
  // every burst on it; a DONE row is the record of the last verdict.
  OBSERVE: false,
  // KEPT on DONE although its key names one message: the row IS the memory that the text already
  // went out, and a redelivered failure webhook arms it `once`. Deleted, the next redelivery would
  // find no row and send the text again. Bounded by the channel's failure rate on media (~0.1%).
  MEDIA_TEXT_FALLBACK: false,
  // One row per source, re-armed by its own reschedule: bounded by sources, reused forever.
  KNOWLEDGE_SOURCE_SYNC: false,
  // One perpetual row per tenant.
  INBOUND_SWEEP: false,
  // Kept, because it is armed `once` and its row is what remembers the attempt was made: deleted, the
  // next sweep pass would arm the same attempt again. Rows exist only for stranded deliveries, which
  // are rare, and at most one per processing attempt of each.
  INBOUND_REDISPATCH: false,
  // One row per thread, but a thread gets one only when a blank message arrived, and a finished
  // judgement is never read again. The retirement deletes a waiting row itself
  // (`retireNothingToAnswer`); only a row retired mid-run stays, as a DONE tombstone the next arm
  // reuses.
  NOTHING_TO_ANSWER: true,
  // KEPT on DONE, because the kind registers a dead-letter hook (it releases a SCREENING item) and the
  // revoke's generic death line is reserved for kinds without one. One row per proposal the agent
  // made, which is far below traffic.
  SUGGESTION_REVIEW: false,
  CLIENT_ANON_SWEEP: false,
  // One row per request, and a finished expiry is never read again: the request row is the record.
  DOCUMENT_APPROVAL_EXPIRY: true,
  DOCUMENT_APPROVAL_OUTCOME: true,
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: false,
  // One row per conversation, reused by the next night.
  RESUME_AT_OPENING: false,
  HELD_CONVERSATIONS: false,
  HANDOVER_REQUEST: false,
};

// How long a DONE row is kept before the retention pass deletes it (src/modules/flowlog/retention.ts),
// or null to keep it for good. A DONE row with no failure budget left on it (`attempts = 0`) reads
// the same as no row to every arm but `once`. What else reads a DONE row by key is work settling on
// it (a claim being finished, the observer's refusal and resolve marks), which is minutes; the week
// adds room for support questions. Kept for good: the `once` kinds, whose DONE row is the dedupe, and
// a kind whose DONE row is a sweep's watermark. DEAD rows are never deleted (docs/scheduler.md).
const DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const JOB_DONE_RETENTION_MS: Record<SchedulerJobKind, number | null> = {
  FOLLOWUP: DONE_RETENTION_MS,
  FOLLOWUP_SWEEP: DONE_RETENTION_MS,
  WEBHOOK_RETRY: DONE_RETENTION_MS,
  RAG_INGEST: DONE_RETENTION_MS,
  HEARTBEAT: DONE_RETENTION_MS,
  FLOWLOG_SWEEP: DONE_RETENTION_MS,
  APPOINTMENT_REMINDER: DONE_RETENTION_MS,
  REDIRECT_FOLLOWUP: DONE_RETENTION_MS,
  DEBOUNCE: DONE_RETENTION_MS,
  MEMORY_COMPACT: DONE_RETENTION_MS,
  OTHER_INBOX_SUMMARY: DONE_RETENTION_MS,
  INGEST_MESSAGE: DONE_RETENTION_MS,
  INGEST_FALLBACK: DONE_RETENTION_MS,
  DELIVERY_SWEEP: DONE_RETENTION_MS,
  RECONCILE_SWEEP: DONE_RETENTION_MS,
  SPEND_CEILING_POLL: DONE_RETENTION_MS,
  OCCURRENCE_ROUND: DONE_RETENTION_MS,
  OCCURRENCE_SWEEP: DONE_RETENTION_MS,
  DASHBOARD_LOG_FACTS_BACKFILL: DONE_RETENTION_MS,
  LEDGER_SUMS: DONE_RETENTION_MS,
  DELIVERY_RECOVERY: DONE_RETENTION_MS,
  TAKEOVER_RECOVERY: DONE_RETENTION_MS,
  HUMAN_REPLY_RECOVERY: DONE_RETENTION_MS,
  OBSERVE: DONE_RETENTION_MS,
  // Armed `once`: the DONE row is the memory that the text already went out (see JOB_DELETE_ON_DONE).
  MEDIA_TEXT_FALLBACK: null,
  KNOWLEDGE_SOURCE_SYNC: DONE_RETENTION_MS,
  INBOUND_SWEEP: DONE_RETENTION_MS,
  // Armed `once`: the DONE row is what keeps the next sweep pass from arming the same attempt.
  INBOUND_REDISPATCH: null,
  NOTHING_TO_ANSWER: DONE_RETENTION_MS,
  // Armed `once`, beside the item it reviews: deleted, a re-arm would review a decided item again.
  SUGGESTION_REVIEW: null,
  CLIENT_ANON_SWEEP: DONE_RETENTION_MS,
  DOCUMENT_APPROVAL_EXPIRY: DONE_RETENTION_MS,
  DOCUMENT_APPROVAL_OUTCOME: DONE_RETENTION_MS,
  // The snoozed sweep's watermark: the last run's start, which keeps an unchanged conversation out of
  // the next pass (`snoozedSweepSelectionSql`). One row per conversation.
  SNOOZED_FOLLOWUP: null,
  RESUME_AT_OPENING: DONE_RETENTION_MS,
  HELD_CONVERSATIONS: DONE_RETENTION_MS,
  HANDOVER_REQUEST: DONE_RETENTION_MS,
};

// Whether the NUMBER of rows of this kind follows inbound traffic rather than a population the
// install controls. Such rows are armed for `now`, so they are the oldest, and a claim ordered by
// run_at would fill every fixed-size batch with them and never reach an appointment reminder. The
// shared tick claims them separately, with a share of the batch, so the fixed-rate kinds keep the
// rest. Ingestion needs no lane of its own: every reader of a memory thread drains it first
// (../../graph/ingest-drain.ts), so the tick is only a backstop and a lane would only add a worker
// flag an install can leave off.
export const JOB_TRAFFIC_PROPORTIONAL: Record<SchedulerJobKind, boolean> = {
  FOLLOWUP: false,
  FOLLOWUP_SWEEP: false,
  WEBHOOK_RETRY: false,
  DEBOUNCE: false,
  RAG_INGEST: false,
  HEARTBEAT: false,
  FLOWLOG_SWEEP: false,
  APPOINTMENT_REMINDER: false,
  REDIRECT_FOLLOWUP: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  INGEST_MESSAGE: true,
  INGEST_FALLBACK: true,
  // One row per tenant, re-armed forever. Bounded by the install's tenant count, not by traffic.
  DELIVERY_SWEEP: false,
  RECONCILE_SWEEP: false,
  // One row per tenant with the ceiling on, re-armed forever. Bounded by the install's tenant
  // count, not by traffic.
  SPEND_CEILING_POLL: false,
  OCCURRENCE_ROUND: false,
  OCCURRENCE_SWEEP: false,
  DASHBOARD_LOG_FACTS_BACKFILL: false,
  LEDGER_SUMS: false,
  // One row per DELIVERY the sweep declared lost, and one pass can declare a whole batch (a deploy
  // strands every delivery in flight), armed for `now`: the shape that starves a reminder. The cost:
  // the claim is FIFO on `run_at`, so a recovery waits behind ingestion rows armed before it, but
  // only behind older work, and past `MAX_RECOVERY_AGE_MS` it is discarded, since a reply that late
  // is stale whatever delayed it.
  DELIVERY_RECOVERY: true,
  // Armed by the same pass, from the same deploy, off the same traffic: one row per delivery that
  // was carrying a colleague's reply when the process died. Fewer than of the kind above — most
  // stranded deliveries carry a customer message, not a reply — but what decides this answer is that
  // the number follows inbound traffic rather than a population the install controls.
  //
  // The cost paragraph above does NOT carry over, and the difference is worth naming: this kind has
  // no age ceiling to discard it, because what it recovers does not go stale (recover-takeover.ts).
  // A conversation the agent is wrongly holding stays wrong however long the queue was.
  TAKEOVER_RECOVERY: true,
  // Armed by the same pass on the same rows as the takeover recovery, so the count follows the same
  // traffic — one per stranded delivery that was carrying a colleague's reply. The two are armed
  // together and neither waits on the other: they answer different questions about the same row.
  HUMAN_REPLY_RECOVERY: true,
  // FALSE because it has a lane of its own, which is DEBOUNCE's answer: its rows do follow traffic
  // (one per observed conversation, re-armed by every burst), but no claim that holds a fixed-rate
  // kind ever holds it, so there is nothing for it to starve.
  OBSERVE: false,
  // One per REJECTED attachment, which is a small fraction of traffic on a normal day and ALL of the
  // audio traffic during a media-upload outage, when every voice reply fails the same way. Armed for
  // `now`, so they are the oldest rows of the batch too: the recoveries' shape, and their answer.
  MEDIA_TEXT_FALLBACK: true,
  // One per knowledge source, whatever the traffic.
  KNOWLEDGE_SOURCE_SYNC: false,
  INBOUND_SWEEP: false,
  // One per stranded delivery, and deliveries follow what the senders post.
  INBOUND_REDISPATCH: true,
  // One per conversation that received a blank message.
  NOTHING_TO_ANSWER: true,
  // One per proposal, and proposals follow the conversations the agent and the observer read.
  SUGGESTION_REVIEW: true,
  CLIENT_ANON_SWEEP: false,
  // One per request, and requests follow the conversations the agent answers.
  DOCUMENT_APPROVAL_EXPIRY: true,
  // One per decided or expired request, and an expiry arms a whole overdue backlog at once.
  DOCUMENT_APPROVAL_OUTCOME: true,
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: false,
  // One per conversation that wrote out of hours, all due within minutes of one opening.
  RESUME_AT_OPENING: true,
  // One per inbox, armed by an operator's change.
  HELD_CONVERSATIONS: false,
  HANDOVER_REQUEST: false,
};

// The order the traffic drain claims in, lowest first and oldest by created_at within a rank. It only
// shows under a backlog, which is when it matters: a customer's lost message or a conversation held
// by the wrong side outranks memory ingestion (every turn drains its own thread first), and both
// outrank a delayed judgement of a blank message. Read only for JOB_TRAFFIC_PROPORTIONAL kinds;
// exhaustive so a new kind does not compile until it is placed.
export const JOB_TRAFFIC_RANK: Record<SchedulerJobKind, number> = {
  DELIVERY_RECOVERY: 0,
  TAKEOVER_RECOVERY: 0,
  HUMAN_REPLY_RECOVERY: 0,
  MEDIA_TEXT_FALLBACK: 0,
  INBOUND_REDISPATCH: 0,
  INGEST_MESSAGE: 1,
  INGEST_FALLBACK: 1,
  SUGGESTION_REVIEW: 1,
  NOTHING_TO_ANSWER: 2,
  // The expiry only moves a status the approval already enforces by `expiresAt`.
  DOCUMENT_APPROVAL_EXPIRY: 1,
  // A decided document is a customer waiting for it, and a person watching for the note: with the
  // recoveries.
  DOCUMENT_APPROVAL_OUTCOME: 0,
  FOLLOWUP: 1,
  FOLLOWUP_SWEEP: 1,
  SNOOZED_FOLLOWUP: 1,
  RESUME_AT_OPENING: 1,
  WEBHOOK_RETRY: 1,
  DEBOUNCE: 1,
  RAG_INGEST: 1,
  HEARTBEAT: 1,
  FLOWLOG_SWEEP: 1,
  APPOINTMENT_REMINDER: 1,
  REDIRECT_FOLLOWUP: 1,
  MEMORY_COMPACT: 1,
  OTHER_INBOX_SUMMARY: 1,
  DELIVERY_SWEEP: 1,
  RECONCILE_SWEEP: 1,
  SPEND_CEILING_POLL: 1,
  OCCURRENCE_ROUND: 1,
  OCCURRENCE_SWEEP: 1,
  DASHBOARD_LOG_FACTS_BACKFILL: 1,
  LEDGER_SUMS: 1,
  OBSERVE: 1,
  KNOWLEDGE_SOURCE_SYNC: 1,
  INBOUND_SWEEP: 1,
  CLIENT_ANON_SWEEP: 1,
  HELD_CONVERSATIONS: 1,
  HANDOVER_REQUEST: 1,
};

// What one kind's death means to the operator, read by the generic dead-letter announcement in
// ./worker.ts. Exhaustive with no default, so a new kind does not compile until someone decides it.
// The rule: `error` where the system accepted work and lost it, `warn` where the operator has their
// own way back to it. Nothing is `info`: `AlertChannel.minLevel` does not accept it, and a line
// nobody can subscribe to is not an announcement.
export const JOB_DEATH_LEVEL: Record<SchedulerJobKind, FlowLevel> = {
  // A lead that will never be followed up, and nothing on the conversation says so.
  FOLLOWUP: "error",
  // The sweep that ARMS the follow-ups. Its death stops every future one, for every contact.
  FOLLOWUP_SWEEP: "error",
  // The retry drain for outbound deliveries; without it a subscriber's events stop arriving.
  WEBHOOK_RETRY: "error",
  // Registers its own hook (../debounce/handler.ts), which announces a lost burst as a private note
  // on the customer's conversation. This is the level of the GENERIC line that stands in when nothing
  // registered one (`registerDebounceHandler` runs only under DEBOUNCE_WORKER_ENABLED, while the
  // reaper can still reap a stale DEBOUNCE claim). An unanswered burst is a customer waiting on nobody.
  DEBOUNCE: "error",
  // An indexing failure is stamped FAILED by ../rag/documents.ts, which announces it at `warn` with
  // a re-index in reach. What reaches here is a throw before that catch (the scoped load,
  // `resolveEmbeddingStatus`): the job dies while the document is still PENDING, and
  // `retryDocument` refuses anything not FAILED or UNINDEXED, so the operator has no way back.
  RAG_INGEST: "error",
  // Self-rescheduling: one death ends the loop, and outbound heartbeats stop for good.
  HEARTBEAT: "error",
  // Self-rescheduling, and the hardest of them to notice from outside: retention silently stops.
  FLOWLOG_SWEEP: "error",
  // A customer who is not reminded of an appointment, and nobody learns.
  APPOINTMENT_REMINDER: "error",
  REDIRECT_FOLLOWUP: "error",
  // Registers its own hook (../memory/compact.ts); same standing-in reason as DEBOUNCE, since that
  // registration runs under the scheduler OR the compaction worker. `error` because the hook itself
  // decided `error` with the reason written above it: a corrected configuration heals the NEXT
  // attendance, and the one this job was carrying is gone. The stand-in must not undercut the line
  // it stands in for.
  MEMORY_COMPACT: "error",
  // A summary the next turn arms again; until then the conversation is listed without content.
  OTHER_INBOX_SUMMARY: "warn",
  // A message the turn will never see. The customer wrote and is waiting.
  INGEST_MESSAGE: "error",
  INGEST_FALLBACK: "error",
  // Self-rescheduling: its death is stranded deliveries going unreported from then on.
  DELIVERY_SWEEP: "error",
  RECONCILE_SWEEP: "error",
  // Self-rescheduling, and the handler never throws (a failing Langfuse is written on the row),
  // so a death here is the loop itself gone: the ceiling keeps deciding on a figure frozen at the
  // last poll, under-refusing by everything spent since, and nothing on the console moves.
  SPEND_CEILING_POLL: "error",
  OCCURRENCE_ROUND: "warn",
  OCCURRENCE_SWEEP: "warn",
  // `warn`: the figures stay right, read from the flow log as before the facts; only slower.
  DASHBOARD_LOG_FACTS_BACKFILL: "warn",
  LEDGER_SUMS: "warn",
  // `warn`: what died is the automatic second attempt. The customer's message going unanswered is the
  // delivery's own `error` line, which the recovery writes when it ends with the row still DEAD and its
  // dead-letter hook writes when it dies (../chatwoot/recover-delivery.ts, `announceDeadRecovery`).
  DELIVERY_RECOVERY: "warn",
  // `warn`: nothing was lost to page about (the sweep closed the row PROCESSED with no loss line).
  // What dies is a conversation left `pending` on the bot after a person answered on it, which that
  // person's next reply takes over on its own; an `error` would announce something that self-heals.
  TAKEOVER_RECOVERY: "warn",
  // `warn`, by the rule its neighbour reads the other way round: what dies with the job is the
  // SECOND attempt at an append the receiver already reported losing, at `error`, on the
  // conversation — so the operator has been told, and telling them again at the same level is the
  // same reply waking somebody twice.
  HUMAN_REPLY_RECOVERY: "warn",
  // `warn`, by the rule above: what dies is a label that was not refreshed, on a conversation a person
  // is already reading and can label by hand, and the next burst on it arms the same row again. No
  // customer message was lost and nothing they wait on stopped.
  OBSERVE: "warn",
  // `error`: the customer's reply was lost at the channel and the text that would replace it was
  // lost here too, with no way back for the operator but reading the conversation.
  MEDIA_TEXT_FALLBACK: "error",
  // `warn`: the base keeps the last content it synced, the agent keeps answering from it, and the
  // source records the failure where the operator reads it. A failed run does not reach here at all
  // (the handler records it and reschedules); only a throw that escapes the handler does.
  KNOWLEDGE_SOURCE_SYNC: "warn",
  // Self-rescheduling: its death is stranded inbound events going unretried from then on, silently.
  INBOUND_SWEEP: "error",
  // `error`, and not the recovery family's `warn`, because nothing announced this loss before the
  // job died: the sender got a 2xx, the row is still PENDING or PROCESSING, and no line said so. A
  // payment the agent never acknowledged, or an operator's event never relayed, with no way back but
  // this line. (A delivery that runs out of ITS OWN attempts is announced by the processor, at
  // `error`, and does not reach here: that path returns normally.)
  INBOUND_REDISPATCH: "error",
  // The conversation stays pending with nobody on it, exactly as before this job existed, and
  // nobody else will notice: this is the alert.
  NOTHING_TO_ANSWER: "warn",
  // `warn`: the dead-letter hook releases the item to the pending list unreviewed, so nothing is
  // lost; what died is the dedup a person now does by eye.
  SUGGESTION_REVIEW: "warn",
  CLIENT_ANON_SWEEP: "error",
  // `warn`: approval refuses an overdue request by its expiresAt whatever its status says, so what
  // died is the status label, not the rule.
  DOCUMENT_APPROVAL_EXPIRY: "warn",
  DOCUMENT_APPROVAL_OUTCOME: "error",
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: "error",
  RESUME_AT_OPENING: "error",
  // Customers waiting on an agent that will not answer, and nothing else tells the team.
  HELD_CONVERSATIONS: "error",
  HANDOVER_REQUEST: "error",
};

// What a kind's death costs, in the words the operator reads on the dead-letter line and in its
// alert, ahead of the raw error: a bare "statement timeout" reads as noise while a tenant's follow-ups
// have stopped. Exhaustive, so a new kind does not compile until someone writes what losing it means.
export const JOB_DEATH_CONSEQUENCE: Record<SchedulerJobKind, string> = {
  FOLLOWUP: "this conversation's inactivity follow-up will not be sent",
  FOLLOWUP_SWEEP:
    "no new follow-up will be armed for this tenant until the sweep runs again",
  WEBHOOK_RETRY: "a subscriber's outbound webhook events stop being retried",
  DEBOUNCE: "a customer's message burst will not be answered",
  RAG_INGEST: "a knowledge document stays unindexed with no way to retry it",
  HEARTBEAT: "outbound webhook heartbeats stop",
  FLOWLOG_SWEEP: "flow log retention stops and the table grows without bound",
  APPOINTMENT_REMINDER: "the customer will not be reminded of the appointment",
  REDIRECT_FOLLOWUP: "the channel redirect follow-up will not be sent",
  MEMORY_COMPACT: "this attendance's memory summary is lost",
  OTHER_INBOX_SUMMARY:
    "the other-inbox summary stays empty until the next turn arms it again",
  INGEST_MESSAGE: "a customer message will never reach the agent",
  INGEST_FALLBACK: "a customer message will never reach the agent",
  DELIVERY_SWEEP: "stranded Chatwoot deliveries stop being recovered",
  RECONCILE_SWEEP: "conversation state stops being reconciled with Chatwoot",
  DELIVERY_RECOVERY: "the automatic second attempt at a delivery is gone",
  TAKEOVER_RECOVERY:
    "a conversation a person answered may stay pending on the bot",
  HUMAN_REPLY_RECOVERY: "the second attempt at appending a human reply is gone",
  SPEND_CEILING_POLL:
    "the spend ceiling keeps deciding on the last figure it polled",
  OCCURRENCE_ROUND: "an occurrence monitor round did not run",
  OCCURRENCE_SWEEP: "occurrence monitors stop being swept",
  DASHBOARD_LOG_FACTS_BACKFILL:
    "the dashboard keeps reading this tenant's handoff, silence and follow-up figures from the flow log, slower, until a restart arms the backfill again",
  LEDGER_SUMS:
    "the dashboard keeps reading this tenant's ledger from its rows for the stretch since the last sums, slower, until a restart arms the job again",
  OBSERVE: "a conversation's labels were not refreshed",
  MEDIA_TEXT_FALLBACK:
    "the text standing in for a lost customer reply was lost too",
  KNOWLEDGE_SOURCE_SYNC: "the knowledge source keeps its last synced content",
  INBOUND_SWEEP: "stranded inbound events stop being retried",
  INBOUND_REDISPATCH: "an accepted inbound event will never be processed",
  NOTHING_TO_ANSWER: "a pending conversation stays with nobody on it",
  SUGGESTION_REVIEW: "the suggestion goes to the pending list unreviewed",
  CLIENT_ANON_SWEEP: "expired anonymous client sessions stop being cleared",
  DOCUMENT_APPROVAL_EXPIRY: "an overdue approval request keeps its old status",
  DOCUMENT_APPROVAL_OUTCOME:
    "the customer will not be told the approval decision",
  SNOOZED_FOLLOWUP: "this snoozed conversation's follow-up will not be sent",
  RESUME_AT_OPENING:
    "a message this customer sent was neither answered nor opened for the team",
  HELD_CONVERSATIONS:
    "conversations stay pending on an agent that no longer answers them",
  HANDOVER_REQUEST:
    "a conversation handed to an agent may have its customer's last message unanswered",
};

// Kinds that must never stay DEAD: one row per tenant that reschedules itself forever, whose death
// stops a whole class of work for the tenant and that only a restart could revive, and then with the
// budget already spent. Past the budget such a row backs off and keeps announcing each
// failure instead (./service.ts `failJob`, ./worker.ts). True for every kind armed as one fixed
// dedupe key per tenant (or per monitor) with `rearm: "same-work"` that reschedules itself on every
// pass; false for a unit of work, which must still die or it retries without end, and for a sweep that
// spends a provider per run (OCCURRENCE_ROUND), whose retry every few minutes would bill forever.
export const JOB_NEVER_DEAD: Record<SchedulerJobKind, boolean> = {
  FOLLOWUP: false,
  FOLLOWUP_SWEEP: true,
  WEBHOOK_RETRY: false,
  DEBOUNCE: false,
  RAG_INGEST: false,
  HEARTBEAT: true,
  FLOWLOG_SWEEP: true,
  APPOINTMENT_REMINDER: false,
  REDIRECT_FOLLOWUP: false,
  MEMORY_COMPACT: false,
  OTHER_INBOX_SUMMARY: false,
  INGEST_MESSAGE: false,
  INGEST_FALLBACK: false,
  DELIVERY_SWEEP: true,
  RECONCILE_SWEEP: true,
  DELIVERY_RECOVERY: false,
  TAKEOVER_RECOVERY: false,
  HUMAN_REPLY_RECOVERY: false,
  SPEND_CEILING_POLL: true,
  OCCURRENCE_ROUND: false,
  OCCURRENCE_SWEEP: true,
  DASHBOARD_LOG_FACTS_BACKFILL: true,
  LEDGER_SUMS: true,
  OBSERVE: false,
  MEDIA_TEXT_FALLBACK: false,
  KNOWLEDGE_SOURCE_SYNC: false,
  INBOUND_SWEEP: true,
  INBOUND_REDISPATCH: false,
  NOTHING_TO_ANSWER: false,
  SUGGESTION_REVIEW: false,
  CLIENT_ANON_SWEEP: true,
  DOCUMENT_APPROVAL_EXPIRY: false,
  DOCUMENT_APPROVAL_OUTCOME: false,
  SNOOZED_FOLLOWUP: false,
  RESUME_AT_OPENING: false,
  // A unit of work, and the exception: it is the only thing that opens these conversations, so dying
  // would leave their customers waiting with nobody told. Each attempt past the budget is a few Chatwoot
  // calls: by then the ten minutes are over and no turn runs (./held-job.ts `answerDeadline`).
  HELD_CONVERSATIONS: true,
  // The same: a conversation taken back from the team for an agent, and nothing else says the agent owes
  // its customer an answer. It runs no turn.
  HANDOVER_REQUEST: true,
};

// The longest a never-dead kind waits between attempts once past its budget: long enough not to
// hammer whatever is failing, short enough that the work resumes within minutes of the cause going.
export const NEVER_DEAD_MAX_BACKOFF_MS = 5 * 60_000;

// The base of `backoffMs` in ./service.ts for one kind's retries. With `MAX_ATTEMPTS` 5 a failing
// job gets four backoffs, each between half and all of `base * 2^attempt`: 37 seconds in all at the
// 2s base, enough for a blip. The recovery family uses one minute (about 18 minutes in all): each is
// armed ONCE by the sweep pass that found the stranded delivery and nothing re-arms it
// (./chatwoot/delivery-sweep.ts), so this ladder is what must outlast a Chatwoot restart (more tries
// at the same spacing would spend a longer outage just as fast). Longer would
// only delay the dead-letter line: the work is already late, and `MAX_RECOVERY_AGE_MS` discards a
// delivery recovery at six hours. Exhaustive, so a new kind does not compile until it is placed.
export const JOB_RETRY_BASE_MS: Record<SchedulerJobKind, number> = {
  FOLLOWUP: 2_000,
  FOLLOWUP_SWEEP: 2_000,
  WEBHOOK_RETRY: 2_000,
  RAG_INGEST: 2_000,
  DEBOUNCE: 2_000,
  HEARTBEAT: 2_000,
  FLOWLOG_SWEEP: 2_000,
  APPOINTMENT_REMINDER: 2_000,
  REDIRECT_FOLLOWUP: 2_000,
  MEMORY_COMPACT: 2_000,
  OTHER_INBOX_SUMMARY: 2_000,
  INGEST_MESSAGE: 2_000,
  INGEST_FALLBACK: 2_000,
  DELIVERY_SWEEP: 2_000,
  RECONCILE_SWEEP: 2_000,
  SPEND_CEILING_POLL: 2_000,
  OCCURRENCE_ROUND: 2_000,
  OCCURRENCE_SWEEP: 2_000,
  DASHBOARD_LOG_FACTS_BACKFILL: 2_000,
  LEDGER_SUMS: 2_000,
  DELIVERY_RECOVERY: 60_000,
  TAKEOVER_RECOVERY: 60_000,
  HUMAN_REPLY_RECOVERY: 60_000,
  OBSERVE: 2_000,
  MEDIA_TEXT_FALLBACK: 2_000,
  KNOWLEDGE_SOURCE_SYNC: 2_000,
  INBOUND_SWEEP: 2_000,
  // The recovery family's base, for its reason: armed once per attempt and nothing re-arms the same
  // attempt, so this ladder is what outlasts a database restart that made the dispatch throw.
  INBOUND_REDISPATCH: 60_000,
  // The judgement is already half an hour late by design; a minute between retries changes nothing.
  NOTHING_TO_ANSWER: 60_000,
  SUGGESTION_REVIEW: 2_000,
  CLIENT_ANON_SWEEP: 2_000,
  DOCUMENT_APPROVAL_EXPIRY: 2_000,
  DOCUMENT_APPROVAL_OUTCOME: 2_000,
  // The snoozed ladder is the same kind of work as FOLLOWUP: one nudge per row.
  SNOOZED_FOLLOWUP: 2_000,
  // The recovery family's base, for its reason: armed once and nothing re-arms it, so this ladder is
  // what outlasts a Chatwoot that is down when the day opens.
  RESUME_AT_OPENING: 60_000,
  // Chatwoot did not answer: a minute between tries outlasts a restart of it.
  HELD_CONVERSATIONS: 60_000,
  HANDOVER_REQUEST: 60_000,
};

export function kindsInLane(
  lane: SchedulerLane,
  // Narrow to one side of JOB_TRAFFIC_PROPORTIONAL. Omitted ⇒ the whole lane.
  trafficProportional?: boolean,
): SchedulerJobKind[] {
  return (Object.keys(JOB_LANE) as SchedulerJobKind[]).filter(
    (kind) =>
      JOB_LANE[kind] === lane &&
      (trafficProportional === undefined ||
        JOB_TRAFFIC_PROPORTIONAL[kind] === trafficProportional),
  );
}
