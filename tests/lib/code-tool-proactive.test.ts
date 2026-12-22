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
    // A default and a computed key inside a pattern, wherever the pattern is.
    ["const { id = context.proactive.a } = input; return id;", ["a"]],
    ["const [id = context.proactive.a] = input.ids; return id;", ["a"]],
    ["const { [context.proactive.a]: v } = input; return v;", ["a"]],
    ["return ((id = context.proactive.a) => id)();", ["a"]],
    [
      "const { a = context.proactive.b } = context.proactive; return a;",
      ["a", "b"],
    ],
    // The name given later, by an assignment, a default or the rest of the context.
    ["let p; p = context.proactive; return p.a;", ["a"]],
    ["let a; ({ a } = context.proactive); return a;", ["a"]],
    ["const { contact, ...rest } = context; return rest.proactive.a;", ["a"]],
    ["return (context.proactive ?? { a: context.proactive.b }).a;", ["a", "b"]],
    // The same name for something else: an argument, an inner variable, a caught error, a method.
    [
      "const p = context.proactive; return input.items.map(p => p.price * p.qty) + p.id;",
      ["id"],
    ],
    [
      "const p = context.proactive; { const p = input; if (p.x) return p.y; } return p.id;",
      ["id"],
    ],
    [
      "const p = context.proactive; try { return p.id; } catch (p) { return p.message; }",
      ["id"],
    ],
    [
      "const p = context.proactive; for (const p of input.items) { if (p.x) return 1; } return p.id;",
      ["id"],
    ],
    [
      "const p = context.proactive; return { p: 1, m({ p }) { return p.x; } }.p + p.id;",
      ["id"],
    ],
    ["return input.items.map(context => context.proactive.a);", []],
    // One name leads to another declared further down.
    [
      "function f() { const q = p; return q.a; } const p = context.proactive; return f();",
      ["a"],
    ],
    // A `var` belongs to the function, not to the block that holds it.
    ["if (input.x) { var p = context.proactive; } return p.a;", ["a"]],
    // What a switch tests and what an argument defaults to are read outside the names declared inside.
    [
      "switch (context.proactive.a) { case 1: const context = input; return context.name; }",
      ["a"],
    ],
    [
      "function f(id = context.proactive.a) { var context = input; return id; } return f();",
      ["a"],
    ],
    // A `var` that repeats an argument is that argument.
    [
      "const p = context.proactive; function f(p) { var p; return p.x; } return f(1) + p.a;",
      ["a"],
    ],
    // Somebody else's `proactive`, and the word in a text.
    ["return input.proactive.a;", []],
    ["return 'context.proactive.a';", []],
    ["const c = context; return c.contact.name + input.proactive.a;", []],
    ["return JSON.stringify(context) + 'proactive';", []],
    // The arguments' own `proactive`, next to the context used whole.
    ["return { ...context, flag: input.proactive };", []],
    ["const { proactive } = input; return [context, proactive.a];", []],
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
      "return { ...context.proactive };",
      "const o = {}; o.p = context.proactive; return o.p.a;",
    ])
      expect((await proactiveReadsOf(whole)).unnamed).toEqual({ line: 1 });
  });

  // A name written in more than one place is not followed: the line is reported, and no field is made up.
  test.each([
    ["let p = context.proactive; p = p.order; return p.id;", []],
    ["let p = {}; if (input.x) p = context.proactive; return p.a;", []],
    ["return ((p = context.proactive) => p.a)(input);", []],
    ["const { p = context.proactive } = input; return p.a;", []],
    ["let c = context; c = input; return c.proactive.a;", []],
    ["let c = context; c = input; const { proactive } = c; return 1;", []],
    ["return ((c = context) => c.proactive.a)();", []],
    ["input = context; return input.proactive.a;", []],
    ["var context = input; return context.proactive.a;", []],
    // The context handed on whole, and read under another name.
    ["const f = (c) => c.proactive.a; return f(context);", []],
    ["try { throw context; } catch (e) { return e.proactive.a; }", []],
    ["const o = {}; o.c = context; return o.c.proactive.a;", []],
    ["p = context; context = 1; return p.proactive.a;", []],
    ["let p; return (p = context.proactive).a;", []],
    [
      "const b = context.proactive.b; let p = context.proactive; p = 1; return p.a + b;",
      ["b"],
    ],
  ])("not followed: %s", async (code, fields) => {
    expect(await proactiveReadsOf(code)).toEqual({
      fields,
      unnamed: { line: 1 },
    });
  });

  test("a body that does not parse reads none", async () => {
    expect(await fieldsOf("return context.proactive.a +;")).toEqual([]);
  });
});
