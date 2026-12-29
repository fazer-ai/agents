import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDocumentBranding } from "@/api/features/branding/branding.service";
import { heldBranding } from "@/api/lib/branded-document";
import { extractInlineScriptHashes } from "@/api/lib/csp";
import { buildApp } from "@/app";
import config from "@/config";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// The document a link-preview crawler reads, through the real app serving a production root: the
// static plugin, the catch-all and the branding read together, because a route one of them answers
// first is a route the others never brand.
setupPrismaMock();

type Row = Record<string, unknown>;
const KEYS = {
  brandName: null,
  colorMode: "SIMPLE",
  brandColor: null,
  tokensLight: {},
  tokensDark: {},
  logoDarkKey: null,
  logoLightKey: null,
  faviconDarkKey: null,
  faviconLightKey: null,
  markDarkKey: null,
  markLightKey: null,
  siteUrl: null,
  supportEmail: null,
  hideGithubLink: false,
  updatedAt: new Date(42),
};
let findUnique: () => Promise<Row | null>;
const prisma = (await import("@/api/lib/prisma")).default as unknown as Record<
  string,
  unknown
>;
const realAppBranding = prisma.appBranding;
prisma.appBranding = { findUnique: () => findUnique() };

const root = await mkdtemp(join(tmpdir(), "branded-document-"));
const SHELL = await Bun.file(
  new URL("../../public/index.html", import.meta.url),
).text();
await Bun.write(join(root, "index.html"), SHELL);
await Bun.write(join(root, "assets/logo.png"), "png");

// Each test starts as a process that has read nothing yet.
let held = heldBranding(() => getDocumentBranding());
const app = await buildApp({
  documentRoot: root,
  branding: { current: () => held.current() },
});
const ASSET = "/api/v1/branding/asset";

// Elysia answers with the globals, and happy-dom's Response and Headers lose a file body and a 304's
// own headers.
const native = globalThis as unknown as {
  BunResponse: typeof Response;
  BunHeaders: typeof Headers;
};
const happyDom = { Response: globalThis.Response, Headers: globalThis.Headers };
beforeEach(() => {
  findUnique = async () => null;
  held = heldBranding(() => getDocumentBranding());
  globalThis.Response = native.BunResponse;
  globalThis.Headers = native.BunHeaders;
});
afterEach(() => {
  Object.assign(globalThis, happyDom);
});
afterAll(async () => {
  prisma.appBranding = realAppBranding;
  await rm(root, { recursive: true, force: true });
});

const brand = (row: Row) => {
  findUnique = async () => ({ ...KEYS, ...row });
};
const get = (path: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${path}`, { headers }));
const html = async (path = "/") => (await get(path)).text();

// Read from the bytes, as a crawler does.
const icons = (doc: string) =>
  [...doc.matchAll(/<link rel="icon"[^>]*>/g)].map((m) => m[0]);
const meta = (doc: string, name: string) =>
  doc.match(
    new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)"`),
  )?.[1];
const titles = (doc: string) =>
  [...doc.matchAll(/^\s*<title>([^<]*)<\/title>/gm)].map((m) => m[1]);

describe("which documents carry the brand", () => {
  test.each(["/", "/index.html", "/login", "/agents/12", "/d/acme/sales/tv"])(
    "%s",
    async (path) => {
      brand({ brandName: "Aurora" });
      const res = await get(path);
      const doc = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html;charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(titles(doc)).toEqual(["Aurora"]);
      expect(meta(doc, "og:title")).toBe("Aurora");
      expect(meta(doc, "og:site_name")).toBe("Aurora");
      expect(meta(doc, "og:type")).toBe("website");
      expect(meta(doc, "twitter:card")).toBe("summary");
      expect(meta(doc, "twitter:title")).toBe("Aurora");
    },
  );

  test("a file of the static root is still served as itself", async () => {
    expect(await html("/assets/logo.png")).toBe("png");
  });

  test("no address is claimed for the page: one for every route would merge them", async () => {
    brand({ brandName: "Aurora" });
    expect(await html("/d/acme/sales/tv")).not.toContain("og:url");
  });
});

