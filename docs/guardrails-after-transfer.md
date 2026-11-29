# The after-transfer notice

Once a conversation is with the team the agent says nothing, whatever the customer writes next: every ownership gate closes (`handoff` with `outcome: "taken_over"` or `"ownership_lost"`, see [`chatwoot.md`](chatwoot.md)). That is the right default, and it leaves one case uncovered. A customer who reports an emergency after the transfer, at an hour when nobody on the team is looking, gets no word at all.

The after-transfer notice covers that case and only that case. With it on, a customer message that the **input** checks trip on, in a conversation already with the team, receives one fixed text the operator wrote, and the team receives a private note. Any other message after the transfer stays unanswered.

Code: `src/modules/guardrails/after-transfer.ts`.

## Configuration

`settings.guardrails.input.afterTransfer`, off by default:

| Field | Meaning |
| --- | --- |
| `enabled` | The switch. Refused `true` while `message` is empty (422 on `guardrails.input.afterTransfer.message`). |
| `message` | The text the customer reads, sent as written. Up to 2000 characters. |
| `label` | A label merged into the conversation's labels when the notice is sent. `null` adds none. Up to 64 characters. Refused (422) when it is one of the agent's labels off limits (`setLabels.protected`), dropped on import for the same reason, and never written by a notice whose stored configuration still has the pair. |
| `intervalMinutes` | One notice per conversation in this interval, 1 to 1440. Default 30. |

It is written by REST (`PATCH /v1/agents/:id`), by MCP (`agent_settings_set`) and in the console, in the Guardrails tab, inside the input section. An imported agent whose bundle has the notice on with no text is stored with it off, and the import names `guardrails.input.afterTransfer.enabled` among the dropped values.

The notice borrows the input screening, so it runs only with `guardrails.enabled` and `guardrails.input.enabled` both on. The block can be stored with either off, and the console then says which one is missing.

## When it runs

A customer message meets a closed ownership gate in these places, and all arm the same job:

- the webhook's gate, for a message that arrives after the transfer, and its exit after the contact authorization call, when the team took the conversation while the endpoint was being asked.
- the debounce flush's gate exits, for a burst that was waiting when the transfer landed: the one on the way in, and the one after the contact authorization call, when the team took the conversation during it. That burst already waited out its window, so its screening runs at once.
- the update that carries a voice note's transcription, when the message had no words yet. Once per message, however many times Chatwoot repeats the update, and only for a message the conversation's screening row was already armed for by the same agent: the row keeps the spans of message ids it was armed with (`armed`, the newest 20, apart from the bound the next run reads from), and a transcription outside them arms nothing. A run armed by nothing but transcriptions answers for those messages (`onlyFor` on the row): when none of them is still unanswered, because a person replied, what the customer wrote since is not judged again. The spans outlive a burst: a voice note screened without its words is still screened when they arrive, even after the next message started a new burst. The update says who holds the conversation now, not who held it when the message arrived, so the late words of a message the bot answered before the transfer are not the notice's to screen.

A screening is armed when the conversation is `open` and no bot is its assignee (a person holds it, or nobody does), the agent is enabled and not in monitoring, and the notice is active. A conversation that is `pending` under another bot, resolved or snoozed is not a transfer, and arms nothing. The inbox has to be bound to the arming agent still: the row is one per conversation, and a caller that resolved its agent before a rebind does not replace the job the new agent armed. An arm the database refused throws. Every caller arms before it marks the message handled, so the delivery, or the flush, goes through its own retry and arms again.

A delivery replayed only to repay its memory duty arms nothing: its first pass already did.

The job is `AFTER_TRANSFER_SCREEN`, one row per conversation (`after-transfer:<instance>:<conversation>`). Each new message pushes it forward by the agent's debounce window, so a burst is judged once, and never past `debounce.maxWindowSeconds` counted from the burst's first message, so a customer who keeps typing does not keep the screening from running. The row carries the agent that armed it and the first message of the burst (`fromMessageId`): the message the webhook saw, or, from the flush, the first message of the debounce's own burst (`firstMessageId` on the `DEBOUNCE` row, kept across the arms that join it). Not the handled watermark, which a later message that met the closed gate has already moved past the burst. A message that lands while a run is reading re-arms the row and keeps the earlier bound, since that run drops its verdict and the next one has to answer for both. A row another agent armed, before the inbox was rebound, hands down nothing. The screening reads nothing older. A transfer can leave no public reply behind (a handoff with no message), and without this bound a harmless message after it would bring the earlier ones, which a turn already handled, back in front of the judge. The row also keeps the ids of the transcribed messages it was armed for (`lateMessageIds`), across every later arm. The kind is traffic-proportional in the scheduler ([`scheduler.md`](scheduler.md)): it is claimed by the traffic drain, ranked with the recoveries, and never takes the fixed-rate batch from a reminder.

