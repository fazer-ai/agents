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
- `options`: one per quick-reply button, `{ index, text, behavior }`. `index` is the button's position in the template, and an option naming a button that is not a quick reply is refused (`errors.proactiveOptionNoButton`), as is a repeated one. `behavior` is what a tap on it does (see "A tap on an option" below): `{ type: "agent" }`, the tap reaches the agent as the customer's answer and the agent decides, or `{ type: "action", ... }`, a fixed action that runs without the model. An option stored without a behavior reads as `agent` (`readProactiveOptions`). A fixed action names a tool of the workspace that does not exist (or was deleted) and the write is refused with `errors.proactiveOptionToolMissing`.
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

## A tap on an option

### The fixed action's settings

`{ type: "action", tool, args, handoffTeamId, labels, resolve, retry, onFailure, reply }` (`ProactiveActionBehavior` in `definition.ts`):

- `tool`: `{ kind: "http" | "code", id }`, an HTTP tool (`ToolDefinition`) or a code tool of the workspace. It does not have to be granted to the agent: the action is the operator's, not the model's.
- `args`: one value per argument of the tool, each a fixed text or a template with `{{data.<field>}}` placeholders over the dispatch's data (`renderActionArgs`). A value that is a single placeholder keeps the field as the data holds it, any JSON value (a number stays a number, a list a list, an object an object), and the tool's own schema judges its type. A placeholder whose field the data lacks leaves the argument out, so the tool's own required check refuses it. Inline placeholders are replaced as text. Up to `ACTION_ARGS_MAX` arguments of up to `ACTION_ARG_VALUE_MAX` characters.
- `handoffTeamId`, `labels`, `resolve`: what happens to the conversation after the tool succeeded, in that order (labels, hand-over to the team, resolve). Each is best effort: a failure is logged and noted in the record, and never changes the text the customer got. None of them runs after a failed tool (`onFailure` does, below). A Chatwoot team id belongs to one account, so a change that moves the definition to an inbox of another Chatwoot account and does not send `options` again is refused while an option names a team, on success or on failure (`errors.proactiveOptionTeamOtherAccount`): the options go again with a team of the new account, or without one. The labels are read, merged and written inside the conversation's label queue (`withConversationLabels`, `src/modules/chatwoot/labels.ts`), as every other label writer does, since Chatwoot replaces the whole set on each write. The hand-over is skipped when a person holds the conversation, judged three ways: the delivery's own `meta.assignee_type` (an existing mirror does not take an incoming message's assignee), the mirror, and a live read of the conversation right before the assignment, since a person may take it while the tool runs. A live read that fails, or that answers without saying who holds the conversation (no `meta`), counts as held.
- `retry`: `{ enabled, attempts, windowSeconds }`, default `{ true, 3, 60 }` (`ACTION_RETRY_DEFAULT`), which an option stored before the field existed also reads back with. See "When the tool fails".
- `onFailure`: `{ labels, handoffTeamId }`, default none. What happens after the last failed call, besides the failure text: the labels, then the hand-over, with the same rules as the success's (best effort, merged labels, the hand-over skipped while a person holds the conversation, judged the same three ways). There is no resolve on failure: a person has to finish it.
- `reply`: `{ success, failure, field }`. The customer gets `failure` when the last call failed (a runtime refusal, a thrown error, a timeout or a status outside 2xx), otherwise the value at `field` in the tool's response (a dotted path, `walkPath`) when it is a non-blank scalar, otherwise `success` (`actionReplyText`).

The action runs through the same runtime as the tool test of the console (`runToolTest` in `src/modules/tool-definitions/test-run.ts`, `runCodeToolTest` in `src/modules/code-tools/test-run.ts`, both through `runActionTool` in `action.ts`): the same host pinning, credential resolution, timeout and sandbox, and no new HTTP path. A disabled or missing tool is a failure, and so is any step that fails before the tool runs (its definition could not be read): the tap that claimed the option ends `failed` with the failure text, never left `running`. A tool with its `sensitive` switch on (docs/logs.md, "Sensitive tools win over the switch") keeps its answer out of everything but the customer's reply: the tap's row stores no response and only a status line or an error class as the failure detail (`sensitiveFailureCause`), the dispatch listing returns no `replyText` for it (the text can be a field of the answer) and says `sensitive`, and its record carries the sensitive mark (`SENSITIVE_KWARG`), so every later turn replaying it is traced as a sensitive call is. The contact's context placeholders of an HTTP tool (`{{contact_name}}` and the like) are not filled for an action: the data is the dispatch's.

### Recognizing a tap

The Agent Bot webhook asks `handleProactiveTap` (`tap.ts`) about every new incoming message before the turn, in the same place `/reset` and `/teste` are handled, and before the gates that would keep the bot silent. The channel layer reads the Chatwoot event (`chatwootTapOf` in `chatwoot-channel.ts`): a tap is an incoming, non-private message with `content_attributes.button_reply` (normalized as `message.buttonReply`) and `content_attributes.in_reply_to`. Only the official WhatsApp API inbox carries that marker in v1. It is a tap on an option when all of these hold, and an ordinary message otherwise:

- `in_reply_to` is the Chatwoot message id of a dispatch of this instance, sent (`sent`, `delivered` or `read`), on the same conversation.
- The answer window is still open (`answerUntil`).
- The button's payload names exactly one option of the definition (`optionForTap`). A template's quick-reply buttons are sent without a payload of their own, so Meta reports the button's title as its payload and the match is on the option's text, normalized (`optionKey`: NFC, trimmed). A text two options share names neither, and the tap is an ordinary message. The options are the definition's current ones. The save keeps this sound: each option's text must be the text of the approved quick-reply button at its index when the template can be read (`errors.proactiveOptionTextMismatch`), and no two options may share a text whether or not it can (`errors.proactiveOptionTextRepeated`). The dispatch asks the same check (`proactiveOptionsProblem` in `template.ts`) against the templates it reads right before the send, so a definition saved while the templates could not be read is never sent with an option that names another button: it ends `failed` with `template_unusable`.
- The definition's agent is enabled, not monitoring, and still bound to the definition's inbox, the definition has an inbox, and the conversation is on that inbox.
- The conversation is in the mirror, and a test agent answers only where the test gate lets it (`isTestSilenced`), the same gate the rest of the webhook uses.

A customer who types the button's title, or quotes the template and writes something, sends no `button_reply` and reaches the agent as usual.

An option left to the agent queues the tap's record (below) and the turn goes on as for any message. A fixed action consumes the message: no turn runs and no model is called, whoever holds the conversation. The message is taken out of any reply (the debounce's dispensal, `dispenseMessagesFromReply`) the moment the tap is known to be a fixed action, before the tool runs, so a debounce flush that re-reads the open messages meanwhile does not hand it to a model turn. With a person holding it the action and the text are the same, the assignee does not change, the person sees the text in the conversation, and the hand-over to a team is skipped (it would take the conversation from them).

