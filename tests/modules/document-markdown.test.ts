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
    "*Nome * y",
    "nota_final_ y",
    "__x_",
    "_x__",
  ])("a marker inside a word or beside a space is text: %s", (text) => {
    expect(
      parseInline(text)
        .map((s) => s.text)
        .join(""),
    ).toBe(text);
    expect(parseInline(text).some((s) => s.bold || s.italic)).toBe(false);
  });

  test.each([
    "https://example.com/_next_",
    "https://example.com/_next_/app.js e mais",
    "Veja https://example.com/?_x_=1, depois",
    "(www.example.com/*promo*)",
    "example.com/*promo*/ e example.com/_b_",
    "_joao_@example.com",
    "_b@example.com e ana_@example.com",
    "*joao*@example.com",
    "_rascunho_.pdf",
    "Anexo: _rascunho_final_.PDF.",
    "_a_.pdf, https://example.com/_b_ e _c_@example.com",
    "_https://example.com/_next_",
    "example.com:8080/_next_",
    "_example.com/_next_",
    "http://localhost/_a_ e https://10.0.0.1/_b_",
    "example.com?_x_=1",
    "https://pt.example.org/wiki/Java_(linguagem)",
    "_https://example.org/wiki/Java_(linguagem)_",
    "_rascunho_(1).pdf",
    "açaí.com.br/_promo_",
    "_vendas_@açaí.com.br",
    "nota*1.pdf e nota*2.pdf",
    "Liberar https://example.com/*, https://example.org/* no firewall",
    "(https://example.com/*) ou (https://example.org/*)",
    "(*.pdf ou (*.docx)",
    "*https://a.com*,*https://b.com*",
    "_backup_.7z",
    "Liberar *.example.com e https://example.com/* no firewall",
    "Envie *.pdf para https://example.com/*",
    "Liberar *.example.com/* no firewall",
    "Liberar *://example.com/* no firewall",
    "Siga @_ana_",
    "Siga @_ana_ e @bia_",
    "Liberar *@example.com e https://example.com/* no firewall",
    "Liberar *://example.com/a e https://example.com/* no firewall",
    "https://example.com/**/a e *.pdf",
    "https://example.com/*.js e https://example.com/*.css",
    "_joao_@example.com é meu e-mail_",
    "_a+b_@example.com é meu e-mail_",
    "_v1.2_.pdf é o anexo_",
  ])("a link, an e-mail or a file name prints whole: %s", (text) => {
    expect(parseInline(text)).toEqual(plain(text));
  });

  test.each([
    "https://example.com/_next_",
    "https://example.com/a_b",
    "joao_silva@example.com",
    "_joao_@example.com",
    "nota_final.pdf",
    "Veja https://example.com/_next_ e _a_.pdf hoje",
  ])("emphasis around one still applies: %s", (text) => {
    expect(parseInline(`*${text}*`)).toEqual([{ text, italic: true }]);
    expect(parseInline(`(*${text}*).`)).toEqual([
      { text: "(" },
      { text, italic: true },
      { text: ")." },
    ]);
    expect(parseInline(`**${text}**`)).toEqual([{ text, bold: true }]);
  });

  test("an underscore around one is emphasis when it has no pair inside", () => {
    for (const text of ["https://a.com/b_c", "ana_b@example.com", "nota_1.pdf"])
      expect(parseInline(`_${text}_`)).toEqual([{ text, italic: true }]);
    expect(parseInline("_ana@example.com é o e-mail_")).toEqual([
      { text: "ana@example.com é o e-mail", italic: true },
    ]);
    expect(parseInline("_Anexo: rascunho_.pdf segue_")).toEqual([
      { text: "Anexo: rascunho_.pdf segue", italic: true },
    ]);
    expect(parseInline("_Contrato: _a_.pdf_ ok")).toEqual([
      { text: "Contrato: _a_.pdf", italic: true },
      { text: " ok" },
    ]);
  });

  test.each(["https://example.com/a_b", "ana@example.com", "nota.pdf"])(
    "bold and italic together around one, and a closer against punctuation: %s",
    (text) => {
      const both = [{ text, bold: true, italic: true }];
      expect(parseInline(`**_${text}_**`)).toEqual(both);
      expect(parseInline(`***${text}***`)).toEqual(both);
      expect(parseInline(`**Site: _${text}_**.`)).toEqual([
        { text: "Site: ", bold: true },
        ...both,
        { text: "." },
      ]);
      for (const after of ["…", ");"])
        expect(parseInline(`_${text}_${after}`)).toEqual([
          { text, italic: true },
          { text: after },
        ]);
    },
  );

  test("the emphasis of the sentence ends where it was closed, not inside one", () => {
    for (const inner of [
      "Fonte: https://example.org/wiki/Java_(linguagem)",
      "Veja nota_(1).pdf hoje",
      "Veja https://example.com/foto_.jpg",
      "Veja https://example.com/a_?_b=1 ok",
    ])
      expect(parseInline(`_${inner}_ fim`)).toEqual([
        { text: inner, italic: true },
        { text: " fim" },
      ]);
    expect(parseInline("Site:*https://example.com/a*")).toEqual([
      { text: "Site:" },
      { text: "https://example.com/a", italic: true },
    ]);
    for (const text of [
      "https://example.com/*, veja ",
      "*nota*.pdf até ",
      "_nota(1)_.pdf e ",
      "*joao*@example.com e ",
    ])
      expect(parseInline(`${text}*isto* e _isso_`)).toEqual([
        { text },
        { text: "isto", italic: true },
        { text: " e " },
        { text: "isso", italic: true },
      ]);
  });

  test("a marker at the edge of one is text when the others of the line pair without it", () => {
    const isto = { text: "isto", italic: true };
    for (const text of [
      "Fale com _ana@example.com até _isto_",
      "Envie *.pdf até *isto*",
      "https://example.com/**/a até *isto*",
      "(https://example.com/**) e *isto*",
      "Envie **/*.ts até *isto*",
    ])
      expect(parseInline(text)).toEqual([{ text: text.slice(0, -6) }, isto]);
    expect(parseInline("_Siga https://example.com/ana_ hoje_")).toEqual([
      { text: "Siga https://example.com/ana_ hoje", italic: true },
    ]);
    for (const text of ["Envie *.pdf até ", "Envie *nota.pdf até "])
      expect(parseInline(`${text}**isto**`)).toEqual([
        { text },
        { text: "isto", bold: true },
      ]);
    expect(parseInline("_ana@example.com ou nota\\_")).toEqual(
      plain("_ana@example.com ou nota_"),
    );
  });

  test("an emphasis closed at the edge of one ends there", () => {
    expect(parseInline("*Veja nota.pdf* e 2*3*4")).toEqual([
      { text: "Veja nota.pdf", italic: true },
      { text: " e 2" },
      { text: "3", italic: true },
      { text: "4" },
    ]);
  });

  test("of several edge markers, the ones that pair are the nearest", () => {
    expect(parseInline("(*a.pdf e (*b.pdf*) ok")).toEqual([
      { text: "(*a.pdf e (" },
      { text: "b.pdf", italic: true },
      { text: ") ok" },
    ]);
    expect(
      parseInline("*Veja https://example.com/*, example.com/a*, ok"),
    ).toEqual([
      { text: "Veja https://example.com/", italic: true },
      { text: ", example.com/a*, ok" },
    ]);
    for (const [before, inner, after] of [
      ["Envie *nota.pdf (", "isto", ")"],
      ["Envie *a.pdf ou Site:", "b.pdf", ""],
      ["", "nota.pdf 2 * 3 hoje", " ok"],
    ] as const)
      expect(parseInline(`${before}*${inner}*${after}`)).toEqual(
        [
          { text: before },
          { text: inner, italic: true },
          { text: after },
        ].filter((span) => span.text),
      );
    for (const text of ["example.com", "Site: example.com"])
      expect(parseInline(`*${text}* a partir de 99*`)).toEqual([
        { text, italic: true },
        { text: " a partir de 99*" },
      ]);
    for (const text of ["@loja no site", "@example.com"])
      expect(parseInline(`*${text}*`)).toEqual([{ text, italic: true }]);
    for (const mark of ["*", "_"])
      for (const text of [
        '"nota.pdf"',
        "'ana@example.com'",
        'example.com é o "site"',
        'https://example.com/ana_ tem o "cupom"',
      ])
        for (const after of ["", ", fim"])
          expect(parseInline(mark + text + mark + after)).toEqual(
            [{ text, italic: true }, { text: after }].filter((s) => s.text),
          );
    expect(parseInline('Envie *nota.pdf até "*isto*"')).toEqual([
      { text: 'Envie *nota.pdf até "' },
      { text: "isto", italic: true },
      { text: '"' },
    ]);
    for (const text of ["*.pdf", "Liberar *.example.com", "(*.pdf)"])
      expect(parseInline(`**${text}** e https://example.com/* hoje`)).toEqual([
        { text, bold: true },
        { text: " e https://example.com/* hoje" },
      ]);
    for (const text of [
      "Liberar https://example.com/* no firewall",
      "Liberar *.example.com/* no firewall",
      "Liberar https://example.com/* e https://example.org/* hoje",
    ])
      expect(parseInline(`*${text}*`)).toEqual([{ text, italic: true }]);
    for (const mark of ["*", "_"])
      for (const text of ["example.com", "ana@example.com"])
        for (const label of ["Site:", "Meu site:", "Site"])
          expect(parseInline(`**${label}**${mark}${text}${mark}`)).toEqual([
            { text: label, bold: true },
            { text, italic: true },
          ]);
    expect(parseInline("_.env é o arquivo_")).toEqual([
      { text: ".env é o arquivo", italic: true },
    ]);
    for (const mark of ["*", "_"]) {
      const link = `https://example.com/a${mark}`;
      expect(parseInline(`${mark}Veja nota.pdf${mark} e ${link}`)).toEqual([
        { text: "Veja nota.pdf", italic: true },
        { text: ` e ${link}` },
      ]);
    }
    expect(parseInline("*Veja https://example.com/** ok*")).toEqual([
      { text: "Veja https://example.com/** ok", italic: true },
    ]);
    expect(parseInline("(*.pdf*) ou *.docx")).toEqual([
      { text: "(" },
      { text: ".pdf", italic: true },
      { text: ") ou *.docx" },
    ]);
    expect(parseInline("*isto* e *mais")).toEqual([
      { text: "isto", italic: true },
      { text: " e *mais" },
    ]);
  });

  test("punctuation between the italic and the bold around one", () => {
    const span = { text: "nota.pdf", bold: true, italic: true };
    expect(parseInline("**Veja (_nota.pdf_).**")).toEqual([
      { text: "Veja (", bold: true },
      span,
      { text: ").", bold: true },
    ]);
    expect(parseInline("**(_nota.pdf_)**")).toEqual([
      { text: "(", bold: true },
      span,
      { text: ")", bold: true },
    ]);
  });

  test("bold is read in one as in any other word", () => {
    const site = "https://example.com";
    expect(parseInline(`** Site: ${site}** ok`)).toEqual([
      { text: ` Site: ${site}`, bold: true },
      { text: " ok" },
    ]);
    expect(parseInline(`**${site}**/**ana@example.com**`)).toEqual([
      { text: site, bold: true },
      { text: "/" },
      { text: "ana@example.com", bold: true },
    ]);
  });

  test("each link is read on its own, up to the space after it", () => {
    const js = "https://example.com/*.js";
    expect(parseInline("https://example.com/a _b_")).toEqual([
      { text: "https://example.com/a " },
      { text: "b", italic: true },
    ]);
    expect(parseInline(`*Veja ${js} https://example.com/a* ok`)).toEqual([
      { text: `Veja ${js} https://example.com/a`, italic: true },
      { text: " ok" },
    ]);
    expect(parseInline("_Veja https://example.com/__/_a_/ ok_")).toEqual([
      { text: "Veja https://example.com/__/_a_/ ok", italic: true },
    ]);
    expect(parseInline("_https://example.com/_next_/_")).toEqual([
      { text: "https://example.com/_next_/", italic: true },
    ]);
    expect(parseInline("_Veja https://example.com/a_?_b=1 ok_")).toEqual([
      { text: "Veja https://example.com/a_?_b=1 ok", italic: true },
    ]);
    const named = "-_a.pdf https://example.com/a_,/_b_/";
    expect(parseInline(named)).toEqual([{ text: named }]);
  });

  test("an escaped marker is no pair of the one around the link", () => {
    expect(parseInline("_https://example.com/\\_next_ ok")).toEqual([
      { text: "https://example.com/_next", italic: true },
      { text: " ok" },
    ]);
    expect(parseInline("_https://example.com/\\_next\\_/_")).toEqual([
      { text: "https://example.com/_next_/", italic: true },
    ]);
    expect(parseInline("*https://example.com/\\*promo\\*/*")).toEqual([
      { text: "https://example.com/*promo*/", italic: true },
    ]);
  });

  // The price of a loose test: a word that only looks like an address prints its markers, and loses nothing.
  test.each([
    "_fim_.Depois",
    "*Anexo*contrato.pdf",
    "*E-mail:*ana@example.com",
  ])("a word glued to a dot or an address prints its markers: %s", (text) => {
    expect(parseInline(text)).toEqual(plain(text));
  });

  test("a word with none of the signs is formatted as before", () => {
    expect(parseInline("24.7/_mês_")).toEqual([
      { text: "24.7/" },
      { text: "mês", italic: true },
    ]);
    expect(parseInline("_espere_...Veja")).toEqual([
      { text: "espere", italic: true },
      { text: "...Veja" },
    ]);
    expect(parseInline("*Obs.:*veja")).toEqual([
      { text: "Obs.:", italic: true },
      { text: "veja" },
    ]);
    expect(parseInline("2*3*4")).toEqual([
      { text: "2" },
      { text: "3", italic: true },
      { text: "4" },
    ]);
  });

  test("a very long word is read in a moment", () => {
    const start = performance.now();
    for (const word of ["a", "_", "*", "a.", "ab.", "a_", "https://a.com/_"])
      parseInline(word.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(1_000);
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

  test.each([
    ["Envie em **.pdf**", ["Envie em ", ".pdf"]],
    ["Obs:*sujeito a análise*", ["Obs:", "sujeito a análise"]],
    ["e/_ou_", ["e/", "ou"]],
    ["im*possível*", ["im", "possível"]],
  ])(
    "a sign or a letter beside a marker does not stop it: %s",
    (input, [before, marked]) => {
      const [head, tail] = parseInline(input);
      expect(head).toEqual({ text: before as string });
      expect(tail?.text).toBe(marked as string);
      expect(tail?.bold || tail?.italic).toBe(true);
    },
  );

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

  test.each([
    ["{{x}}.example.com/_promo_", "loja"],
    ["loja.{{x}}/_promo_", "example.com"],
    ["example.{{x}}/_promo_", "com"],
    ["{{x}}/_promo_/", "https://example.com"],
    ["{{x}}_promo_", "https://example.com"],
    ["{{x}}/_promo_/", "www.example.com"],
    ["example.com:{{x}}/_promo_", "8080"],
    ["_vendas_@{{x}}", "example.com"],
    ["_vendas_@{{x}}.com", "example"],
    ["_nota_.{{x}}", "pdf"],
    ["{{x}}:8080/_promo_", "example.com"],
    ["{{x}}#_promo_", "example.com"],
    ["*@{{x}} e https://example.com/*", "example.org"],
    ["*@{{x}}.com e https://example.com/*", "example"],
    ["*@a.{{x}} e https://example.com/*", "com"],
    ["{{x}}?_x_=1", "example.com"],
  ])("a field may be part of the address: %s", (text, x) => {
    expect(parseTemplateMarkdown(`${text} ok`, { x })).toEqual([
      { kind: "paragraph", spans: plain(`${text.replace("{{x}}", x)} ok`) },
    ]);
  });

  test("a path after a field is one of an address, whatever the value is", () => {
    expect(parseTemplateMarkdown("{{x}}/_obs_ {{x}}", { x: "Ana" })).toEqual([
      { kind: "paragraph", spans: plain("Ana/_obs_ Ana") },
    ]);
    expect(
      parseTemplateMarkdown("*E-mail:*{{x}}", { x: "ana@example.com" }),
    ).toEqual([
      {
        kind: "paragraph",
        spans: [{ text: "E-mail:", italic: true }, { text: "ana@example.com" }],
      },
    ]);
  });

  test("an address alone on its line is read as the whole text", () => {
    const x = "https://example.com/a\\_b";
    expect(parseTemplateMarkdown("{{x}}", { x })).toEqual([
      { kind: "paragraph", spans: plain("https://example.com/a_b") },
    ]);
  });

  test("a file name, an address and a link made of a field keep their markers", () => {
    const text =
      "_{{a}}_.pdf, _{{a}}_@example.com e https://example.com/_{{a}}_";
    expect(parseTemplateMarkdown(`${text} fim_`, { a: "x_y" })).toEqual([
      {
        kind: "paragraph",
        spans: plain(`${text.replaceAll("{{a}}", "x_y")} fim_`),
      },
    ]);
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

  test("a marker against a field formats", () => {
    const vars = { x: "Ana" };
    expect(styled("**Nome: **{{x}}", vars)).toEqual(["Nome: "]);
    expect(styled("*Nome*:{{x}}", vars)).toEqual(["Nome"]);
    expect(styled("**_Nome_**{{x}}", vars)).toEqual(["Nome"]);
    expect(printed("**Nome: **{{x}}", vars)).toBe("Nome: Ana");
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
