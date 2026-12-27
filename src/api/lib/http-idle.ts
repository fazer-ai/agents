import config from "@/config";

// How long the server keeps a connection that has sent nothing yet, in seconds. A route that waits on
// somebody else answers inside it, or the caller gets a cut connection instead of the answer.
//
// Bun's default is 10 s and its cap 255 s. A metrics read sends nothing until it answers, inside
// METRICS_TIMEOUT_MS, so the limit sits past that budget: the read's own answer, or its 503, always
// reaches the caller.
export const HTTP_IDLE_TIMEOUT_S = Math.min(
  255,
  Math.ceil(config.metrics.timeoutMs / 1000) + 10,
);
