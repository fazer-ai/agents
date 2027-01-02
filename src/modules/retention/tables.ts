import { Prisma } from "@/../generated/prisma/client";
import {
  ledgerRetentionCutoffs,
  ledgerRetentionStep,
} from "@/modules/chatwoot/ledger-retention";
import {
  deleteExpired,
  deleteExpiredRechecked,
  type SweepPassOf,
} from "@/modules/retention/sweep-pass";
import { expiredDoneJobs } from "@/modules/scheduler/done-retention";
import type { SchedulerJobKind } from "@/modules/scheduler/service";
import { outboundDeliveryPass } from "@/modules/webhooks/outbound/retention";

// What happens to the rows of every table of the `public` schema as time passes. A table that is not
// here fails tests/modules/table-retention.test.ts, so whoever adds one says it. The checkpointer's
// tables are `CHECKPOINT_TABLES` (src/graph/checkpoint-sweep.ts). docs/logs.md, "Retention".
export type TableRetention =
  // The retention sweep deletes from it, with this pass.
  | { swept: SweepPassOf }
  // Another part of the code does: the file that deletes, or the job that runs it.
  | { cleanedBy: { file: string } | { job: SchedulerJobKind } }
  // It grows and nothing deletes by age: what the rows are for, or that no period was decided.
  | { kept: string }
  // It does not grow with contacts or conversations: what a row stands for.
  | { bounded: string };

const DAY_MS = 86_400_000;
const TURN_DELIVERY_RETENTION_MS = 2 * DAY_MS;
// The proactive breaker's automatic limit reads the largest 24h of the last 30 days from these rows.
const PROACTIVE_DELIVERY_RETENTION_MS = 31 * DAY_MS;

