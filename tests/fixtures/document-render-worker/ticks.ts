// A render thread that keeps working after it should have stopped: it appends to the file named by
// the document's title every few milliseconds, so the test can tell whether the host terminated it.
// With `meta.number === "answer"` it first answers with a PDF header, as a render that succeeded.
import { appendFileSync } from "node:fs";

declare var self: Worker;

self.onmessage = (
  ev: MessageEvent<{ meta: { title: string; number: string } }>,
) => {
  const { title, number } = ev.data.meta;
  if (number === "answer")
    self.postMessage({ ok: true, pdf: new Uint8Array([37, 80, 68, 70, 45]) });
  for (;;) {
    appendFileSync(title, "x");
    const until = performance.now() + 20;
    while (performance.now() < until) {
      // NOTE: busy on purpose, so only termination stops the loop.
    }
  }
};
