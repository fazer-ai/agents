import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import jpeg from "jpeg-js";
import { translateWithLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { AppError } from "@/lib/errors";
import { renderDocumentPdfOnThisThread } from "@/modules/documents/render";
import {
  __setRenderThreadForTest,
  DocumentRenderError,
  renderDocumentPdf,
} from "@/modules/documents/render-thread";
import { sampleValues } from "@/modules/documents/sample";
import { documentStarters } from "@/modules/documents/starters";
import { parseTemplateContent } from "@/modules/documents/validate";
import { until } from "@/tests/utils/poll";

// The PDF is drawn off the event loop: a render thread per document, a time budget that terminates
// it, and one render at a time. What is asserted is what the rest of the server sees while a render
// runs (timers keep firing), what the caller gets back (the same document, or a refusal it can
// translate), and that a render that dies never holds the queue for the next one.

const FIXTURES = new URL(
  "../fixtures/document-render-worker/",
  import.meta.url,
);
const fixture = (name: string) => new URL(name, FIXTURES).href;

const COMPANY = {
  name: "Ateliê São João",
  document: "",
  address: "",
  phone: "",
  email: "",
  website: "",
  logoKey: null,
  logoVersion: 0,
};

// A 1x1 PNG, inline.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function quote(items: number) {
  const starter = documentStarters("pt-BR")[0];
  if (!starter) throw new Error("no starter");
  const parsed = parseTemplateContent(starter.blocks, starter.fields, {});
  if (!parsed.ok) throw new Error(parsed.reason);
  const values = sampleValues(
    parsed.content.fields,
    new Date("2026-09-05T12:00:00Z"),
  );
  for (const [key, value] of Object.entries(values))
    if (Array.isArray(value))
      values[key] = Array.from({ length: items }, (_, i) => ({
        description: `Serviço número ${i + 1}`,
        quantity: 1,
        unitPrice: 10 + i,
      }));
  return {
    blocks: parsed.content.blocks,
    fields: parsed.content.fields,
    style: starter.style,
    values,
    company: COMPANY,
    meta: { number: "ORC-0001", date: "05/09/2026", title: "Orçamento" },
  };
}

// The text the page draws, decoded out of the content streams.
function drawnText(buf: Buffer): string {
  const raw = buf.toString("latin1");
  let inflated = "";
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = raw.indexOf("endstream", start);
    try {
      inflated += inflateSync(
        Buffer.from(raw.slice(start, end), "latin1"),
      ).toString("latin1");
    } catch {
      // Not every stream is deflated.
    }
  }
  const hex = [...inflated.matchAll(/\[([^\]]*)\]\s*TJ/g)]
    .flatMap((arr) =>
      [...(arr[1] ?? "").matchAll(/<([0-9a-f]+)>/g)].map((x) => x[1] ?? ""),
    )
    .join("");
  return (hex.match(/../g) ?? [])
    .map((b) => String.fromCharCode(Number.parseInt(b, 16)))
    .join("");
}

afterEach(() => __setRenderThreadForTest(null));

describe("renderDocumentPdf runs off the event loop", () => {
  test("timers keep firing while the largest bounded quote renders", async () => {
    const input = quote(100);
    await renderDocumentPdf(input);
    let ticks = 0;
    let gap = 0;
    let last = performance.now();
    const probe = setInterval(() => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
      ticks++;
    }, 5);
    const started = performance.now();
    const bytes = await renderDocumentPdf(input);
    const took = performance.now() - started;
    clearInterval(probe);
    expect(drawnText(bytes)).toContain("Serviço número 100");
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(gap).toBeLessThan(took / 2);
  });

  test("hands back a Buffer with the same document, logo included", async () => {
    const plain = await renderDocumentPdf(quote(2));
    const withLogo = await renderDocumentPdf({
      ...quote(2),
      logo: { data: PNG, format: "png" },
    });
    expect(Buffer.isBuffer(plain)).toBe(true);
    expect(plain.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(drawnText(plain)).toContain("Ateliê São João".slice(0, 6));
    expect(withLogo.toString("latin1")).toContain("/Subtype /Image");
    expect(plain.toString("latin1")).not.toContain("/Subtype /Image");
  });

  test("draws a JPEG letterhead as the calling thread does", async () => {
    const jpg = Buffer.from(
      jpeg.encode(
        { data: Buffer.alloc(8 * 8 * 4, 200), width: 8, height: 8 },
        90,
      ).data,
    );
    const input = { ...quote(1), logo: { data: jpg, format: "jpg" as const } };
    const here = await renderDocumentPdfOnThisThread(input);
    const there = await renderDocumentPdf(input);
    expect(here.toString("latin1")).toContain("/Subtype /Image");
    expect(there.toString("latin1")).toContain("/Subtype /Image");
  });

  test("a renderer error reaches the caller as an Error, not as the thread's refusal", async () => {
    const broken = { ...quote(1), style: null } as unknown as Parameters<
      typeof renderDocumentPdf
    >[0];
    const error = await renderDocumentPdf(broken).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DocumentRenderError);
    expect((error as Error).message).toMatch(/null|undefined/);
  });
});

