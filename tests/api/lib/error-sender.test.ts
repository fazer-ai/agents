import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { errorEvent } from "@/api/lib/error-event";
import { createErrorSender } from "@/api/lib/error-sender";
import logger from "@/api/lib/logger";
import { errorCollector, NativeResponse } from "@/tests/utils/error-collector";

const event = () =>
  errorEvent(new Error("x"), {}, { release: "a@1", environment: "test" });
const open: { stop: () => unknown }[] = [];
const collector = (...args: Parameters<typeof errorCollector>) => {
  const made = errorCollector(...args);
  open.push(made);
  return { ...made, sender: createErrorSender(made.destination, "agents/1") };
};
afterEach(async () => {
  for (const one of open.splice(0)) await one.stop();
});

describe("createErrorSender", () => {
  test("the event arrives in an envelope, with the key in the header", async () => {
    const { sender, received } = collector();
    const sent = event();
    sender.send(sent);
    await sender.flush(5_000);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      path: "/api/1/envelope/",
      auth: "Sentry sentry_version=7, sentry_client=agents/1, sentry_key=pubkey",
      event: { event_id: sent.event_id },
    });
  });

  test("the same error twice is two events", async () => {
    const { sender, received } = collector();
    sender.send(event());
    sender.send(event());
    await sender.flush(5_000);
    expect(received).toHaveLength(2);
  });

  const limited = (headers: Record<string, string>, status = 429) =>
    new NativeResponse(null, { status, headers });
  test.each([
    ["a 429", () => limited({}), 1],
    ["a 429 with its wait", () => limited({ "retry-after": "60" }), 1],
    [
      "a limit on errors",
      () => limited({ "x-sentry-rate-limits": "60:error;default:key" }, 200),
      1,
    ],
    [
      "a limit on everything",
      () => limited({ "x-sentry-rate-limits": "60::organization" }, 200),
      1,
    ],
    [
      "a limit on something else",
      () => limited({ "x-sentry-rate-limits": "60:transaction:key" }, 200),
      2,
    ],
  ])("%s", async (_, answer, arrived) => {
    const { sender, received } = collector(answer);
    sender.send(event());
    await sender.flush(5_000);
    sender.send(event());
    await sender.flush(5_000);
    expect(received).toHaveLength(arrived);
  });

  test("a service that never answers holds the flush for its bound only", async () => {
    const { sender } = collector(() => new Promise<Response>(() => {}));
    sender.send(event());
    const startedAt = Date.now();
    await sender.flush(200);
    const waited = Date.now() - startedAt;
    expect(waited).toBeGreaterThanOrEqual(190);
    expect(waited).toBeLessThan(5_000);
  });

  test("with 30 on their way, the next one is dropped", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { sender, received } = collector(async () => {
      await held;
      return new NativeResponse("{}");
    });
    for (let i = 0; i < 31; i++) sender.send(event());
    release();
    await sender.flush(10_000);
    expect(received).toHaveLength(30);
  });

  test("a service that refuses or is down is one line a minute, with no address", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const refusing = collector(
        () => new NativeResponse(null, { status: 403 }),
      );
      refusing.sender.send(event());
      refusing.sender.send(event());
      await refusing.sender.flush(5_000);
      expect(warn.mock.calls.map((call) => call.slice(1) as unknown[])).toEqual(
        [["HTTP 403"]],
      );
      warn.mockClear();
      const gone = errorCollector();
      await gone.stop();
      // Only for the native fetch it installs.
      collector();
      const sender = createErrorSender(gone.destination, "agents/1");
      sender.send(event());
      await sender.flush(5_000);
      expect(warn.mock.calls.map((call) => call.slice(1) as unknown[])).toEqual(
        [["no answer"]],
      );
    } finally {
      warn.mockRestore();
    }
  });
});