## What the job does

1. Stops if the job was retired, by a `/reset` or by a newer arm. Then asks again everything the arming asked: the wait is long enough for the operator to switch the notice off or for the conversation to come back to the bot. An agent in test mode whose conversation never activated it stays silent here as everywhere else, and a redirect pair is activated by either half. An inbox bound to another agent since the arming ends the job. A job with no reservation to reconcile and nothing to screen ends before the bot's token is read and Chatwoot is reached.
2. Stops if a notice went out on this conversation less than `intervalMinutes` ago, or if the channel's 24h service window has closed ([`service-window.md`](service-window.md)): a free-form text sent after it would be accepted by Chatwoot and refused by the channel. Nothing is screened in either case, which is the bound on what the notice costs.
3. Reads the conversation live from Chatwoot and stops unless it is still with the team and on the inbox whose binding was read. A response that does not state the assignee is unreadable, and the job retries.
4. Reads the latest page of messages and takes the customer's unanswered run: the incoming messages at the end, back to the last message somebody sent the customer. Private notes, activity lines and reactions from either side do not end the run. A voice note counts by its transcription when Chatwoot carries one, beside its caption when it has one, and an email by its subject and its body. At most the 10 newest are read.
5. Asks the contact authorization gate, rule and endpoint, when the agent has one ([`contact-auth.md`](contact-auth.md)). It is asked of each message of the run, with that message's text and under its own id and a fingerprint of that text, because a verdict is per message and per what the message said when it was asked: a voice note asked about by its caption is asked again once its words arrive. A message that gets anything but an allow stays out of the screening, and a run with none left ends the job. One `contact_auth` line is written for the run: the first refusal, or the allow.
6. Asks the inbox spend ceiling ([`spend-ceiling.md`](spend-ceiling.md)), when the screening would reach a provider at all: with no check and no policy to ask about, or with no key, the gate answers on its own and the budget is not blamed. Over the ceiling nothing is screened, and the ceiling's own line says so, once per burst.
7. Screens that text with the input direction's own checks, policy and judge (chat model or classification API). What a trip does is replaced: the input `action` does not apply, and `onFailure: "hold"` does not either, because the conversation is already with the team.
8. On a trip, asks steps 1 to 4 again, since the authorization and the judge took their time. The notice is dropped when the settings no longer allow it, when the conversation left the team, or when the unanswered run is no longer the one screened, compared by message id and text. With nothing left unanswered (a person answered) the job ends. With a run that changed and is still unanswered (Chatwoot has a newer message, whose webhook may not have been processed yet) the job runs again at once from the same bound, so the earlier messages are still answered for. The same words from a newer message are a different run. The same happens when the contact gate's configuration or the conversation's contact changed meanwhile: the allow was given under another policy or to another person, and the job runs again through the gate. The settings are read once more right before the send, and that read is the one that counts: the text, the label and the labels off limits are the ones saved then. A notice switched off by then gives the reservation back and sends nothing, and a policy or a contact gate edited by then gives it back and screens the burst again. When what decides the verdict changed meanwhile (the input checks, the policy, the classifier or its judge, and nothing of the output direction or the other reviewers), the verdict is dropped and the job runs again at once under the new policy. An edit to the notice's own text, label or interval does not do that: those are simply the ones used from here.
9. Reserves the notice on the conversation row (`after_transfer_notice_pending_at`, with the newest message id in `after_transfer_notice_pending_after`) and sends `message` as the bot under a send id derived from the reservation. The id is opaque: the widget shows a message's attributes to the contact. The last statement before the send asks whether the job is still claimed under this run's token: a newer message that re-armed the row since the reservation has its own screening coming, and the old verdict gives the reservation back and sends nothing. Then it posts the private note with the categories and the judge's rationale (or its scores), merges the label inside the conversation's label queue (asking again whether the reservation holds between the read of the labels and the write), and only then stamps `after_transfer_notice_at` and clears the reservation. A second run that screened the same burst loses the reservation and sends nothing.

## A reservation nobody settled

A run can die between the reservation and the stamp, and a send can fail in a way that does not say whether Chatwoot created the message. The reservation is not proof of delivery, so the next run decides by asking Chatwoot, before it asks anything else. This comes first because a notice that landed is the newest reply on the conversation: nothing is unanswered any more, and no screening would ever come back to it.