describe("an install with nothing configured", () => {
  test.each(["/", "/login"])("%s is the built document", async (path) => {
    expect(await html(path)).toBe(SHELL);
    brand({ brandName: "  " });
    expect(await html(path)).toBe(SHELL);
  });

  test("a brand with no icon of its own keeps the bundled ones", async () => {
    brand({ brandName: "Aurora" });
    expect(icons(await html())).toEqual(icons(SHELL));
  });
});

describe("the name in the document", () => {
  test.each([
    ["$& $1 $$ $' $`", "$&amp; $1 $$ $' $`"],
    [
      '"A" </title><script>x</script>',
      "&quot;A&quot; &lt;/title&gt;&lt;script&gt;x&lt;/script&gt;",
    ],
  ])("%s goes in as text", async (name, escaped) => {
    brand({ brandName: name });
    const res = await get("/");
    const doc = await res.text();
    expect(titles(doc)).toEqual([escaped]);
    expect(meta(doc, "og:title")).toBe(escaped);
    expect(meta(doc, "og:site_name")).toBe(escaped);
    expect(meta(doc, "twitter:title")).toBe(escaped);
    expect(doc.match(/id="root"/g)).toHaveLength(1);
    expect(extractInlineScriptHashes(doc)).toEqual(
      extractInlineScriptHashes(SHELL),
    );
  });
});

describe("the icons", () => {
  const light = "(prefers-color-scheme: light)";
  const dark = "(prefers-color-scheme: dark)";

  test("both variants replace the bundled pair, each for its own scheme", async () => {
    brand({ faviconLightKey: "a.png", faviconDarkKey: "b.svg" });
    const doc = await html();
    expect(icons(doc)).toEqual([
      `<link rel="icon" type="image/png" href="${ASSET}/favicon/light?v=42" media="${light}" />`,
      `<link rel="icon" type="image/svg+xml" href="${ASSET}/favicon/dark?v=42" media="${dark}" />`,
    ]);
    expect(titles(doc)).toEqual(["fazer.ai agents"]);
  });

  test("a single variant serves both schemes", async () => {
    brand({ faviconDarkKey: "b.ico" });
    expect(icons(await html())).toEqual([
      `<link rel="icon" type="image/x-icon" href="${ASSET}/favicon/dark?v=42" />`,
    ]);
  });

  test("the home-screen icon is a PNG or JPEG, or absent", async () => {
    brand({ faviconLightKey: "a.svg", faviconDarkKey: "b.jpg" });
    expect(await html()).toContain(
      `<link rel="apple-touch-icon" href="${ASSET}/favicon/dark?v=42" />`,
    );
    brand({ faviconLightKey: "a.svg" });
    expect(await html()).not.toContain("apple-touch-icon");
  });
});

describe("a page opened at an address other than PUBLIC_URL", () => {
  test("loads its icons from that address, which the CSP allows, and previews from PUBLIC_URL", async () => {
    brand({ faviconLightKey: "a.png", faviconDarkKey: "b.png" });
    const origin = "http://agents.internal:9000";
    expect(new URL(config.publicUrl).origin).not.toBe(origin);
    const doc = await (
      await app.handle(new Request(`${origin}/agents/12`))
    ).text();
    const hrefs = [
      ...doc.matchAll(
        /<link rel="(?:icon|apple-touch-icon)"[^>]* href="([^"]+)"/g,
      ),
    ].map((m) => new URL(m[1] ?? "", `${origin}/agents/12`).href);
    expect(hrefs).toEqual([
      `${origin}${ASSET}/favicon/light?v=42`,
      `${origin}${ASSET}/favicon/dark?v=42`,
      `${origin}${ASSET}/favicon/light?v=42`,
    ]);
    expect(meta(doc, "og:image")).toBe(
      `${config.publicUrl}${ASSET}/favicon/light?v=42`,
    );
  });
});

