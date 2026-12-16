// The follow-up turns' own model (`agent.settings.followUpModel`), as an override of the agent's.
// One value for both ladders (`followUp` and `snoozedFollowUp`). Mirrors readChoiceCheckConfig: all
// four absent (the default) runs the turn on the agent's model and key.

import type { ModelOverride } from "@/graph/model-override";
import { readFollowUpConfig } from "./settings";
import { readSnoozedFollowUpConfig } from "./snoozed-settings";

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function readFollowUpModelConfig(settings: unknown): ModelOverride {
  const bag =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).followUpModel
      : null;
  const r =
    bag && typeof bag === "object" ? (bag as Record<string, unknown>) : {};
  return {
    provider: str(r.provider),
    model: str(r.model),
    credentialRef: str(r.credentialRef),
    baseURL: str(r.baseURL),
  };
}

export function followUpModelOverridden(o: ModelOverride): boolean {
  return Boolean(o.provider || o.model || o.credentialRef || o.baseURL);
}

// The editor section that draws the follow-up model's field first: the follow-up's while it is on,
// the snoozed follow-up's when only that one is on (the follow-up hides the field when off).
export function followUpModelSectionId(
  settings: unknown,
): "proactive" | "snoozedFollowUp" {
  return !readFollowUpConfig(settings).enabled &&
    readSnoozedFollowUpConfig(settings).enabled
    ? "snoozedFollowUp"
    : "proactive";
}
