import type { TFunction } from "i18next";

// The screen's name for each scheduler job kind, so no card, dialog or summary shows the kind's
// identifier. A kind the catalog does not name (a server newer than this console) reads as a
// background task, never as its identifier.

// t('instanceHealth.jobKind.FOLLOWUP', 'Inactivity follow-ups')
// t('instanceHealth.jobKind.FOLLOWUP_SWEEP', 'Follow-up scheduling')
// t('instanceHealth.jobKind.WEBHOOK_RETRY', 'Webhook retries')
// t('instanceHealth.jobKind.DEBOUNCE', 'Replies to grouped messages')
// t('instanceHealth.jobKind.RAG_INGEST', 'Knowledge base indexing')
// t('instanceHealth.jobKind.HEARTBEAT', 'Health check')
// t('instanceHealth.jobKind.FLOWLOG_SWEEP', 'Log cleanup')
// t('instanceHealth.jobKind.APPOINTMENT_REMINDER', 'Appointment reminders')
// t('instanceHealth.jobKind.REDIRECT_FOLLOWUP', 'Follow-ups after a channel redirect')
// t('instanceHealth.jobKind.MEMORY_COMPACT', 'Conversation memory summary')
// t('instanceHealth.jobKind.OTHER_INBOX_SUMMARY', 'Summary of another inbox\'s conversation')
// t('instanceHealth.jobKind.INGEST_MESSAGE', 'Reading received messages')
// t('instanceHealth.jobKind.INGEST_FALLBACK', 'Reading received messages again')
// t('instanceHealth.jobKind.DELIVERY_SWEEP', 'Check for stuck replies')
// t('instanceHealth.jobKind.RECONCILE_SWEEP', 'Check of conversation states')
// t('instanceHealth.jobKind.SPEND_CEILING_POLL', 'Spend ceiling check')
// t('instanceHealth.jobKind.OCCURRENCE_ROUND', 'Occurrence analysis')
// t('instanceHealth.jobKind.OCCURRENCE_SWEEP', 'Occurrence inbox listing')
// t('instanceHealth.jobKind.DASHBOARD_LOG_FACTS_BACKFILL', 'Dashboard history fill')
// t('instanceHealth.jobKind.LEDGER_SUMS', 'Usage totals')
// t('instanceHealth.jobKind.DELIVERY_RECOVERY', 'Recovery of unanswered messages')
// t('instanceHealth.jobKind.TAKEOVER_RECOVERY', 'Recovery of human takeovers')
// t('instanceHealth.jobKind.HUMAN_REPLY_RECOVERY', 'Recovery of team replies')
// t('instanceHealth.jobKind.OBSERVE', 'Observer verdicts')
// t('instanceHealth.jobKind.MEDIA_TEXT_FALLBACK', 'Resending an undelivered reply as text')
// t('instanceHealth.jobKind.KNOWLEDGE_SOURCE_SYNC', 'Knowledge source sync')
// t('instanceHealth.jobKind.INBOUND_SWEEP', 'Check for stuck integration webhooks')
// t('instanceHealth.jobKind.INBOUND_REDISPATCH', 'Redelivery of integration webhooks')
// t('instanceHealth.jobKind.NOTHING_TO_ANSWER', 'Review of conversations with nothing to answer')
// t('instanceHealth.jobKind.SUGGESTION_REVIEW', 'Knowledge suggestion review')
// t('instanceHealth.jobKind.CLIENT_ANON_SWEEP', 'Anonymous session cleanup')
// t('instanceHealth.jobKind.DOCUMENT_APPROVAL_EXPIRY', 'Document approval expiry')
// t('instanceHealth.jobKind.DOCUMENT_APPROVAL_OUTCOME', 'Document approval result')
// t('instanceHealth.jobKind.SNOOZED_FOLLOWUP', 'Follow-ups of snoozed conversations')
// t('instanceHealth.jobKind.RESUME_AT_OPENING', 'Conversations to answer or hand over to the team')
// t('instanceHealth.jobKind.HELD_CONVERSATIONS', 'Conversations of an agent that stopped answering')
// t('instanceHealth.jobKind.HANDOVER_REQUEST', 'Conversations being handed to another agent')

export function jobKindLabel(kind: string, t: TFunction): string {
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above
  return t(`instanceHealth.jobKind.${kind}`, {
    defaultValue: t("instanceHealth.jobKindUnknown", "Another background task"),
  });
}
