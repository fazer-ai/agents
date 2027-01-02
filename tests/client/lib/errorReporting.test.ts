/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createPageErrors,
  type ErrorReportingConfig,
} from "@/client/lib/errorReporting";
import {
  errorCollector,
  NativeResponse,
  PLANTED,
  PLANTED_TEXT,
  plantedIn,
} from "@/tests/utils/error-collector";
import { until } from "@/tests/utils/poll";

// The errors of the console's pages (docs/error-reporting.md), from the browser's own events to what a
// service receives.

const SCRIPT = "http://localhost:3000/index-abcd1234.js";
const OTHER = "http://localhost:3000/index-efgh5678.js";
const at = (line: number, script = SCRIPT) => `    at n (${script}:${line}:20)`;

let collector: ReturnType<typeof errorCollector>;
let config: ErrorReportingConfig;
let clock = 0;
const running: { stop: () => void }[] = [];
const page = (options: Parameters<typeof createPageErrors>[0] = {}) => {
  const errors = createPageErrors({ now: () => clock, ...options });
  running.push(errors);
  errors.watch();
  return errors;
};

const scripts = Object.getOwnPropertyDescriptor(document, "scripts");
const href = location.href;
beforeEach(() => {
  clock = 0;
  collector = errorCollector();
  config = { dsn: collector.dsn, release: "agents@1.2.3", environment: "test" };
  window.location.href = "http://localhost:3000/invite/planted-invite?t=1";
  Object.defineProperty(document, "scripts", {
    configurable: true,
    value: [
      { src: "" },
      { src: SCRIPT },
      { src: "https://accounts.google.com/gsi/client" },
    ],
  });
});
afterEach(async () => {
  for (const one of running.splice(0)) one.stop();
  if (scripts) Object.defineProperty(document, "scripts", scripts);
  else Reflect.deleteProperty(document, "scripts");
  window.location.href = href;
  await collector.stop();
});

const failed = (message: string, ...lines: string[]) =>
  Object.assign(new TypeError(message), {
    stack: [`TypeError: ${message}`, ...lines].join("\n"),
  });
const uncaught = (error: unknown, place: ErrorEventInit = {}) =>
  window.dispatchEvent(new ErrorEvent("error", { error, ...place }));
const rejected = (reason: unknown) =>
  window.dispatchEvent(
    Object.assign(new Event("unhandledrejection"), { reason }),
  );
async function received(count: number) {
  for (let i = 0; i < 200 && collector.received.length < count; i++)
    await Bun.sleep(5);
  await Bun.sleep(30);
  expect(collector.received).toHaveLength(count);
  // NOTE: typed as the server's event, which this one is not.
  return collector.received.map(({ raw, event }) => ({
    raw,
    // biome-ignore lint/suspicious/noExplicitAny: JSON as it arrived.
    event: event as any,
  }));
}
const framesOf = async () =>
  (await received(1)).map(
    ({ event }) => event.exception.values.at(-1).stacktrace?.frames,
  )[0];

