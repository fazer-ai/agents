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

It is written by REST (`PATCH /v1/agents/:id`), by MCP (`agent_settings_set`) and in the console, in the Guardrails tab, inside the input section.

The notice borrows the input screening, so it runs only with `guardrails.enabled` and `guardrails.input.enabled` both on. The block can be stored with either off, and the console then says which one is missing.

## When it runs

A new customer message meets a closed ownership gate in two places, and both arm the same job:

- the webhook's gate, for a message that arrives after the transfer.
- the debounce flush's gate exit, for a burst that was waiting when the transfer landed.

A screening is armed when the conversation is `open` and no bot is its assignee (a person holds it, or nobody does), the agent is enabled and not in monitoring, and the notice is active. A conversation that is `pending` under another bot, resolved or snoozed is not a transfer, and arms nothing.

The job is `AFTER_TRANSFER_SCREEN`, one row per conversation (`after-transfer:<instance>:<conversation>`). Each new message pushes it forward by the agent's debounce window, so a burst is judged once.

## What the job does

1. Asks again everything the arming asked: the wait is long enough for the operator to switch the notice off or for the conversation to come back to the bot. An agent in test mode whose conversation never activated it stays silent here as everywhere else.
2. Stops if a notice went out on this conversation less than `intervalMinutes` ago. Nothing is screened inside the interval, which is the bound on what the notice costs.
3. Reads the conversation live from Chatwoot and stops unless it is still with the team.
4. Reads the latest page of messages and takes the customer's unanswered run: the incoming messages at the end, back to the last message somebody sent the customer. Private notes and activity lines do not end the run. A voice note counts by its transcription when Chatwoot carries one. At most the 10 newest are read.
5. Screens that text with the input direction's own checks, policy and judge (chat model or classification API). What a trip does is replaced: the input `action` does not apply, and `onFailure: "hold"` does not either, because the conversation is already with the team.
6. On a trip, claims the interval on the conversation row (`conversations.after_transfer_notice_at`), sends `message` as the bot, posts the private note with the categories and the judge's rationale (or its scores), and merges the label. A second run that screened the same burst loses the claim and sends nothing.

A clean verdict sends nothing, notes nothing and labels nothing.

A person's recent reply does not hold the notice. Someone who answered ten minutes ago may have left, and the fixed text does no harm with a person present. Only the interval limits it.

Status and assignee are never changed, and the agent's own model is never called.

## Failures

- **The judge could not answer.** Nothing is sent. The gate writes its usual `guardrail` line (`status: "error"`, level `warn`) on the conversation, and the job fails for the scheduler's retry, up to its attempt budget. A judge that never ran (no key, a model that will not build) is not retried.
- **The send failed.** The interval claim is given back and the job retries.
- **The note or the label failed.** The customer already has the notice. The failure is logged and the job ends.

## Log lines

Each screening writes the gate's `guardrail` line with `direction: "input"`. A notice that went out writes one more: `stage: "guardrail"`, `detail: { direction: "input", afterTransfer: true, outcome: "notice_sent", noted, labeled? }`.

## Limits

- The Chatwoot inbox only. The client channel and the playground have no transferred state to screen.
- The screening reads the message alone, without the input direction's context window.
- An audio message with no transcription and an image carry no text, and are not screened.
- The notice is not signed with the agent's signature: it is the operator's text as written.
