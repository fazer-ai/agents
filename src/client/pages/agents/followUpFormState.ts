import { delayRange } from "@/modules/agents/number-ranges";
import { FOLLOW_UP_DEFAULT_DELAY_VALUE } from "@/modules/agents/text-caps";
import { FOLLOW_UP_MAX_STEPS } from "@/modules/followups/settings";
import type { FollowUpState, FollowUpStepState } from "./BehaviorTab";
import { choiceToForm, choiceToStored } from "./ServiceWindowTemplates";

// The agent editor's Follow-up block, as a pair of pure functions: stored settings → form state →
// stored settings. It lives outside the page for the reason the Memory and TTS pairs do — the
// Behavior save REPLACES the whole `followUp` block with what the form holds, so a field the form
// does not carry is not merely un-editable, it is DELETED on the next save — and for one this block
// has alone: a step is a BAG of optional fields, and `followUpToStored` rebuilds each one field by
// field. A rebuild lists what to keep, so the field added next is dropped by omission, silently, on
// the first save by an operator who never opened that switch. The round-trip test over this pair
// reads the field list off `FollowUpStep` itself, so that omission fails a test instead.

export function followUpToForm(settings: unknown): FollowUpState {
  const s = (settings ?? {}) as Record<string, unknown>;
  const fu = (s.followUp ?? {}) as Record<string, unknown>;
  return {
    enabled: typeof fu.enabled === "boolean" ? fu.enabled : false,
    steps: readSteps(fu),
    pauseWhileAppointment: fu.pauseWhileAppointment !== false,
  };
}

// Map the raw followUp bag into the editor's step list from the multi-step `steps` array. No
// back-compat: a bag without a steps array yields one default step (the old flat config is not read).
// Always returns at least one step.
function readSteps(fu: Record<string, unknown>): FollowUpStepState[] {
  const rawSteps =
    Array.isArray(fu.steps) && fu.steps.length > 0 ? fu.steps : [{}];
  return stepsToForm(rawSteps);
}

// One stored step list into the editor's rows, kept to FOLLOW_UP_MAX_STEPS like the reader. Shared with
// the snoozed ladder (./snoozedFollowUpFormState), whose steps are the same shape: one step mapper, so
// a field added to a step is carried by both editors or by neither. An empty list stays empty.
export function stepsToForm(
  rawSteps: readonly unknown[],
  // The delay a step with none stored loads with: the runtime reader's, so a save that rewrites the
  // block does not change a delay the operator never set.
  defaultDelayValue = String(FOLLOW_UP_DEFAULT_DELAY_VALUE),
): FollowUpStepState[] {
  // A step that is not an object is dropped, as `parseFollowUpStep` drops it: built into a default row
  // here, a save would write a reminder the runtime never had.
  return rawSteps
    .slice(0, FOLLOW_UP_MAX_STEPS)
    .filter((raw) => raw !== null && typeof raw === "object")
    .map((raw) => {
      const st = (raw && typeof raw === "object" ? raw : {}) as Record<
        string,
        unknown
      >;
      const delayUnit = str(st.delayUnit) || "minutes";
      return {
        // The default is a number of minutes, held to the unit's ceiling as the reader holds it.
        delayValue:
          num(st.delayValue) ||
          String(
            Math.min(Number(defaultDelayValue), delayRange(delayUnit).max),
          ),
        delayUnit,
        instructions: str(st.instructions),
        assignLabels: stepLabels(st),
        resolve: st.resolve === true,
        ignoreAppointmentPause: st.ignoreAppointmentPause === true,
        template: choiceToForm(st.template),
      };
    });
}

export function followUpToStored(form: FollowUpState): {
  enabled: boolean;
  pauseWhileAppointment: boolean;
  steps: Record<string, unknown>[];
} {
  return {
    enabled: form.enabled,
    pauseWhileAppointment: form.pauseWhileAppointment,
    steps: stepsToStored(form.steps),
  };
}

// The editor's rows back into the stored step list. Shared with the snoozed ladder for the reason
// `stepsToForm` is.
export function stepsToStored(
  steps: readonly FollowUpStepState[],
): Record<string, unknown>[] {
  return steps.map((s, i) => {
    const labels = s.assignLabels
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return {
      delayValue: Math.max(1, Number(s.delayValue) || 1),
      delayUnit: s.delayUnit,
      instructions: s.instructions.trim(),
      // NOTE: the optional actions are omitted when off, so the persisted shape stays minimal
      // and an agent saved through this form is byte-comparable with one that was never opened.
      ...(labels.length > 0 ? { assignLabels: labels } : {}),
      // NOTE: `resolve` is sent only for the LAST step (the server also enforces this).
      ...(i === steps.length - 1 && s.resolve ? { resolve: true } : {}),
      // NOTE: sent whatever `pauseWhileAppointment` says. The editor HIDES this switch while
      // the agent-wide pause is off, because there the opt-out decides nothing; hiding it must
      // not delete it, or turning the pause off and on again would silently clear every step's
      // exemption. The snoozed editor never draws it, and carries it the same way.
      ...(s.ignoreAppointmentPause ? { ignoreAppointmentPause: true } : {}),
      // NOTE: a template added and left unchosen is not a template; Save is held while one is.
      ...(s.template?.name.trim()
        ? { template: choiceToStored(s.template) }
        : {}),
    };
  });
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): string {
  return typeof v === "number" ? String(v) : "";
}

// Read the follow-up step's labels: the new `assignLabels` array, falling back to the legacy single
// `assignLabel` string so an agent saved before multi-label keeps its label in the editor.
function stepLabels(st: Record<string, unknown>): string[] {
  if (Array.isArray(st.assignLabels)) {
    return st.assignLabels.filter((l): l is string => typeof l === "string");
  }
  return typeof st.assignLabel === "string" && st.assignLabel
    ? [st.assignLabel]
    : [];
}
