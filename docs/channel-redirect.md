# WhatsApp → website-chat redirect (`channel-redirect`)

Use the **official WhatsApp Cloud API** only as an entry door: a lead who messages WhatsApp gets a fixed
(no-AI) auto-reply with a link to the customer's website chat (a Chatwoot **web widget**), and the AI
serves the conversation **there**, where messages have no per-message WhatsApp cost. The widget
conversation is merged onto the same contact, so it is one continuous history across both channels.

The whole feature is **per-agent** (`agent.settings.channelRedirect`) and configured from the agent
editor's **Redirect** tab. This repo provisions **nothing** on Chatwoot for it — the two inboxes are
created and wired **manually** in Chatwoot, then selected in the tab (see setup below).

## Runtime flow

```
Lead → [WhatsApp entry inbox] → webhook: redirect gate (NO AI)
   │  • sets the contact identifier (fzwa:<chatwootContactId>)
   │  • mints a single-use token on Chatwoot (carries {identifier, cloned message}, fixed 24h TTL)
   │  • replies with the fixed redirectMessage, {link} = <website_url>#cw_redirect=<token>&cw_open=1
   │  • records redirectSentAt/redirectCount (one-shot + cooldown)
   ▼
Lead clicks → customer site (website_url) → patched widget SDK reads #cw_redirect
   │  • POST /api/v1/widget/redirect_token — resolved SERVER-SIDE (single-use, burns the token):
   │      – identifies the contact (hmac_verified) → MERGE onto the WhatsApp contact
   │      – FIRST time: creates the widget conversation + injects the cloned message (agent answers it)
   │      – RE-ENTRY: resumes the contact's existing conversation, injects NOTHING
   │  • widget opens on the thread
   ▼
AI serves the conversation in the widget (no per-message cost). Re-entries always resume the same thread.
```

Key module files: `src/modules/channel-redirect/` (`service.ts` config reader, `gate.ts` the runtime
gate, `link.ts` the token link, `followup.ts` the cross-channel follow-up, `cross-link.ts` the on-merge
conversation link). The gate is called from
`src/modules/chatwoot/webhook.ts` (a sibling of the test-mode / availability gates). `runAgentNudge`
(`src/graph/nudge.ts`) is the proactive-send engine reused by the follow-up.

### Token, expiry and resends

- The link carries **only** a short single-use token in the URL **fragment** (`#cw_redirect=…`): no
  identity, no PII, no hmac. A fragment never reaches the site's server or the `Referer` header.
- The token is stored in Chatwoot's Redis with a fixed **24h TTL** (`REDIRECT_LINK_TTL_SECONDS`),
  **decoupled** from the resend cooldown: a lead often opens the WhatsApp link hours after receiving it,
  so the link's life must not shrink with a short cooldown. If a lead does hold a genuinely expired link,
  the resolve endpoint returns `404 invalid_token` and the widget falls back to a normal (anonymous /
  cookie) session — no merge, no cloned message — so re-messaging WhatsApp (or the WhatsApp follow-up)
  re-sends a fresh link (up to `maxResends`).
- Merge is by **identifier** (`fzwa:<chatwootContactId>`): the gate stamps it on the WhatsApp contact
  before minting, and the resolve endpoint marks the widget contact_inbox `hmac_verified`. That
  `hmac_verified` flag is what makes Chatwoot resume the contact's conversation across sessions/devices
  (`Api::V1::Widget::BaseController#conversations` → `conversations.last`), so re-entry never forks a new
  conversation.
- **The identifier is settled per contact, and then kept.** Before minting, the gate reads what the
  WhatsApp contact carries. If it is already `fzwa:<X>` (or a moved value, below) it is kept as is and
  nothing is written: a live token was minted for it, and links outlive the resend cooldown by design
  (24h), so re-deriving a value on each delivery would detach the one issued minutes ago.
