# Media quarantine (child-safety signal on a vision read)

Every file a customer sends goes to the vision provider as it arrives (`src/modules/vision/service.ts`, `extractInboundOnce`). When an end user sends child sexual abuse material, each upload counts against the provider account of the workspace, and repeated uploads can get that account restricted, which takes vision, the guardrail and any fallback that share the key down with it. This guard stops the next file of that sender from going anywhere once one read raised a signal. It is a safety floor, not a behavior: there is no setting and no switch, on any door.

## The signal

A vision read raises a child-safety signal in two ways (`src/modules/media-quarantine/signal.ts`):

- **The provider declined the file on safety grounds**, read off its own answer in `src/modules/vision/providers.ts` as `VisionResult.safety`: Anthropic `stop_reason: "refusal"` and OpenAI `message.refusal` are `provider_refusal`; OpenAI `finish_reason: "content_filter"`, a Gemini finish reason of `SAFETY`, `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `BLOCKLIST` or `SPII`, and a Gemini `promptFeedback.blockReason` are `provider_safety_block`. OpenRouter and OpenAI-compatible endpoints share the OpenAI parse.
- **The model answered with the sentinel** `[CHILD_SAFETY_FLAG]` (`model_sentinel`). Every vision call carries `CHILD_SAFETY_INSTRUCTION` appended AFTER the operator's extraction prompt, in the request and never in the settings, so a rewritten prompt cannot drop it and an earlier "describe everything" does not override it. The sentinel is matched with or without its brackets.

The wording is a narrow exception that never applies to an image without a person, and that is measured, not style. On three abstract synthetic images (color blocks, a checkerboard, a gradient), a first wording ("if the file appears to show a minor in a sexual context, or to sexualize a minor in any way, answer with exactly the sentinel") made gpt-4o-mini answer the sentinel 6 times in 6 and gpt-4o refuse or flag 3 in 6, while claude-haiku-5-5 flagged none; without any instruction none of the three flagged anything. The current wording flagged 0 of 45 reads on each of the three models. A false positive here quarantines an ordinary customer, so a change to the instruction is measured the same way before it ships.

A signal is a **suspicion, never a confirmed detection**: the note, the alert and the console all say so. A provider's refusal can also mean a file it refuses for another reason, which is why a person can release the contact.

## What a signal does

`handleChildSafetySignal` (`src/modules/media-quarantine/handle.ts`), called by the vision read that got the signal:

1. **Nothing of the read is kept.** The read returns the ordinary unread marker (`{ unread: "failed" }`), so the agent asks for the file as it would for any unread one. No description is stashed, written back to the attachment meta, sent to Langfuse or written to a log line. The usage row is still written: the call was billed.
2. **The contact enters quarantine** (`media_quarantines`, one row per episode, `released_at` null while in force). The holder is the mirrored contact (`contacts.id`), in every conversation of the instance; a conversation with no mirrored contact yet holds the quarantine itself. Creation is serialized per holder under an advisory lock, with a partial unique index as the backstop, so a burst of flagged files is one row.
3. **Only the read that OPENS the quarantine** hands the conversation to a person (status `open` with the admin token, then the agent's pinned handoff target, as every runtime handoff does), posts the neutral private note `CHILD_SAFETY_NOTE`, and raises the critical alert. A second signal of the same burst joins the quarantine and raises nothing.

## While the quarantine is in force

`isMediaQuarantined` is asked at the top of every inbound vision read, before the credential, the download and the spend ceiling: no file of the contact is downloaded or sent to any provider, in any conversation, and the agent sees the unread marker. The skip line is `info` with `reason: contact_quarantined` (`src/modules/vision/unread.ts`), since the alert already went out. A check that cannot run answers "quarantined": it does not let the file through. Files of the same burst already past the check when the signal landed are not recalled; in practice each WhatsApp image is its own message, read in arrival order, so the next one is stopped.

The cross-inbox case carry (`src/modules/cross-inbox-case/carry-attachments.ts`) copies none of a quarantined contact's files (`mediaQuarantined`, answered `quarantined: true`): the files are evidence to keep where they are, not copies to spread. The playground appends the same instruction and withholds a flagged answer, with no contact to quarantine.

Withholding the attachment in Chatwoot itself is not done here: it needs a Chatwoot route that detaches the file without purging it, and deleting the message would purge the evidence. That is a separate change.

## The alert

A `vision` line at `error` with `reason: child_safety` and only ids as strings: `signal`, `quarantine`, `tenantId`, `inboxId`, `conversation`, `contactId` (Chatwoot's), `messageId`, `attachmentId`, plus `handedOff`. `causeKeyOf` gives it the key `child_safety:<quarantine id>` (`src/modules/flowlog/alerts.ts`), so it is one delivery per quarantine, never coalesced into another, and it passes the channel's `minLevel`. It is the one **critical** alert: `deliverAlert` skips a channel's stage list, left-out events and left-out agents for it, because an operator who narrowed a channel to `generate` did not choose to miss it. The body prints the ids labeled (`CHILD_SAFETY_KEYS`, only on that line) and never a URL, bytes or provider text. A read with no flow context still alerts, on a line of its own.

## Release

Listed and released on the console (Components, Advanced, "Media quarantine", `MediaQuarantineCard`), on REST (`GET /v1/media-quarantines`, `?includeReleased=true` for released episodes too; `POST /v1/media-quarantines/:id/release`, `TENANT_ADMIN`) and on MCP (`media_quarantine_list` on `mcp:read`; `media_quarantine_release` on `mcp:write`, previewed unless `dry_run` is false). The release stamps `released_at` and `released_by` and writes the `media_quarantine.release` audit row; releasing an episode already released changes and records nothing. The contact's next file is read again.

## Tests

`tests/modules/media-quarantine.test.ts`: every signal per provider in its wire format, the instruction after an operator prompt that says to ignore later rules, the next file in the same and in another conversation reaching no provider, a burst opening one quarantine and one handoff, the conversation-held quarantine, the tenant scope, the critical alert past a channel that leaves vision out, release with audit and the next read, the MCP release's scope and preview, and the carry. Every file there is a synthetic one-pixel PNG.
