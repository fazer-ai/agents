/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Markdown } from "@/client/components";
import { PromptPanel } from "@/client/pages/agents/PromptPanel";
import { withI18n } from "../utils/i18n";

afterEach(cleanup);

function preview(prompt: string): HTMLElement {
  cleanup();
  const { container } = render(
    withI18n(
      <PromptPanel
        value={prompt}
        onChange={() => {}}
        companyFallback="Loja"
        agentFallback="Ana"
      />,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  return container.querySelector(".min-h-60 > div") as HTMLElement;
}

// The blocks in the order they are drawn, as `tag:text`.
const blocks = (el: HTMLElement) =>
  [...el.children].map((b) => `${b.tagName.toLowerCase()}:${b.textContent}`);

test("the Markdown inside a section renders the same with or without blank lines by the tags", () => {
  const tight = preview(
    "Antes\n<regras>\n## Preço\nTexto com **negrito**.\n\n1. Um\n2. Dois\n</regras>\nDepois",
  );
  expect(tight.querySelector("strong")?.textContent).toBe("negrito");
  expect(tight.querySelectorAll("ol > li")).toHaveLength(2);
  const drawn = blocks(tight);
  expect(drawn.map((b) => b.replace(/\n/g, ""))).toEqual([
    "p:Antes",
    "div:<regras>",
    "h2:Preço",
    "p:Texto com negrito.",
    "ol:UmDois",
    "div:</regras>",
    "p:Depois",
  ]);
  expect(
    blocks(
      preview(
        "Antes\n\n<regras>\n\n## Preço\nTexto com **negrito**.\n\n1. Um\n2. Dois\n\n</regras>\n\nDepois",
      ),
    ),
  ).toEqual(drawn);
});

// After a list item, where a line that is not a block of its own is taken as more of the item's text.
test.each([
  ["attributes, with a > in a value", '<exemplo tipo="bom" nota="*a* > b">'],
  ["accents, underscore and hyphen in the name", "<instruções_de-preço>"],
  ["the name of an HTML element", "<section>"],
  ["two tags", "</agente> <tom>"],
  ["a slash in an unquoted value, self-closed", "<ver href=/a/b />"],
  ["a space at the end", "</regras> "],
  ["a comment", "<!-- revisar - depois -->"],
])("a line with %s is a block, shown as written", (_, line) => {
  expect(blocks(preview(`- a\n${line}\n- **um**`))).toEqual([
    "ul:\na\n",
    `div:${line}`,
    "ul:\num\n",
  ]);
});

test("text between tags on one line does not hold back the Markdown under it", () => {
  const el = preview("<title>Loja</title>\n- **um**");
  expect(blocks(el)).toEqual(["p:<title>Loja</title>", "ul:\num\n"]);
});

test("a tag inside a list item keeps its own line there, and one after the list ends it", () => {
  const el = preview("- a\n  <x>\n  oi\n  - b\n  </x>\n</y>");
  expect(blocks(el)[1]).toBe("div:</y>");
  const item = el.querySelector("li") as HTMLElement;
  expect(blocks(item)).toEqual(["div:<x>", "ul:\nb\n", "div:</x>"]);
});

test("a section nested by four spaces or a tab is not code", () => {
  const el = preview("<a>\n    <b>\n\t- **um**\n    </b>\n</a>");
  expect(blocks(el)).toEqual([
    "div:<a>",
    "div:<b>",
    "ul:\num\n",
    "div:</b>",
    "div:</a>",
  ]);
});

test("a numbered list goes on with its number after a tag", () => {
  const el = preview("1. a\n<x>\noi\n</x>\n2. b");
  expect([...el.querySelectorAll("ol")].map((ol) => ol.start)).toEqual([1, 2]);
});

test("a URL or an email in an attribute is not a link", () => {
  const line = '<fonte url="https://example.com/a" email="oi@example.com">';
  const el = preview(`${line}\nhttps://example.com/b`);
  expect(blocks(el)[0]).toBe(`div:${line}`);
  expect([...el.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
    "https://example.com/b",
  ]);
});

test("a variable is highlighted in a tag's attribute, on its own line or not, and in the section", () => {
  const el = preview(
    '<cliente nome="{{nome_agente}}">\n- **{{nome_agente}}**\n\n<b id="{{nome_agente}}">oi</b>',
  );
  expect(
    [...el.querySelectorAll("span")].map((s) => [
      s.textContent,
      s.parentElement?.tagName,
    ]),
  ).toEqual([
    ["Ana", "DIV"],
    ["Ana", "STRONG"],
    ["Ana", "P"],
  ]);
});

test("code keeps its tags as they are, and a link in angle brackets is still a link", () => {
  const el = preview(
    "```xml\n<regras>\n- **cru**\n</regras>\n```\nUse `<regras>`.\n<https://example.com>",
  );
  expect(el.querySelector("pre")?.textContent).toBe(
    "<regras>\n- **cru**\n</regras>\n",
  );
  expect(el.querySelector("p code")?.textContent).toBe("<regras>");
  expect(el.querySelector("a")?.textContent).toBe("https://example.com");
  expect(el.textContent).not.toContain("<https");
});

test("HTML in the prompt is text, never an element", () => {
  const el = preview(
    '<script>x()</script>\n<img src="x" onerror="x()">\n<button onclick="x()">\nok\n</button>\nUm <b>t</b>',
  );
  expect(el.querySelectorAll("script, img, button, b")).toHaveLength(0);
  expect(el.textContent).toContain('<img src="x" onerror="x()">');
});

test("elsewhere, Markdown still reads the block as raw HTML and counts a list from 1", () => {
  const { container } = render(<Markdown>{"2. a\n\n<regras>\n- um"}</Markdown>);
  expect(container.querySelectorAll("li")).toHaveLength(1);
  expect(container.querySelector("ol")?.start).toBe(1);
});
