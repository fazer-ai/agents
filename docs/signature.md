# Signature (the operator's, never the model's)

A closing line the operator configures once and the agent never writes: `Alex, Minha Empresa` on every reply, on every channel the agent answers on. Per agent, **off by default** (`enabled: false`), configured in the Behavior tab.

It exists because asking the model for it does not work. Measured over three rounds of the same twelve real customer emails, `gpt-5.6-luna` with a prompt asking for a fixed two-line closing:

- **Glued to the last sentence** in 2 of 10 replies in the first round and 1 of 9 in the third. A prompt rewrite moved the failure without removing it.
- **Absent from every handoff**, 3 of 3. `handoff_to_human`'s schema describes the reply the customer receives, and the schema wins over the system prompt (the wording was "a brief reply to the customer" when this was measured; #662 made the argument required and rewrote it). That is the worst case rather than a cosmetic one: the model's own final text is blanked when a handoff ran (#158), so the tool's `customerMessage` **is** the message the customer receives.

A signature is also the kind of text that has to be identical every time, and anything the model writes varies.

## The vocabulary is Chatwoot's, and so are the bytes

The fork already stores per-inbox signatures — `inbox_signatures` (our own PR #226), with `message_signature`, `signature_position` and `signature_separator` — and applies them in the reply box with `appendSignature`. An operator who configures both should meet the same words and the same bytes in both places, so the field names, the values and the delimiters here are copied from it.

**None of that logic could be reused, and the reasons are worth writing down** so nobody re-opens the question:

- `inbox_signatures` is `belongs_to :user` with `UNIQUE (user_id, inbox_id)`. An agent bot is not a User, so it could not be stored there without a migration.
- The application is **frontend-only**: `appendSignature()` lives in `app/javascript/dashboard/helper/editorHelper.js` and runs in the reply box at send time. Rails never appends on the message-create path — the only backend reference outside storage is Captain's reply-suggestion service, which passes the signature to the LLM as context. A bot posting through the API goes nowhere near it, so doing it there would be a **port from JS to Ruby**, in a repo we rebase onto upstream.
- **And it could not be correct there.** A split reply is N balloons, which is N independent message-create calls. Chatwoot cannot know which one is the last of a turn, so it could only sign every balloon. That is now one of the two answers this feature offers (`frequency: "all"`), and it is the right one for a badge; but *which message closes a turn* is still knowledge only this runtime has, and it is the whole of `once`.

The defaults match too, `top` included.

## Settings

| field | values | default |
| --- | --- | --- |
| `enabled` | `true` \| `false` | `false` — the off switch |
| `text` | any text, multi-line, capped at 500 | `""` |
| `position` | `top` \| `bottom` | `top` |
| `frequency` | `all` \| `once` | read off `position`: `top` → `all`, `bottom` → `once` |
| `separator` | `blank` (`\n\n`) \| `--` (`\n\n--\n\n`) | `blank` |

**The switch is a switch, not an empty field** (#612). The first version made `text: ""` the only way to be off, which means turning the signature off destroys the text you would have to retype to turn it back on, and the text is the part that took thought to write. Every other block on the Behavior tab is a toggle over fields that keep their values. A stored block with text and no `enabled` reads as **on**, because that is what it meant when it was written; reading the absence as off would silently unsign every agent already configured.

Both answers are needed before a customer sees anything: `enabled` says whether to sign, `text` says what with. An enabled block with an empty text signs nothing, and that is not an error state, it is an operator who has not finished.

**The field seeds itself once.** The first time the switch goes on over an empty field, the editor fills it with `**{{nome_agente}}**`, the agent's own name in bold, which is the signature most operators write by hand. It only ever seeds an empty field: turning the switch off keeps what you wrote, and seeding over a kept text would hand it back with the other hand. The seed is the switch's suggestion, not your text, so turning the switch straight back off over it, untouched, gives back what the field held before (empty): on and off again is no change, and the tab is not marked as edited (issue #1440). The editor remembers the form the switch seeded, across the editor's tabs, and only that exact form is undone: once you edit the field (even typing the seed back), save, or reload, the text is yours and turning the switch off keeps it, as it keeps a seed you typed by hand.

## Position and repetition are the same decision

`position` alone was the first version's mistake (#616). A signature at the **bottom** is a farewell: said once, at the end, and repeating it on four balloons in ten seconds is worse than not having it. A signature at the **top** is a badge, and the question a badge answers, "who is talking to me", comes back on **every** balloon, because on WhatsApp each balloon is an independent message with its own notification, its own preview and its own forward. #599 offered `top` and then treated it as a farewell: on a three-balloon reply the customer read the agent's name once and got two anonymous messages after it.

Two more arguments, beyond the operator's own:

- **The fork's human signature already repeats.** `appendSignature` runs in the reply box at send time, so a human agent who sends three messages signs three. An agent signing once per turn is inconsistent with the person sitting next to it in the same conversation.
- A message read in isolation, a notification, a group, a forwarded e-mail, carries nothing that says who wrote it.

So `frequency` is a field of its own, and the two stay **independent**. The cross combinations are real: a badge only on the opening balloon is a legitimate choice for an operator who wants to introduce the agent once and then stop repeating itself.

**The default is read off the position**, `top` → `all` and `bottom` → `once`, and the same derivation answers a bag that never wrote the field. That makes it a **behaviour change on deploy** for an agent already configured with `position: "top"`: one signed balloon becomes all of them, with nobody touching the agent. Declared rather than discovered, and narrow because the feature is off by default and shipped the day before. The alternative, defaulting an old bag to `once`, would have every existing top signature keep doing the thing the operator reported as wrong.

**The value is refused at the write**, like `enabled`, and since #618 so are `position` and `separator`. The tie-breaker is what GET does: the API echoes the settings bag as it was stored, so normalising in the reader would leave the operator's client reading `"sempre"` on a field the runtime answered as `"all"`. The three domains live in one leaf module, `src/modules/signature/domains.ts`, read by the runtime reader, the write boundary and the MCP patch schema; before that each spelled its own copy and the boundary spelled one of three. A test asks the reader, by execution, that every allowed value round-trips and a value outside is replaced, so a domain that grows on one side only fails there. The refusal is per field and only for a value the write introduces or changes, compared by value, so a legacy row re-sent untouched still saves and the reader's normalisation stays for it.

**`all` and `once` are indistinguishable wherever one message is sent** — split off, the handoff's farewell on the proactive path, the follow-up, the playground. Those callers pass a one-element array, so the repetition cannot leak into a path that never splits.

## There is no per-channel switch, and the shape of the next version is why

The first design had a `channels` allowlist: "sign these channel classes". It was dropped before it shipped, because it answers only half of the operator's question. The other half is that **a closing written for e-mail is not the closing they want on WhatsApp** — a link and a two-line block on one, a short line on the other. The version that answers both is a signature **per channel**, which is exactly what the Chatwoot fork already does per inbox.

An allowlist is not a step toward that. It is a different field with a different meaning that would have to be migrated away, and in the meantime it lets an operator turn the feature on and see nothing, with an empty list as the second off switch next to the empty text. So the first version is **one text, on every channel**, behind one switch. If per-channel signatures are ever needed, they arrive as `signature.channels: { "Channel::Whatsapp": { text, position, separator } }` with this block as the default, and nothing configured today has to change.

## Module (`src/modules/signature/service.ts`)

- `readSignatureConfig(settings)` — the block, defaults applied, values of another shape dropped rather than carried (the bag is operator-editable through the REST API as well as the UI).
- `signatureFor(cfg, vars?)` — the signature for this turn, or null when `text` is empty, with the placeholders resolved. The playground calls the same function, because it is asking the same question.
- `alreadySigned(chunks, signature, whole?)` — the dedupe, asked of **the reply as it arose**, which the splitting caller has in hand and passes. Asking it of the chunks was a real defect twice over, and both halves came from review: a signature containing a blank line is cut by the same paragraph rule, so neither edge chunk holds all of it; and `splitReplyParts` **trims** every paragraph, so even a reassembly from the separators loses an indented line. There is nothing to reconstruct when the caller still has the original.
- `attachSignature(chunks, signature, cfg, whole?)` — pure, and the single spelling of the rule. Takes the **already-split** array and returns it with the signature on every chunk (`all`) or on the last one, or the first with `top` (`once`). `cfg` is the config object rather than three loose arguments so a caller cannot forget the frequency, which is the mistake that silently reverts the feature at one send site out of four.

## It attaches to a CHUNK, never to the text

This is the whole design, and it is not a detail. `splitReplyParts` cuts on `/\n{2,}/`, and **both separators contain `\n\n`**. A signature concatenated onto the reply before the cut therefore:

- with `blank`, becomes a **balloon of its own** — its own typing indicator, its own pacing delay, its own `deliveredBalloons`;
- with `--`, gives the customer a balloon whose **entire body is `--`**;
- at the `maxChunks` ceiling, is instead merged into the last paragraph, so **one configuration renders two different ways** depending on how long the reply happened to be;
- on an email inbox with split on, where each balloon is an email, produces **an email whose whole body is the signature**.

With `all` the dedupe becomes a **per-balloon** question, and it has to: `alreadySigned` asks about the reply as it arose, at both ends, which is right for `once` and wrong here, because a model that signed itself at the end would suppress the badge on every other balloon. The rule inside a balloon is unchanged, line boundary included.

**A signature the splitter took apart is the exception**, and it arrives in more than one shape: one containing a blank line is cut by the paragraph rule, one longer than `maxChars` is cut by the **sentence** rule with no blank line involved, and at the `maxChunks` ceiling the overflow is merged back with each paragraph trimmed and the original separator run kept. Review rounds 1, 3 and 4 each reported one of those, which is the signal that chasing them one at a time is the wrong shape: every one of them differs from what the model wrote only in **whitespace**.

So there is one question, asked through one normalisation. `alreadySigned`'s own two comparisons say which **end** of the reply carries a copy, exactly, on the reply as it arose; a reply the model never signed answers no to both, and that is what keeps all of this off prose. From each end that says yes, a walk goes inward over balloons that are still a suffix (or a prefix) of the signature once whitespace is collapsed on both sides, and stops at the first balloon that is not. That stop is how a balloon holding content **and** a fragment keeps its own signature: suppressing the signature on a balloon the customer reads as content is the failure this feature exists to prevent, so the worst case stays a second signature, never a missing one. **Both** ends are walked, because a model that opened and closed with the same line wrote two copies.

Two per-balloon checks finish it. The exact one covers a copy the walks cannot reach, in the **middle** of the reply, where no walk starts. The flattened one covers a whole copy that shares a balloon with prose, which the `maxChunks` merge produces by trimming the paragraphs and keeping the newlines between them.

**The normalisation for a single balloon keeps the line breaks**, and that was learned twice over. It drops indentation and blank lines, which is exactly what the merge introduces, and keeps every newline, which is what the merge preserves. It then matches the signature's own lines against a run at one **end** of the balloon, never in the middle, and only on a reply whose ends already say the model signed.

Each of those three is a failure someone reported. Collapse the breaks and the two-line signature `Alex\nSupport` becomes `Alex Support`, so the sentence "Alex Support can help with that." reads as already signed and the balloon goes out with no closing at all, which is #599's round-12 hole coming back through the other door. Match in the middle instead of at an end and any balloon that mentions the signature's words loses its own. Drop the gate and the comparison is asked of every balloon of every reply, where two lines of ordinary text, a short list or an address, are one coincidence away from the same outcome.

The trade behind every one of those decisions is the same, and it is the module's standing one: **a duplicate over a missing closing.** A second signature is visible and ugly; a balloon with none is the failure the feature exists to prevent.

**The consolidated retry carries a signature if and only if the balloons it replaces did.** Asking the balloons themselves is the only rule that cannot disagree with the decision the pass already made; handing the retry the whole original reply instead let the reply's opening copy answer for a remainder that merely starts with the same word, and the retry went out bare.

Whether the retry **already** carries a copy is a second question, and it is `attachSignature`'s own, asked of the retry's own text through the same normalisation. Reading it off the balloons does not work: the walk leaves every balloon of a multi-balloon copy alone, so an untouched balloon may hold a **fragment** rather than the whole closing, and a retry carrying only the fragment went out with no name on it.

**The consolidated retry is one message, so it carries one signature.** When a send fails and the remainder is retried as a single message, it is built from the *raw* balloons and signed once, not from balloons that already carry one each, which put the badge three times inside one body. And which message carries it does not change because a send failed: `once` with `top` whose first balloon already landed does not come back on the retry. The balloon **count** is the invariant repetition must not touch: `deliverReply` keeps `seps` aligned with `chunks` by index, so a signature that added or merged a balloon would misalign every pause after it.

It also answers the silent turn for free. A reply of only whitespace is truthy, so it passes the runtime's `if (!reply)` gate, and the splitter trims it to **zero** chunks — nothing is sent today. Attaching to a chunk that does not exist attaches nothing, where appending to the text would have made the signature a lone message in a turn where the agent said nothing.

## Which messages are signed

Which messages **of a signed turn** carry it is `frequency`, above. Which turns are signed at all is the rule below: there are thirteen sends in this runtime, and four are signed.

| signed | where |
| --- | --- |
| the reply | `deliverText` → `deliverReply` (`src/graph/runtime.ts`) |
| the handoff's closing line, reactive path | `deliverText` (same funnel, so byte-identical to the reply) |
| the handoff's closing line, proactive path | `src/graph/nudge.ts` |
| the proactive message (follow-up / nudge) | `src/graph/nudge.ts` |

The farewell is the same sentence from the same agent to the same customer on both paths, and signing it on one and not the other is the inconsistency an operator reports as a bug.

Not signed, each for a reason:

- **the slow-tool acknowledgement** (`src/graph/prepare.ts`) — mid-turn, so signing it would put two signatures in one turn;
- **the input-guardrail template, the spend-ceiling refusal, the channel-redirect texts and the API-driven send** — all the operator's own configured sentences, where whoever wrote the sentence already controls its closing;
- **the private note** — never customer-facing;
- **an audio reply.** A spoken "Alex, Minha Empresa" is noise, and the voice note's `transcribedText` should be the words that were actually said. The TTS branch in `deliverText` returns before the text one, so this falls out of the structure rather than needing a check.

## Idempotency, and what it does not catch

The guard is Chatwoot's own rule: `findSignatureInBody` asks `trimmedBody.endsWith(cleanedSignature)`. A **tail check, not containment** — containment reads a short signature that merely appears in the prose ("Alex" in a sentence about Alex) as one already written, and silently drops it.

**On a line boundary**, which is where this goes further than Chatwoot. A bare tail check reads any reply whose first word merely begins with the signature as already signed: `Ana` against `Analisei o seu pedido` matches, and the customer gets a reply with no closing at all. A short signature is a first name, so that is the common case. The boundary is a single line break rather than the separator's full blank line, because a model writing its own closing does not have to leave one, and the question is whether that line **is** the signature, not how it was spaced.

It is asked **across the whole reply and at both ends**, not inside the one chunk about to be touched. With `position: "top"` the signature goes on the first chunk, and a model that signed itself at the end put its copy on the last one: a check scoped to chunk zero finds nothing, prepends, and the customer reads two closings. Asking both ends leaves **one** signature, at the end the model chose — so `position` is where *we* place a signature, not a promise about where one the model wrote ends up. One in the wrong place beats two in the right one.

**What it does not catch is a paraphrase.** A model that writes its own variant of the closing still produces two, and the fix for that is emptying the prompt, which is what this feature is for. Chatwoot has the same limit.

## Write Markdown, and Chatwoot converts it per channel

**Corrected on 11/09**, because the first version of this document said the opposite and it was wrong. The claim was that nothing converts markdown and a signature written for e-mail reaches WhatsApp with its brackets showing. Chatwoot does convert, on the way out, for every channel that has a renderer.

`Message#outgoing_content` runs `Messages::MarkdownRendererService` (upstream, added by #12600 in 2025-12; present in the fork's `main` at 4.17.0), and the provider send path reads `outgoing_content`, not `content`. So the conversion applies to **anything** in the message, whoever wrote it: the model's reply, the operator's signature, a message posted through the API by an agent bot.

What the WhatsApp renderer does, from the fork's own spec (`spec/services/messages/markdown_renderer_service_spec.rb`):

| written | reaches WhatsApp |
| --- | --- |
| `**bold**` | `*bold*` (WhatsApp's own single asterisk) |
| `_italic_` | `_italic_` |
| `` `code` `` | `` `code` `` |
| `[label](url)` | `url` — **the label is dropped** |
| `- item` | `- item` |

Email and the web widget get HTML, Telegram gets its own HTML, Instagram/Facebook/Line get their own markup, SMS and Twitter get plain text. So the vocabulary an operator writes is one: **Markdown**, the same in the signature, in the reply box and in the prompt.

**The one channel with no renderer is `Channel::Api`**, which is not in `CHANNEL_RENDERERS` and therefore passes the content through untouched. A signature written with `**` on an API inbox reaches the consumer with the asterisks in it, which is correct behaviour for a channel whose consumer decides its own rendering, and worth knowing before writing one.

The remaining limit is the link. `[fazer.ai](https://fazer.ai)` keeps its label on e-mail and loses it on WhatsApp, where only the URL survives. That is upstream's decision rather than something this feature can fix, so a signature that carries a link is best written with the URL bare when the agent answers on WhatsApp.

This is what the **preview** in the Behavior tab is for. It shows **one bubble per message**, the way the customer receives them, which is what makes the repetition visible and what makes `once` legible for the first time: the operator sees *which* of two messages carries the signature, the half of the old rule nobody could read off a single bubble. The message count follows the **split**, not the frequency, because with the split off the agent sends one message and the two frequencies are the same thing. The field is a plain textarea rather than a rich editor, so `**Gi**` is what the operator types, and the preview is the only place that answers whether that lands as bold. It renders through the same `<Markdown>` the conversation view and the playground use, which is what a channel with a renderer does with it, and it resolves the variables against example values so the shape is visible before anything is sent.

## The cap is declared on the control

500 characters, `SIGNATURE_MAX`. Smaller than the other operator-prose caps on purpose: a signature repeats on every message the agent sends, where a template or a guidance note is written once and read once.

The reader clamps (`clipText`, so a cut never lands between the two halves of an astral character), and the **field says so** — `maxLength` on the control, a counter from 80% of the cap, and the over-limit sentence past it, which is the pattern `docs/ui.md` holds up as the app's best answer to a cap. It shipped without any of that, clamping in silence: `clipText` in the `onChange` dropped whatever was pasted past 500 and nothing on the page mentioned a limit. A holdout scenario found it, not the text-caps fence, because that fence only knew `<Textarea>`. It reads both controls now, and asks the highlighted one the narrower question that needs no waiver: if the block clamps, it must declare.

## The variables are the prompt's

`{{nome_agente}}`, `{{nome_empresa}}`, `{{nome_contato}}` and the rest, through `interpolatePromptVars` itself rather than a second copy of it, **with the render options the system prompt was built with** (`AgentConfig.promptOpts`): the map alone answers the context names and leaves every schedule and time name literal, which review of #599 caught reaching the customer that way. An operator who has learned the prompt's `{{var}}` has learned this one, the editor highlights a real name against a typo with the prompt's own known-token set, and a variable added to the prompt reaches here without anyone remembering to.

The preview's example values come from `buildPromptVars` itself rather than a hand-written map, so the context it renders cannot fall behind what the chips offer: written by hand it omitted `{{email_contato}}`, `{{telefone_contato}}` and `{{canal}}`, and the preview then showed three supported variables as literal text, which reads as "these do not work".

The "insert a variable" chips under the field offer the **context** vars only, not the prompt's whole list. The time and schedule names interpolate here too, because it is the same function, but a closing line that announces the current minute is not a signature, and offering it invites one that changes on every message, which is the property this feature exists to remove.

A chip whose token does not fit in what is left before the cap is **disabled**, with the reason on hover, and the insert refuses the same case on its own. Clipping an insert is not the same defect as clipping a paste: the caret is at the front and the loss is at the back, so the operator watches a variable appear where they asked while a URL loses its tail where they are not looking. A selection counts as free room, because the insert replaces it.

An unknown placeholder is **left standing**, not blanked. That is `interpolatePromptVars`'s own rule, and it is what makes a typo visible on the customer's screen instead of silently deleting the operator's text.

The signature takes the prompt's conditional blocks too ([`prompt-conditions.md`](prompt-conditions.md)), resolved by the same `interpolatePromptVars` before it is attached. The two syntaxes split by delimiter: a `{% %}` condition is ours, resolved here, and never reaches Chatwoot, while a `{{ }}` that is not one of our variables still goes to Chatwoot as written. A Chatwoot condition (`{% if contact.email %}`) is refused at save, because `contact.*` is not a name our conditions read. Chatwoot then renders the whole message as Liquid, and the signature keeps that: `{{contact.name}}` in a signature is filled by Chatwoot as before. The model's text beside it is not, since issue #943: `attachSignature` takes a `body` function applied to each chunk's own text and never to the signature, and every Chatwoot send passes `literalForChatwoot` there (see [`chatwoot.md`](chatwoot.md)). The dedupe still reads the chunks as the model wrote them.

## The playground signs the live turn, and the reload does not

Two places sign, and they are the two the operator is watching when they ask "what would the customer get":

- the **live turn** signs the reply it returns;
- the **simulated follow-up** signs too, because production signs the proactive message, and a bare follow-up here would make the playground the one surface showing something the customer never receives.

The TTS text is not signed, for the reason production's audio branch is not: the operator would hear a spoken closing that no customer ever hears.

**A reopened session shows the model's own words, unsigned**, and that is a decision rather than a gap. It was implemented the other way first, signing at rebuild, and review found the two questions such a site has to answer and cannot: which variables resolve (`{{nome_agente}}` needs the map, `{{horario_atendimento}}` needs the schedule and the instant, and neither survives into a transcript) and which turns qualify at all (an input-guardrail refusal is the operator's own sentence and is never signed, which the rebuild can only infer).

Both are known at delivery and unknowable cheaply at rebuild, and `docs/playground.md` already says what to do when the transcript must show something the checkpointer does not hold: it gets a row, in `playground_turn_notes`. A render-time re-derivation is the thing that table exists to replace.

The reload also replays nothing else about delivery: the reply is not split into balloons, the pacing is not reproduced. Signing on reload while not splitting on reload would be arbitrary. So the rule is the plain one: **the transcript is the thread, and delivery-time transformations are shown where they are decided, on the live turn.**

## The prompt's job is the opposite one

Once this is configured, the prompt should say **nothing** about signing. A prompt that still asks for a closing produces the paraphrase the guard above cannot catch, which is two closings on the customer's screen.
