# Proactive messages fired by an external system

An operator registers, on an agent, the messages their own system may send to a customer on its own initiative: an appointment reminder, a notice, a request to confirm. The system fires one by key and phone number through a `GENERIC` integration's receptor, the message goes out as an approved WhatsApp template, and the agent reads a record of the send before the customer's reply, so the reply is understood and the conversation continues with it.

Code: `src/modules/proactive-messages/` (definition, dispatch, record, template, channel adapter), the receptor branch in `src/modules/webhooks/inbound/service.ts`, REST in `src/api/v1/proactive-messages.controller.ts`, MCP in `src/modules/mcp/proactive-messages.ts`, the console tab in `src/client/pages/agents/ProactiveMessagesTab.tsx`.

## The definition (`ProactiveMessageDefinition`)

One row per message, owned by an agent:

- `key`: what the external system sends as `message`. Unique per workspace (`@@unique([tenantId, key])`), so a key names one message whatever agent it lives on. A taken key is refused with 409 (`errors.proactiveKeyTaken`), on create and on a rename.
- An update writes only over the revision it read and validated (`updatedAt`): an edit saved in between is refused with 409 (`errors.proactiveDefinitionChanged`) instead of having its fields put back, and the audit's `before` is the revision the update was checked against.
- `name`, `description`: the description is what the agent reads in the record of each send (what the message is and how to act on replies).
- `inboxId`: one of the agent's own inboxes. Another agent's inbox is refused (`errors.proactiveInboxNotAgents`).
- `template`: `{ name, language, category, bodyFields, headerFields, buttonFields }`. Each variable of the template, in reading order, maps to a field of the dispatch `data`. `buttonFields` has one entry per button: the field that ends a dynamic URL button, empty otherwise. When the inbox can send templates and Chatwoot answers, the template is checked against the inbox's approved templates on every write.
- `options`: one per quick-reply button, `{ index, text, behavior: { type: "agent" } }`. `index` is the button's position in the template, and an option naming a button that is not a quick reply is refused (`errors.proactiveOptionNoButton`), as is a repeated one. The only behavior today is `agent`: the tap reaches the agent as the customer's answer and the agent decides. The shape is the one a fixed action per option will extend.
- `answerWindowHours` (1 to 720, default 168): how long a reply still counts as an answer to a send. The record says until when.

Only an official WhatsApp API inbox (`Channel::Whatsapp` with provider `whatsapp_cloud`, `inboxSupportsTemplates`) can send a template. A definition on any other inbox can be saved, the console and the definition DTO (`inboxSupportsTemplates`) say it cannot send, and every dispatch to it is refused with `unsupported_inbox`.

## Firing one: the receptor

The external system POSTs to a `GENERIC` integration's receptor (`/api/v1/integrations/inbound/:routeToken`), authenticated the way that integration is (HMAC over the raw body by default, see integrations.md). A body whose `kind` is `proactive_message` or `proactive_message.status` takes this branch instead of the conversation-ref event.

```json
{
  "event_id": "unique-id-of-this-send",
  "kind": "proactive_message",
  "message": "appointment_reminder",
  "to": { "phone": "+5521999999999" },
  "data": { "name": "Ana", "date": "18/12", "time": "14:00" }
}
```

- `event_id` is the idempotency key, unique per integration (`@@unique([tenantId, integrationInstanceId, eventId])`). A replay answers `duplicate` with the dispatch's current status and sends nothing again. A body without a non-blank `event_id` of up to 512 characters answers 400 and records nothing.
- `to.phone` is normalized to E.164 (`+` and 8 to 15 digits, bare digits gain the `+`).
- The answer is synchronous and names the dispatch: `{ ack, outcome, delivery_id, status, reason }`, where `delivery_id` is the dispatch id.

Refused before anything is sent (`outcome: "refused"`, `status: "refused"`), in the order a sender fixes them: `unknown_key`, `unsupported_inbox`, `invalid_phone`, `invalid_data` (`data` not an object), `missing_field: a, b` (a field the template needs is absent or blank). A refusal is recorded as a dispatch too, so the console and the status question show it.

An accepted message answers `queued`, writes an `InboundDelivery` (`dedupeKey` `proactive:<eventId>`) and records the definition's revision (`definitionRevision`, its `updatedAt`), and is processed like every inbound delivery: detached after the ack, and re-dispatched by the inbound sweep if the process dies first. An ordinary `GENERIC` event never shares that key: its `event_id` is its key, except one that starts with `proactive:` or `generic:`, which is keyed `generic:<event_id>` (`genericDedupeKey`). Only such an event replayed across the upgrade that introduced the escape is processed a second time. A test reception never fires one (`ignored`), dry run or not, because the send would reach a real phone.

### The status question

```json
{ "event_id": "unique-id-of-this-send", "kind": "proactive_message.status" }
```

Same receptor and same authentication. The answer carries `status` and `reason`, or `status: "unknown"` with `delivery_id: null` for an `event_id` never received on this integration.

