// Every document PDF is drawn here, off the event loop. Layout and serialization are synchronous
// CPU, so on the calling thread a quote at `MAX_LINE_ITEMS` holds the event loop for about a hundred
// milliseconds, and webhooks, health checks and other tenants' turns wait behind it. Each render runs
// in a thread of its own (./render.worker.ts), started per render so no renderer state outlives a
// document, and one at a time, which is what the main thread already did and keeps a burst of
// previews from holding several renderers in memory.
import logger from "@/api/lib/logger";
import { AppError } from "@/lib/errors";
import type { DocumentRenderInput } from "./render";

/** The budget of one render, from the moment its thread starts. The largest bounded document renders in well under a second. */
export const RENDER_TIMEOUT_MS = 10_000;

const WORKER_URL = new URL("./render.worker.ts", import.meta.url).href;

/** The render thread did not answer: it ran out of time, failed outside the renderer, or exited. `reason` is the log's, never the caller's. */
export class DocumentRenderError extends AppError {
  readonly reason: string;
  constructor(reason: string) {
    super(
      "The document could not be generated right now. Try again in a moment.",
      503,
      "errors.documentRenderFailed",
    );
    this.reason = reason;
  }
}

export type RenderThreadRequest = DocumentRenderInput;
export type RenderThreadReply =
  | { ok: true; pdf: Uint8Array }
  | { ok: false; message: string };

let renderThread: { workerUrl: string; timeoutMs: number } = {
  workerUrl: WORKER_URL,
  timeoutMs: RENDER_TIMEOUT_MS,
};

/** Points the render at a fixture thread or a shorter budget; `null` restores both. Tests only. */
export function __setRenderThreadForTest(
  opts: { workerUrl?: string; timeoutMs?: number } | null,
): void {
  renderThread = {
    workerUrl: opts?.workerUrl ?? WORKER_URL,
    timeoutMs: opts?.timeoutMs ?? RENDER_TIMEOUT_MS,
  };
}

let queue: Promise<unknown> = Promise.resolve();

export function renderDocumentPdf(input: DocumentRenderInput): Promise<Buffer> {
  // Read when the render is QUEUED, so a render already waiting keeps the thread it was asked for.
  const thread = renderThread;
  const run = () => renderInThread(input, thread);
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

function renderInThread(
  input: DocumentRenderInput,
  thread: { workerUrl: string; timeoutMs: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(thread.workerUrl);
    } catch (e) {
      reject(new DocumentRenderError(`thread did not start: ${String(e)}`));
      return;
    }
    let settled = false;
    const finish = (outcome: { pdf: Buffer } | { error: Error }) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      worker.terminate();
      if ("pdf" in outcome) resolve(outcome.pdf);
      else {
        if (outcome.error instanceof DocumentRenderError)
          logger.warn(`document render refused: ${outcome.error.reason}`);
        reject(outcome.error);
      }
    };
    const killer = setTimeout(
      () =>
        finish({
          error: new DocumentRenderError(
            `no answer within ${thread.timeoutMs} ms`,
          ),
        }),
      thread.timeoutMs,
    );
    worker.onmessage = (ev: MessageEvent<RenderThreadReply>) => {
      const reply = ev.data;
      if (reply.ok)
        finish({
          pdf: Buffer.from(
            reply.pdf.buffer,
            reply.pdf.byteOffset,
            reply.pdf.byteLength,
          ),
        });
      else finish({ error: new Error(reply.message) });
    };
    worker.onerror = (ev) =>
      finish({
        error: new DocumentRenderError(`thread failed: ${ev.message}`),
      });
    worker.addEventListener("close", () =>
      finish({
        error: new DocumentRenderError("thread exited without an answer"),
      }),
    );
    worker.postMessage(input satisfies RenderThreadRequest);
  });
}