describe("a render thread that does not answer", () => {
  test("is terminated at the budget and refused as a translatable 503", async () => {
    __setRenderThreadForTest({
      workerUrl: fixture("hangs.ts"),
      timeoutMs: 300,
    });
    const started = performance.now();
    const error = await renderDocumentPdf(quote(1)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(error).toBeInstanceOf(DocumentRenderError);
    expect(error).toBeInstanceOf(AppError);
    const refusal = error as AppError;
    expect(refusal.statusCode).toBe(503);
    expect(refusal.translationKey).toBe("errors.documentRenderFailed");
    const key = "errors.documentRenderFailed" as const;
    const en = translateWithLocale("en", key);
    const pt = translateWithLocale("pt-BR", key);
    expect(en).not.toBe(refusal.translationKey);
    expect(pt).not.toBe(refusal.translationKey);
    expect(pt).not.toBe(en);
  });

  test("releases the queue: the render waiting behind it completes", async () => {
    __setRenderThreadForTest({
      workerUrl: fixture("hangs.ts"),
      timeoutMs: 300,
    });
    const stuck = renderDocumentPdf(quote(1)).then(
      () => "rendered",
      (e: unknown) => e,
    );
    // Queued while the first holds the slot; it runs with the real thread once the slot frees.
    __setRenderThreadForTest({ timeoutMs: 10_000 });
    const next = renderDocumentPdf(quote(2));
    expect(await stuck).toBeInstanceOf(DocumentRenderError);
    expect(drawnText(await next)).toContain("Serviço número 2");
  });

  test("a thread that throws is refused, and the next render runs", async () => {
    __setRenderThreadForTest({ workerUrl: fixture("throws.ts") });
    const warn = spyOn(logger, "warn");
    let error: unknown;
    try {
      error = await renderDocumentPdf(quote(1)).then(
        () => null,
        (e: unknown) => e,
      );
      // The reason reaches the log, since the caller only sees the translated sentence.
      expect(
        warn.mock.calls.some((c) =>
          String(c[0]).includes("render thread blew up"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(error).toBeInstanceOf(DocumentRenderError);
    // The log line names what the thread threw.
    expect((error as DocumentRenderError).reason).toContain(
      "render thread blew up",
    );
    __setRenderThreadForTest(null);
    expect(drawnText(await renderDocumentPdf(quote(1)))).toContain(
      "Serviço número 1",
    );
  });

  test("a thread that exits without answering is refused, not awaited forever", async () => {
    __setRenderThreadForTest({
      workerUrl: fixture("exits.ts"),
      timeoutMs: 20_000,
    });
    const started = performance.now();
    const error = await renderDocumentPdf(quote(1)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DocumentRenderError);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  test("the thread is stopped once the render is decided, answered or timed out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "render-thread-"));
    // Stopped means the file the thread appends to every 20 ms holds still across three polls.
    const stops = async (file: string) => {
      let last = -1;
      let still = 0;
      await until(
        `${file} to stop growing`,
        async () => {
          const size = (await stat(file).catch(() => null))?.size ?? 0;
          still = size === last ? still + 1 : 0;
          last = size;
          return still >= 3;
        },
        { everyMs: 100 },
      );
    };
    try {
      __setRenderThreadForTest({
        workerUrl: fixture("ticks.ts"),
        timeoutMs: 300,
      });
      const timedOut = join(dir, "timed-out");
      const refused = await renderDocumentPdf({
        ...quote(1),
        meta: { title: timedOut, number: "silent", date: "" },
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(refused).toBeInstanceOf(DocumentRenderError);
      await stops(timedOut);

      const answered = join(dir, "answered");
      const pdf = await renderDocumentPdf({
        ...quote(1),
        meta: { title: answered, number: "answer", date: "" },
      });
      expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      await stops(answered);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