describe("what leaves the page", () => {
  test("is the class, the calls, who was there and the version, and nothing of the message or the address", async () => {
    const errors = page();
    errors.setAccount("42", true);
    errors.start(config);
    const cause = failed(`because ${PLANTED_TEXT}`, at(3));
    const error = Object.assign(
      failed(`${PLANTED_TEXT}\n${at(9)}\nend`, at(1), at(2)),
      { cause, body: PLANTED_TEXT },
    );
    uncaught(error);
    const [{ event, raw }] = (await received(1)) as [
      { event: Record<string, unknown>; raw: string },
    ];
    expect(plantedIn(raw)).toEqual([]);
    expect(raw).not.toContain("planted-invite");
    expect(raw.toLowerCase()).not.toContain("cookie");
    const frame = (lineno: number) => ({
      filename: "index-abcd1234.js",
      lineno,
      colno: 20,
      in_app: true,
    });
    expect(event).toEqual({
      event_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      timestamp: expect.any(Number),
      platform: "javascript",
      level: "error",
      release: "agents@1.2.3",
      environment: "test",
      tags: { runtime: "page" },
      user: { id: "42", ip_address: null },
      sdk: {
        name: "agents-page",
        version: "agents@1.2.3",
        settings: { infer_ip: "never" },
      },
      fingerprint: [
        "TypeError index-abcd1234.js:3:20",
        "TypeError index-abcd1234.js:2:20 index-abcd1234.js:1:20",
      ],
      exception: {
        values: [
          {
            type: "TypeError",
            value: "(message withheld)",
            stacktrace: { frames: [frame(3)] },
            mechanism: {
              type: "chained",
              handled: false,
              exception_id: 1,
              parent_id: 0,
            },
          },
          {
            type: "TypeError",
            value: "(message withheld)",
            stacktrace: { frames: [frame(2), frame(1)] },
            mechanism: { type: "generic", handled: false, exception_id: 0 },
          },
        ],
      },
    });
  });

  test("names only the page's own scripts, whatever a stack says", async () => {
    page().start(config);
    uncaught(
      failed(
        "x",
        "    at Array.map (<anonymous>)",
        `    at async ${PLANTED.sentence} (${SCRIPT}?v=${PLANTED.key}:1:20)`,
        `    at ${SCRIPT}:1:${PLANTED.phone}`,
        `    at ${SCRIPT}:${PLANTED.phone}:1`,
        `    at n (${location.href}:4:5)`,
        `    at n (http://localhost:3000/${PLANTED.key}.js:4:5)`,
        "    at n (https://accounts.google.com/gsi/client:4:5)",
      ),
    );
    const outside = { filename: "(outside the app)", in_app: false };
    const ours = { filename: "index-abcd1234.js", in_app: true };
    expect(await framesOf()).toEqual([
      outside,
      outside,
      outside,
      { ...ours, colno: 1 },
      { ...ours, lineno: 1 },
      { ...ours, lineno: 1, colno: 20 },
    ]);
  });

  test("reads the calls as Firefox and Safari write them", async () => {
    page().start(config);
    const error = failed("index");
    error.stack = `n@${SCRIPT}:1:20\n@${SCRIPT}:2:30\n${SCRIPT}:3:40\n[native code]`;
    uncaught(error);
    expect(
      (await framesOf()).map((frame: { lineno: number }) => frame.lineno),
    ).toEqual([3, 2, 1]);
  });

  test("of a value that is no error is only where it was thrown", async () => {
    page().start(config);
    uncaught(PLANTED_TEXT, { filename: SCRIPT, lineno: 7, colno: 8 });
    rejected({ typed: PLANTED_TEXT });
    const all = await received(2);
    for (const { raw } of all) expect(plantedIn(raw)).toEqual([]);
    const values = all.map(({ event }) => event.exception.values[0]);
    expect(values[0]).toMatchObject({
      type: "NonError",
      stacktrace: { frames: [{ lineno: 7, colno: 8 }] },
    });
    expect(values[1].type).toBe("NonError");
    expect(values[1]).not.toHaveProperty("stacktrace");
  });

  test("a notice of the browser with no error is nothing", async () => {
    page().start(config);
    uncaught(null, { message: "Script error." });
    uncaught(failed("x", at(1)));
    await received(1);
  });

  test("an error that cannot be read breaks nothing", async () => {
    page().start(config);
    const hostile = new Error("x");
    Object.defineProperty(hostile, "stack", {
      get() {
        throw new Error("no");
      },
    });
    uncaught(hostile);
    uncaught(failed("x", at(1)));
    await received(1);
  });
});

test("the request takes no cookie and no address of the page, and outlives it", async () => {
  const through = globalThis.fetch;
  const asked: (RequestInit | undefined)[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    asked.push(init);
    return through(input, init);
  }) as typeof fetch;
  try {
    page().start(config);
    uncaught(failed("x", at(1)));
    await received(1);
  } finally {
    globalThis.fetch = through;
  }
  expect(asked).toHaveLength(1);
  // NOTE: a header of ours would make the browser ask the service for permission first.
  expect(asked[0]).not.toHaveProperty("headers");
  expect(asked[0]).toMatchObject({
    credentials: "omit",
    referrerPolicy: "no-referrer",
    keepalive: true,
  });
});

