import { describe, expect, test } from "bun:test";
import { proactiveReadsOf } from "@/lib/code-tool-proactive";
import { checkCodeToolSyntax } from "@/lib/code-tool-syntax";

// Which data fields of a proactive message a code tool's body reads: the run asks for a message that
// carries every one, so a missed field reaches the body as undefined and an invented one stops it.

const fieldsOf = async (code: string) => (await proactiveReadsOf(code)).fields;

describe("proactiveReadsOf", () => {
  test.each([
    ["return context.proactive.order_id;", ["order_id"]],
    ["return context?.proactive?.['order id'];", ["order id"]],
    ["return context['proactive'][`order_id`];", ["order_id"]],
    [
      "const { proactive } = context; return proactive.a + proactive.b;",
      ["a", "b"],
    ],
    [
      "const { proactive: { a, b: other } } = context; return a + other;",
      ["a", "b"],
    ],
    ["const { a } = context.proactive ?? {}; return a;", ["a"]],
    ["const p = context.proactive; return p.a;", ["a"]],
    ["const c = context; return c.proactive.a;", ["a"]],
    [
      "function f() { return p.a; } const p = context.proactive; return f();",
      ["a"],
    ],
    // Somebody else's `proactive`, and the word in a text.
    ["return input.proactive.a;", []],
    ["return 'context.proactive.a';", []],
    ["return { proactive: 1 }.proactive;", []],
  ])("%s", async (code, fields) => {
    expect(await proactiveReadsOf(code)).toEqual({ fields, unnamed: null });
  });

  test("a read that names no field is reported on its line, and the named ones still count", async () => {
    const code =
      "const k = input.key;\nreturn context.proactive[k] ?? context.proactive.a;";
    expect(await proactiveReadsOf(code)).toEqual({
      fields: ["a"],
      unnamed: { line: 2 },
    });
    expect(await checkCodeToolSyntax(code)).toEqual([
      { kind: "proactiveRead", line: 2 },
    ]);
    for (const whole of [
      "return JSON.stringify(context.proactive);",
      "const { ...all } = context.proactive; return all;",
      "return Object.keys(context.proactive);",
    ])
      expect((await proactiveReadsOf(whole)).unnamed).toEqual({ line: 1 });
  });

  test("a body that does not parse reads none", async () => {
    expect(await fieldsOf("return context.proactive.a +;")).toEqual([]);
  });
});
