import { describe, expect, test } from "bun:test";
import type { GlobalBrandingDto } from "@/api/features/branding/branding.service";
import {
  type DocumentIdentity,
  documentIdentity,
  escapeHtml,
  injectBranding,
} from "@/api/lib/branded-document";

const branding = (
  over: Partial<GlobalBrandingDto> = {},
): GlobalBrandingDto => ({
  brandName: "Glowryia Agents",
  colorMode: "ADVANCED",
  brandColor: "#8B5CF6",
  tokensLight: {},
  tokensDark: {},
  logo: { dark: true, light: true },
  favicon: { dark: true, light: true },
  mark: { dark: true, light: true },
  siteUrl: "https://cockpit.example.com/",
  supportEmail: null,
  hideGithubLink: true,
  version: "42",
  ...over,
});

const ORIGIN = "https://agents.example.com";

describe("escapeHtml", () => {
  test("neutralizes the characters that would break out of an attribute", () => {
    expect(escapeHtml('a&b<c>"d')).toBe("a&amp;b&lt;c&gt;&quot;d");
  });
});

describe("documentIdentity", () => {
  test("reads the operator's name and the assets a preview shows", () => {
    const identity = documentIdentity(branding(), ORIGIN);
    expect(identity.brandName).toBe("Glowryia Agents");
    expect(identity.faviconUrl).toBe(
      `${ORIGIN}/api/v1/branding/asset/favicon/light?v=42`,
    );
    expect(identity.imageUrl).toBe(
      `${ORIGIN}/api/v1/branding/asset/mark/light?v=42`,
    );
  });

  test("the product's own name is the fallback, and the product's own icon is none", () => {
    const identity = documentIdentity(
      branding({
        brandName: null,
        favicon: { dark: false, light: false },
        mark: { dark: false, light: false },
      }),
      ORIGIN,
    );
    expect(identity.brandName).toBe("fazer.ai agents");
    expect(identity.faviconUrl).toBeNull();
    expect(identity.imageUrl).toBeNull();
  });

  test("a blank name counts as none", () => {
    expect(
      documentIdentity(branding({ brandName: "   " }), ORIGIN).brandName,
    ).toBe("fazer.ai agents");
  });
});

describe("injectBranding", () => {
  const identity: DocumentIdentity = {
    brandName: "Glowryia Agents",
    faviconUrl: `${ORIGIN}/api/v1/branding/asset/favicon/light?v=42`,
    imageUrl: `${ORIGIN}/api/v1/branding/asset/mark/light?v=42`,
    siteUrl: ORIGIN,
  };

  const document = [
    "<!doctype html>",
    "<html><head>",
    '<meta charset="UTF-8" />',
    '<link rel="icon" href="./favicon-light.png" media="(prefers-color-scheme: light)" />',
    "<title>fazer.ai agents</title>",
    "<script>var a = 1;</script>",
    '</head><body><div id="root"></div></body></html>',
  ].join("\n");

  test("the title carries the operator's name, not the product's", () => {
    const out = injectBranding(document, identity);
    expect(out).toContain("<title>Glowryia Agents</title>");
    expect(out).not.toContain("<title>fazer.ai agents</title>");
  });

  test("the bundled icon is replaced, not joined by a second one", () => {
    const out = injectBranding(document, identity);
    expect(out).not.toContain("favicon-light.png");
    expect(out.match(/rel="icon"/g)?.length).toBe(1);
  });

  test("the OpenGraph tags a preview reads are present", () => {
    const out = injectBranding(document, identity);
    expect(out).toContain(
      '<meta property="og:site_name" content="Glowryia Agents" />',
    );
    expect(out).toContain(
      '<meta property="og:title" content="Glowryia Agents" />',
    );
    expect(out).toContain(`<meta property="og:url" content="${ORIGIN}" />`);
    expect(out).toContain(
      `<meta property="og:image" content="${identity.imageUrl}" />`,
    );
  });

  test("the inline scripts are untouched, so the CSP hashes still match", () => {
    const out = injectBranding(document, identity);
    expect(out).toContain("<script>var a = 1;</script>");
    const scripts = [
      ...out.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi),
    ]
      .map((m) => m[1] ?? "")
      .filter((c) => c.trim());
    const original = [
      ...document.matchAll(
        /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi,
      ),
    ]
      .map((m) => m[1] ?? "")
      .filter((c) => c.trim());
    expect(scripts).toEqual(original);
  });

  test("an install without assets still gets its name on the document", () => {
    const out = injectBranding(document, {
      ...identity,
      faviconUrl: null,
      imageUrl: null,
    });
    expect(out).toContain("<title>Glowryia Agents</title>");
    expect(out).not.toContain("og:image");
    expect(out).not.toContain('rel="icon"');
  });

  test("a name carrying markup is escaped, so it cannot break the document", () => {
    const out = injectBranding(document, {
      ...identity,
      brandName: 'Glowryia "Agents" <script>',
    });
    expect(out).toContain(
      "<title>Glowryia &quot;Agents&quot; &lt;script&gt;</title>",
    );
    expect(out).not.toContain("<script>Agents");
  });
});
