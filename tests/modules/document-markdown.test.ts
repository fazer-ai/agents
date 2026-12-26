import { describe, expect, test } from "bun:test";
import {
  parseInline,
  parseTemplateMarkdown,
} from "@/modules/documents/markdown";

// The mapper is a CLOSED set, and this table is what proves it stays closed. Every row is either a
// construct we render or a construct we deliberately do not — and the second kind matters more,
// because anything the parser half-understands ends up in a document the customer keeps.

const plain = (text: string) => [{ text }];

describe("parseInline", () => {
  test("marks bold and italic, in both spellings", () => {
    expect(parseInline("a **b** c")).toEqual([
      { text: "a " },
      { text: "b", bold: true },
      { text: " c" },
    ]);
    expect(parseInline("_it_")).toEqual([{ text: "it", italic: true }]);
    expect(parseInline("*it*")).toEqual([{ text: "it", italic: true }]);
  });

  // Without the closer lookahead, the asterisk in an arithmetic line turns the rest of it italic and
  // an underscore in a file name eats everything after it. Both appear in real quote text.
  test("leaves an unmatched marker literal", () => {
    expect(parseInline("3 * 4 = 12")).toEqual(plain("3 * 4 = 12"));
    expect(parseInline("nota_final")).toEqual(plain("nota_final"));
    expect(parseInline("preço: R$ 10 *")).toEqual(plain("preço: R$ 10 *"));
  });

  // An italic is closed by the token that OPENED it, and by nothing else. A shared boolean let
  // either token close the other's span: `_3 * 4_` rendered as an italic "3 " followed by a literal
  // " 4_", so a stray asterisk inside an emphasised sentence rewrote what the customer reads.
  test.each([
    "E-mail: joao_da_silva@example.com",
    "nota_fiscal_2026.pdf",
    "https://example.com/a_b_c",
    "endereço_é_único",
    "2 * 3 * 4 = 24",
    "a ** b ** c",
    "campo _ e campo _",
    "Assinatura: ________",
    "__init__.py",
  ])("a marker inside a word or beside a space is text: %s", (text) => {
    expect(
      parseInline(text)
        .map((s) => s.text)
        .join(""),
    ).toBe(text);
    expect(parseInline(text).some((s) => s.bold || s.italic)).toBe(false);
  });

  test("an italic keeps the underscores inside its words", () => {
    expect(parseInline("(_nota_final_), fim")).toEqual([
      { text: "(" },
      { text: "nota_final", italic: true },
      { text: "), fim" },
    ]);
  });

  test("an italic is closed only by its own delimiter", () => {
    expect(parseInline("_3 * 4_")).toEqual([{ text: "3 * 4", italic: true }]);
    expect(parseInline("*a_b*")).toEqual([{ text: "a_b", italic: true }]);
    // And the pair still closes normally when nothing gets in the way.
    expect(parseInline("_x_ e *y*")).toEqual([
      { text: "x", italic: true },
      { text: " e " },
      { text: "y", italic: true },
    ]);
  });

  // Nesting one emphasis inside another has no representation — a span is bold, italic, or both —
  // so the inner markers print. The alternative is guessing which delimiter the operator meant to
  // close, and a wrong guess changes the sentence rather than its styling.
  test("an inner italic marker prints instead of nesting", () => {
    expect(parseInline("_a *b* c_")).toEqual([
      { text: "a *b* c", italic: true },
    ]);
    // Bold is a separate flag, so it still nests inside an italic.
    expect(parseInline("_a **b** c_")).toEqual([
      { text: "a ", italic: true },
      { text: "b", bold: true, italic: true },
      { text: " c", italic: true },
    ]);
  });

  // The escape covers ONE character, so a literal ** is written as two escapes. `\**` is the
  // ambiguous middle: it produces a literal asterisk followed by a live italic marker, which is what
  // a one-character escape has to mean and is worth pinning so a future "smarter" escape is a
  // deliberate change rather than a silent one.
  test("a backslash escapes one marker character", () => {
    expect(parseInline("2 \\* 3")).toEqual(plain("2 * 3"));
    expect(parseInline("\\*\\*x\\*\\*")).toEqual(plain("**x**"));
    expect(parseInline("\\**x\\**")).toEqual([
      { text: "*" },
      { text: "x*", italic: true },
    ]);
    // An escaped marker closes nothing, so the one before it stays text too.
    expect(parseInline("_a\\_ e *b\\*")).toEqual(plain("_a_ e *b*"));
  });

  test.each([
    "2*3*4 = 24",
    "10*20*30 cm",
    "https://x.com/_next_/a.js",
    "/_a_/_b_/c",
    "10cm*20cm*30cm",
    "(2+3)*4*(5)",
    "(2)*(3)*(4)",
    "10%*20%*$5",
    "9****-1234",
    "**** **** **** 1234",
    "a*3*b",
    "[2]*3*[4]",
    "US$5*6*$7",
    "2**3**4",
    "2*3*",
    "x * a*, b",
    "_rascunho_final.pdf",
    "*2*3 m",
  ])("a calculation and a step of a path print as written: %s", (input) => {
    expect(parseInline(input)).toEqual(plain(input));
  });

  // The neighbours are never listed by the parser, so these only have to be inside a word.
  test.each([
    "2*-3*-4 = 24",
    '10"*20"*30"',
    "5€*6€*7€",
    "1/2*3/4*1",
    "x**2 + y**2",
    "(a+b)**2 + (c+d)**2",
    "https://x.com/_index_.html",
    "https://x.com/_docs_?v=1",
    "https://x.com/_next_",
    "https://youtu.be/_abc e https://youtu.be/xyz_",
    "_nota_.pdf",
    "ana_@example.com e _b@example.com",
    "Preço*, prazo* e frete*.",
    "Valores*: 10 m*",
    "(*) sujeito a análise (*)",
    "Preço (**) e prazo (**)",
    "e/_ou_ retirada",
    "im*possí*vel",
    "*nota*(ver verso)",
    "_Total: _10 m",
    "*Nome * y",
    "*obs (* ver",
    "*obs****",
    "_obs___",
  ])("a marker inside a word is text: %s", (input) => {
    expect(parseInline(input)).toEqual(plain(input));
  });

  test.each([
    "***.456.789-**",
    "***123.456-**",
    "**.***.***/0001-**",
    "**.***.***/****-**",
    "(11) 9****-**34",
  ])("a masked number prints as written: %s", (input) => {
    expect(parseInline(input)).toEqual(plain(input));
  });

  test.each([
    ["(*obs*), fim", ["(", "), fim"]],
    ['"*obs*".', ['"', '".']],
    ["⚠️*obs*!", ["⚠️", "!"]],
    ["a — *obs*—", ["a — ", "—"]],
    ["“*obs*”", ["“", "”"]],
  ])("signs around a word leave it at its edge: %s", (input, [head, tail]) => {
    expect(parseInline(input)).toEqual([
      { text: head as string },
      { text: "obs", italic: true },
      { text: tail as string },
    ]);
  });

  test("an italic keeps what is inside its words", () => {
    expect(parseInline("R$ *30* por 2*3*")).toEqual([
      { text: "R$ " },
      { text: "30", italic: true },
      { text: " por 2*3*" },
    ]);
    expect(parseInline("*2*3 m*")).toEqual([{ text: "2*3 m", italic: true }]);
    expect(parseInline("*a (*b*")).toEqual([{ text: "a (*b", italic: true }]);
  });

  test("bold opens after a sign and not inside a word", () => {
    expect(parseInline("⚠️**Nome**y")).toEqual([
      { text: "⚠️" },
      { text: "Nome", bold: true },
      { text: "y" },
    ]);
    expect(parseInline("x**Nome**")).toEqual(plain("x**Nome**"));
    expect(parseInline("***a* b**")).toEqual([
      { text: "a", bold: true, italic: true },
      { text: " b", bold: true },
    ]);
  });

  test("reads a line full of markers once", () => {
    for (const piece of ["(_", "_a", "-*", "***a ", "*", "(**"]) {
      const text = piece.repeat(20_000);
      const start = performance.now();
      parseInline(text);
      expect(performance.now() - start).toBeLessThan(1_500);
    }
  });

  test("bold takes a space on one of its inner sides, and not on both", () => {
    expect(parseInline("**Nome: **Ana")).toEqual([
      { text: "Nome: ", bold: true },
      { text: "Ana" },
    ]);
    expect(parseInline("** Nome:** Ana")).toEqual([
      { text: " Nome:", bold: true },
      { text: " Ana" },
    ]);
  });

  test("half of a pair of asterisks is not an italic marker", () => {
    expect(parseInline("a ** b *c*")).toEqual([
      { text: "a ** b " },
      { text: "c", italic: true },
    ]);
    expect(parseInline("*a **b*")).toEqual([{ text: "a **b", italic: true }]);
    expect(parseInline("*a**")).toEqual(plain("*a**"));
    expect(parseInline("***x***")).toEqual([
      { text: "x", bold: true, italic: true },
    ]);
    expect(parseInline("**a *b***")).toEqual([
      { text: "a ", bold: true },
      { text: "b", bold: true, italic: true },
    ]);
  });

  // Everything the closed set does not cover has to arrive as its own text. A parser that half-reads
  // a link or a table produces layout nobody authored.
  test("passes hostile and unsupported markdown through as text", () => {
    for (const input of [
      "<script>alert(1)</script>",
      "<b>not html</b>",
      "| a | b |\n|---|---|",
      "[link](https://example.com)",
      "![img](https://example.com/x.png)",
      "> quote",
      "# heading",
      "`code`",
    ]) {
      const lines = parseTemplateMarkdown(input, {});
      const rendered = lines
        .map((l) => l.spans.map((s) => s.text).join(""))
        .join("\n");
      expect(rendered).toBe(input);
      expect(
        lines.every((l) => l.spans.every((s) => !s.bold && !s.italic)),
      ).toBe(true);
    }
  });

  test("is total: never throws, on any of the hostile inputs above", () => {
    // An unmatched marker stays literal; "____" is a line to sign, and prints.
    const cases: Array<[string, ReturnType<typeof parseInline>]> = [
      ["***", plain("***")],
      ["____", plain("____")],
      ["*", plain("*")],
      ["\\", plain("\\")],
      ["**a", plain("**a")],
      ["_a**b_", [{ text: "a**b", italic: true }]],
    ];
    for (const [input, spans] of cases) {
      expect(parseInline(input)).toEqual(spans);
    }
  });
});

