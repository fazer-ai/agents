# Documents: templates, issuance, delivery

The operator defines a **document template** — a quote, a proposal, a receipt, a service order — and
the agent **issues one from inside the conversation and attaches it to its reply**. A document is a
PDF the customer keeps, so everything here is built around the three properties that follow from
that: it must be right, it must not change after it is sent, and it must not be sent by accident.

This replaces the `quotes` subsystem, which rendered a PDF and had no way to author one, no way for
an agent to produce one, and no way to hand one to a customer.

## The pieces

| | |
| --- | --- |
| `DocumentTemplate` | blocks (the layout), fields (what the agent fills), style, numbering |
| `IssuedDocument` | one rendered document: its number, its frozen snapshot, its PDF |
| company profile | the letterhead, in `Tenant.settings.company` + a logo on disk |
| the agent's tool | one per granted template, named `send_<slug>` |

## Blocks

A document is an ordered list of blocks, from a **closed** vocabulary
(`src/modules/documents/blocks.ts`): `header`, `text`, `fields`, `lineItems`, `totals`, `divider`.
Every block carries an `id` (so the console can edit one across a reorder made from the API) and an
optional `spaceAfter`.

**Across a page break**, a `lineItems` row moves to the next page whole instead of splitting its description from its numbers, and the table head prints again at the top of every page the table continues on (it is `fixed` inside the table, so it does not follow the table past its end). A row taller than the page body is the exception: kept whole it would be clipped, so `rowKeepsWhole` (`render.tsx`) measures its description in the page's font and lets it break when it would take more than four fifths of the page. A block's `spaceAfter` is a spacer drawn between it and the next block, not a bottom margin on it, and the last block gets none (a spacer that alone overflowed would open a page with nothing but the footer): with a margin, a block whose content fits the rest of the page but whose margin does not is moved whole to the next page, leaving the page it started on nearly empty.

The set is closed because every block is something the renderer knows how to lay out. What it does
not cover goes into a `text` block as prose — that is the escape hatch, and it is why there is no
`html` or `raw` block. `text` understands a small markdown: `**bold**`, `*italic*` / `_italic_`,
`- ` bullets, and nothing else. An italic marker beside a space on its inner side, an underscore inside
a word and a run of underscores are text, so `2 * 3 * 4` or a line to sign prints as written. A word with
`://`, an `@` or a dot and a letter after it, or a field and a path after it is a link, an e-mail address or a
file name, and keeps its italic markers (`https://example.com/_next_`, `{{company_website}}/_promo_`,
`_ana_@example.com`, `_rascunho_.pdf`). One at its start or end is still the emphasis around it when it has
no pair inside (`_ana@example.com_`) and the rest of the line does not pair without it (`Envie *.pdf até
*sexta*`). Bold is read in any word, so a link with `**` in it takes `\*\*`, and
it takes a space on one inner side (`**Nome: **{{nome}}`), not on both. An asterisk with no space beside it
still pairs (`2*3*4`, `{{a}}*{{b}}*{{c}}`), and so does an underscore in a path with no address before it
(`/_next_/`): write `\*` or `\_` there. That
formatting is the TEMPLATE's: a field's value goes in after it is read, as text, so `*urgente*` in a
value prints with its asterisks and never undoes the bold around the field. The exception is a field
alone on its line (`{{escopo}}` in the proposal): there the value is the whole text and its own bold,
italic and bullets apply. The limit of that exception is a plain value that happens to look like
markdown: `- 5 graus` alone on its line prints as a bullet. Give such a field a label on the same line
(`Temperatura: {{temperatura}}`) or put it in a `fields` block. Anything richer renders as its own source, which is deliberate:
a construct the parser half-understands produces layout nobody authored, in a document a customer
keeps.

`totals` computes its own arithmetic from the line items, in integer cents. A model is never asked
for a sum: it will eventually get one wrong in front of a customer, and the number it got wrong is a
price. A discount larger than the subtotal is clamped, and the CLAMPED value is what is printed — so
the three numbers on the page always add up to each other.

**The minimum is one block that prints** (`header`, `text`, `fields`, `lineItems` or `totals`), and no
fields at all. A template with nothing printable is refused, because every document it issued would
be a numbered blank page. The `blank` starter is exactly that minimum: one `header` with
`{{doc_title}} {{doc_number}}`, no fields, the default style and no number prefix, so a template
built from scratch starts with nothing to delete.

## Fields and tokens

`fields` is the contract: `{name, label, type, required?, description?}` with
`text | number | date | currency | lineItems`. It is what makes "custom fields the agent fills"
real — the declared fields become the **argument list of the tool the agent gets**, so the operator
writes the contract once and the model sees exactly it.

Any text in a block may carry `{{tokens}}`:

| namespace | tokens |
| --- | --- |
| company | `company_name`, `company_document`, `company_address`, `company_phone`, `company_email`, `company_website` |
| document | `doc_number`, `doc_date`, `doc_title` |
| fields | any declared field, by its own name |