test("an error asks to outlive the page only while the browser would take it", async () => {
  await collector.stop();
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  // NOTE: the status comes at once and the end of the answer is held, as a slow service may do.
  collector = errorCollector(
    () =>
      new NativeResponse(
        new ReadableStream({
          async start(body) {
            body.enqueue(new TextEncoder().encode("{"));
            await held;
            body.enqueue(new TextEncoder().encode("}"));
            body.close();
          },
        }),
      ),
  );
  const through = globalThis.fetch;
  const asked: { bytes: number; keepalive?: boolean }[] = [];
  let refused = 0;
  let ended = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({
      bytes: init?.body instanceof Uint8Array ? init.body.length : 0,
      keepalive: init?.keepalive,
    });
    return refused-- > 0
      ? Promise.reject(new TypeError("offline"))
      : through(input, init).then((response) => {
          const read = response.arrayBuffer.bind(response);
          response.arrayBuffer = () => read().finally(() => ended++);
          return response;
        });
  }) as typeof fetch;
  const big = (line: number) =>
    failed("x", ...Array.from({ length: 35 }, (_, i) => at(line * 100 + i)));
  try {
    refused = 2;
    page().start({ ...config, dsn: collector.dsn });
    for (let i = 1; i <= 19; i++) uncaught(big(i));
    await until("the 19 events", () => asked.length === 19);
    const fits = asked.map(
      (_, i) =>
        asked.slice(0, i + 1).reduce((sum, { bytes }) => sum + bytes, 0) <=
        65_536,
    );
    expect(fits).toContain(false);
    expect(asked.map(({ keepalive }) => keepalive)).toEqual(fits);
    // NOTE: both the answered ones and the two that failed give their bytes back.
    await received(17);
    clock = 60_000;
    uncaught(big(20));
    expect(asked.pop()?.keepalive).toBe(false);
    answer();
    await until("the end of the answers", () => ended === 18);
    clock = 120_000;
    for (let i = 21; i <= 39; i++) uncaught(big(i));
    expect(asked.slice(19).map(({ keepalive }) => keepalive)).toEqual(fits);
  } finally {
    globalThis.fetch = through;
  }
});

describe("how often", () => {
  const startedPage = async () => {
    page().start(config);
    uncaught(failed("first", at(900)));
    await received(1);
    collector.received.length = 0;
  };

  test("the same class and calls go once a minute, whatever the message", async () => {
    await startedPage();
    for (let i = 0; i < 50; i++) uncaught(failed(`order ${i}`, at(1)));
    await received(1);
    clock = 59_999;
    uncaught(failed("x", at(1)));
    await received(1);
    clock = 60_000;
    uncaught(failed("x", at(1)));
    await received(2);
  });

  test("another place, another class or another script is another error", async () => {
    await startedPage();
    uncaught(failed("x", at(1)));
    uncaught(failed("x", at(2)));
    uncaught(Object.assign(new RangeError("x"), { stack: at(1) }));
    uncaught(failed("x", at(1, OTHER)));
    await received(4);
  });

  test("at most 20 a minute in all", async () => {
    await startedPage();
    for (let i = 0; i < 30; i++) uncaught(failed("x", at(i + 1)));
    await received(19);
    clock = 60_000;
    uncaught(failed("x", at(500)));
    await received(20);
  });

  test("what waited counts from the moment it leaves", async () => {
    const errors = page();
    for (let i = 0; i < 30; i++) uncaught(failed("x", at(i + 1)));
    clock = 300_000;
    errors.start(config);
    await received(20);
    uncaught(failed("x", at(1)));
    uncaught(failed("x", at(100)));
    await received(20);
  });

  test("a loop while it waits leaves room for another error", async () => {
    const errors = page();
    for (let i = 0; i < 100; i++) uncaught(failed(`${i}`, at(1)));
    uncaught(failed("x", at(2)));
    errors.start(config);
    await received(2);
  });

  test("a service that asks for a pause gets it", async () => {
    await collector.stop();
    collector = errorCollector(() => new NativeResponse("", { status: 429 }));
    page().start({ ...config, dsn: collector.dsn });
    uncaught(failed("x", at(1)));
    await received(1);
    uncaught(failed("x", at(2)));
    await received(1);
  });
});

describe("whose it was", () => {
  const userOf = async () =>
    (await received(1)).map(({ event }) => event.user.id)[0];

  test("an error from before the answer is of the session the page opened with, also after it changed", async () => {
    const errors = page();
    uncaught(failed("x", at(1)));
    errors.setAccount("42", true);
    errors.setAccount("77");
    errors.start(config);
    expect(await userOf()).toBe("42");
  });

  test("an error from while someone was signed in stays theirs after they left", async () => {
    const errors = page();
    errors.setAccount("42", true);
    uncaught(failed("x", at(1)));
    errors.setAccount(null);
    errors.start(config);
    expect(await userOf()).toBe("42");
  });

  test("is still known when reporting was off and came on", async () => {
    const errors = page();
    errors.setAccount("42", true);
    errors.start(null);
    errors.start(config);
    uncaught(failed("x", at(1)));
    expect(await userOf()).toBe("42");
  });

  test("an error from before a sign-in the server had not answered about is nobody's", async () => {
    const errors = page();
    uncaught(failed("x", at(1)));
    errors.setAccount("77");
    errors.setAccount("77", true);
    errors.start(config);
    expect(await userOf()).toBeUndefined();
  });
});