describe("parseTemplateMarkdown", () => {
  test("reads a bullet from any of the three markers", () => {
    const lines = parseTemplateMarkdown("- a\n* b\n• c", {});
    expect(lines.map((l) => l.kind)).toEqual(["bullet", "bullet", "bullet"]);
    expect(lines.map((l) => l.spans[0]?.text)).toEqual(["a", "b", "c"]);
  });

  // The lone "*" of a bullet must not open an italic run: the marker is consumed as the bullet.
  test("a bullet marker is not an italic marker", () => {
    const [line] = parseTemplateMarkdown("* item *destacado*", {});
    expect(line?.kind).toBe("bullet");
    expect(line?.spans).toEqual([
      { text: "item " },
      { text: "destacado", italic: true },
    ]);
  });

  test("keeps a blank line as a line of its own", () => {
    const lines = parseTemplateMarkdown("a\n\nb", {});
    expect(lines).toHaveLength(3);
    expect(lines[1]?.spans).toEqual([]);
  });
});

describe("a field's value in a text block", () => {
  const printed = (template: string, vars: Record<string, string>) =>
    parseTemplateMarkdown(template, vars)
      .map((l) => l.spans.map((s) => s.text).join(""))
      .join("\n");
  const styled = (template: string, vars: Record<string, string>) =>
    parseTemplateMarkdown(template, vars).flatMap((l) =>
      l.spans.filter((s) => s.bold || s.italic).map((s) => s.text),
    );

  test.each([
    "ana_maria_silva@x.com",
    "https://x.com/a_b_c",
    "2 * 3 * 4",
    "*urgente*",
    "**frágil**",
    "_interno_",
    "__init__",
    "C:\\novo\\_x",
    "1\\*2",
    "5* e 6*",
    "- 5 graus",
  ])("prints as it was given in the middle of a text: %s", (value) => {
    expect(printed("Obs: {{x}} fim", { x: value })).toBe(`Obs: ${value} fim`);
    expect(styled("Obs: {{x}} fim", { x: value })).toEqual([]);
  });

  test("does not start a list from the beginning of a line that has more text", () => {
    expect(
      parseTemplateMarkdown("{{x}} na entrega", { x: "- 5 graus" }),
    ).toEqual([
      { kind: "paragraph", spans: [{ text: "- 5 graus na entrega" }] },
    ]);
  });

  test("keeps the template's formatting around it, whatever is in it", () => {
    expect(
      parseTemplateMarkdown("**{{x}}** total", { x: "Ana ** Souza" }),
    ).toEqual([
      {
        kind: "paragraph",
        spans: [{ text: "Ana ** Souza", bold: true }, { text: " total" }],
      },
    ]);
    expect(styled("**{{x}}**", { x: "Rua A\nSala 2" })).toEqual([
      "Rua A",
      "Sala 2",
    ]);
    expect(
      parseTemplateMarkdown("- {{x}}", { x: "*a*\n- b" }).map((l) => [
        l.kind,
        l.spans[0]?.text,
      ]),
    ).toEqual([
      ["bullet", "*a*"],
      ["paragraph", "- b"],
    ]);
  });

  test("a calculation between fields keeps its asterisks", () => {
    const vars = { a: "20", b: "30 cm", c: "40 m" };
    expect(printed("Medidas: {{a}}*{{b}}*{{c}}", vars)).toBe(
      "Medidas: 20*30 cm*40 m",
    );
    expect(printed("({{a}})*{{b}}*({{c}})", vars)).toBe("(20)*30 cm*(40 m)");
    expect(styled("({{a}})*{{b}}*({{c}})", vars)).toEqual([]);
    expect(styled("Total: *{{a}}*, **{{b}}**", vars)).toEqual(["20", "30 cm"]);
    expect(printed("**Nome: **{{a}}", vars)).toBe("Nome: 20");
  });

  // A field may stand against one outer side of the pair, never both.
  test.each([
    ["*Nome*{{a}}", "Nome20", ["Nome"]],
    ["{{a}}*urgente*", "20urgente", ["urgente"]],
    ["{{a}}*{{b}}*", "2030 cm", ["30 cm"]],
    ["{{a}}*{{b}}*{{c}}", "20*30 cm*40 m", []],
    ["_Obs_{{a}}", "Obs20", ["Obs"]],
    ["{{a}}_obs_", "20obs", ["obs"]],
    ["*Nome: *{{a}}", "*Nome: *20", []],
    ["*{{a}}*, {{b}}*", "20, 30 cm*", ["20"]],
    ["{{a}}**{{b}}**{{c}}", "2030 cm40 m", ["30 cm"]],
    ["10cm*{{a}}cm *obs*", "10cm*20cm obs", ["obs"]],
    ["*10cm*20cm*", "10cm*20cm", ["10cm*20cm"]],
    ["{{a}}*2*3*4*{{b}}", "20*2*3*4*30 cm", []],
    ["*obs {{a}} * {{b}}", "*obs 20 * 30 cm", []],
    ["*Nome *{{a}}", "*Nome *20", []],
    ["{{a}}*Nome: *{{b}}", "20*Nome: *30 cm", []],
    ["*obs *{{a}}*", "*obs 20", ["20"]],
    ["*{{a}} * {{b}}*", "20 * 30 cm", ["20 * 30 cm"]],
    ["*{{a}}*b*c", "*20*b*c", []],
    ["{{a}}*b (*{{c}}*{{b}}", "20*b (40 m30 cm", ["40 m"]],
  ])("emphasis against a field: %s", (template, text, marked) => {
    const vars = { a: "20", b: "30 cm", c: "40 m" };
    expect(printed(template, vars)).toBe(text);
    expect(styled(template, vars)).toEqual(marked);
  });

  test("does not pair a marker with one in another value", () => {
    expect(printed("{{a}} e {{b}}", { a: "*Preço", b: "prazo*" })).toBe(
      "*Preço e prazo*",
    );
    expect(printed("{{a}}_{{b}}_{{c}}", { a: "1", b: "-", c: "3" })).toBe(
      "1_-_3",
    );
  });

  test("leaves nothing of the template's markers when it is empty", () => {
    expect(printed("_{{x}}_ **{{x}}** fim", {})).toBe("  fim");
    expect(styled("_{{x}} Silva_", {})).toEqual([" Silva"]);
    // A line with no span is drawn as a blank line, and one with an empty span as nothing.
    expect(parseTemplateMarkdown("**{{x}}**", {})).toEqual([
      { kind: "paragraph", spans: [] },
    ]);
  });

  test("is cleaned of control characters, as every other value on the page", () => {
    expect(printed("Obs: {{x}}", { x: "a\u0085b" })).toBe("Obs: a b");
  });

  // A proposal's scope is a line of its own, where the agent writes its lists and its bold.
  test("alone on its line it is formatted, and a dash there starts a list", () => {
    const lines = parseTemplateMarkdown("Escopo\n {{ escopo }} \nFim", {
      escopo: "**Fase 1**\n- site\n- loja",
    });
    expect(lines.map((l) => l.kind)).toEqual([
      "paragraph",
      "paragraph",
      "bullet",
      "bullet",
      "paragraph",
    ]);
    expect(lines[1]?.spans).toContainEqual({ text: "Fase 1", bold: true });
    expect(parseTemplateMarkdown("{{x}}", { x: "- 5 graus" })[0]?.kind).toBe(
      "bullet",
    );
  });
});
