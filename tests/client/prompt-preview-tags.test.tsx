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
    "p:<regras>",
    "h2:Preço",
    "p:Texto com negrito.",
    "ol:UmDois",
    "p:</regras>",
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
])("a line with %s is a block, shown as written", (_, line) => {
  expect(blocks(preview(`- a\n${line}\n- **um**`))).toEqual([
    "ul:\na\n",
    `p:${line}`,
    "ul:\num\n",
  ]);
});

test("text between tags on one line does not hold back the Markdown under it", () => {
  const el = preview("<title>Loja</title>\n- **um**");
  expect(blocks(el)).toEqual(["p:<title>Loja</title>", "ul:\num\n"]);
});

test("a tag inside a list item stays in it, and one after the list ends it", () => {
  const el = preview("- a\n  <x>\n  - b\n  </x>\n</y>");
  expect(blocks(el)[1]).toBe("p:</y>");
  expect(el.querySelectorAll("ul ul > li")).toHaveLength(1);
});

test("a variable is highlighted in a tag's attribute and in the section", () => {
  const el = preview('<cliente nome="{{nome_agente}}">\n- **{{nome_agente}}**');
  expect(
    [...el.querySelectorAll("span")].map((s) => [
      s.textContent,
      s.parentElement?.tagName,
    ]),
  ).toEqual([
    ["Ana", "P"],
    ["Ana", "STRONG"],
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

test("elsewhere, Markdown still reads the block as raw HTML", () => {
  const { container } = render(<Markdown>{"<regras>\n- um"}</Markdown>);
  expect(container.querySelector("li")).toBeNull();
});
