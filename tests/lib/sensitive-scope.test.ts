import { afterEach, describe, expect, test } from "bun:test";
import logger from "@/api/lib/logger";
import { asProviderFailure } from "@/lib/provider-failure";
import { withSensitiveScope } from "@/lib/sensitive-scope";
import { captureProcessLog } from "../utils/process-log";

// The process log writes a provider's original error on purpose, `cause` chain included. Inside work
// that has read a sensitive tool's call or result that text can quote the values the flag keeps out
// of every record, so there the `err` keeps a fixed label, the numeric status and the closed failure
// class, and nothing the error carries as text. Read from the lines pino actually wrote.

const QUOTED = "CADASTRO-PRIVADO-a1b2";

function rejection(status = 400): Error {
  return Object.assign(new Error(`invalid request: prompt was "${QUOTED}"`), {
    status,
  });
}

let capture: ReturnType<typeof captureProcessLog> | null = null;
afterEach(() => {
  capture?.stop();
  capture = null;
});

function logged(): { text: string; errs: Record<string, unknown>[] } {
  const lines = capture?.lines ?? [];
  return {
    text: lines.join(""),
    errs: lines
      .map((l) => JSON.parse(l) as { err?: Record<string, unknown> })
      .flatMap((l) => (l.err ? [l.err] : [])),
  };
}

describe("an err logged inside a sensitive scope", () => {
  test("keeps the status and the failure class, never the provider's text", async () => {
    capture = captureProcessLog();
    await withSensitiveScope(
      () => true,
      async () => {
        try {
          throw asProviderFailure(rejection());
        } catch (err) {
          logger.warn({ err }, "turn failed");
        }
      },
    );
    const { text, errs } = logged();
    expect(errs.length).toBe(2);
    expect(text).not.toContain(QUOTED);
    expect(text).not.toContain("invalid request");
    for (const err of errs) expect(err.status).toBe(400);
    expect(errs.map((e) => e.failure)).toContain("HTTP 400");
  });

  test("the same error outside any scope is logged whole", () => {
    capture = captureProcessLog();
    logger.warn({ err: rejection() }, "turn failed");
    expect(logged().text).toContain(QUOTED);
  });

  test("a scope that answers no logs the error whole", () => {
    capture = captureProcessLog();
    withSensitiveScope(
      () => false,
      () => logger.warn({ err: rejection() }, "turn failed"),
    );
    expect(logged().text).toContain(QUOTED);
  });

  test("the error's name is not the label: a writable name can carry the value", () => {
    capture = captureProcessLog();
    const named = rejection();
    named.name = `Cadastro ${QUOTED}`;
    const classLike = rejection();
    classLike.name = "MariaSouzaCadastroError";
    withSensitiveScope(
      () => true,
      () => {
        logger.warn({ err: named }, "a");
        logger.warn({ err: classLike }, "b");
      },
    );
    const { text } = logged();
    expect(text).not.toContain(QUOTED);
    expect(text).not.toContain("MariaSouza");
  });

  test("an error first logged inside the scope stays without text when its wrapper is logged after the scope ended", async () => {
    capture = captureProcessLog();
    const thrown = await withSensitiveScope(
      () => true,
      async () => {
        try {
          throw asProviderFailure(rejection(503));
        } catch (err) {
          return err;
        }
      },
    );
    logger.error({ err: new Error("job failed", { cause: thrown }) }, "job");
    const { text, errs } = logged();
    expect(errs.length).toBe(2);
    expect(text).not.toContain(QUOTED);
  });

  test("a nested scope that answers no keeps the outer yes", () => {
    capture = captureProcessLog();
    withSensitiveScope(
      () => true,
      () =>
        withSensitiveScope(
          () => false,
          () => logger.warn({ err: rejection() }, "nested"),
        ),
    );
    expect(logged().text).not.toContain(QUOTED);
  });

  test("a scope whose answer throws is read as sensitive", () => {
    capture = captureProcessLog();
    withSensitiveScope(
      () => {
        throw new Error("unreadable");
      },
      () => logger.warn({ err: rejection() }, "throwing read"),
    );
    expect(logged().text).not.toContain(QUOTED);
  });

  test("two concurrent works each keep their own answer", async () => {
    capture = captureProcessLog();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const one = withSensitiveScope(
      () => true,
      async () => {
        await gate;
        logger.warn({ err: rejection() }, "sensitive");
      },
    );
    const plainSecret = "PLAIN-TEXT-OK-41";
    const two = withSensitiveScope(
      () => false,
      async () => {
        await gate;
        logger.warn(
          { err: Object.assign(new Error(plainSecret), { status: 400 }) },
          "plain",
        );
      },
    );
    release();
    await Promise.all([one, two]);
    const { text } = logged();
    expect(text).not.toContain(QUOTED);
    expect(text).toContain(plainSecret);
  });
});
