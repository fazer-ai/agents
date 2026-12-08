import { describe, expect, test } from "bun:test";
import { DOCS_PATHS, docsUrl } from "@/client/lib/docs";

// NOTE: fazer-ai/agents#1992. The docs serve Portuguese with no prefix (their default language) and
// English under /en, so a link opens the page in the interface's language.
describe("docsUrl", () => {
  test("Portuguese opens the page with no prefix", () => {
    expect(docsUrl(DOCS_PATHS.agents, "pt-BR")).toBe(
      "https://docs.fazer.ai/docs/agents",
    );
  });

  test("English, and any language the docs do not have, opens under /en", () => {
    expect(docsUrl(DOCS_PATHS.agents, "en")).toBe(
      "https://docs.fazer.ai/en/docs/agents",
    );
    expect(docsUrl(DOCS_PATHS.agents, "es")).toBe(
      "https://docs.fazer.ai/en/docs/agents",
    );
  });
});