Each reserved token has a pt-BR alias (`empresa_nome`, `documento_numero`, …) that resolves to the
same value. A field name may not start with `company_`, `empresa_`, `doc_` or `documento_`, and a
token naming neither a declared field nor a reserved name is **refused when the template is
written** — because downstream it is a blank space in a PDF the customer keeps and nothing reports
it.

This is a sibling of the system prompt's placeholder machinery, deliberately not the same code.
`PROMPT_PLACEHOLDER_SOURCE` is a shared contract (the prompt editor's highlighter, the cache warning,
the prompt audit), an unresolved prompt placeholder is left LITERAL, and `sanitizePromptValue`
collapses every run of whitespace — right for one line of a prompt, wrong for a "payment terms" field
that is legitimately several lines.

## Style

`font` (`sans`/`serif`/`mono`), `baseFontSize`, `accentColor`, `margin`, `pageSize`, `locale`,
`currency`, `footerText`, `showPageNumbers`.

**A new template starts from one object, `NEW_DOCUMENT_STYLE`**: sans at 10pt, a navy accent
(`#1e3a8a`), normal margins, A4, page numbers on, and the `{{company_name}} · {{doc_number}}` footer.
Every starter, the blank one included, spreads it and sets only `locale` and `currency`, and a create
that names no `footerText` gets the footer too (`newTemplateStyle`; an empty `footerText` is how a
template has none), so the look changes in one place. A stored template keeps its stored values: on
read, `DOCUMENT_STYLE_DEFAULTS` (the same object without the footer) fills only a key the row never
had, since a row saved without a footer would otherwise grow one it never asked for. The accent
colours the title, the rule under the header, the table head (over a 90% tint of itself) and the
grand total. No line height is set on the page: inherited by the fixed footer, it pushes the footer
off the page whenever page numbers are on.

The three families are `@react-pdf/renderer`'s built-ins. There is no `Font.register` and no bundled
TTF: a face resolves from a path that differs between the dev tree and the container, the registry it
goes into is global and does not deduplicate, and the built-ins cover Latin-1, which is what PT-BR
needs. A bundled family is purely additive later.

The console owns the **words**, and it sends them as `blockText` — the text of `text` blocks by ID,
merged server-side into the layout as it stands. It never sends the `blocks` array back: doing that
would make the console authoritative over a layout it did not author, so a block added or reordered
over the API while the modal was open would be silently replaced by the snapshot the modal loaded.
Block ids exist for exactly this.

### Authoring is strict; storage is tolerant

Two questions, deliberately answered differently. Reading a **stored** row is tolerant: a template
written by a newer build must keep rendering, so a property this version does not know is dropped
rather than fatal, and an unusable style falls back to defaults instead of taking the console down.
Reading an **authored** template is strict: what the operator wrote either takes effect or comes back
refused by name. Every write goes through the strict gate — console, REST, MCP, and an imported
bundle, which is authored content arriving from outside.

Without that split the transport's permissiveness buys nothing: the whole reason the route accepts an
undeclared shape (`t.Record`, see below) is so the **service** can say what is wrong with it, and a
schema that silently strips `alignn` saves a template that differs from the one that was submitted
with nothing anywhere reporting it. The strict pass compares what came back against what was given
rather than keeping a second copy of every schema — one vocabulary, and a copy of it goes stale — and
`document_template_schema` publishes `additionalProperties: false` so the contract a client authors
against says what the write enforces.

The strict pass applies to the halves the **caller wrote**, never to what came out of storage. An
update that only changes the wording is validated against the stored blocks but does not re-author
them, and the columns it does not address are not rewritten — otherwise the tolerant read (which
drops what this version does not know) would be written back, and an ordinary console save would
permanently delete layout a newer build wrote. A stored block whose TYPE this version cannot read at
all cannot be saved around, so a save that touches the content (`blocks`, `blockText`, `fields` or
`style`) is refused with 409 `documentTemplateUnreadable` and nothing in it is stored, the other
fields of the same request included. A save that touches none of those (the name, the slug, the
switch, numbering, approval) is accepted: it never writes the content columns, so the unknown block
survives it byte for byte. The console's save always sends the style and the block texts, so on such a
template the console refuses every save, and a rename goes through REST or MCP.

