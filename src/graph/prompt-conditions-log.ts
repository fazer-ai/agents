import logger from "@/api/lib/logger";
import { setLiteralFallbackReporter } from "./prompt-conditions";

// The server side of the conditional blocks' literal fallback: a text the checker refuses renders
// as written, and this is where the operator hears about it. Installed once at boot.
export function installPromptConditionsLog(): void {
  setLiteralFallbackReporter((f) => {
    logger.warn(
      { issue: f.issue, line: f.line, length: f.length },
      "prompt conditions: a text with conditional blocks the checker refuses was used as written",
    );
  });
}
