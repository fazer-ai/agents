import { describe, expect, test } from "bun:test";
import type { DocumentBranding } from "@/api/features/branding/branding.service";
import {
  boundedBrandingRead,
  escapeHtml,
  injectBranding,
} from "@/api/lib/branded-document";

// What the served document carries is asserted through the real app, in
// tests/api/branded-document-app.test.ts.

const branding = (over: Partial<DocumentBranding> = {}): DocumentBranding => ({
  brandName: "Glowryia Agents",
  version: "42",
  favicon: { light: null, dark: null },
  mark: { light: null, dark: null },
  ...over,
});

describe("escapeHtml", () => {
  test("neutralizes the characters that would break out of an attribute", () => {
    expect(escapeHtml('a&b<c>"d')).toBe("a&amp;b&lt;c&gt;&quot;d");
  });
});

describe("injectBranding", () => {
  test("a public URL with a trailing slash does not double it", () => {
    const doc = injectBranding(
      "<title>x</title>",
      branding({ mark: { light: "image/png", dark: null } }),
      "https://agents.example.com/",
    );
    expect(doc).toContain(
      'content="https://agents.example.com/api/v1/branding/asset/mark/light?v=42"',
    );
  });
});

describe("boundedBrandingRead", () => {
  test("reads again once a read settled, so a change shows on the next request", async () => {
    const names = ["A", "B"];
    const read = boundedBrandingRead(async () =>
      branding({ brandName: names.shift() ?? null }),
    );
    expect((await read())?.brandName).toBe("A");
    expect((await read())?.brandName).toBe("B");
  });

  test("a read that never settles is replaced once after a minute, and never by a third", async () => {
    let clock = 0;
    const settle: ((b: DocumentBranding | null) => void)[] = [];
    const read = boundedBrandingRead(
      () => new Promise((resolve) => settle.push(resolve)),
      () => clock,
    );
    const first = read();
    clock = 59_000;
    expect(await read()).toBeNull();
    expect(settle).toHaveLength(1);

    clock = 61_000;
    const second = read();
    expect(settle).toHaveLength(2);
    clock = 200_000;
    expect(await read()).toBeNull();
    expect(settle).toHaveLength(2);

    // The one given up on settling late frees its place without discarding the newer one.
    settle[0]?.(null);
    expect(await first).toBeNull();
    clock = 200_001;
    const third = read();
    expect(settle).toHaveLength(3);
    settle[1]?.(null);
    await second;
    settle[2]?.(branding({ brandName: "back" }));
    expect((await third)?.brandName).toBe("back");
  });

  test("a read given up on that settles late leaves the newer one shared", async () => {
    let clock = 0;
    const settle: ((b: DocumentBranding | null) => void)[] = [];
    const read = boundedBrandingRead(
      () => new Promise((resolve) => settle.push(resolve)),
      () => clock,
    );
    const first = read();
    clock = 61_000;
    const second = read();
    settle[0]?.(null);
    await first;
    const joined = read();
    expect(settle).toHaveLength(2);
    settle[1]?.(branding({ brandName: "back" }));
    expect((await second)?.brandName).toBe("back");
    expect((await joined)?.brandName).toBe("back");
  });
});