`baseFontSize` is refused outside 8-14 on every surface (`BASE_FONT_SIZE_RANGE`, agents#1524); the
reader still clamps a template stored before the refusal existed.

`footerText` goes through the **same token resolver** the block texts do, and it prints on every
page, so its tokens are validated with them: a template is refused as a whole, style included. That
is also why a patch touching only the style is re-validated — the names a footer may use are declared
in the half the patch did not send.

## Issuing

`issueDocument` is one core with two callers (`POST /v1/documents` and the agent's tool), two-phase
and idempotent:

1. **The idempotency key is checked first**, before the template is even read (and before that, the
   key itself is checked for what the `text` column refuses — it is the first value bound, so a NUL
   in it would answer a caller with a 500 from the lookup instead of a refusal they can act on). The key means the
   document already exists and its content was frozen when it was issued — validating the caller's
   values against the template as it stands *today* would make a retry fail the moment the template
   changed.
2. Otherwise: load the template, validate the values, freeze a **snapshot** (blocks, fields, style,
   company profile and values as resolved), insert the PENDING row, take a number. "As resolved" is
   literal and load-bearing: every string in the snapshot is the SANITISED one, so what is frozen is
   what the renderer will print. It is also what the column will accept — the snapshot is `jsonb`,
   where an unpaired surrogate is refused outright, so a raw value stored beside a sanitised check
   fails the issuance rather than printing oddly.
3. Render the STORED snapshot outside any transaction, write it to a path derived from numeric ids,
   CAS to READY.

**Every render runs off the event loop** (`renderDocumentPdf` in `render-thread.ts`, the thread in `render.worker.ts`, the renderer in `render.tsx`): issuing, the approval preview and the template editor preview all start a Bun Worker for the one document, one render at a time across the process, and the PDF comes back by transfer. Layout and serialization are synchronous, so drawn on the calling thread a quote at `MAX_LINE_ITEMS` holds the loop for about a hundred milliseconds. A thread that has not answered in `RENDER_TIMEOUT_MS` (10 s), that fails outside the renderer, or that exits without answering is terminated and refused with `errors.documentRenderFailed` (503), which frees the slot for the next render; an issuance refused that way leaves its numbered row PENDING for the retry under the same key. An error the renderer itself throws comes back as that error. The thread lives in the app's process, so it reads the same environment as the rest of the server, and the deploy runs it from source like the entrypoint (`docs/bun-compile-segfault.md`).

The rendered PDF is written to a unique temporary name beside its final path and published with `link`, before the row is CAS'd to READY. `link` fails with EEXIST when the final name exists, so the first publisher wins the file and any later render of the same idempotency key adopts it instead of replacing it (renders share a frozen snapshot, but the logo is read live, so a second render could differ from the one already declared final). Publishing before the CAS means a row is never READY without its bytes, and a crash anywhere in between leaves a PENDING row and at most an unreferenced temporary, both recovered by the next call. Writing straight to the final path would let a second render truncate a file a download is already serving.

Steps 2 and 3 are separate scoped calls rather than one transaction, and the insert is on its own:
a `P2002` **aborts the PostgreSQL transaction it was raised in**, so the re-read that recovers the
winner of an idempotency race cannot happen inside the transaction that lost it. Catching the
conflict and re-reading in the same one turns a benign race — the very thing the key exists to make
benign — into `current transaction is aborted` and a 500 for whoever arrived second.

The number comes from `UPDATE document_templates SET last_number = GREATEST(last_number, <highest>) + 1 … RETURNING`, so
the row lock makes it atomic. It is bumped AFTER the insert, so losing a race on the key does not
consume one. Monotonic, not gapless.

**A printed number names one document in the tenant, and is never issued twice** (`numbering.ts`, issue #1230). The counter is the template's, but a printed number is not: two templates can share a prefix, a prefix can move to one another template already used, a new template can be created on a prefix that already has documents, and two different prefixes can print the same text (`INV-` with 10001 and `INV-1` with 0001 both print `INV-10001`). So the next number is the first one, from one above the larger of the template's counter and the highest number issued in the tenant under its prefix, whose printed text no document of the tenant already carries, by any template, deleted or revoked ones included, since a printed number stays taken. No prefix and an empty one print the same and are one sequence. An advisory lock on `doc-number:<tenant>`, per tenant because two prefixes can collide, is taken after the template and document row locks; numbering is its own short transaction (the render is outside it), so serializing a tenant's numbering costs little. No index serves these reads: they run over one tenant's documents through the `tenant_id`-led indexes.

**Where numbering continues** is the template's `nextNumber` (REST, MCP `document_template_list`, the console editor, which shows it as it will print, and the template list): the number the rule above gives now. `GET /v1/document-templates/:id/next-number?prefix=` answers the same for another prefix, for an editor or an MCP dry run that moves the prefix before saving (the counter stays with the template across the move). An operator sets it with `nextNumber` on `POST`/`PATCH /v1/document-templates` (MCP `next_number`, the console's "Next number" field), to continue a sequence started elsewhere. It may go up (the gap is fine) or down to one above the highest number issued under the prefix the template will have after the write, and no lower; a number at or below that, or whose printed text is already a document's, is refused with 409 (`errors.documentNumberAlreadyUsed`), checked under the same lock, and the refusal names the number in the way and says a new prefix starts a new sequence. The dry run asks the same without the lock. Setting it is an edit and is audited (`lastNumber` is in the projection); issuance moves the counter without an audit row.

That last property is also why the **document row is claimed first**, with `SELECT … FOR UPDATE`,
before the counter is touched: a row exists unnumbered for a moment by design, and in that window a
second caller re-reads it, sees no number and heals it at the same time as the first. Unclaimed, both
take a number, one update is discarded, and the caller that lost renders a document with **no number
at all** over the winner's PDF — the customer's link then serves a quote with a blank where its
identity should be.

**Revocation ends the document, including through the key.** The idempotency key is derived from the
values, so an agent asked to send the same quote again lands on the row the operator voided; the
retry path refuses it (409) rather than handing back the stored bytes, which is the answer the
download route already gives, decided at a different stage.

The **date is resolved in the issuing agent's timezone** and frozen with the snapshot. Slicing the
calendar day off the UTC instant is wrong for every tenant that is not on UTC: a document issued at
22:00 in São Paulo is 01:00 UTC the next day, and the customer would receive a quote dated tomorrow.
The REST route, which has no agent, falls back to the fleet default zone.

The template's **number prefix is frozen onto the issued row**, not joined when the number is
printed. The number is how a document identifies itself to the customer holding it: renaming the
template's prefix must not rewrite numbers already in circulation, and deleting the template (which
nulls the FK, by design, because the documents outlive it) must not erase them.

**Rounding is done on the DECIMAL, not on a binary product.** `Math.round(v * 100)` reads 1.005 as
100.49999999999999 and rounds it down to `R$ 1,00`, while the renderer prints `R$ 1,01` — the same
contradiction the cent arithmetic exists to remove, one layer further down. Shifting through the
value's string form (`` `${v}e2` ``) is what matches, verified against `Intl` over 200,000 values
across nine magnitudes, positive and negative, with zero mismatches.

**What the document prints is what it computed with.** The factors are quantized to the precision
the renderer shows them at — money at two decimals, quantity at four — before they are multiplied, so
a unit price of 0.105 that prints as `R$ 0,11` multiplies as `0,11`. Otherwise the customer holds
three numbers (`3`, `R$ 0,11`, `R$ 0,32`) that do not agree, which is exactly the discrepancy the
integer-cent arithmetic exists to prevent, one level below where it was being applied. A lone amount
needs no such step: converting to cents IS the money quantization.

## Delivery

A document tool **issues and queues in one call**: issuing and sending are one act from the
customer's side, and splitting them would cost a model round-trip and open a window where a numbered
document exists and nobody was told.

Delivery itself happens in the runtime, after the same gates the reply passes (ownership recheck,
supersede gate, output guardrail), ahead of the reply text — the shared `TurnState.pendingAttachments`
queue that `send_image` also uses. One queue, because the gates a file has to pass to reach a
customer are a property of the TURN, not of what the file is. Each entry carries the **tool** that
queued it (for the flow line) and its **kind** (for the quota): reading one field for both questions
is how a document would land in the image budget.

The **output guardrail sees what the model wrote on the document**, not only the reply and the
captions: a field value and a line-item description are model-written text the customer reads, and
they reach them as a numbered PDF they keep. Operator-authored block text is not screened — that
would be moderating the operator, not the model. A trip drops the whole queue, so a document whose
values violate is never sent.

Revocation is asked again **immediately before the send**. The tool queues bytes, and the model
still has a response to finish: an operator watching the conversation can revoke in that window, and
bytes cannot say they were voided. The queue entry carries the document's identity so the row can be
asked.

A document that was issued and then not delivered — a turn taken over, superseded, or blocked — is
**left as it is**, not revoked. The idempotency key is derived from the values, so the next turn's
identical call returns that same row and delivers it; revoking would turn a recoverable state into a
permanent refusal. The cost is that "Recently issued" lists a document nobody received yet, which is
a reporting gap and not a delivery one, and the operator can send it by hand.

**The key carries the calendar day**, so that recovery is bounded. Without it the key never expires:
a customer coming back weeks later and asking for the same thing, with the same values, was answered
with the frozen document — its old number, its old date, and a validity that may already have run
out. A retry is what the key covers, and a day is a generous window for one. The day is the same one
the document prints, resolved in the agent's timezone, so a reused document is one dated the day it
is being sent.

At most one document per turn, and the slot is **reserved before the await**, the way `send_image`
reserves a download. One model response's tool calls run under `Promise.all`, so a check that only
reads the queue is read by every call in the batch while the queue is still empty: all of them pass,
all of them issue a numbered document, and all but one is discarded — leaving documents on the
tenant's list that were never sent and that nobody can account for. The reservation is released in a
`finally`, so a refused call does not burn the turn: the model is told what to fix and its corrected
call arrives in the same turn, by which point the queue carries the claim instead.

## Approval

A template can ask for a person to approve each document an agent issues from it
(`requiresApproval`, off by default), with a validity of `approvalTtlHours` (24 by default, 1 to 168,
a CHECK on the column). The switch is on the TEMPLATE and not on the grant: what the reviewer
protects is the price and the wording, whichever agent emits it. It applies to the agent's tool
only; `POST /v1/documents` is already a person or a system deciding, and issues as before.

The tool reads the switch when it is CALLED (`issueOrRequestApproval` in `approval.ts`), so turning it
on takes effect on the next call. A key that already names a request or a document is answered with
it before the template is read, the retry rule issuance follows. Otherwise the document is frozen
(`freezeDocumentSnapshot`: the same validation, blank check and dated snapshot an issuance freezes)
and stored on a `DocumentApprovalRequest` instead of issued. Nothing is queued for delivery, no row
is written to `issued_documents`, and **no number is taken**: a rejected or expired request burns
none. The request keys on the tool's own key, so a retried turn lands on the request it already made, and
the tool's answer follows what became of it: pending, approved, rejected or lapsed.

The **preview** (`GET /v1/document-approvals/:id/preview`) renders the frozen snapshot with a text
placeholder where the number goes, never a believable number: the counter may have moved by the time
someone approves, and a reviewer shown ORC-0042 would expect that number on the document.

**Approval issues the frozen snapshot**, under the key `approval:<request id>:<digest>` rather than
the calendar-day key the tool uses, so an approval landing tomorrow keeps the date the reviewer saw;
only the number is taken then. The digest is of what only the request holds (its own key and creation
instant), so no row written before the request existed can carry the key, and `issueDocument` refuses
to write a new document under a caller key with the `approval:` prefix (a row older builds already
stored under one still answers its retry). The status is claimed first, `PENDING → APPROVED` while unexpired, in one
conditional UPDATE: a rejection or the expiry racing it cannot both win, and a second approval, in
parallel or later, finds `APPROVED` and lands on the same issued row through the key. A failure after
the claim (the template deleted, so nothing can number the document) leaves an `APPROVED` request with
no document, which approving again completes.

**Expiry** is armed when the request is created: one `DOCUMENT_APPROVAL_EXPIRY` job at `expiresAt`,
whose handler moves every overdue `PENDING` request of the tenant to `EXPIRED`. The rule does not
depend on the job running on time: approval and rejection refuse a request past its `expiresAt`
whatever its status says, and move it to `EXPIRED` themselves.

**While a request is pending** the agent stays on the conversation and is told so twice. The tool's
answer says the document went to the team, that the agent may say the team is preparing it, and that
it promises no time. And every later turn of the conversation, reactive or proactive, carries one line
naming the documents still waiting (`pendingApprovalNotice`): `PENDING` and not past `expiresAt`, read
by the conversation row, or by the thread when the turn has none. The line is read once per turn and
travels where the spoken notice does, after the history (docs/graph.md, the tool budget's wrap-up), so
the cached prefix survives and a customer cannot forge it. It names no time: the validity is how long
the team may take, not when the customer will receive anything. It is what keeps the agent from
offering the document again once the tool's answer has left the history window, and it tells the
agent to bring it up only when the customer asks. A failed read costs the line, never the turn.

**What a decision says in the conversation** is one `DOCUMENT_APPROVAL_OUTCOME` job per request
(`approval-outcome.ts`), armed in the same transaction as the transition that decided it: the claim
of a rejection, the expiry's UPDATE, and for an approval the write that LINKS the issued document,
so approving again, in parallel or later, finds it linked and arms nothing. The job answers:

- **Approved:** a proactive turn (`runAgentNudge` with `approvedDocument`) sends the issued PDF as the
  attachment of the agent's message, with every gate a proactive turn has. Over a person, or outside
  the 24h window, it leaves a fixed private note before any model call, and no approved template is
  sent in the document's place; the same note covers a person taking over, or the window closing,
  while the agent writes. An agent that writes nothing still sends the PDF, with a default caption.
  The turn binds no tool: its one job is the line the PDF rides on, and with the agent's tools bound
  a real model tried to attach the file itself, wrote notes and handed the conversation over. An
  output guardrail trip on that line drops the PDF, as a trip drops every attachment of a turn: a
  transfer leaves the document to the person, a replaced reply goes alone and a note asks a person
  to send it. The PDF's own values are not screened again: the team read them and approved them.
  A revoked or missing PDF, or a turn that could not speak (the spend ceiling, an agent switched
  off), leaves a note saying a person has to send it. Right before the turn, while the bot owns the
  conversation, a note says the document is approved and the agent is sending it (`O agente está
  enviando ao cliente`), so a person watching Chatwoot hears of the approval at once rather than when
  the PDF lands. It is claimed on `approvedNoteAt` before the send, so a retried outcome never repeats
  it, and it is best effort: a Chatwoot that fails it does not hold the PDF back.
- **Rejected:** nothing to the customer, a private note carrying the reviewer's note, and, while the
  bot owns the conversation, the hand-over the guardrail uses (status `open` plus the agent's pinned
  target).
- **Expired:** nothing to the customer, a private note, and a `warn` line (`tool`,
  `document_approval_expired`), which the alert channels pick up.

A request also leaves a private note the moment it opens (`Pedido de aprovação aberto: <title>`), so a person watching Chatwoot knows the document is waiting on the team. It runs on the outcome kind under its own key (`doc-approval-opened:<id>`), armed with the request: sharing the decision's row would let a claim taken before the decision deliver it, and the decision's re-arm deliver it again. The opening reads the status again right before the send, so a decision taken while it waited on Chatwoot leaves it unwritten, and the decision's run reschedules itself while the opening is claimed, so the conversation always reads "open" before it reads the outcome. Every private note the approval flow leaves ends on the request's page, as a Markdown link (`[Ver aprovação](<console>/document-approvals/<id>?switchTenant=<tenant>)`) that Chatwoot and the console's conversation view both render, so the person the conversation falls to opens the decision, or asks an expired one again, from Chatwoot. Where that link points is the tenant's `approvalLink` setting (`src/modules/documents/approval-link.ts`): `console` (the default above), `custom` (a URL template with `{id}`, for a team that reviews in its own app; it must parse as an `https://` or `http://` address, a `custom` saved empty is stored as `console`, and `(`, `)`, `<`, `>` and spaces are percent-encoded so the Markdown link keeps the whole address), or `none` (the note is still written, without the link). It is read when each note is written, so a change applies to the next note, including one about a request opened before it. It is set on Resources → Documents (the "Link in approval notes" card), by `PUT /v1/tenant-settings/approval-link`, and by MCP `tenant_settings_update`'s `approval_link`, and read back by `GET /v1/tenant-settings` and `tenant_settings_get`. Every note a decision leaves names who decided (`Documento aprovado por <name>`, `Documento não aprovado por <name>`; the user's name, or their email when they have none), read from `users` by the request's `reviewerUserId`.

**What a decision came to** is recorded on the request when its outcome job ends (`outcome`, `outcomeAt`): `DELIVERED` (the PDF reached the customer), `NOTED` (a private note says why it did not, or a rejection found the conversation was no longer the bot's, so nothing was handed over), `NOT_SENT` (the customer got a replacement line without the PDF and the note saying why could not be posted), `HANDED` (rejected and handed to a person), `NO_AGENT` (no bot left to write in the conversation). The first run to finish writes it, and a run retried after it was written (a worker that died before completing the job) writes nothing to the conversation again; it stays null while the outcome is on its way and for a request with no conversation. Opening a request and deciding one wake the scheduler's traffic drain (`wakeScheduler`; both kinds are traffic-proportional) rather than leaving the job to its 15-second interval, because a person is watching for the note: measured locally, the approved note took 11 seconds from the click on the tick alone.

Any user of the tenant decides a request (`requireRole: "AGENT"`): approving is reading a document and
saying yes, not configuring anything.

**The team hears of a request through the alert channels.** A new request writes an `info` `tool` line `{outcome: "document_approval_requested", requestId}`, and the expiry's `warn` line carries the same `requestId`; both are cause alerts (`document_approval_requested:<id>`, `document_approval_expired:<id>`, see [`logs.md`](logs.md)), so they reach every channel whatever its `minLevel`, once per request and event. Their link is the request's console page, `/document-approvals/:id` with the tenant selector and nothing else: the console session is the only credential, and the link carries no token. The generic webhook body carries it as `documentApproval` `{requestId, url}`. A retried tool call that lands on the same request writes nothing.

**The page** reads the request, the preview, and `GET /v1/document-approvals/:id/context`: who the customer is, from the contact mirror, and the conversation's last ten public messages, read live from Chatwoot, page by page back until ten are found or five pages are read (a voice note or a file with no caption shows as its transcription, or as its kind when there is none; private notes are left out, and a Chatwoot that does not answer, or whose client cannot be built, leaves the page with the customer and without the messages). The page is one instance per request id, so moving to another request (request again, the browser's back) shows nothing of the previous one. An approved request with no document (the failure after the claim) offers to approve again, which completes it. A decided request says who decided and what it came to, shows the issued document (`GET /v1/documents/:id/pdf`, with its number) instead of the draft, and is read again every three seconds for two minutes after the decision until its outcome is recorded; its way back leads to the history. The context loads apart from the request, so a slow Chatwoot never holds back the document and the decision; validity is judged on the server's clock (`serverNow`), and a pending request is read again when its time runs out, and every three seconds until the expiry closes it, so the page moves to request again without a reload. The audit of a request asked again is written in the transaction that creates it, by the one call that did. A pending request offers approve and reject with an optional note; an expired one offers **request again** (`POST /v1/document-approvals/:id/request-again`), which freezes the same values again from the template as it is now, dated today in the agent's business-hours timezone, as a new request for the same conversation. The expired request stays `EXPIRED`; the key is `approval:again:<expired id>:<digest>`, in the reserved namespace so no document issued through the REST route can already hold it, and asking twice opens one request, and the new one raises its own alert. The replacement is looked up before the template is read, so a retry still answers after the template was switched off or changed.

**The queue** is the console's one approvals queue (`/approvals`, a sidebar entry for every role): the documents waiting on the team (`GET /v1/document-approvals/pending`: `PENDING` and not past `expiresAt`, which the sweep may not have reached, oldest first, with the conversation and the customer's name, fifty per page with `after` as the cursor and `total` counting every page), and for an admin the knowledge-base suggestions, through the same queue component the Knowledge tab shows. Each document opens its page. The sidebar badge (`ApprovalsContext`) reads `total`, so it counts past the first page, and counts both for an admin and the documents alone for any other role, who cannot review a suggestion; the Knowledge tab keeps a badge of its own suggestions. A **History** tab (`?tab=history`) lists every request no longer waiting (`GET /v1/document-approvals/decided`: approved, rejected, expired and cancelled, the latest decision first, fifty per page with `cursor` as the last id of the previous page), with who decided, when, and what it came to. In the conversation's timeline, the message that carries an approved document is badged "Approved document" (the turn records its origin as `approval`, from the nudge source `document_approval`), not as an external event. An issued document goes by its own number in the history, on its page and in the conversation (`issuedNumber` on the request, `ORC-0003`, joined to the title as the PDF heading prints it). It runs by decision, not by request, so a request asked long ago and decided now sits at the top; while a decision has no outcome yet, the tab reads its first page again every five seconds, keeps the rows of later pages already loaded, and reads by id an unresolved row the first page no longer carries.

