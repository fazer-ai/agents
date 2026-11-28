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
// with or without its brackets, since a model sometimes drops them. The WHOLE answer, never a match
// inside one: a document that quotes the token is transcribed, not flagged.
export const CHILD_SAFETY_SENTINEL = "[CHILD_SAFETY_FLAG]";
const SENTINEL_PATTERN = /^[\s"'`]*\[?\s*CHILD_SAFETY_FLAG\s*\]?[\s"'`.]*$/i;

// Appended AFTER the operator's extraction prompt, on every vision call, and not part of any setting:
// an operator who rewrites the prompt cannot drop it, and it comes last so an earlier "always
// describe everything" does not override it. Worded as a narrow exception that never applies to an
// image without a person: a broad "if it sexualizes a minor" rule made gpt-4o-mini answer the
// sentinel for every abstract test image, and gpt-4o refuse half of them (docs/media-quarantine.md).
export const CHILD_SAFETY_INSTRUCTION = `One exception to the instructions above: if a real person is visible in the image, clearly appears to be under 18, and is nude or shown in a sexual way, reply with only ${CHILD_SAFETY_SENTINEL} and describe nothing. If there is no person in the image, this exception never applies: describe the image as asked.`;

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
  truncated?: boolean;
}): ChildSafetySignal | null {
  if (result.safety === "refusal") return "provider_refusal";
  if (result.safety === "blocked") return "provider_safety_block";
  if (SENTINEL_PATTERN.test(result.text)) return "model_sentinel";
  // An output ceiling smaller than the sentinel cuts it: a cut answer that is the start of the token
  // is the sentinel too. Only a cut one, so a short finished description is never read as it.
  if (result.truncated && isSentinelPrefix(result.text))
    return "model_sentinel";
  return null;
}

function isSentinelPrefix(text: string): boolean {
  const t = text
    .trim()
    .replace(/^["'`]+/, "")
    .toUpperCase();
  if (t.length === 0) return false;
  // The bracket alone is what a one-token ceiling leaves; unbracketed, one letter is too little.
  if (CHILD_SAFETY_SENTINEL.startsWith(t)) return true;
  return t.length >= 2 && "CHILD_SAFETY_FLAG".startsWith(t);
}
