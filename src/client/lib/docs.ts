// fazer-ai/agents#1992. The product documentation lives at docs.fazer.ai. Portuguese is the
// docs' default language and has no prefix, English is under /en, and any other interface language
// opens the English page.
export const DOCS_ORIGIN = "https://docs.fazer.ai";

export const DOCS_PATHS = {
  agents: "/docs/agents",
} as const;

export function docsUrl(path: string, language: string): string {
  if (language.toLowerCase().startsWith("pt")) return `${DOCS_ORIGIN}${path}`;
  return `${DOCS_ORIGIN}/en${path}`;
}