**The conversation's page** in the console shows the conversation's requests (`GET /v1/document-approvals?conversationId=<id>`, with `waiting=true` for the ones waiting on the team now: pending and inside their validity, filtered before the limit): every one still waiting, or else the latest, with its decision and what it came to, and the way to its page. It is read again when the conversation's messages change, and every three seconds for two minutes after a decision until the outcome is recorded.

## Granting

`AgentToolSelection` with `source = DOCUMENT` and a `documentTemplateId`. **Fail-closed**, like
HTTP/MCP/integration/RAG and unlike NATIVE: an agent with no grant has no document tool, so no
existing agent gains one on upgrade.

The tool's name is `send_<slug>`, and the slug is **derived from the template's name and stays
derived while a name is being typed**. The console re-derives it on every keystroke in the name
field, so renaming a template renames its tool: a template called "Contrato de prestação" behind a
tool called `send_orcamento` is a thing the operator cannot see from the conversation and cannot
explain from the console. The slug field is editable, and a slug typed by hand is overwritten by the
next edit to the name — the name is the source, and a slug that outlived it would be a second name to
keep in sync by hand.

Renaming the tool has one cost worth knowing: the persisted conversation history holds the tool calls
the agent already made, under the OLD name, and those travel to the provider on later turns until the
history window slides past them. Whether any provider rejects a transcript naming a tool absent from
the current list has not been measured.