describe("the preview image", () => {
  test.each<[string, Row, string | undefined]>([
    [
      "the light symbol",
      { markLightKey: "m.png", markDarkKey: "n.png", faviconLightKey: "f.png" },
      "mark/light",
    ],
    ["the dark symbol alone", { markDarkKey: "n.jpg" }, "mark/dark"],
    [
      "the favicon in place of a vector symbol",
      { markLightKey: "m.svg", faviconDarkKey: "f.png" },
      "favicon/dark",
    ],
    [
      "none a preview can show",
      { brandName: "A", markLightKey: "m.webp", faviconLightKey: "f.ico" },
      undefined,
    ],
  ])("%s", async (_name, row, path) => {
    brand(row);
    const doc = await html();
    const url = path && `${config.publicUrl}${ASSET}/${path}?v=42`;
    expect(meta(doc, "og:image")).toBe(url);
    expect(meta(doc, "twitter:image")).toBe(url);
  });
});

describe("revalidating the document", () => {
  test("an unchanged document answers 304, and a new brand answers the new document", async () => {
    brand({ brandName: "Aurora" });
    const etag = (await get("/")).headers.get("etag") ?? "";
    expect(etag).toMatch(/^"[^"]+"$/);
    for (const sent of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const res = await get("/", { "if-none-match": sent });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(await res.text()).toBe("");
    }
    brand({ brandName: "Boreal" });
    const res = await get("/", { "if-none-match": etag });
    expect(res.status).toBe(200);
    expect(titles(await res.text())).toEqual(["Boreal"]);
  });
});

describe("a database that does not serve the brand", () => {
  test("with nothing read yet, a failed read answers the built document", async () => {
    findUnique = async () => {
      throw new Error("unreachable");
    };
    expect(await html()).toBe(SHELL);
    brand({ brandName: "Aurora" });
    expect(titles(await html())).toEqual(["Aurora"]);
  });

  test("with nothing read yet, a silent one answers the built document within the bound, on one read, and its late failure is nobody's", async () => {
    let reads = 0;
    let fail: (err: Error) => void = () => {};
    findUnique = () => {
      reads++;
      return new Promise((_, reject) => {
        fail = reject;
      });
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const startedAt = performance.now();
      const docs = await Promise.all([html(), html("/login"), html("/setup")]);
      const waited = performance.now() - startedAt;
      expect(docs).toEqual([SHELL, SHELL, SHELL]);
      expect(waited).toBeGreaterThan(400);
      expect(waited).toBeLessThan(2_000);
      expect(await html()).toBe(SHELL);
      expect(performance.now() - startedAt - waited).toBeLessThan(400);
      expect(reads).toBe(1);
      fail(new Error("closed"));
      await Bun.sleep(5);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    brand({ brandName: "Aurora" });
    expect(titles(await html())).toEqual(["Aurora"]);
  }, 8_000);

  test("after a read, a failed one answers the document of the last, under its ETag", async () => {
    brand({ brandName: "Aurora" });
    const branded = await get("/");
    const etag = branded.headers.get("etag") ?? "";
    findUnique = async () => {
      throw new Error("unreachable");
    };
    const kept = await get("/");
    expect(titles(await kept.text())).toEqual(["Aurora"]);
    expect(kept.headers.get("etag")).toBe(etag);
    expect((await get("/", { "if-none-match": etag })).status).toBe(304);
  });

  test("a brand that was cleared does not come back with a failure", async () => {
    brand({ brandName: "Aurora" });
    const etag = (await get("/")).headers.get("etag") ?? "";
    brand({});
    expect(await html()).toBe(SHELL);
    findUnique = async () => {
      throw new Error("unreachable");
    };
    const res = await get("/", { "if-none-match": etag });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SHELL);
  });
});