A delivery nobody on the route answers (a person holds the conversation) owes memory only, and the webhook writes that duty on the delivery row before anything fallible runs, for the recovery to read. For a possible tap it is written only after the tap's verdict: written before, a pass that stopped before the verdict would hand the recovery a memory-only duty and the tap would never run. A recovery that does owe memory only still asks about the tap, and the tap's own row answers whether its action already ran.

### A repeated tap

Each option runs at most once per dispatch. `ProactiveTap` (`proactive_taps`) keeps one row per tapped message, unique on the instance and Chatwoot message id, so a second delivery of the same message (Chatwoot delivers one per bot route) answers nothing again. A fixed action's row then claims `runKey` (`<dispatch id>:<button text>`, the same normalized text the tap is matched by, unique), and only the row that holds it runs the tool. The key follows the button, not its index, so a template edited after the send that swaps two buttons neither runs a confirmation twice nor answers a cancellation with the confirmation's text. Another tap on the same option finds the key taken and, once the first one has finished, resends the answer the first one computed, without running the tool: outcome `repeated` when that send got through, `repeat_unsent` when it did not. The answer is kept apart from its delivery (`answerText`), so a first send Chatwoot refused is recovered by the next tap. For a sensitive tool whose reply came from a field of its answer, the field is not kept in clear: the fixed success text is kept instead and is what a later tap resends. While the first one is still running (its tool, or the pauses of its retry), the other tap sends nothing and runs nothing, with outcome `repeat_unsent`: the first one answers when it ends, and answering from both would send the text twice. A tap on a different option of the same dispatch runs that option's own action. The row stores the option, the outcome (`running`, `succeeded`, `failed`, `repeated`, `repeat_unsent`, `agent`), the tool's name, a short detail on failure and the text sent, and the dispatch list returns it (`taps`).