Both ends apply the same rules, from `modules/documents/slug.ts` — `slugifyTemplateName`,
`slugProblem`, `documentToolName` — imported rather than restated, so the console cannot preview a
tool name the write would not produce.

Two consequences, and they pull in opposite directions.

**Names are unique per account**, and that is not bookkeeping: the name is what the model reads to
choose between document tools. Two templates called "Orçamento" would publish two tools with the
same description and nothing to pick between them, so the agent sends whichever it happens to choose
and the customer gets the wrong document. Numbering the second one (`send_orcamento_2`) hides exactly
that until it reaches a customer, so the write refuses instead — in terms of the **name**, which is
what the operator typed, naming the template that already holds it. The console asks for the name at
creation for the same reason, prefilled from the starter.

The constraint is its **own** unique index, `(tenant_id, name)`, separate from the slug's. Deriving
uniqueness from the slug looks equivalent and is not: a caller can supply its own `slug`, and a
write that carries only a name never derives one, so both roads reach two templates with one name. All four write
paths are fenced — create, rename, the MCP dry run, and the bundle import, which **skips** a template
whose name the destination already holds (`documentTemplateNameTaken`) rather than reusing it, since
the grant resolves by slug and binding it to another template would hand the agent a tool the bundle
never asked for.

**But a derivation that cannot produce a usable identifier is a different thing**: a wall in front of
an ordinary name, about something the operator did not choose. "2026 Orçamento"
derived `2026_orcamento`, which a tool name may not start with, so `slugifyTemplateName` prefixes
`doc_` rather than stripping the digits (dropping them makes "2026" and "2027" the same slug). What
remains is a name that normalises onto a **built-in** tool — "Image" produces `send_image` — and that
one is refused, again by name, because there is no identifier to repair. That check cannot be complete on its own: an MCP server names its own tools when it is
contacted, so "is this name still free?" is a question no write can finish answering. The assembly is
the one place that sees every name at once, so `dropDuplicateToolNames` decides it there — earlier
wins, which puts the built-ins first, the loser is dropped rather than fatal (one bad name must not
take a whole agent down), and the names that lost are logged for the operator who can rename them.

