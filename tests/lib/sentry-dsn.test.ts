import { describe, expect, test } from "bun:test";
import { dsnOf, parseSentryDsn } from "@/lib/sentry-dsn";

describe("parseSentryDsn", () => {
  test.each([undefined, "", "   "])("no DSN turns reporting off: %p", (raw) => {
    expect(parseSentryDsn(raw)).toBeNull();
  });

  test.each([
    [
      "https://abc123@errors.example.com/42",
      "https://errors.example.com/api/42/envelope/",
    ],
    [
      " http://abc123@localhost:8000/7 ",
      "http://localhost:8000/api/7/envelope/",
    ],
    [
      "https://abc123@example.com/a/prefix/42",
      "https://example.com/a/prefix/api/42/envelope/",
    ],
  ])("%s", (dsn, url) => {
    expect(parseSentryDsn(dsn)).toEqual({ url, publicKey: "abc123" });
  });

  test.each([
    "MARKER",
    "https://errors.example.com/42?MARKER",
    "https://MARKER@errors.example.com/",
    "https://MARKER@errors.example.com/project",
    "https://MARKER-key@errors.example.com/42",
    "ftp://MARKER@errors.example.com/42",
    "https://abc:MARKER@errors.example.com/42",
  ])("refused without repeating it: %s", (dsn) => {
    let refusal = "";
    try {
      parseSentryDsn(dsn);
    } catch (error) {
      refusal = Bun.inspect(error);
    }
    expect(refusal).toContain("SENTRY_DSN");
    expect(refusal).toContain("Copy the DSN");
    expect(refusal).not.toContain("MARKER");
  });

  test("a secret key is named as the problem", () => {
    expect(() => parseSentryDsn("https://a:b@example.com/1")).toThrow(
      "secret key",
    );
  });
});

test.each([
  "https://a1b2@errors.example.com/7",
  "http://a1b2@10.0.0.5:8900/base/path/42",
  "https://a1b2@errors.example.com/api/7/envelope/9",
])("the page is handed back %s", (dsn) => {
  const destination = parseSentryDsn(dsn);
  expect(destination && dsnOf(destination)).toBe(dsn);
});