- **A held identifier is answered by taking a different one.** `identifier` is unique per Chatwoot
  account, so if any other contact holds `fzwa:<X>` the stamp is refused with
  `422 Identifier has already been taken`, and with a fixed value every later redirect for that lead
  fails the same way, permanently and in silence. The gate stamps `fzwa:<X>:<8 random hex>` instead and
  mints the token for **that** value. The old one is abandoned where it sits: whoever holds it keeps
  it, inert, because this side never asks for it again.
  - A contact that moved keeps its value **even if the base later becomes free**, for the same reason
    it is kept at all: a token is out there carrying it.
  - Unification still happens through the normal path: the widget identifies with whatever the token
    carries, and Chatwoot merges that contact onto whoever holds it, which is the WhatsApp contact.
  - Squatting stops working, because an identifier that does not exist until it is minted cannot be
    claimed in advance.
  - The read-then-write is serialized per contact (process-local), so two deliveries arriving together
    cannot mint two different suffixes and leave one of the links pointing at a value the contact no
    longer holds.
  - Nothing about the other contact is read, trusted or written. That is deliberate: this API has no
    way to answer "who holds exactly this identifier" (`/contacts/search` matches a substring across
    four fields, 15 rows a page; `/contacts/filter` is exact but case-insensitive, paged the same way,
    and its base narrows to `contact_type: 'lead'` once `crm_v2` is on) and no conditional write, so
    any repair aimed at the holder rests on an answer that can be wrong or stale.

### Cross-conversation link (on merge)

The two conversations of one redirected contact (WhatsApp entry + website chat) are linked the first
time the widget conversation receives an inbound after the merge (`cross-link.ts`, watermarked by
`Conversation.redirectLinkedAt` so it runs exactly once). Wired in the webhook BEFORE the test-mode
gate, it:

- **Propagates test-mode activation** from the WhatsApp sibling: a `/teste` given on the WhatsApp side
  carries over to the widget conversation, so an operator testing the flow does not re-activate in the
  chat. Only in test mode; production is unaffected.
- **Posts cross-link private notes** on both sides (operator-only), each pointing at the other
  conversation's dashboard deep link (`<base>/app/accounts/<acct>/conversations/<display_id>`), so
  whoever picks up either channel sees the continuous history. Best-effort; the watermark is set
  regardless, so a transient failure never re-spams.

### Which conversation is the episode's WhatsApp half

The WhatsApp entry half of a widget conversation's episode is read, never inferred. The fork's token resolve writes the origin (`redirectOriginDisplayId`) onto the widget conversation at the one moment both halves are known together, and it reaches us on the webhook payload. Every inference about that event is wrong in some case: recent activity is not the funnel (writing into an old entry conversation makes it the latest), the most recent `redirectSentAt` can name a link that was never clicked, `/reset` clears that anchor without revoking the link already sent, and uniqueness on the inbox proves uniqueness, not origin. The consumers act on the answer destructively (the closing RESOLVES the conversation it names), so the most-recently-active predicate survives only as a fallback for episodes and Chatwoot instances that never stored an origin. A null origin means two different things, told apart by the pairing's version mark (`chatwootRedirectOriginAt`): with no mark, nobody ever told us and the fallback applies; with a mark, the fork stated the episode has no WhatsApp half, and there is no sibling at all. Only the mark's nullness is ever compared, never its value, because it advances on every payload that states a pairing, including the same one. A Chatwoot too old to send `updated_at` stamps no mark, so its stated clear degrades to the fallback.

### A person attending ends the sequence

A webhook that shows a person attending either conversation retires the sequence on arrival (`retireAttendedRedirectFollowUp`), so a visit that starts and ends between two stages counts. It decides on the mirrored row, which is ordered by version, so a late webhook of a visit already over leaves a newer sequence alone, and it reaches the chat from the WhatsApp conversation through the pairing the sequence was armed with. The stages do not depend on that webhook: before each stage, before each advance and before the closing claims anything, both conversations are read from Chatwoot (`attended.ts`), and the mirror answers only when Chatwoot does not. What neither can see is a visit that starts and ends between two stages without any of its webhooks arriving before it is over. A person is attending when the conversation is `open`, or assigned to a person and not resolved. On either conversation, that ends the sequence for good: no message goes out, neither conversation is resolved, and the person leaving does not bring it back. Only a new message from the customer in the chat arms it again, and not while a person is still attending: a message sent then arms nothing and retires what was armed. A chat already resolved ends the sequence too: the live read mirrors the resolution and runs its hooks on the spot, so the webhook that would have cancelled the sequence finds no transition, and the stage that asked is the one that has to stop. Once a stage's message is out, a failure to read who holds the conversations advances the sequence instead of failing the job, whose retry would send the message again. When the chat itself is resolved, only the WhatsApp conversation is asked about, because whoever attended the chat ended it: a person on WhatsApp keeps it open and gets no closing over them. Chatwoot does not say who resolved a conversation, so a chat its own automation closes under a person reads the same as one the person closed.

