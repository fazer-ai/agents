import { describe, expect, jest, test } from "bun:test";
import type { DocumentBranding } from "@/api/features/branding/branding.service";
import {
  escapeHtml,
  heldBranding,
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

// A held branding whose reads settle by hand, on a clock the test moves.
function manual() {
  const reads: PromiseWithResolvers<DocumentBranding | null>[] = [];
  const warnings: string[] = [];
  const state = { clock: 0 };
  const held = heldBranding(
    () => {
      const read = Promise.withResolvers<DocumentBranding | null>();
      reads.push(read);
      return read.promise;
    },
    {
      now: () => state.clock,
      warn: (reason) => warnings.push(reason),
    },
  );
  const name = async () => (await held.current())?.brandName;
  return { held, reads, warnings, state, name };
}
const named = (brandName: string | null, version = "42") =>
  branding({ brandName, version });

describe("heldBranding", () => {
  test("reads again once a read settled, so a change shows on the next request", async () => {
    const names = ["A", "B"];
    const held = heldBranding(async () => named(names.shift() ?? null));
    expect((await held.current())?.brandName).toBe("A");
    expect((await held.current())?.brandName).toBe("B");
  });

  test("a read that never settles is replaced once after a minute, and never by a third", async () => {
    const { reads, state, name } = manual();
    const first = name();
    state.clock = 59_000;
    expect(await name()).toBeUndefined();
    expect(reads).toHaveLength(1);

    state.clock = 61_000;
    const second = name();
    expect(reads).toHaveLength(2);
    state.clock = 200_000;
    expect(await name()).toBeUndefined();
    expect(reads).toHaveLength(2);

    // The one given up on settling late frees its place without discarding the newer one.
    reads[0]?.resolve(null);
    await first;
    state.clock = 200_001;
    const third = name();
    expect(reads).toHaveLength(3);
    reads[1]?.resolve(null);
    await second;
    reads[2]?.resolve(named("back"));
    expect(await third).toBe("back");
  });

  test("a read given up on that settles late leaves the newer one shared", async () => {
    const { reads, state, name } = manual();
    const first = name();
    state.clock = 61_000;
    const second = name();
    reads[0]?.resolve(null);
    await first;
    const joined = name();
    expect(reads).toHaveLength(2);
    reads[1]?.resolve(named("back"));
    expect(await second).toBe("back");
    expect(await joined).toBe("back");
  });

  test("a read that fails or is late answers the last one that arrived", async () => {
    const { reads, state, name } = manual();
    const first = name();
    reads[0]?.resolve(named("Aurora"));
    expect(await first).toBe("Aurora");

    const failed = name();
    reads[1]?.reject(new Error("refused"));
    expect(await failed).toBe("Aurora");

    const late = name();
    state.clock = 10_000;
    expect(await name()).toBe("Aurora");
    expect(await late).toBe("Aurora");
    expect(reads).toHaveLength(3);
  });

  test("an identity that was cleared is remembered as cleared", async () => {
    const { held, reads, name } = manual();
    const first = name();
    reads[0]?.resolve(named("Aurora"));
    await first;
    const cleared = held.current();
    reads[1]?.resolve(null);
    expect(await cleared).toBeNull();
    const failed = held.current();
    reads[2]?.reject(new Error("refused"));
    expect(await failed).toBeNull();
  });

  test("an older read that settles after a newer one does not replace it", async () => {
    const { reads, state, name } = manual();
    const first = name();
    state.clock = 61_000;
    const second = name();
    reads[1]?.resolve(named("new"));
    expect(await second).toBe("new");
    reads[0]?.resolve(named("old"));
    await first;
    const failed = name();
    reads[2]?.reject(new Error("refused"));
    expect(await failed).toBe("new");
  });

  test("a write is served at once, over a read that started before it", async () => {
    const { held, reads, name } = manual();
    const before = name();
    held.written(named("written", "43"));
    reads[0]?.resolve(named("old", "42"));
    expect(await before).toBe("written");
    const failed = name();
    reads[1]?.reject(new Error("refused"));
    expect(await failed).toBe("written");
  });

  test("of two writes the later one stays, whichever is reported last", async () => {
    const { held, reads, name } = manual();
    held.written(named("second", "44"));
    held.written(named("first", "43"));
    const failed = name();
    reads[0]?.reject(new Error("refused"));
    expect(await failed).toBe("second");
  });

  test("a read after a write replaces it, a version behind included", async () => {
    const { held, reads, name } = manual();
    held.written(named("written", "44"));
    const restored = name();
    reads[0]?.resolve(named("restored", "10"));
    expect(await restored).toBe("restored");
  });

  test("the warning comes once a minute, however many reads fail or are late", async () => {
    const { reads, warnings, state, name } = manual();
    for (let i = 0; i < 3; i++) {
      const failed = name();
      reads[i]?.reject(new Error("refused"));
      await failed;
    }
    expect(warnings).toEqual(["failed"]);
    state.clock = 61_000;
    const burst = [name(), name(), name()];
    await Promise.all(burst);
    expect(warnings).toEqual(["failed", "late"]);
  });

  test("a read that arrives warns of nothing, its deadline passed included", async () => {
    jest.useFakeTimers();
    try {
      const { reads, warnings, name } = manual();
      const first = name();
      reads[0]?.resolve(null);
      await first;
      jest.advanceTimersByTime(600);
      expect(warnings).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});