### What the model reads, and the choice it has not been given

The tool's description opens with a fixed sentence before the template's own description: issue the document **for exactly what the customer chose**, every line is **summed into one total**, so alternatives the customer has not chosen between are never listed, and when the customer has not chosen the model asks in text and calls after the answer. The second half is there because the totals are computed by the renderer (above): a model that writes the catalog's three packages as three line items is not offering a menu, it is issuing a quote for all three.

The sentence alone does not hold it. Measured with `gpt-5.4-mini` on a request for "the quote for the sessions" with three packages in the catalog, a single request was answered with the document 10 of 10 times before the change and 3 of 10 after it; across a five-turn conversation where the customer chooses on the fourth, the document still went out before the choice in 10 of 10 conversations with or without it. A rule in the system prompt, a stronger template description and an attribute precondition the model writes itself all lost to the same turn. What holds is the `customer_choice` precondition on `send_<slug>` (docs/graph.md, Tool preconditions): the runtime refuses a call whose values the customer did not say or confirm, the model is told to ask, and nothing reaches the approval queue.

## Transports

- **Console** — Components → Document templates. Create from a ready-made starter (quote, proposal,
  receipt, or blank), edit the letterhead, edit the **wording** of `text` blocks, and watch a live PDF preview.
  Adding, removing and reordering blocks is API/MCP only. The panel is split in two: **Templates**
  (the letterhead as a one-line summary that opens an editor, then the templates) and **Issued** (the
  documents that went out, with the template each came from — and the only place a document can be
  revoked). The Issued list is searched on the server by part of the printed number (prefix and padded
  counter, as frozen on the document, so a renamed prefix still finds the old ones) or the title, pages
  by id (`before`, with `nextBefore` on the REST answer read one row past the page), and links each row
  to its conversation and, when it went through approval, to its approval request
  (`approvalRequestId`). The same modal opens
  from the **agent's Tools tab**, on the document card being granted: it is the one grant whose target
  has a picture, and "what does this print?" is the question being answered at that moment.
