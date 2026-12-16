# Conditional blocks in operator text

An operator can keep a part of the prompt, or of any other text that takes the prompt's `{{variables}}`, only when a condition holds:

```
{% if contato.plataforma == "ios" or contato.plataforma == "android" %}
Instructions for the app.
{% elsif contato.plataforma == "web" %}
Instructions for the web panel.
{% else %}
Ask which surface the customer is on.
{% endif %}
```

The model receives only the branch that holds, so an agent that serves several surfaces does not pay for the other surfaces' instructions on every turn, and cannot apply the wrong ones. The code is `src/graph/prompt-conditions.ts` (the engine and the checker), `src/modules/agents/conditional-texts.ts` (the save rule) and `src/client/pages/agents/PromptConditions.tsx` (the editor).

## What a condition can read

| Name | Value |
| --- | --- |
| `contato.<key>` | The contact's custom attribute `<key>`, when the agent selects it in Data in context |
| `conversa.<key>` | The conversation's custom attribute `<key>`, same rule |
| `hoje` | Today in the agent's timezone, as `YYYY-MM-DD` (compare with `>=`, `<`, `==`) |
| `agora` | The time in the same zone, as `HH:mm` |
| `canal` | The inbox name, the value of `{{canal}}` |
| `dentro_do_horario` | Whether the agent's Availability is open now (always true without a schedule) |

An attribute with no stored value, an empty string, or one the agent does not select reads as empty, which is false. The kanban card's attributes have no condition name. Strings, numbers, booleans and lists of them are compared as stored (`contains` works on a list), and an object reads as empty.

Accepted: `if`, `elsif`, `else`, `unless`, `and`, `or`, `contains`, the comparison operators, `empty`, `blank`, `nil`, and nesting. Refused: every other tag (`assign`, `include`, `render`, `for`, `capture`, `raw`, `comment`, `case`, `echo`, `liquid`, `#`), filters (`|`), ranges and bracket access. More than 200 tags in one text is refused, which bounds the parser's nesting.

## Why a value can never reach the prompt through a condition

The engine is `liquidjs`, wired so it can only choose text. Its output delimiters are set to a string no stored text can hold (it starts with NUL, which Postgres refuses), so Liquid sees no `{{ }}` at all and every placeholder stays a literal for `interpolatePromptVars`, which runs after, as before, `{{hora_atual:HH:mm}}` included. Every tag except `if` and `unless` is unregistered and every filter is removed, so nothing a condition does can print a value. That is the reason the attribute VALUE has no placeholder: a value is in good part text the customer wrote, and inside the prompt it would read with the authority of an instruction. The values still reach the model as data in the `<attribute_values>` block (`buildAttributeContextSection`).

The blocks resolve on the operator's template before any value is filled in: inside `interpolatePromptVars`, ahead of the placeholder pass, and in the WhatsApp template path ahead of `withFallbacks`, which fills the contact's name in before the variables (`buildTemplatePayload` then turns the second pass off with `conditionals: false`). A contact named `{% if hoje %}…` stays that text.

Limits on the engine: `parseLimit` 1,000,000 characters, `renderLimit` 200 ms, `memoryLimit` 10 MB, and each compared string is cut at 1,000 characters.

## Where it applies

Every operator text that renders through `interpolatePromptVars`, with the values that surface has:

- The system prompt (`prepare.ts`, including the re-render of `withMessageAge` and the audited copy in `prompt-audit.ts`) and the experiment variants' prompts.
- The signature (`signatureFor`).
- The cross-inbox case's subject, opening and note templates.
- The WhatsApp template's parameters and content (`buildTemplatePayload`), the default one, per kind, per reminder offset and per follow-up step. This path has no schedule, no inbox and no attributes at hand (it also serves the channel redirect, outside any agent turn), so only `hoje` and `agora` are accepted there, read in the product's default timezone like the other clock variables of that path. The template editor says so, and why, under the fixed text of each blank and under the manual params (`svcWindowConditionsHint`).

Chatwoot renders every message it receives as Liquid. The texts that go to Chatwoot (the signature, the case opening and note, the template content) leave here with their blocks already resolved, so none of our tags reaches it. Chatwoot's own `{{contact.name}}` keeps working, because our engine never touches `{{ }}`. A Chatwoot `{% %}` tag is refused at save (`contact.*` is not a name of ours), which is the one capability the operator's text loses.

## Saving, and the texts saved before

The save refuses a text with broken syntax, an unclosed block, a forbidden tag, a filter, a name outside the table, or an attribute the agent does not select after the write, with the field and the line (`errors.promptCondition*`). A text whose reader cuts it at a cap (the signature, the cross-inbox case's subject, opening and note) is judged as the reader returns it, so a block that closes past the cut is refused at save instead of reaching the other inbox as its literal tags and both branches. The same check runs on every door: the console and REST (`updateAgent`, `createAgent`), the MCP tools and their dry runs (`prompt_set`, `agent_update`, `agent_settings_set`, `agent_create`), the import, and the experiments' variants (judged against the agent's selection).

Only a text the write introduces or changes is judged, like the other settings rules. A text stored before this existed renders exactly as written, `{%` and all: the runtime runs the same checker without the selection, and a text it refuses is left untouched, never partly rendered. That fallback writes one `warn` per distinct text per process (`prompt conditions: … used as written`, with the problem's code and line, never the text), so an operator whose block silently stopped working finds it in the log. The engine also runs in the browser for the editor's preview, so it holds no logger: the server installs the reporter at boot (`installPromptConditionsLog`, `src/graph/prompt-conditions-log.ts`), and the preview reports nothing. Saving that text again unchanged works. Editing it requires fixing it, and every refusal a literal `{%` can hit (syntax, tag, name, filter) says how to write it as text: a space between the two characters. Removing an attribute from Data in context does not refuse the prompt that names it: that block reads empty from then on, and the editor says so.

## The editor

Under the prompt: a chip that inserts a block skeleton, one chip per name a condition can read (the selected attributes included), the problem the save would refuse, and a warning for an `if`/`elsif` that compares `hoje` with a date already past (`hoje == "2026-12-01"`, `hoje <= …`, `hoje < …`), which can no longer enter the prompt. In the preview, when the prompt has blocks: a date and time to simulate (in the agent's zone, which also moves the clock variables and `dentro_do_horario`), one field per selected attribute, and the list of blocks with the branch each one keeps (`explainConditionalBlocks`, which marks each branch with a token and renders).

Every field that takes conditions (the prompt, the signature, the cross-inbox case texts and the 24h window's fixed text and manual params) paints its `{% %}` tags over the same backdrop that colors `{{variables}}`, in the tag's own violet: keywords, names a condition reads and quoted text each set apart, and the tag the save would refuse underlined in red. The field and the problem line under it come from one call, `diagnoseConditionalText`, which runs the save's checker with the field's own scope (Data in context for the prompt, the signature and the case texts, only `hoje` and `agora` for the window) and says which tag the issue is about: the checker reports a line and a name, the name picks among the tags on that line, and for a syntax issue the nesting does (a closer with no block, a closer of the other kind, the innermost block nobody closed). The manual params are one per line and each line is judged alone, as the save does. The underline lives in the backdrop, which is hidden from assistive tech, so the problem line is also the control's `aria-describedby`.
