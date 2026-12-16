# Snoozed follow-up (a person waiting on the customer)

The ordinary follow-up (`followUp`) chases a customer who went quiet on the BOT: it only acts on a conversation the bot holds (`pending`, no person assigned). Nothing chased the other half: a person on the team asks the customer for something (an order number, a document), snoozes the conversation in Chatwoot "until next reply", and the customer never answers. Chatwoot only unsnoozes on an incoming message, so the conversation sits snoozed forever and nobody reminds the customer or closes it. `snoozedFollowUp` (issue #1184) is that ladder: a reminder on the person's behalf, then another, then a close.

## When the ordinary follow-up's silence starts

The ordinary ladder counts silence from the latest of three instants: the customer's last message (`lastInboundAt`), the bot's last reply (`lastRepliedAt`), and the last time our side moved the silence without a bot reply (`silenceResetAt`). The third one is written in two places:

- **The conversation coming into the bot's hands**: a database trigger on `conversations` (`conversations_silence_reset_on_bot_hold`) stamps it on any UPDATE that moves the row from "not the bot's" to "the bot's" (`pending` and no person assigned, the sweep's own selection). That covers a person or an automation handing the conversation back (unassigned, back to `pending`, or both) and a resolved conversation reopened without a customer message. It sits on the row rather than in the mirror because several writers make that move (the mirror, the live reconcile, the takeover). A row created already in the bot's hands is not a move.
- **A person answering the customer while the bot still holds it** (takeover off, or a person replying without taking the conversation): the webhook stamps the message's time, by the same route test the takeover uses (`newHumanReplyRoute`), never for a message the engine wrote (`sendId`, `platformSent`). Forward only.

The reset moves a silence that exists and never opens one: with no customer message and no bot reply there is nothing to chase, and the reset alone does not change that. It also floors the step-0 cadence (`lastActivityAt`), because Chatwoot's own activity does not move on a hand-back, and without the floor step 0 would be overdue the moment the bot takes the conversation back. So a hand-back starts a new episode from step 1, counted from the hand-back, whatever steps ran before the person took over. The sweep's SQL, the handler's re-check and the console's estimate read the same expression (`silenceStartedAt`, `SILENCE_STARTED_AT_SQL`).

What does not move it, on purpose: the follow-up's own messages and any proactive send (they move only the activity floor, `lastProactiveAt`), a private note, a label change. The activation fence (`followUpArmedAt`) is unchanged: it compares against the last word (`GREATEST(lastInboundAt, lastRepliedAt)`), not the reset, so a conversation whose last word predates the arming stays out even when it is handed back after it.

Off by default, configured per agent in the console (agent editor, Behavior tab, section "Snoozed follow-up"), or through MCP `agent_settings_set` or REST.

## Configuration (`settings.snoozedFollowUp`)

```json
{
  "enabled": true,
  "signature": false,
  "cadences": [
    { "label": null, "steps": [
      { "delayValue": 24, "delayUnit": "hours", "instructions": "..." },
      { "delayValue": 24, "delayUnit": "hours", "instructions": "..." },
      { "delayValue": 24, "delayUnit": "hours", "resolve": true, "assignLabels": ["sem-retorno"] }
    ] },
    { "label": "adiar-rapido", "steps": [ ... ] },
    { "label": "adiar-lento", "steps": [ ... ] }
  ]
}
```

- **The model** is the one both ladders share, `settings.followUpModel` (the agent's own model while unset), described in [`graph.md`](graph.md), The follow-up turns' model.
- **Steps** are the `followUp.steps` shape, read by the same reader (`readFollowUpStep`), so a step means the same thing in both ladders: delay, instructions, `assignLabels`, and `resolve` honored on the last step only. A step with no instructions that labels or resolves closes without a model call.
- **Cadences** pick the pace per conversation: the first cadence, in list order, whose `label` the conversation carries; otherwise the one with `label: null`; with neither, the conversation is not chased. Labels compare ignoring case. The intended use is a Chatwoot macro that snoozes and adds the label in one click ("Snooze, fast" / "Snooze, slow"). The default is optional (without it only labeled conversations are chased) and does not count against the labeled ones: the list holds the default plus up to 10 labeled cadences (`SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES`), and the reader reads its first 11 entries. One cadence per label (a duplicate could never be picked and is dropped), and a cadence with no steps is dropped.
- **Signature** is off by default: the reminder speaks for the person who asked, so the bot's sign-off is usually wrong there.

## What is chased

A conversation is this ladder's only while all of these hold, checked LIVE against Chatwoot (the mirror has no snooze end date):

- status `snoozed` with **no end date** (`snoozed_until` null). A snooze until a date is the person saying when they will look again.
- assigned to a **person** (`assignee_type` `User`). The bot's own conversations belong to `followUp`.
- the newest public message from a person (the **anchor**) has no customer message after it. A person writes by either route `foreignReplyBoundary` trusts: the Chatwoot composer, or the phone paired to the inbox's number (a sender-less row marked `WhatsApp`, trusted only on providers that reserve echo ids), a WhatsApp template included. A message the platform posted under an admin token (`platformSent`, such as a cross-inbox case opening) is a user row no person wrote, an emoji reaction is a nod and an imported row is old history; none of them is an anchor or a person answering.
- the anchor is above the conversation's `/reset` boundary (`reset_at_message_id`, ordered by Chatwoot's message ids like every withdrawal fence): a request the operator withdrew stays withdrawn whatever re-arms the job later.
- the anchor is newer than the moment the ladder was switched on for the agent (`agents.snoozed_follow_up_armed_at`, stamped on the off-to-on transition, on create and on promotion to production). Turning the ladder on does not remind the whole snoozed backlog at once.

