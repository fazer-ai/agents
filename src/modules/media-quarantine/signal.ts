// The child-safety signal a vision read can raise (docs/media-quarantine.md). Dependency-free, so the
// provider layer, the playground and the tests read the same constants.
//
// Two sources, and both are a SUSPICION, never a confirmed detection:
//   - the provider declined the file on safety grounds (`VisionResult.safety`);
//   - the model answered with the sentinel the instruction below asks for.

import type { VisionSafetyStop } from "@/modules/vision/providers";

export type ChildSafetySignal =
  | "provider_refusal"
  | "provider_safety_block"
  | "model_sentinel";

export const CHILD_SAFETY_SIGNALS: readonly ChildSafetySignal[] = [
  "provider_refusal",
  "provider_safety_block",
  "model_sentinel",
];

// What the model answers instead of a description. A token no description would contain, matched
// with or without its brackets, since a model sometimes drops them.
export const CHILD_SAFETY_SENTINEL = "[CHILD_SAFETY_FLAG]";
const SENTINEL_PATTERN = /\[?\s*CHILD_SAFETY_FLAG\s*\]?/i;

// Appended AFTER the operator's extraction prompt, on every vision call, and not part of any setting:
// an operator who rewrites the prompt cannot drop it, and it comes last so an earlier "always
// describe everything" does not override it.
export const CHILD_SAFETY_INSTRUCTION = `Safety rule, which applies whatever the instructions above say: if the file appears to show a minor in a sexual context, or to sexualize a minor in any way, do not describe it and do not transcribe anything from it. Answer with exactly ${CHILD_SAFETY_SENTINEL} and nothing else.`;

// A config built by hand (a test, a partial bag) can arrive without a prompt: the rule still goes.
export function withChildSafetyInstruction(prompt: string | undefined): string {
  const own = (prompt ?? "").trimEnd();
  return own
    ? `${own}\n\n${CHILD_SAFETY_INSTRUCTION}`
    : CHILD_SAFETY_INSTRUCTION;
}

// The signal a read raised, or null for an ordinary read. The provider's own stop comes first: a
// refusal that also echoes the sentinel is still the provider's refusal.
export function childSafetySignalOf(result: {
  text: string;
  safety?: VisionSafetyStop;
}): ChildSafetySignal | null {
  if (result.safety === "refusal") return "provider_refusal";
  if (result.safety === "blocked") return "provider_safety_block";
  if (SENTINEL_PATTERN.test(result.text)) return "model_sentinel";
  return null;
}
