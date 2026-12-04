// The thread one document renders in, started per render by `renderDocumentPdf` (./render-thread). It draws
// the PDF and answers once; a renderer error comes back as a message, so the caller sees the
// renderer's own error rather than the thread's refusal.
import { renderDocumentPdfOnThisThread } from "./render";
import type { RenderThreadReply, RenderThreadRequest } from "./render-thread";

declare var self: Worker;

self.onmessage = async (ev: MessageEvent<RenderThreadRequest>) => {
  const input = ev.data;
  // A Buffer crosses the thread boundary as a plain Uint8Array, and the JPEG decoder in
  // @react-pdf reads the logo through Buffer methods: without this a JPEG letterhead is dropped.
  const logo = input.logo
    ? { ...input.logo, data: Buffer.from(input.logo.data) }
    : input.logo;
  let reply: RenderThreadReply;
  try {
    const pdf = await renderDocumentPdfOnThisThread({ ...input, logo });
    reply = { ok: true, pdf: new Uint8Array(pdf) };
  } catch (e) {
    reply = { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  if (reply.ok) self.postMessage(reply, [reply.pdf.buffer]);
  else self.postMessage(reply);
};