### The tap's record

Every tap the module answers for is recorded in the agent's thread, also in test mode and when a person holds the conversation, through the same queue as the send record (`armIngest`). Its job carries the role `proactive_tap_record`, which this release reads back as a `proactive_record` with `tap: true` and a worker of an earlier release drops without effect (docs/deploy.md). The record carries `tap: true`, so it takes the thread id `proactive-tap:<message id>` and the queue key `<thread>:<message id>:tap`, which never collide with the customer's own message (`ingest:<message id>`). The text (`renderTapRecord`, pt-BR) names the message and when it was sent and the option tapped, and then:

- for a fixed action: the tool that ran, whether it succeeded or failed (a failed one says not to tell the customer it worked), how many calls it took when more than one (`Tentativas: N`, and on a success that the earlier failures were temporary and only the last call counts), the response or the failure detail inside a fence, with the steps after it (the success's or `onFailure`'s), and the text the customer got, which the agent must not repeat. A repeated tap says the action was not run again.
- for an option left to the agent: that no automatic action ran, the dispatch's data inside a fence, and that the tap arrives as the customer's message. The record is queued before the turn, so the drain puts it before the customer's message in the thread.

`PROACTIVE_PROMPT_SECTION` tells the agent how to read both kinds.

## Delivery and failure

Chatwoot's `message_updated` for the outgoing template is matched to its dispatch by instance and message id (`observeProactiveDelivery`, called from the Agent Bot webhook). The template carries the dispatch's `sendId` in `content_attributes.fazer_ai_send_id` (`ChatwootClient.sendTemplate`), which the fork keeps on the message and returns on every `message_updated`, so a report is matched by that id first: one that arrives before the send stored the message id finds its own dispatch, links the id there, and is never taken for an agent reply to resend. Two dispatches of the same text to the same conversation never trade reports. A delivery status moves `sent` to `delivered` to `read`, never back, by one compare-and-set over every lower status. An `external_error` or a `failed` status ends the dispatch `failed` with the channel's error as `reason` (a number without WhatsApp, for example), and the usual channel-failure resend does not run for it.

Every dispatch that ends `failed` or `not_sent` emits the outbound webhook event `proactive_message.failed` with `{ event_id, key, status, reason }`, once (api-and-fleet.md). The event's `reason` is a code (`publicFailureReason`): this module's own codes as they are, `template_unusable` without its detail, and the channel's sentence reduced to `channel_error:<code>` (or `channel_error`), since it can quote the customer's number. The whole sentence stays on the dispatch, which the console and the status question read. A sync refusal does not emit it: the sender already has the answer.

### When the tool fails

A failed call that a later call may answer otherwise is called again, silently, within the option's `retry` (`runActionWithRetry` in `action.ts`). What may pass is sorted from the run itself (`ActionRun.transient`): for an HTTP tool, a timeout (the run's 504), a connection or body that broke (502), and the statuses 408, 429 and 5xx (`transientStatus`). Any other 4xx, a status outside the tool's `expectedStatuses` that is not one of those, a disabled or missing tool, a definition the runtime refuses and a credential that could not be read are the same next time and end at once. A code tool has no network, so only a sandbox that was not available is retried.

