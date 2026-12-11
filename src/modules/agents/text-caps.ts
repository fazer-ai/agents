import { NATIVE_TOOL_NAMES } from "@/graph/tools/catalog";
import { clipText } from "@/lib/text";

// Caps on the operator-authored free text inside `agent.settings`, and where that text lives. The
// readers clamp (a clamp is silent: the row keeps every character), so the write boundary refuses what
// a write introduces or changes, the importer clamps and warns, and the editor shows the cap.
// List-shaped caps (how MANY entries) are not here: a dropped entry is visible, a cut sentence is not.
export const TOOL_INSTRUCTIONS_MAX = 1500;
export const CUSTOM_POLICY_MAX = 2000;
export const TEMPLATE_MESSAGE_MAX = 2000;
export const GENERATION_PROMPT_MAX = 2000;
export const GROUNDING_SCOPE_MAX = 2000;
export const EXTRACTION_PROMPT_MAX = 4000;
export const FOLLOW_UP_INSTRUCTIONS_MAX = 2000;
// TIGHTER THAN THE TEMPLATE MESSAGES ABOVE, and for a reason those do not have: a template is read
// once, when a gate trips, while the signature is prepended or appended to EVERY message the agent
// closes a turn with. 500 is around six lines, which is a closing; past that it stops being a
// signature and starts being a paragraph the customer reads again on every reply.
export const SIGNATURE_MAX = 500;
// A handoff destination's "when to use it", one line the model reads next to the name, and the name
// itself (Chatwoot's agent or team name).
export const HANDOFF_DESTINATION_DESCRIPTION_MAX = 300;
export const HANDOFF_DESTINATION_NAME_MAX = 100;

// Not a text cap: how many follow-up steps readFollowUpConfig keeps. It lives here because the walker
// below has to stop where the reader stops — text in a step the reader discards is text nothing reads.
export const FOLLOW_UP_MAX_STEPS = 10;
// A step's delay when the stored one is missing or unreadable, in minutes. The runtime reader and the
// console's step mapper both default to it, so a save that rewrites a step does not change its delay.
export const FOLLOW_UP_DEFAULT_DELAY_VALUE = 60;
// The longest cadence label the snoozed reader keeps; longer ones are clipped, so two labels sharing
// this prefix are one label to it.
export const SNOOZED_CADENCE_LABEL_MAX = 100;
// Not a text cap either: how many cadences readSnoozedFollowUpConfig keeps, here for the same reason.
// Each labeled cadence is a label the team picks by hand, so a handful is the whole useful range. The
// default cadence (`label: null`) does not count against the labeled ones: the list holds the default
// plus up to 10 labeled, so the reader reads at most 11 entries and the walker stops at the same place.
export const SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES = 10;
export const SNOOZED_FOLLOW_UP_MAX_CADENCES =
  SNOOZED_FOLLOW_UP_MAX_LABELED_CADENCES + 1;

export interface OversizedText {
  // Dotted path into the settings bag, e.g. `handoff.instructions`. It is what the operator reads in
  // the error, so it names the stored shape rather than the editor's label (which the API has no
  // business knowing).
  path: string;
  length: number;
  max: number;
}

interface CappedField {
  path: string;
  // The RAW stored string, not the trimmed one the readers measure. The editor cannot mirror a
  // trimmed rule: the browser enforces `maxLength` against the raw value, so counting the trimmed one
  // made the control refuse a character while the counter still showed room. Accepting a value whose
  // only problem is invisible whitespace is worth less than one rule the operator can see.
  value: string;
  max: number;
  replace: (next: string) => void;
}

