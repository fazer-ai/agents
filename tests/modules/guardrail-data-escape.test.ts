import { describe, expect, test } from "bun:test";
import {
  asData,
  clipData,
  clipDataEnd,
  escapedLength,
} from "@/modules/guardrails/data-escape";

// The escaped size of a block, and the cut that keeps a block within a budget once it is escaped.

const SAMPLES = [
  "",
  "texto simples",
  "a<b>c&d",
  "&lt; já escapado",
  "<<<>>>&&&",
  "emoji 😀 no meio <tag>",
];

describe("the escaped size", () => {
  test("is the length of the escaped text", () => {
    for (const s of SAMPLES) expect(escapedLength(s)).toBe(asData(s).length);
  });
});

describe("the cut to an escaped budget", () => {
  test("keeps the start, and the escaped result fits the budget at its longest", () => {
    const s = `${"<".repeat(10)}${"x".repeat(10)}`;
    const cut = clipData(s, 45);
    expect(cut).toBe(`${"<".repeat(10)}xxxxx`);
    expect(asData(cut).length).toBe(45);
    expect(clipData(s, 6)).toBe("<");
    expect(clipData(s, 3)).toBe("");
  });

  test("keeps the end when cutting from the start", () => {
    const s = `${"x".repeat(10)}${"&".repeat(10)}`;
    const cut = clipDataEnd(s, 53);
    expect(cut).toBe(`xxx${"&".repeat(10)}`);
    expect(asData(cut).length).toBe(53);
  });

  test("leaves a text that fits as it is", () => {
    for (const s of SAMPLES) {
      expect(clipData(s, escapedLength(s))).toBe(s);
      expect(clipDataEnd(s, escapedLength(s))).toBe(s);
    }
  });

  test("never splits a surrogate pair", () => {
    const s = "ab😀cd";
    expect(clipData(s, 3)).toBe("ab");
    expect(clipData(s, 4)).toBe("ab😀");
    expect(clipDataEnd(s, 3)).toBe("cd");
    expect(clipDataEnd(s, 4)).toBe("😀cd");
  });
});
