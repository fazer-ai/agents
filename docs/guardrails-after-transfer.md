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
| `label` | A label merged into the conversation's labels when the notice is sent. `null` adds none. Up to 64 characters. |
| `intervalMinutes` | One notice per conversation in this interval, 1 to 1440. Default 30. |

It is written by REST (`PATCH /v1/agents/:id`), by MCP (`agent_settings_set`) and in the console, in the Guardrails tab, inside the input section. An imported agent whose bundle has the notice on with no text is stored with it off, and the import names `guardrails.input.afterTransfer.enabled` among the dropped values.

The notice borrows the input screening, so it runs only with `guardrails.enabled` and `guardrails.input.enabled` both on. The block can be stored with either off, and the console then says which one is missing.

## When it runs

A new customer message meets a closed ownership gate in two places, and both arm the same job:

- the webhook's gate, for a message that arrives after the transfer.
- the debounce flush's gate exit, for a burst that was waiting when the transfer landed.

A screening is armed when the conversation is `open` and no bot is its assignee (a person holds it, or nobody does), the agent is enabled and not in monitoring, and the notice is active. A conversation that is `pending` under another bot, resolved or snoozed is not a transfer, and arms nothing.

A delivery replayed only to repay its memory duty arms nothing: its first pass already did.

The job is `AFTER_TRANSFER_SCREEN`, one row per conversation (`after-transfer:<instance>:<conversation>`). Each new message pushes it forward by the agent's debounce window, so a burst is judged once, and never past `debounce.maxWindowSeconds` counted from the burst's first message, so a customer who keeps typing does not keep the screening from running. The row carries the agent that armed it. The kind is traffic-proportional in the scheduler ([`scheduler.md`](scheduler.md)): it is claimed by the traffic drain, ranked with the recoveries, and never takes the fixed-rate batch from a reminder.

## What the job does

1. Asks again everything the arming asked: the wait is long enough for the operator to switch the notice off or for the conversation to come back to the bot. An agent in test mode whose conversation never activated it stays silent here as everywhere else, and a redirect pair is activated by either half. An inbox bound to another agent since the arming ends the job.
2. Stops if a notice went out on this conversation less than `intervalMinutes` ago. Nothing is screened inside the interval, which is the bound on what the notice costs.
3. Reads the conversation live from Chatwoot and stops unless it is still with the team. A response that does not state the assignee is unreadable, and the job retries.
4. Reads the latest page of messages and takes the customer's unanswered run: the incoming messages at the end, back to the last message somebody sent the customer. Private notes, activity lines and reactions from either side do not end the run. A voice note counts by its transcription when Chatwoot carries one, and an email by its subject and its body. At most the 10 newest are read.
5. Asks the contact authorization gate, rule and endpoint, when the agent has one ([`contact-auth.md`](contact-auth.md)). Anything but an allow ends the job: a contact the agent refuses is not sent to the judge and gets no notice. The asking carries no message text, and it is this conversation's own: two conversations of one contact are two questions.
6. Asks the inbox spend ceiling ([`spend-ceiling.md`](spend-ceiling.md)), when the screening would reach a provider at all: with no check and no policy to ask about, or with no key, the gate answers on its own and the budget is not blamed. Over the ceiling nothing is screened, and the ceiling's own line says so, once per burst.
7. Screens that text with the input direction's own checks, policy and judge (chat model or classification API). What a trip does is replaced: the input `action` does not apply, and `onFailure: "hold"` does not either, because the conversation is already with the team.
8. On a trip, asks steps 1 to 4 again, since the authorization and the judge took their time. The notice is dropped when the settings no longer allow it, when the conversation left the team, or when the unanswered text is no longer the one screened: a person answered, or a newer message armed its own screening. When what decides the verdict changed meanwhile (the checks, the policy, the judge), the verdict is dropped and the job runs again at once under the new policy. An edit to the notice's own text, label or interval does not do that: those are simply the ones used from here.
9. Reserves the notice on the conversation row (`conversations.after_transfer_notice_pending_at`), sends `message` as the bot under a send id that names the reservation, then stamps `conversations.after_transfer_notice_at` and clears the reservation. Then it posts the private note with the categories and the judge's rationale (or its scores), and merges the label inside the conversation's label queue. A second run that screened the same burst loses the reservation and sends nothing.

## A reservation nobody settled

A run can die between the reservation and the stamp, and a send can fail in a way that does not say whether Chatwoot created the message. The reservation is not proof of delivery, so the next run decides by asking Chatwoot, before it asks anything else. This comes first because a notice that landed is the newest reply on the conversation: nothing is unanswered any more, and no screening would ever come back to it.

- Younger than 60 seconds: another run may be sending. The job is rescheduled to the end of that minute and counts the wait (`sendWaits` on the row).
- Older: the conversation's messages are walked back, page by page, looking for the reservation's send id. The walk ends at the top of the history or at a message more than five minutes older than the reservation.
- The send is there: the notice landed. The run stamps it, posts the note if it is missing, merges the label and writes the notice line with `recovered: true`, whatever the settings say by now. The verdict died with the run that sent it, so this note names no category.
- The walk ended without it: the send never went out. The reservation is cleared and the burst is screened like any other. After three waits on the same burst the job gives up instead, with an error on stdout, so a send that keeps vanishing does not cost a judgement a minute.
- The walk ran out of pages (10) first: it cannot tell. The job fails for the scheduler's retry and sends nothing.

A clean verdict sends nothing, notes nothing and labels nothing.

A person's recent reply does not hold the notice. Someone who answered ten minutes ago may have left, and the fixed text does no harm with a person present. Only the interval limits it.

Status and assignee are never changed, and the agent's own model is never called.

## Failures

- **The judge could not answer.** Nothing is sent. The gate writes its usual `guardrail` line (`status: "error"`, level `warn`) on the conversation, and the job fails for the scheduler's retry, up to its attempt budget. A judge that never ran (no key, a model that will not build) is not retried.
- **The send failed.** When Chatwoot provably created nothing (a 400, 401, 403, 404, 405 or 422, or no token), the reservation is given back and the job retries. Any other failure may have landed with the answer lost, so the reservation stays and the retry reconciles it by send id, as above.
- **The note or the label failed.** The customer already has the notice. The failure is logged and the job ends.

## Log lines

A trip and a judge that could not answer write the gate's `guardrail` line with `direction: "input"`. A screening that ran and approved writes `detail: { direction: "input", afterTransfer: true, outcome: "clean" }`, with no text on it. A notice that went out writes one more: `stage: "guardrail"`, `detail: { direction: "input", afterTransfer: true, outcome: "notice_sent", noted, labeled?, recovered? }`. A refused contact writes the `contact_auth` line, and a tenant over its ceiling the spend ceiling line.

## Limits

- The Chatwoot inbox only. The client channel and the playground have no transferred state to screen.
- The screening reads the message alone, without the input direction's context window.
- An audio message with no transcription and an image carry no text, and are not screened.
- The notice is not signed with the agent's signature: it is the operator's text as written.