- Younger than 60 seconds: another run may be sending. The job is rescheduled to the end of that minute and counts the wait (`sendWaits` on the row).
- Older: Chatwoot is asked for the messages after the reservation's boundary, oldest first, in batches of 100, looking for the reservation's send id and its note's. A send that landed is right after the boundary, however far the conversation moved on since. For the send, the walk ends at the end of the history or at a message more than 15 minutes later than the reservation. Once the send is found, the walk goes on for the note to the end of the history, up to 50 batches further: a recovery may have posted it hours later and died before the stamp.
- The send is there, and the reservation is another agent's (`after_transfer_notice_pending_agent_id`, the inbox was rebound before it was settled): it is stamped, so the interval counts, and nothing of this agent's is added, neither note nor label nor line.
- The send is there: the notice landed. The run posts the note if it is missing, merges the label, writes the notice line with `recovered: true` and stamps it, whatever the settings say by now. The verdict died with the run that sent it, so this note names no category. If the interval already ran out since that notice, the job goes on to screen what the customer has unanswered now.
- The walk ended without it: the send never went out. The reservation is cleared and the burst is screened like any other. After three waits on the same burst the job gives up instead, with an error on stdout, so a send that keeps vanishing does not cost a judgement a minute.
- The notice was found and its note was not, as far as that walk goes: the note is posted.
- Five batches were read with no answer: it cannot tell yet. The run saves how far it read on the row and fails for the scheduler's retry, which goes on from there.

The stamp comes after the team's note for the same reason: a run that dies between the send and the note leaves the reservation standing, and the next one posts the missing note instead of leaving the team untold.

## `/reset`

A `/reset` on the conversation retires the screening job and clears the interval and any reservation, so a transfer in the next episode is not silenced by this one's notice. What a message newer than the command already armed (the command's delivery was late, or the customer wrote during its cleanup) is armed again from the command on, with the claim in flight retired like the rest. A claimed run asks whether it was retired before it reconciles, and the reservation's own write requires the scheduler row to be claimed under this run's token and not retired, so a run cannot reserve on a row the command just cleared, nor on one a newer message put back to waiting. Before each contact authorization request, after the last of them and after the ceiling's read it asks whether the row is still claimed under its own token, so a run a `/reset` retired, or a newer message superseded, forwards nothing more to the operator's endpoint and bills no judgement. The scheduler's signal reaches the authorization request in flight.

The command's message id is a fence too (`reset_at_message_id`). A message at or below it arms nothing, however late it shows up (a delayed flush, a transcription), the spans a row was armed with before it are dropped, and a run reads no message behind it. Before the send, before the note and inside the label queue it asks once more whether the row still holds its reservation.

## A run past its deadline

The handler takes the scheduler's signal. Once the deadline or a shutdown aborted it, the Chatwoot client stops answering, and the run stops before the judge (asked again after the ceiling's read), before the reservation and before each write that follows the notice. A note or a label interrupted by it leaves the reservation standing, so the retry finds the note by its id or posts it.

A clean verdict sends nothing, notes nothing and labels nothing.

A person's recent reply does not hold the notice. Someone who answered ten minutes ago may have left, and the fixed text does no harm with a person present. Only the interval limits it.

Status and assignee are never changed, and the agent's own model is never called.

## Failures

- **The judge could not answer.** Nothing is sent. The gate writes its usual `guardrail` line (`status: "error"`, level `warn`) on the conversation, and the job fails for the scheduler's retry, up to its attempt budget. A judge that never ran (no key, a model that will not build) is not retried.
- **The send failed.** When Chatwoot provably created nothing (a 400, 401, 403, 404, 405 or 422, or no token), the reservation is given back and the job retries. Any other failure may have landed with the answer lost, so the reservation stays and the retry reconciles it by send id, as above.
- **The note or the label failed.** The customer already has the notice. The failure is logged and the job ends. A label write called off while it waited in the conversation's label queue is not a failure: the reservation stays, and nothing is stamped.

## Log lines

A trip and a judge that could not answer write the gate's `guardrail` line with `direction: "input"`. A screening that ran and approved writes `detail: { direction: "input", afterTransfer: true, outcome: "clean" }`, with no text on it. A notice that went out writes one more: `stage: "guardrail"`, `detail: { direction: "input", afterTransfer: true, outcome: "notice_sent", noted, labeled?, recovered? }`. A refused contact writes the `contact_auth` line, and a tenant over its ceiling the spend ceiling line.

## Limits

- The Chatwoot inbox only. The client channel and the playground have no transferred state to screen.
- The screening reads the message alone, without the input direction's context window.
- An audio message with no transcription and an image carry no text, and are not screened.
- The notice is not signed with the agent's signature: it is the operator's text as written.