### The closing, at most once

The closing (message on both conversations, both resolved) is delivered at most once per episode through a CAS on `Conversation.redirectClosedAt`. Two callers reach it: the ladder's last stage, which holds a job whose claim token it can re-ask, and the resolve trigger, which comes straight from a webhook with no job. `/reset` clears `redirectClosedAt` so the funnel can be tested again, which means a null watermark cannot tell "never closed" from "just reset". The resolve trigger therefore compares `lastInboundAt` (cleared by the same reset) between its read and its claim, and does not claim at all when it is null. The claim also requires the origin read at the top to still be the stored one, so a re-entry accepted mid-run stands the run down instead of sending the goodbye to a thread no longer paired. After the claim, the job (when there is one) is asked last before the sends, and the claim itself is re-read before each of the two sends; a stand-down releases the claim (CAS'd on the instant it wrote), while a claim lost to another run is never released. Once the first goodbye has left, nothing stops the second: a half-closed episode is worse than a rare duplicate. When the agent's proactive limit is on, its count sits between those fences and the first goodbye, so the claim and the job are asked once more after it (graph.md, "Proactive limit").

### The ladder's retirement

A change of pairing retires the REDIRECT_FOLLOWUP ladder armed for the previous episode, because clearing the row's watermarks frees the next episode's one-shots and does nothing about work already armed: a worker that already read its sibling passes every fence it has left, and the retirement is the one signal that reaches a run already claimed. The retirement runs inside the mirror's transaction under a savepoint, since a statement Postgres rejects aborts the whole transaction at the server and every later statement then fails with `current transaction is aborted`, whatever the JavaScript caller did with the rejection; a plain catch would turn a degradation into a rollback. When the retirement cannot run, the new pairing is held back with it: committed over a ladder that could not be retired, that ladder would re-read the pairing and run the previous episode's schedule against the new one, a nudge and a resolve on a conversation that just started. Nothing is lost, because every later payload for the conversation restates the pairing and the version mark has not moved, so the next delivery applies both together. The dedupe key names the conversation, not the episode, and the arm keys off the widget inbox without reading the pairing, so a delivery whose retirement was rejected can still arm the new episode's ladder, and the next successful retirement would take it too; nothing re-arms it, since the cross-link that reads `redirectLinkedAt` only runs on an inbound event and the lead just redirected has stopped talking. The job therefore carries the episode it was armed for and a retirement keeps its own. A payload with no episode on it is the previous episode's by construction.

## Manual setup (once per instance)

### 1. Chatwoot — create the website-chat (web widget) inbox

1. **Inboxes → Add Inbox → Website.** Set the **Website URL** to the exact page where the widget is
   embedded (this is where the redirect link lands — it must be a real, reachable page).
2. Recommended: enable **HMAC** (`hmac_mandatory`) on the inbox for defence in depth. The token resolve
   does not depend on it, but it blocks other unauthenticated identify attempts.
3. **Remove the "We are away" state.** The widget shows *"We are away at the moment"* whenever no human
   agent is online (a bot inbox has none). Enable **Business Hours** on the inbox and mark it open (24/7,
   or your real schedule): `isAvailable = isOnline || (workingHoursEnabled && isInWorkingHours)`, so 24/7
   hours make it always available and the away banner disappears.
4. Embed the widget's script snippet on the customer's site (Chatwoot gives it under the inbox's
   *Configuration → Installation*). The site must run the **patched SDK** (the fazer.ai Chatwoot fork:
   the widget reads `#cw_redirect` and resolves it) — the stock Chatwoot SDK ignores the token.

### 2. Chatwoot — the WhatsApp entry inbox

Use the existing **official WhatsApp Cloud API** inbox (`Channel::Whatsapp`, provider `whatsapp_cloud`).
Bind it to the agent under the agent editor's **Channels** tab (the persona bot must answer it so the
webhook reaches the gate).

### 3. fazer.ai agents — sync + configure the agent

1. Under **Channels**, sync the instance's inboxes so both inboxes appear.
2. Open the agent → **Redirect** tab → enable it, then:
   - **Entry (WhatsApp):** pick the official WhatsApp inbox (the paid one).
   - **Website chat:** pick the web-widget inbox you created in step 1.
   - **Redirect message:** the fixed WhatsApp auto-reply; it **must** contain `{link}` (the per-lead link
     is interpolated there).
   - **Resend interval / max resends:** a value + unit picker (the re-send cooldown only; the link itself has a fixed 24h TTL).
   - **Follow-up:** the cross-channel chase (chat → WhatsApp → closing), on by default with a short
     cadence (15 min in the chat, 60 min on WhatsApp) and a value + unit picker per stage.