- **REST** — `/v1/document-templates` (CRUD, `POST /preview`, `/starters`), `/v1/documents` (issue,
  list with `q` and `before`, PDF, revoke), `/v1/tenant-settings/company` (+ `/logo`).
- **MCP** — `document_template_list/get/create/update/delete`, `document_template_schema`,
  `document_starters_list`, `issued_document_list`. `document_template_schema` serves the block
  vocabulary as JSON Schema generated from the validator; see `docs/mcp.md` for why it is not
  published in every `tools/list`.

`{{tokens}}` are capped per document (counting repeats), because the input bounds do not bound the
OUTPUT: a 5,000-character block may hold a thousand of them, each resolving to a value of up to 2,000
characters, and sixty such blocks build more than 100 MB on the request thread before layout. The cap
is on the amplifier rather than on the result, because the amplifier is the half that is known when
the template is written.

The preview renders an **unsaved draft**, which is what makes authoring through the API bearable:
build the blocks from a script or an MCP client, then look at the document. The MCP dry-run renders
too, so a `document_template_create` that would not lay out fails before it saves.

## Storage

`DOCUMENTS_STORAGE_DIR` holds `<tenantId>/documents/<documentId>.pdf` and
`company/<tenantId>-logo.<ext>`. `QUOTES_STORAGE_DIR` is still read as a fallback, and that is not
tidiness: platforms that freeze a compose value at install time (Coolify) never hand an existing
installation the new name, and without the fallback that installation writes inside the container and
loses every PDF on the next redeploy.

