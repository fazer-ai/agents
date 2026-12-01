import logger from "@/api/lib/logger";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { writesJson } from "./silence";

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

// The closing line of a completed transfer, when the model wrote it with JSON the agent may not
// send: held back and reported, and the transfer stays done. The operator's own line is never held.
export function closingLineHeldForJson(
  line: string,
  opts: { byOperator: boolean; allowJsonReply: boolean; flow: FlowContext },
): boolean {
  if (opts.allowJsonReply || opts.byOperator || !writesJson(line)) return false;
  logger.warn(
    "handoff closing line carrying JSON was held back, not delivered",
  );
  emitJsonHeldBack(opts.flow);
  return true;
}