Step 1 is due `delay` after the anchor (not after the snooze, which can come later); each later step is due `delay` after the previous one ran. A new message from the person is a new anchor and starts the ladder over at step 1. The customer answering unsnoozes the conversation in Chatwoot, and the ladder ends there. Business hours (`followUpHoursId`, else `businessHoursId`) hold a due step to the next opening, as in `followUp`.

## How it runs

- **Sweep** (`sweepSnoozedFollowUps`, `src/modules/followups/snoozed.ts`), inside the per-tenant `FOLLOWUP_SWEEP` pass: nominates snoozed, person-held conversations on an inbox of an agent with the ladder on and armed (monitoring agents never; test agents only in `/teste`-activated conversations), arming one `SNOOZED_FOLLOWUP` job per conversation (`snoozed-followup:<thread>`). A job is left alone unless the conversation had an event after its last run STARTED (`run_started_at`, else `claimed_at`, else the arming): the run reads Chatwoot after its claim, so an event during a run that then completed is one no run has seen. The start has its own column because `claimed_at` is the claim's lease, and a run recovered after its scheduler deadline (`reclaimAfterDeadline`) has it renewed; read from there, an event between the real start and the recovery read as seen, and a person who wrote to the customer during a slow final send was not chased (issue #1274). The claim stamps both; the recovery, the reaper and a claim handed back without running leave the start alone (a row handed back is due at once and runs anyway). A row already waiting and due is left alone too: it runs next anyway, and with its watermark still at its last start every pass would arm it again. The event is the later of `last_event_at` (Chatwoot's `last_activity_at`, which does not move on a status or holder change) and `chatwoot_status_at` (the conversation's version), so turning a dated snooze into an indefinite one re-arms without a new message; the epoch is read as UTC, the zone the stored columns are in. An edit of the agent (`agents.updated_at`) or of its schedule (`business_hours.updated_at`), and a new responder bound to the inbox (`inboxes.responder_bound_at`), count too, since any of them can change the cadence, the due time or whether one applies at all. A claimed one is never touched. A finished row (`DONE` or `DEAD`) re-armed by a new event is new work, with a fresh failure budget and a fresh payload; a row still waiting (`PENDING` or `FAILED`) is re-armed with its own payload, so an unrelated event does not reset the refusal budget of the step it is on.
- **Handler** (`snoozedFollowUpHandler`): reads the conversation and up to 3 message pages with the admin token, decides the anchor, the cadence and the step, reschedules until due, then calls `runAgentNudge` with `holder: "snoozed-human"`.
- **State** per conversation, stamped in ONE statement fenced by the job's retirement (`jobNotRetiredSql`), as `followUp` stamps: `snoozed_follow_up_anchor_id`, `snoozed_follow_up_step`, `snoozed_follow_up_at`. The ladder's position is "step N spent on anchor M"; a different anchor resets it.

## The snoozed holder in `runAgentNudge`

The nudge was built around "the bot owns the conversation". Under `holder: "snoozed-human"`:

- the live ownership probe asks `isSnoozedForAPerson` instead of `shouldBotHandle`, before the model and again before the send, and the mirror check asks status and holder the same way. Without `requireLiveBotOwnership` the holder is refused as a caller error, because the mirror cannot see the end date.
- **no tools are bound.** The reminder is one message on a person's behalf; every tool would act over that person (transfer, close, labels, a case in another inbox). Silence stays possible through the follow-up's own token.
- a repairable refusal (the agent's credential not resolving, the spend ceiling) is retried up to the nudge's limit, and that budget belongs to one message of the person (`nudgeRetriesAnchorId` in the payload): a new message starts it over. A spent budget ends the ladder on that message, as the window does: nothing reached the customer, so no later closing step runs.
- every `stillWanted` ask, strict or not, reads the conversation and the messages after the newest one the handler saw: an operator who unsnoozed it, dated the snooze or took it over, and a person or the customer writing, while the model ran or while the post-actions read the labels, stops the reminder and the post-actions. An unreadable answer is a no.
- the turn has its own directive (`framing: "snoozed_reminder"`): a reminder that is due, numbered, whose earlier reminder going unanswered is the reason for it and never a reason to stay silent. The generic follow-up directive lets the model skip a message that looks duplicated, and against its own reminder from the previous step it did, in 4 of 5 live conversations; silence stays only for a request the conversation shows was already fulfilled.
- the console badges it apart (`origin: "snoozed"` on the flow line): "Snoozed reminder N", numbered on its own ladder, never out of the bot ladder's step total.
- the person's message (up to 1,500 characters) goes in the nudge's fenced `text` block, and the conversation itself in its `conversation` block: the newest twenty messages read live from Chatwoot, rendered as the observer renders them (`transcriptFromRows`: transcriptions, image descriptions, an email's subject, each line labeled customer, person, this agent or another bot), with private notes, reactions, activity lines, imported history, everything at or below the `/reset` boundary and the agent's own acknowledgement of that reset left out, kept from its newest end within 8,000 characters, spent per message (`renderTranscript`): the message the budget runs out on keeps its sender label and opens with `[…]` (`Cliente: […] <tail>`), and nothing older than it is kept, so no line reaches the model without saying who wrote it. The observer's transcript is cut the same way, within its own 40,000. The eager media pass never runs on a conversation a person holds, so the window's images and documents nobody read yet are read first, as the re-engage reads them (`fillMissingVisuals`, mode `all`), and its voice notes nobody transcribed are transcribed with the agent's STT (`fillMissingAudio`, which reuses a transcription already made), all within one 60-second budget of the job's deadline, except under a contact authorization gate, which this path does not ask, and never for a closing step that reaches no model. What the budget or a failure leaves unread renders as unread. Not from the agent's memory: on a conversation a person has been running it is not a record (compaction folds it, a colleague's reply can fail to be remembered, a test-mode agent keeps only its own turns). Every nudge prompt is persisted on the agent's thread, which is why the window is bounded.
- a reminder the WhatsApp service window kept from the customer (`noted-window`) ends the ladder on that message of the person, as in `followUp`: the ladder is recorded as ended on that anchor (a step past any cadence, so a cadence an operator lengthens later does not revive it), so no later closing step resolves a conversation nobody was reminded on, and the note (itself an event the sweep re-arms on) is not written again. A new message from the person starts a new ladder.
- a read that fails, or answers something the parser cannot use (a conversation body it cannot read, a person's snooze without its `snoozed_until` key, a message page that is not a list), is a failed read and not an answer: the step is tried again (`reschedule`), never dropped and never taken as "nobody spoke".
- no hand-back note is written to the thread: a reminder over a person's snooze is not the conversation coming back to the bot.
- an output guardrail that would **hand over** drops the reminder instead (no transfer, no hand-over line: the conversation is the person's) and the step ends as a silent one.
- the conversation is left as it was: still snoozed, still the person's. Only the last step's `resolve` and labels change it.

## Console

The Behavior tab's "Snoozed follow-up" section (`SnoozedFollowUpEditor` in `src/client/pages/agents/BehaviorTab.tsx`, form pair in `snoozedFollowUpFormState.ts`) edits the whole block: the switch, the signature switch, and the cadences, the default first, each one's steps in the follow-up's own step editor (no appointment-pause switch: this ladder has no appointment pause, and the value is carried as stored). What the reader would drop is flagged on the cadence and blocks Save instead of being saved and ignored: a label used twice (ignoring case) or a second default, a labeled cadence with no label picked (it would read as a second default), a cadence with no step, and more than 10 labeled cadences. At exactly 10, the add-by-label button gives way to a hint naming the limit ("Up to 10 cadences by label."), so the button does not just vanish. The section is hidden for a monitoring agent. The reminders themselves show in the conversation's timeline.

## Not covered

- The anchor search reads 3 pages of messages; a person's message older than that is not found and the conversation is not chased.
- A snooze by a person on a conversation whose inbox has no agent is not chased: the ladder needs an agent's model and settings.