function bagOf(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

// Every capped text field PRESENT in this bag, in a form both callers can act on. Absent blocks,
// non-string values and malformed shapes are skipped rather than reported: the settings bag is
// free-form by design and a write must not fail over a key nothing reads.
function cappedFields(settings: unknown): CappedField[] {
  const out: CappedField[] = [];
  const root = bagOf(settings);
  if (!root) return out;
  const add = (
    owner: Record<string, unknown>,
    key: string,
    path: string,
    max: number,
  ) => {
    const v = owner[key];
    if (typeof v !== "string") return;
    out.push({
      path,
      value: v,
      max,
      replace: (next) => {
        owner[key] = next;
      },
    });
  };

  const handoff = bagOf(root.handoff);
  if (handoff) {
    add(handoff, "instructions", "handoff.instructions", TOOL_INSTRUCTIONS_MAX);
    if (Array.isArray(handoff.destinations)) {
      handoff.destinations.forEach((d, i) => {
        const item = bagOf(d);
        if (!item) return;
        add(
          item,
          "name",
          `handoff.destinations[${i}].name`,
          HANDOFF_DESTINATION_NAME_MAX,
        );
        add(
          item,
          "description",
          `handoff.destinations[${i}].description`,
          HANDOFF_DESTINATION_DESCRIPTION_MAX,
        );
      });
    }
  }
  // Same shape as guardrails.templateMessage: fixed operator copy the CUSTOMER reads when a gate
  // trips, so it gets the same ceiling.
  const availability = bagOf(root.availability);
  if (availability) {
    add(
      availability,
      "awayMessage",
      "availability.awayMessage",
      TEMPLATE_MESSAGE_MAX,
    );
  }
  // The refusal copy the CUSTOMER reads when the authorization gate denies them: same nature as the
  // away message above, so it gets the same ceiling.
  const contactAuth = bagOf(root.contactAuth);
  if (contactAuth) {
    add(
      contactAuth,
      "denyMessage",
      "contactAuth.denyMessage",
      TEMPLATE_MESSAGE_MAX,
    );
  }
  const kanban = bagOf(root.kanban);
  if (kanban) {
    add(kanban, "instructions", "kanban.instructions", TOOL_INSTRUCTIONS_MAX);
  }
  const guidance = bagOf(root.toolGuidance);
  if (guidance) {
    // Only native tool names: readToolGuidance drops every other key, so an unknown one is text
    // nothing ever reads.
    for (const name of NATIVE_TOOL_NAMES) {
      add(guidance, name, `toolGuidance.${name}`, TOOL_INSTRUCTIONS_MAX);
    }
  }
  const guardrails = bagOf(root.guardrails);
  if (guardrails) {
    add(
      guardrails,
      "customPolicy",
      "guardrails.customPolicy",
      CUSTOM_POLICY_MAX,
    );
    const grounding = bagOf(guardrails.factualGrounding);
    if (grounding) {
      add(
        grounding,
        "scopeGuidance",
        "guardrails.factualGrounding.scopeGuidance",
        GROUNDING_SCOPE_MAX,
      );
    }
    // Per direction: the template message is what the CUSTOMER reads when a check trips, and the
    // generation prompt steers the model that rewrites the reply. Both are clamped by readDirection.
    for (const dir of ["input", "output"] as const) {
      const d = bagOf(guardrails[dir]);
      if (!d) continue;
      add(
        d,
        "templateMessage",
        `guardrails.${dir}.templateMessage`,
        TEMPLATE_MESSAGE_MAX,
      );
      // NOTE: The hand-over sentence: the same customer-facing copy as the template.
      add(
        d,
        "handoffMessage",
        `guardrails.${dir}.handoffMessage`,
        TEMPLATE_MESSAGE_MAX,
      );
      // Output only, same rule as the unknown tool names above: the input direction never writes a
      // replacement (src/modules/guardrails/analyze.ts), so its guidance reaches no prompt and a cap
      // on it caps nothing. Keeping it here would refuse a write over text nothing reads, and — the
      // reason this is a bug and not a tidy-up — the console would raise a text-cap warning routed
      // to a section that no longer offers the field, so an agent carrying a legacy oversized value
      // would show a warning with a "Go to" that lands nowhere and can never be cleared.
      if (dir === "output") {
        add(
          d,
          "generationPrompt",
          `guardrails.${dir}.generationPrompt`,
          GENERATION_PROMPT_MAX,
        );
      }
    }
  }
  // The operator's closing line, customer-facing copy clamped by readSignatureConfig.
  const signature = bagOf(root.signature);
  if (signature) {
    add(signature, "text", "signature.text", SIGNATURE_MAX);
  }
  // The audio-turn notice and the `reply_as_text` note are a paragraph of guidance each, like
  // a native tool's note, so the same ceiling.
  const tts = bagOf(root.tts);
  if (tts) {
    add(tts, "spokenNoticeText", "tts.spokenNoticeText", TOOL_INSTRUCTIONS_MAX);
    add(tts, "textChoiceNote", "tts.textChoiceNote", TOOL_INSTRUCTIONS_MAX);
  }
  const vision = bagOf(root.vision);
  if (vision) {
    add(
      vision,
      "extractionPrompt",
      "vision.extractionPrompt",
      EXTRACTION_PROMPT_MAX,
    );
  }
  const followUp = bagOf(root.followUp);
  // Sliced like the reader does: it keeps FOLLOW_UP_MAX_STEPS and discards the rest before parsing,
  // so an instruction in a later step is text nothing reads.
  const steps = (Array.isArray(followUp?.steps) ? followUp.steps : []).slice(
    0,
    FOLLOW_UP_MAX_STEPS,
  );
  steps.forEach((raw, i) => {
    const step = bagOf(raw);
    if (!step) return;
    add(
      step,
      "instructions",
      `followUp.steps[${i}].instructions`,
      FOLLOW_UP_INSTRUCTIONS_MAX,
    );
  });
  // The snoozed ladder's steps are the same steps, under the same cap, per cadence.
  const snoozed = bagOf(root.snoozedFollowUp);
  (Array.isArray(snoozed?.cadences) ? snoozed.cadences : [])
    .slice(0, SNOOZED_FOLLOW_UP_MAX_CADENCES)
    .forEach((rawCadence, c) => {
      const cadence = bagOf(rawCadence);
      (Array.isArray(cadence?.steps) ? cadence.steps : [])
        .slice(0, FOLLOW_UP_MAX_STEPS)
        .forEach((raw, i) => {
          const step = bagOf(raw);
          if (!step) return;
          add(
            step,
            "instructions",
            `snoozedFollowUp.cadences[${c}].steps[${i}].instructions`,
            FOLLOW_UP_INSTRUCTIONS_MAX,
          );
        });
    });
  return out;
}

// The oversized text this write introduces or changes, compared by path. A value already stored over
// the cap is left to the reader's clamp: its field may not render in the editor (no control, or a
// section switched off), and refusing it would block every save with nothing the operator can shorten.
export function collectOversizedTextChanges(
  next: unknown,
  previous: unknown,
): OversizedText[] {
  const stored = new Map(
    cappedFields(previous).map((f) => [f.path, f.value.trim()]),
  );
  const out: OversizedText[] = [];
  for (const f of cappedFields(next)) {
    if (f.value.length <= f.max) continue;
    // NOTE: Compared trimmed, measured raw: the cap counts what the browser's `maxLength` counts, while
    // the editor trims on save, so an untouched legacy value with whitespace must not read as an edit.
    if (stored.get(f.path) === f.value.trim()) continue;
    out.push({ path: f.path, length: f.value.length, max: f.max });
  }
  return out;
}

// Cuts each oversized field to exactly what its reader would have used, IN PLACE, and returns what it
// cut. In place because the caller owns a freshly parsed payload and the bag holds keys this module
// knows nothing about: rebuilding it from the fields listed here would drop the rest.
export function clampOversizedTextInPlace(settings: unknown): OversizedText[] {
  const out: OversizedText[] = [];
  for (const f of cappedFields(settings)) {
    if (f.value.length <= f.max) continue;
    // Trimmed first, because that is what the readers measure: a value over the cap only by the
    // whitespace in front of it loses nothing at runtime, and clipping the raw string would throw
    // away exactly as many real characters as there were spaces. Reported as clipped only when the
    // text itself is too long, so the import warning never names a field that kept every word.
    const text = f.value.trim();
    if (text.length <= f.max) {
      f.replace(text);
      continue;
    }
    out.push({ path: f.path, length: text.length, max: f.max });
    f.replace(clipText(text, f.max));
  }
  return out;
}