export const TABLE_RETENTION: Readonly<Record<string, TableRetention>> = {
  // The sweep runs its passes in the order they are written here.
  execution_logs: {
    swept: ({ logCutoff }) =>
      deleteExpired("execution_logs", Prisma.sql`created_at < ${logCutoff}`),
  },
  // Only a row the worker will never touch again.
  alert_deliveries: {
    swept: ({ logCutoff }) =>
      deleteExpired(
        "alert_deliveries",
        Prisma.sql`status IN ('DELIVERED', 'DEAD') AND created_at < ${logCutoff}`,
      ),
  },
  // The turn limit counts the last hour and the proactive limit the last day, so a reply's row goes
  // once two days have passed, whatever the log retention is. A proactive row stays a month, since the
  // breaker's automatic limit is the largest day of the last thirty.
  agent_turn_deliveries: {
    swept: ({ now }) => {
      const turn = new Date(now.getTime() - TURN_DELIVERY_RETENTION_MS);
      const proactive = new Date(
        now.getTime() - PROACTIVE_DELIVERY_RETENTION_MS,
      );
      return deleteExpired(
        "agent_turn_deliveries",
        Prisma.sql`((NOT proactive AND delivered_at < ${turn}) OR delivered_at < ${proactive})`,
      );
    },
  },
  chatwoot_webhook_deliveries: {
    swept: ({ tenantId }) => {
      const cutoffs = ledgerRetentionCutoffs();
      return {
        step: (db, rows) => ledgerRetentionStep(db, tenantId, rows, cutoffs),
      };
    },
  },
  // An agent's full turn detail leaves at the expiry each row was written with (the agent's own days,
  // never past the log's). Pointers first, then texts: a text's expiry is the latest of its pointers',
  // so by the time it is due no pointer to it is left. Each is a range over its own
  // `(tenant_id, expires_at)` index, never a join.
  full_detail_refs: {
    swept: ({ now }) =>
      deleteExpiredRechecked(
        "full_detail_refs",
        Prisma.sql`expires_at < ${now}`,
      ),
  },
  full_detail_contents: {
    swept: ({ now }) =>
      deleteExpiredRechecked(
        "full_detail_contents",
        Prisma.sql`expires_at < ${now}`,
      ),
  },
  scheduler_jobs: {
    swept: ({ now }) =>
      deleteExpiredRechecked("scheduler_jobs", expiredDoneJobs(now)),
  },
  outbound_webhook_deliveries: { swept: outboundDeliveryPass },

  calendar_create_attempts: {
    cleanedBy: { file: "src/modules/appointments/create-attempts.ts" },
  },
  client_thread_messages: { cleanedBy: { job: "CLIENT_ANON_SWEEP" } },
  conversation_sum_marks: {
    cleanedBy: { file: "src/modules/analytics/conversation-sums.ts" },
  },
  dashboard_log_facts: {
    cleanedBy: {
      file: "prisma/migrations/20261107220000_dashboard_log_facts/migration.sql",
    },
  },
  db_stat_snapshot_runs: {
    cleanedBy: { file: "src/modules/instance-health/database/snapshot.ts" },
  },
  db_statement_deltas: {
    cleanedBy: { file: "src/modules/instance-health/database/snapshot.ts" },
  },
  db_statement_texts: {
    cleanedBy: { file: "src/modules/instance-health/database/snapshot.ts" },
  },
  db_statement_timeouts: {
    cleanedBy: { file: "src/modules/instance-health/database/snapshot.ts" },
  },
  db_table_snapshots: {
    cleanedBy: { file: "src/modules/instance-health/database/snapshot.ts" },
  },
  detached_threads: { cleanedBy: { job: "CLIENT_ANON_SWEEP" } },
  ended_sessions: { cleanedBy: { file: "src/api/lib/auth.ts" } },
  external_users: { cleanedBy: { job: "CLIENT_ANON_SWEEP" } },
  instance_alert_deliveries: {
    cleanedBy: { file: "src/modules/instance-health/worker.ts" },
  },
  ledger_sum_marks: {
    cleanedBy: { file: "src/modules/analytics/ledger-sums.ts" },
  },
  playground_media: { cleanedBy: { file: "src/modules/playground/media.ts" } },
  process_leases: { cleanedBy: { file: "src/lib/process-lease.ts" } },
  vault_access_tokens: { cleanedBy: { file: "src/modules/vault/service.ts" } },
  webauthn_challenges: {
    cleanedBy: { file: "src/api/features/passkeys/passkeys.service.ts" },
  },
  webauthn_consumed_challenges: {
    cleanedBy: { file: "src/api/features/passkeys/passkeys.service.ts" },
  },

  _prisma_migrations: { kept: "Prisma's record of the migrations applied" },
  agent_threads: {
    kept: "the agent's memory of a contact on a channel hangs from it",
  },
  appointments: { kept: "the record of what was booked" },
  approval_queue_items: {
    kept: "a suggestion refused once must not come back",
  },
  attendance_summaries: {
    kept: "the agent's memory of a finished conversation, summarized once",
  },
  audit_logs: { kept: "an append-only trail" },
  client_allowance_usage: {
    kept: "how much each customer of an embedding app used, by month",
  },
  contact_auth_grants: {
    kept: "one per agent and contact, ignored once it expired; no period was decided",
  },
  contacts: { kept: "the mirror of Chatwoot's contacts" },
  conversation_agent_runs: {
    kept: "the dashboards' sums, which outlive the lines they came from",
  },
  conversation_day_sums: { kept: "the dashboards' sums" },
  conversation_first_response_days: { kept: "the dashboards' sums" },
  conversation_label_day_sums: { kept: "the dashboards' sums" },
  conversation_label_quarter_sums: { kept: "the dashboards' sums" },
  conversation_quarter_sums: { kept: "the dashboards' sums" },
  conversation_readings: {
    kept: "what each monitor read in a conversation, deleted with the monitor",
  },
  conversations: {
    kept: "the mirror of Chatwoot's conversations, which every figure is counted from",
  },
  conversion_events: {
    kept: "the result of an experiment, and what keeps a payment from being announced twice",
  },
  dashboard_viewer_codes: {
    kept: "nothing deletes from it yet; the limit on codes reads the last day",
  },
  dashboard_viewer_sessions: {
    kept: "nothing deletes from it yet, and nothing reads a session once it is over",
  },
  data_table_rows: { kept: "the operator's own data" },
  decision_rule_claims: {
    kept: "one per agent and conversation, deleted with either; no period was decided",
  },
  decision_rule_states: {
    kept: "one per agent, conversation and rule that acted, deleted when the rule lets go or with either; no period was decided",
  },
  document_approval_requests: {
    kept: "the record of each decision, and what keeps one from being applied twice",
  },
  google_mcp_call_counts: {
    kept: "one per credential and day, the calls the daily quota is judged by",
  },
  inbound_deliveries: { kept: "answers `duplicate` to a replay of the event" },
  integration_external_refs: {
    kept: "ties a late payment to its conversation",
  },
  issued_documents: { kept: "a numbered document the customer already has" },
  ledger_day_sums: { kept: "the dashboards' sums" },
  ledger_latency_days: { kept: "the dashboards' sums" },
  ledger_quarter_sums: { kept: "the dashboards' sums" },
  ledger_summed_days: { kept: "the dashboards' sums" },
  llm_usage: { kept: "every cost is counted from it" },
  mcp_oauth_access_tokens: {
    kept: "nothing deletes from it yet, and nothing reads a token once it expired",
  },
  mcp_oauth_authorization_codes: {
    kept: "nothing deletes from it yet, and nothing reads a code once it expired",
  },
  mcp_oauth_clients: {
    kept: "nothing deletes from it yet; a client that kept its id signs in with it",
  },
  mcp_oauth_pending_authorizations: {
    kept: "nothing deletes from it yet, and nothing reads a request once it expired",
  },
  mcp_oauth_refresh_tokens: {
    kept: "nothing deletes from it yet; an old token of a live connection is how a stolen one is noticed",
  },
  conversation_handovers: {
    kept: "the last one says who answers its conversation, and it goes with the conversation",
  },
  handover_requests: {
    kept: "one while a handover is being made, deleted as it is made or given up",
  },
  handover_messages: {
    kept: "no row means nobody owes the message any more, and it goes with the conversation",
  },
  message_reply_claims: {
    kept: "no row means the message is still open, so one deleted by age could be answered again",
  },
  occurrence_aliases: { kept: "part of what a monitor found, deleted with it" },
  occurrence_canonicals: {
    kept: "part of what a monitor found, deleted with it",
  },
  occurrence_conversation_reads: {
    kept: "part of what a monitor found, deleted with it",
  },
  occurrence_flag_episodes: {
    kept: "part of what a monitor found, deleted with it",
  },
  occurrence_runs: {
    kept: "nothing deletes from it yet; the monitor's screen lists the rounds",
  },
  occurrence_theme_events: {
    kept: "part of what a monitor found, deleted with it",
  },
  occurrence_theme_members: {
    kept: "part of what a monitor found, deleted with it",
  },
  occurrence_themes: { kept: "part of what a monitor found, deleted with it" },
  other_inbox_summaries: {
    kept: "one per conversation, what the agent of another inbox reads of it; no period was decided",
  },
  playground_sessions: {
    kept: "the operator's tests, which the operator deletes",
  },
  playground_turn_notes: { kept: "deleted with its playground session" },
  proactive_dispatches: {
    kept: "answers `duplicate` to a replay of the event",
  },
  proactive_taps: { kept: "what makes each option of a message run once" },
  prompt_variant_assignments: {
    kept: "the result of an experiment, deleted with it",
  },
  reply_dispensals: {
    kept: "no row means the messages are still open, so one deleted by age could be answered again",
  },
  spend_cost_snapshots: {
    kept: "one per source and month, the cost the ceiling was judged by",
  },
  tool_renames: {
    kept: "old names of a tool, which stored conversations still use",
  },
  unpriced_model_announcements: {
    kept: "what keeps a model from being announced twice in a month",
  },

  agents: { bounded: "an operator creates each" },
  agent_tool_selections: { bounded: "one per agent and tool granted" },
  alert_channels: { bounded: "an operator creates each" },
  api_keys: { bounded: "a person creates each" },
  app_branding: { bounded: "one row" },
  business_hours: { bounded: "an operator creates each" },
  chatwoot_agent_bots: { bounded: "one per Chatwoot account connected" },
  chatwoot_deployments: { bounded: "an operator connects each" },
  chatwoot_instances: { bounded: "one per Chatwoot account connected" },
  client_app_secrets: { bounded: "an operator creates or rotates each" },
  client_apps: { bounded: "an operator creates each" },
  code_tool_definitions: { bounded: "an operator creates each" },
  dashboard_data_sources: { bounded: "an operator creates each" },
  dashboard_embed_links: { bounded: "an operator creates each" },
  dashboard_log_facts_state: { bounded: "one per workspace" },
  dashboard_panels: { bounded: "an operator creates each" },
  dashboard_viewer_visits: { bounded: "one per dashboard and viewer" },
  dashboard_viewers: { bounded: "one per workspace and e-mail" },
  dashboards: { bounded: "an operator creates each" },
  data_tables: { bounded: "an operator creates each" },
  document_templates: { bounded: "an operator creates each" },
  experiments: { bounded: "an operator creates each" },
  google_tool_approvals: { bounded: "one per tool and Google account" },
  inbox_observers: { bounded: "one per inbox and agent" },
  inboxes: { bounded: "one per Chatwoot inbox" },
  instance_alert_channels: { bounded: "an operator creates each" },
  instance_alert_thresholds: { bounded: "one per signal" },
  integration_instances: { bounded: "an operator creates each" },
  invitations: { bounded: "one per workspace and e-mail" },
  knowledge_bases: { bounded: "an operator creates each" },
  knowledge_chunks: {
    bounded: "the pieces of each knowledge document, replaced with it",
  },
  knowledge_documents: { bounded: "an operator or a source adds each" },
  knowledge_sources: { bounded: "an operator creates each" },
  ledger_sums_state: { bounded: "one per workspace" },
  mcp_oauth_client_approvals: { bounded: "one per user and client" },
  mcp_server_connections: { bounded: "an operator creates each" },
  occurrence_monitors: { bounded: "an operator creates each" },
  occurrence_sweep_cursors: { bounded: "one per monitor and inbox" },
  passkeys: { bounded: "a person registers each" },
  proactive_breakers: { bounded: "one per workspace" },
  proactive_message_definitions: { bounded: "an operator creates each" },
  tenant_boot_fixes: { bounded: "one per workspace and fix" },
  tenant_users: { bounded: "one per workspace and user" },
  tenants: { bounded: "a person creates each" },
  tool_definitions: { bounded: "an operator creates each" },
  users: { bounded: "one per person" },
  vault_entries: { bounded: "an operator creates each" },
  voice_engine_holds: { bounded: "one per voice agent" },
  webhook_subscriptions: { bounded: "an operator creates each" },
};

/** The tables the sweep deletes from, with their passes, in the order it runs them. */
export function sweptTables(): [string, SweepPassOf][] {
  return Object.entries(TABLE_RETENTION).flatMap(([table, r]) =>
    "swept" in r ? [[table, r.swept] as [string, SweepPassOf]] : [],
  );
}

/** The tables the database has and nobody declared, and the ones declared that it does not have. */
export function undeclaredTables(
  inDatabase: readonly string[],
  declared: readonly string[] = Object.keys(TABLE_RETENTION),
): { undeclared: string[]; missing: string[] } {
  return {
    undeclared: inDatabase.filter((t) => !declared.includes(t)),
    missing: declared.filter((t) => !inDatabase.includes(t)),
  };
}