Statuses: `queued`, `sending`, `sent`, `delivered`, `read`, `failed`, `refused`, `not_sent`. `sent`, `delivered` and `read` only move forward.

## The dispatch (`runProactiveDispatch`)

The claim is a compare-and-set from `queued` to `sending`, so a dispatch runs at most once. A dispatch found in `sending` (the process died mid-send, or a send whose outcome is unknown) is settled without sending again, as described under "A send whose outcome is unknown". Then, in order:

1. The definition still exists (`not_sent`, `definition_deleted`) and is the revision the receptor accepted (`not_sent`, `definition_changed`: an edit between the ack and the run is a different message from the one asked for), the agent is enabled (`not_sent`, `agent_disabled`) and is not a monitoring agent (`not_sent`, `agent_monitoring`: a monitoring agent never writes to a customer), and the inbox is still bound to that agent (`not_sent`, `inbox_rebound`: the reply would reach the inbox's new agent with no record of the send). The same checks run again right before the send, since the turn wait can be long, and so does step 5's snapshot.
2. The inbox can still send (`failed`, `unsupported_inbox`), the template is still approved and fits (`failed`, `template_unusable: ...`), and every field is present (`failed`, `missing_field: ...`).
3. A test-mode agent only reaches a conversation where the test was switched on. The conversation is looked up without opening anything, and when it is not one under test the dispatch ends `not_sent` with `test_mode`. The conversation the gate judged is the one the template goes to: there is no second lookup that could pick or open another.
4. The conversation: the contact is found by phone in Chatwoot, or created in the inbox. An inbox that locks to a single conversation reuses the contact's latest one, whatever its status. Otherwise the newest unresolved conversation in that inbox is reused, and a new one is opened (`pending`) when there is none. A person holding the conversation does not stop the send: the template goes out and the record lands in the thread, like any other proactive send. A conversation whose contact-inbox pairing Chatwoot does not name ends `not_sent` with `pairing_unavailable` before anything is sent: the agent's thread is the pairing's, and a send without it would leave no record.
5. The send waits for a turn in flight to clear and then takes the thread with the same claim a reactive turn takes (`markTurnOwning`), for at most `PROACTIVE_TURN_WAIT_MAX_MS` (two minutes), well inside the inbound delivery's claim: a turn still running then ends the dispatch `not_sent` with `turn_in_flight`, and a delivery past its deadline ends it `not_sent` with `deadline`. Everything read before the wait that decides whether, where, as whom and what the dispatch sends is kept as a snapshot: the agent (enabled, settings, business hours), its mode, the definition's inbox and that inbox's binding, the definition itself (template, description, options, window), and the chosen conversation's mirror (its inbox, its contact-inbox pairing and its test activation). Right before the send, as the last await of `sendWithinProactiveLimit` (`stillWanted`), all of it is read again and must be equal: a difference ends the dispatch `not_sent` with the part that changed (`agent_changed`, `mode_changed`, `binding_changed`, `definition_changed`, `conversation_changed`), and a test agent's conversation that is no longer under test with `test_mode`. Then a compare-and-set on `sending` proves this run still owns the dispatch and stores the send's id (`sendId`, `proactive:<dispatch id>:<uuid>`) with the send record it will owe (`recordSecret`, encrypted), before anything is posted. A run that lost it (the sweep took the delivery over and settled it) sends nothing and leaves the status as the other run wrote it.
6. The send goes through `sendWithinProactiveLimit` (source `proactive-message`): over the per-conversation limit it ends `not_sent` with `proactive_limit`, under the account breaker with `proactive_breaker` (proactive-breaker.md).
7. Sent: `chatwootMessageId` (when Chatwoot answered with one), `sentAt` and `answerUntil` are written, only from `sending`, and the record is queued for ingestion (`recordArmedAt`), all while the thread is still taken. A customer reply that arrives meanwhile waits for the claim, and its turn's drain writes the record into the thread before the reply. A send Chatwoot answered without a message id keeps its record owed: the channel's report under the send id links the id and queues it.

A send whose record cannot be queued stays `sent`: the failure throws into the delivery processor, which leaves the inbound delivery `PROCESSING`, and the sweep's re-run queues the record it still owes. Until then a reply's turn can run without the record. It never sends twice.

### A send whose outcome is unknown

A throw around the send (a lost answer, a failed write after Chatwoot took the message), or a dispatch found `sending` by a later run, is settled by reading the conversation back for the send id (`findLandedMessage`, the split delivery's read-back). Found, the dispatch is `sent` with that message id and its record is queued, and nothing is posted again. Proven absent, or refused by Chatwoot before creating anything (`sendProvenUnwritten`), it ends `failed` with `channel_error: <message>` (`interrupted` for a run that died). Unreadable, it ends `failed` with `send_unconfirmed` and keeps its record: a later report of the channel under the send id that is no failure moves it to `sent` and queues the record.

### The record's ingestion

The record stays on the dispatch until the ingestion that writes it into the thread runs (`recordIngestedAt`, set by the ingest job, which clears `recordSecret`). A queued ingestion not confirmed after `RECORD_REARM_AFTER_MS` (ten minutes) is queued again by the next look at the dispatch: a Chatwoot `message_updated` on the template (the Agent Bot webhook reports one by its send id), or a re-run of its inbound delivery. A worker of a release before this one reads no `proactive_record` and drops the job, which is why the record is kept until confirmed (deploy.md).

## What the agent reads

The send is ingested into the conversation's thread as a `proactive_record` message (`proactiveRecordMessage` in `src/graph/markers.ts`, ingest role `proactive_record`, id `ingest:<chatwootMessageId>`), so the next turn sees it in place, before the reply. The text (`renderSendRecord`, pt-BR) says it is a system record of an automatic message, not written by the agent or by a person, then the message name, the definition's description, the text as sent, the data inside a fence, the options with what each does, and the answer window's end in the agent's timezone.

While an agent has at least one definition, its system prompt carries a `<mensagens-automaticas>` section (`PROACTIVE_PROMPT_SECTION`): read the record as context, treat a reply inside the window as an answer to it, and never claim an action happened because an option was tapped.

Every other reader of the thread reads the record as the system's words, never as the customer's and never as a legacy nudge (whose text also carries the data fence): the `customer_choice` judge (`choiceTranscript`) and the reply reviewer (`groundingConversation`) see it as a `system` entry before the customer's answer, the summary renders it as `sistema:`, and the turn review's customer messages and the input guardrail's context leave it out.

Compaction keeps every record whose window is still open: they are left out of the summary and kept as messages after it, so an answer that arrives after a compaction still finds its record (`src/modules/memory/compact.ts`). A kept record takes the id of a consumed message to stay in order, which can be the id the summary ends at, so it carries `proactive_record_retained` and is never read as that summary's unapplied boundary.

## Delivery and failure

Chatwoot's `message_updated` for the outgoing template is matched to its dispatch by instance and message id (`observeProactiveDelivery`, called from the Agent Bot webhook). The template carries the dispatch's `sendId` in `content_attributes.fazer_ai_send_id` (`ChatwootClient.sendTemplate`), which the fork keeps on the message and returns on every `message_updated`, so a report is matched by that id first: one that arrives before the send stored the message id finds its own dispatch, links the id there, and is never taken for an agent reply to resend. Two dispatches of the same text to the same conversation never trade reports. A delivery status moves `sent` to `delivered` to `read`, never back, by one compare-and-set over every lower status. An `external_error` or a `failed` status ends the dispatch `failed` with the channel's error as `reason` (a number without WhatsApp, for example), and the usual channel-failure resend does not run for it.

Every dispatch that ends `failed` or `not_sent` emits the outbound webhook event `proactive_message.failed` with `{ event_id, key, status, reason }`, once (api-and-fleet.md). The event's `reason` is a code (`publicFailureReason`): this module's own codes as they are, `template_unusable` without its detail, and the channel's sentence reduced to `channel_error:<code>` (or `channel_error`), since it can quote the customer's number. The whole sentence stays on the dispatch, which the console and the status question read. A sync refusal does not emit it: the sender already has the answer.

## Configuration surfaces

- Console: the agent editor's "Proactive messages" tab (hidden for voice and monitoring agents). It lists the definitions, edits one with the inbox picker and its capability warning, the template picker, the variable to field mapping, the options read off the quick-reply buttons and the answer window, shows a copyable example payload with the receptor URL of a `GENERIC` integration, and lists each definition's recent dispatches with status and reason.
- REST, `/v1/proactive-messages`: `GET /?agentId=`, `GET /inboxes?agentId=` (each inbox's capability and templates), `GET /:id`, `POST /` (with `agentId` in the body), `PATCH /:id` (only the fields it names change, the rest keep their stored values), `DELETE /:id`, `GET /:id/dispatches?limit=` (newest first, up to 100). Writes are audited as `proactive_message.create`, `.update` and `.delete`.
- MCP: `proactive_message_list`, `proactive_message_inboxes`, `proactive_message_dispatches` (read scope), `proactive_message_create`, `proactive_message_update`, `proactive_message_delete` (dry run first).

## Limits of v1

- Only the official WhatsApp API sends. A session (Baileys, Z-API) inbox cannot send a template and is refused.
- An option's behavior is always `agent`. A fixed action per option (a tap that confirms in the operator's system without a turn) is the next step and the stored shape is ready for it.
- Deleting a definition keeps its dispatches (the reference is cleared), but they leave the console: each one's status is still answered by `event_id` on the receptor. A later dispatch with that key is refused `unknown_key`.
- The Agent Bot webhook carries no top-level message `status` (chatwoot.md), so `delivered` and `read` do not arrive on the supported path, and a dispatch rests at `sent`. A failure does arrive, as `external_error`.