- `attempts` counts the calls in all, the first included, from `ACTION_RETRY_ATTEMPTS_MIN` to `ACTION_RETRY_ATTEMPTS_MAX` (2 to 5). `windowSeconds` (10 to 300) is counted from the first call's start: no call starts after it. A call already running when the window ends runs to its own timeout.
- The pause before each new call is `ACTION_RETRY_FIRST_PAUSE_MS` (10 s) and doubles, so the default calls at about 0, 10 and 30 s. A `Retry-After` the provider sent (seconds, or an HTTP date, `readRetryAfter`) stretches the pause to it. When the pause would start the next call past the window, the retries end there and the last failure stands.
- Every call takes the same arguments, rendered once for the tap, so the business system can treat them as one request.
- While it retries the customer gets nothing. After the last call the tap sends one text: `success` (or the field) if a call succeeded, then the success's steps, or `failure`, then `onFailure`. The success's steps never run after a failure, nor `onFailure` after a success.
- `retry.enabled: false` makes one call, as before the field existed.
- The tap's row says the count in its `detail` (`3 attempts | HTTP 503: ...`) when there was more than one call, and the record tells the agent the count and that only the last call counts (see "The tap's record").
- The pauses run inside the webhook's own processing of the tap, in memory, so a retry does not survive a restart: the row stays `running` (see the limits).

## Configuration surfaces

- Console: the agent editor's "Proactive messages" tab (hidden for voice and monitoring agents). It lists the definitions, edits one with the inbox picker and its capability warning, the template picker, the variable to field mapping, the options read off the quick-reply buttons (each with its behavior: "Left to the agent" or "Fixed action", which picks one of the workspace's HTTP or code tools, maps each of its arguments to a fixed value or `{{data.<field>}}`, and sets the team hand-over, labels, resolve and the three reply choices, and under "When the tool fails" the retry switch with its attempts and window, the defaults filled in, and the team and labels of the failure) and the answer window, shows a copyable example payload with the receptor URL of a `GENERIC` integration, and lists each definition's recent dispatches with status and reason, and each tap with its option and outcome.
- REST, `/v1/proactive-messages`: `GET /?agentId=`, `GET /inboxes?agentId=` (each inbox's capability and templates), `GET /:id`, `POST /` (with `agentId` in the body), `PATCH /:id` (only the fields it names change, the rest keep their stored values), `DELETE /:id`, `GET /:id/dispatches?limit=` (newest first, up to 100, each with its taps). Writes are audited as `proactive_message.create`, `.update` and `.delete`.
- MCP: `proactive_message_list`, `proactive_message_inboxes`, `proactive_message_dispatches` (read scope), `proactive_message_create`, `proactive_message_update`, `proactive_message_delete` (dry run first). An option's `behavior` is `agent` or `action`, with the action's settings in `action` (`retry: { enabled, attempts, window_seconds }` and `on_failure: { labels, handoff_team_id }`, each left out for its default).

## Limits of v1

- Only the official WhatsApp API sends. A session (Baileys, Z-API) inbox cannot send a template and is refused.
- A tap is recognized only on the official WhatsApp API inbox, through Chatwoot's `button_reply` and `in_reply_to`.
- The options a tap is matched against are the definition's current ones: an option renamed after a send no longer matches that send's button.
- A fixed action does not pass the contact-authentication or business-hours gates, and fills no contact placeholder of an HTTP tool.
- A fixed action whose process died mid-run, its retry's pauses included, leaves its row `running`: a later tap on that option sends nothing, and the option does not run again for that dispatch.
- Deleting a definition keeps its dispatches (the reference is cleared), but they leave the console: each one's status is still answered by `event_id` on the receptor. A later dispatch with that key is refused `unknown_key`.
- The Agent Bot webhook carries no top-level message `status` (chatwoot.md), so `delivered` and `read` do not arrive on the supported path, and a dispatch rests at `sent`. A failure does arrive, as `external_error`.