The redirect only fires for the selected entry inbox, and only if the feature is enabled. While it is
enabled, the **generic inactivity follow-up** (`agent.settings.followUp`) is suppressed for both the entry
and widget inboxes — the redirect owns the re-engagement for those conversations, so the two never
double up (enforced in the followups sweep + handler).

That suppression is surfaced to the operator, so the follow-up config never reads as active where it does
not run: the agent editor's Behavior tab shows a callout in the Follow-up section when Redirect is on (the
config stays editable, since it still applies to the agent's *other* inboxes), and a redirect-managed
conversation's detail (`getConversationDetail` → `followUp.managedByRedirect`) replaces the never-firing
generic estimate with a redirect indicator: the pending `REDIRECT_FOLLOWUP` on the widget side
(`followUp.redirectNext = { stage, runAt }`), or a "handled by Redirect" note on the entry side.

## Transports

`agent.settings.channelRedirect` is an opaque settings block: REST v1 (`PUT /agents/:id`) and MCP
(`agent_settings_set`) accept it as-is; the editor's Redirect tab is the primary UI. The config reader
(`readChannelRedirectConfig`) is the single source of defaults + clamping.

## Chatwoot fork side

The widget patch and the two endpoints live in the fazer.ai Chatwoot fork (not this repo):

- `POST /api/v1/accounts/:id/redirect_tokens` (admin) — mints the token, returns `{ token, expires_in,
  website_url }`.
- `POST /api/v1/widget/redirect_token` (widget) — resolves + burns the token, does the identify + merge +
  resume-or-create, injects the cloned message only on create.
- Widget SDK reads `#cw_redirect` from the fragment, strips it from the URL, and asks the widget to
  resolve it on load.

## Caveats

- The **WhatsApp entry inbox is not hard-checked** to be `whatsapp_cloud` at runtime — the gate keys only
  on the selected inbox id + `enabled`. The editor warns when the selected entry channel has no
  per-message cost (redirecting it saves nothing).
- If the widget inbox has **no Website URL** set in Chatwoot, the gate cannot build the link and falls
  through (`misconfigured` → the lead is served on WhatsApp as a fallback rather than dead-ended).
- The `Inbox.webWidget` column and `writeWebWidgetBlob` are legacy from the removed provisioning path and
  are no longer read; `website_url` now comes back from the mint call.

## Where the orphan contact comes from, and why identity cannot come from the identifier

`ContactIdentifyAction` (upstream) decides by identifier: it **merges** the visitor into the contact holding the value, and **assigns** the value to the visitor when nobody holds it. That second half is what creates the `fzwa:` orphan — the value is derived from a sequential id and belongs to ONE contact, so handing it to a browser session leaves the lead with two contacts, and the second one squats the identifier every later redirect needs. PR #272 recorded that it could not reproduce how the identifier ended up on the other contact; this is that branch. Reproduced by RSpec and then live (A/B against a real Chatwoot): without the fix, 2 contacts with the visitor holding the lead's `fzwa:`; with it, 1.

**The proof of identity comes from the mint, never from the identifier.** `POST /api/v1/accounts/:id/redirect_tokens` is authenticated per account: the caller names `contact_id`, the token payload stores `identified_contact_id`, and resolve merges into that contact. The token is single-use, server-side, and the widget never reads it.

Three traps that apply to any future change to that endpoint:

1. **`contact_id` is optional on purpose.** Without it the endpoint keeps the old contract — a pre-authenticated deep link that CREATES a new identity (a CRM handing over `crm-user-42`, say). Making the rule mandatory breaks that use.
2. **"This browser is already somebody" is THREE fields**, the same ones `ContactIdentifyAction` merges on: `identifier`, `email`, `phone_number`. Asking only about the identifier reads a pre-chat contact as anonymous, and anonymous is the only kind that branch can consume — the customer becomes the mergee and is destroyed.
3. **A refused write dirties the in-memory object.** A non-bang `update` that fails on uniqueness leaves the attempted value on the attribute, and `Message.create!(sender: @contact)` re-runs the validation and answers **422**, so the lead never enters the chat. `restore_attributes` closes it.