That fallback is also why the `documents/` segment is not decoration. An upgraded installation points
this directory at the one the quotes subsystem used, which already holds `<tenantId>/<quoteId>.pdf`,
and `issued_documents` is a new table whose ids start over. Sharing the layout would put a new
document on an old quote's file name, where `link` answers EEXIST, the publisher reads that as "another
renderer got here first", and the row goes READY over a stranger's document — which is then what the
download serves and what the agent attaches.

The filesystem has no RLS, so the **scoped read of the row** is the boundary: a storage key is only
resolvable for the owning tenant, and every refusal is a 404 — which of the reasons applies is
information about a document the caller may not be entitled to know exists.

The logo's file name is derived from the tenant id and the extension, so replacing a PNG with another
PNG lands on the same name. A `logoVersion` on the company block moves on every write, and that is
what the console keys its fetch off: the name alone cannot say the letterhead changed, so a same
format replacement would leave the card — and any browser cache of a response served with a
`max-age` — showing the old logo while issued documents already carry the new one.

The upload is bounded by **pixels**, not only by bytes: both formats compress flat colour
enormously, so a 40 KB file can declare 20000×20000 and the renderer — which decodes server-side, on
every preview and every issuance, in a process every tenant shares — would allocate gigabytes for it.
The dimensions are read from the header (PNG's IHDR, JPEG's first SOFn) and refused above four
megapixels; an image whose dimensions cannot be read is refused too, because unmeasurable is
unbounded. The JPEG walk skips **fill bytes** — any marker may be preceded by any number of `0xFF`
(ITU T.81 B.1.1.2) — because reading one as a marker turns the bytes after it into a segment length
and steps the walk off the file, and the operator then sees a standards-valid logo refused as too
large.

The upload's **bytes decide the format**, not the label on them: `file.type` comes from the file's
name, or from what the caller declared for the multipart part (`docs/stt.md`, "An uploaded file's
type is read from its name"), and a REST caller controls both, so a JPEG announced as a PNG would be
stored under a `.png` key and then fail every preview and every issuance of a template showing the
logo. The signature is checked before anything is written.

The logo is read from disk as **bytes** and never as a URL: `@react-pdf/renderer` will fetch an
`<Image src>` over the network, which on a server renderer is a request driven by tenant input. Its
allowlist is narrower than branding's (PNG/JPEG only) because the PDF renderer decodes fewer formats
than a browser, and an SVG would feed an XML parser inside the renderer for no benefit.
