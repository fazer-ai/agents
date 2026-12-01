import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";

// The line every turn writes when a reply carrying JSON is held back: a warn, so it reaches the alert
// channels whether the retry then recovered the turn or nothing did. One per draft held back, written
// when it is held, so a retry that fails afterwards does not take the line with it.
export function emitJsonHeldBack(flow: FlowContext): void {
  emitFlowEvent(flow, {
    stage: "generate",
    level: "warn",
    status: "ok",
    detail: { jsonHeldBack: true },
  });
}