describe("when the screen is gone", () => {
  const user = { id: "42" };
  const asking = (answer: () => Promise<never> | object) => {
    let asked = 0;
    const errors = page({
      ask: async () => {
        asked += 1;
        return (await answer()) as never;
      },
    });
    return { errors, asked: () => asked };
  };

  test("an error that waits makes the page read the session by itself, before or after it", async () => {
    for (const first of ["error", "screen"]) {
      collector.received.length = 0;
      const { errors, asked } = asking(() => ({
        user,
        errorReporting: config,
      }));
      if (first === "error") uncaught(failed("x", at(1)));
      errors.lostScreen();
      if (first === "screen") {
        expect(asked()).toBe(0);
        uncaught(failed("x", at(1)));
      }
      expect((await received(1))[0]?.event.user.id).toBe("42");
      expect(asked()).toBe(1);
      errors.stop();
    }
  });

  test("with the screen up, the page leaves it to who reads the session", async () => {
    const { asked } = asking(() => ({ user, errorReporting: config }));
    uncaught(failed("x", at(1)));
    await received(0);
    expect(asked()).toBe(0);
  });

  test("a read on its way is waited for, however slow, and only its failure makes the page ask", async () => {
    for (const fails of [false, true]) {
      collector.received.length = 0;
      const { errors, asked } = asking(() => ({
        user,
        errorReporting: config,
      }));
      let finish = () => {};
      const slow = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const reading = errors.reading(async () => {
        await slow;
        if (!fails) errors.start(config);
      });
      uncaught(failed("x", at(1)));
      errors.lostScreen();
      await Bun.sleep(30);
      expect(asked()).toBe(0);
      finish();
      await reading;
      await received(1);
      expect(asked()).toBe(fails ? 1 : 0);
      errors.stop();
    }
  });

  test("a read that fails is not tried again and is no error of the page", async () => {
    const { errors, asked } = asking(() => Promise.reject(new Error("down")));
    uncaught(failed("x", at(1)));
    errors.lostScreen();
    await Bun.sleep(10);
    uncaught(failed("x", at(2)));
    await received(0);
    expect(asked()).toBe(1);
  });

  test("nothing is read when the server has already answered, with or without reporting", async () => {
    for (const answer of [null, config]) {
      const { errors, asked } = asking(() => ({
        user,
        errorReporting: config,
      }));
      errors.start(answer);
      uncaught(failed("x", at(1)));
      errors.lostScreen();
      await Bun.sleep(30);
      expect(asked()).toBe(0);
      errors.stop();
    }
  });
});

describe("the file that sends", () => {
  const real = () => import("@/client/lib/errorReportingSender");

  test("is never asked for when reporting is off, and nothing is kept", async () => {
    const asked: number[] = [];
    const errors = page({
      load: (attempt) => {
        asked.push(attempt);
        return real();
      },
    });
    uncaught(failed("x", at(1)));
    errors.start(null);
    uncaught(failed("x", at(2)));
    await received(0);
    expect(asked).toEqual([]);
    errors.start(config);
    uncaught(failed("x", at(3)));
    expect(await framesOf()).toMatchObject([{ lineno: 3 }]);
  });

  test("is asked for again after a failure, and what waited goes", async () => {
    const asked: number[] = [];
    const errors = page({
      retryMs: [20],
      load: (attempt) => {
        asked.push(attempt);
        return attempt < 2 ? Promise.reject(new Error("offline")) : real();
      },
    });
    uncaught(failed("x", at(1)));
    errors.start(config);
    await Bun.sleep(5);
    uncaught(failed("x", at(2)));
    await received(2);
    expect(asked).toEqual([0, 1, 2]);
  });

  test("is asked for once while it is on its way or there", async () => {
    let asked = 0;
    const errors = page({
      load: () => {
        asked += 1;
        return real();
      },
    });
    errors.start(config);
    errors.start({ ...config, release: "agents@9.9.9" });
    uncaught(failed("x", at(1)));
    await received(1);
    errors.start({ ...config, release: "agents@9.9.9" });
    uncaught(failed("x", at(2)));
    for (const { event } of await received(2))
      expect(event.release).toBe("agents@1.2.3");
    expect(asked).toBe(1);
  });
});
