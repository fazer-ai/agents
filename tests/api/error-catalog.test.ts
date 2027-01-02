import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { translateWithLocale } from "@/api/lib/i18n";
import apiEn from "@/api/locales/en.json";
import apiPt from "@/api/locales/pt-BR.json";
import clientEn from "@/client/locales/en.json";
import clientPt from "@/client/locales/pt-BR.json";
import * as errorsModule from "@/lib/errors";
import { AppError } from "@/lib/errors";
import { HANDOVER_REFUSALS } from "@/modules/conversations/handover-refusal";
import { expectWaiverLedger } from "@/tests/utils/ledger";

// The guard for the three blind spots of `ErrorTranslationKey` (src/lib/errors.ts): an
// `as ErrorTranslationKey` cast; a key used as a COMPARISON token (`row.error === "errors.x"`),
// which never passes through a typed parameter; and a catalog that has the key but answers it in
// the wrong language. Source-text sweeps match SPELLING, not intent, so each rule below states its
// negative case, and the escape hatch is a named entry here rather than a silent pass.

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sourceFiles(p)));
    else if (/\.tsx?$/.test(e.name) && !p.includes("/locales/")) out.push(p);
  }
  return out;
}

function flattenValues(obj: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = `${prefix}${k}`;
    if (v && typeof v === "object")
      for (const [ck, cv] of flattenValues(v, `${key}.`)) out.set(ck, cv);
    else out.set(key, String(v));
  }
  return out;
}

// EVERY key whose two languages are the same string, minus an enumerated list. No word threshold:
// a one-word entry ("Texto", "12 trechos") is exactly the kind most likely to be a copy of the
// other language. A function so it can be pointed at a catalog that DOES offend: live data has
// zero offenders, and a predicate matching nothing would pass over it unchanged.
function identicalInBoth(
  en: Map<string, string>,
  pt: Map<string, string>,
  allow: readonly string[],
): string[] {
  return [...en.keys()].filter(
    (k) => pt.get(k) === en.get(k) && !allow.includes(k),
  );
}

// The other direction of the same list, also as a function and for the same reason: live data has
// no stale waiver, so a blinded predicate would pass over it unchanged. Proven below against input
// that does offend.
function staleWaivers(
  en: Map<string, string>,
  pt: Map<string, string>,
  allow: readonly string[],
): string[] {
  return allow.filter((k) => !en.has(k) || pt.get(k) !== en.get(k));
}

function flatten(obj: unknown, prefix = ""): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = `${prefix}${k}`;
    if (v && typeof v === "object")
      for (const c of flatten(v, `${key}.`)) out.add(c);
    else out.add(key);
  }
  return out;
}

const API = flatten(apiEn);
const CLIENT = flatten(clientEn);

// A key whose two languages are the same STRING. A proper noun or a bare protocol word could
// legitimately land here; nothing has yet, and an entry is how a future one gets argued rather than
// assumed.
const ALLOWED_UNTRANSLATED: string[] = [];

// Every client entry whose two languages are the same STRING, with the reason it is allowed to be.
// The list is long because the rule above has no threshold, and that is the trade being made: a
// hundred lines of data anyone can check, against the one-word defects a threshold would hide.
// An entry arriving here is a decision someone wrote down; an entry MISSING is a red test.
const CLIENT_IDENTICAL_BY_DESIGN: readonly string[] = [
  // Brand and product names. A proper noun is not translated in any language.
  "alerts.type.discord",
  // The feature's name, kept in English in the product's Portuguese as in the menu.
  "dashboards.title",
  "documents.company.logo",
  "edition.pro",
  "integrations.catalog.ASAAS.label",
  "integrations.catalog.GOOGLE_CALENDAR_MCP.label",
  "integrations.catalog.GOOGLE_DRIVE.label",
  "integrations.catalog.GOOGLE_SHEETS.label",
  "integrations.catalog.RESEND.label",
  "mcp.admin.clientNamePlaceholder",
  "nav.dashboards",
  "nav.github",
  // "item" is the same word in both languages, so the SINGULAR of this counter coincides while its
  // plural ("items" / "itens") does not. The pair is the evidence: a waiver over the whole key would
  // hide a real gap in the form that actually differs.
  "tools.outputTemplateListLength_one",
  "nav.website",
  "vault.googleOAuth.scopeCalendar",
  "vault.googleOAuth.scopeContacts",
  "vault.googleOAuth.scopeGmail",
  "vault.googleOAuth.scopeSheets",
  "vault.googleOAuth.scopeTasks",
  "vault.langfuseEnvLabel",
  "vault.secretType.anthropic",
  "vault.secretType.asaas",
  "vault.secretType.deepseek",
  "vault.secretType.elevenlabs",
  "vault.secretType.gemini",
  "vault.secretType.google_oauth",
  "vault.secretType.langfuse",
  "vault.secretType.openai",
  "vault.secretType.openrouter",
  "vault.secretType.resend",
  "vault.secretType.typesafe",

  // Acronyms, units and format strings: no letters to translate, or none outside a placeholder.
  "dashboard.absolute",
  "dashboard.col.percentileMs",
  "dashboard.exportCsv",
  "dashboard.percent",
  "editor.capabilities.mcp",
  "editor.tab.experiments",
  "integrations.config.minutesOption",
  "integrations.inboundAuthStrategy.HMAC_SHA256",
  "integrations.kind.MCP",
  "knowledge.fileHint",
  "knowledge.fileSize",
  "logs.exportFormatCsv",
  "logs.exportFormatJson",
  "mcp.my.title",
  "mcp.transportLabel.sse",
  "mcp.transportLabel.stdio",
  "mcp.transportLabel.streamableHttp",
  "mcp.url",
  "playground.toolsim.cat.http",
  "playground.toolsim.cat.mcp",
  "settings.mcp",

  // The same word in both languages, spelled identically.
  "admin.email",
  "admin.tenant",
  "agents.statusLabel",
  "auth.email",
  "common.email",
  "dashboard.col.total",
  "dashboard.source.inbox",
  "editor.contactAuthTimeout",
  "editor.promptEditorLabel",
  "invite.email",
  "invite.status",
  "logs.level.info",
  "logs.source.inbox",
  "logs.stage.embed",
  "nav.admin",
  "role.superAdmin",
  "tenant.demo",
  "tenant.slug",
  "vault.secretType.header",
  "vault.secretType.query",

  // Vocabulary the OAuth/provider console itself shows in English, which is where the operator reads
  // the value before pasting it here. Translating the label would stop it matching the screen it came
  // from.
  "editor.baseURL",
  "editor.sttBaseURL",
  "editor.visionBaseURL",
  "mcp.admin.redirectUris",
  "vault.baseUrl",
  "vault.field.clientId",
  "vault.field.clientSecret",
  "vault.field.publicKey",
  "vault.field.secretKey",
  "vault.googleOAuth.redirectUri",
  "vault.secretType.mcp_oauth",

  // Product vocabulary this app keeps in English in BOTH languages, deliberately: these are the words
  // the console, the docs and the Chatwoot surface all use, and a Portuguese-only spelling would make
  // them stop matching each other.
  "admin.tabTenants",
  "admin.tenants",
  "conversation.followUp.badge",
  "conversation.followUp.badgeN",
  "conversation.followUp.scheduled",
  "dashboard.followups.title",
  "dashboard.inbox",
  "dashboard.node.guardrail",
  "dashboard.node.nudge",
  "dashboard.source.playground",
  "editor.channelRedirect.navFollowup",
  "editor.channelRedirect.step4Title",
  "editor.observability",
  "editor.tab.guardrails",
  "editor.tab.playground",
  "invite.tenant",
  "logs.source.playground",
  "logs.title",
  "mcp.launcher",
  "nav.logs",
  "nav.webhooks",
  "resources.tabs.followups",
  "tenant.label",
  "vault.refWebhooks",
  "webhooks.title",
];

// A KEY THAT CANNOT SAY WHAT ITS CALL SITE SAYS. `refusalBody` prefers the catalog sentence over
// `AppError.message`, so registering a key REPLACES the message, in both languages. An entry with
// no `{{placeholder}}` cannot carry a value the message interpolates (`\${status}`), nor a second,
// DIFFERENT literal message (two facts collapse into one sentence). A placeholder key is exempt.
function keysThatSayLess(
  bySite: Map<string, Set<string>>,
  catalog: Record<string, string>,
  grandfathered: readonly string[],
): string[] {
  return [...bySite.entries()]
    .filter(([key, messages]) => {
      const entry = catalog[key];
      if (entry === undefined || /\{\{\w+\}\}/.test(entry)) return false;
      if (grandfathered.includes(key)) return false;
      return [...messages].some((m) => m.includes("${")) || messages.size > 1;
    })
    .map(([key]) => key)
    .sort();
}

// The pieces every producer spelling is built from, shared so the two readers cannot drift apart.
// MESSAGE is a literal (plain string or template), the only thing the say-less rule can compare.
// STATUS is an EXPRESSION, not always a literal (`cond ? 400 : 502` in the OAuth token helpers),
// bounded to ONE argument: it crosses no parenthesis, newline or semicolon. A looser `[^,]*` could,
// after a call with no status, swallow the key and pair the message with a LATER key.
const STATUS = "(?:[^,()\\n;]*,\\s*)?";
const KEY = '"errors\\.(?<key>[A-Za-z0-9_]+)"';
const MESSAGE = '(?<msg>`[^`]*`|"(?:[^"\\\\]|\\\\.)*")';

async function errorClasses(): Promise<string[]> {
  const src = await readFile("src/lib/errors.ts", "utf8");
  const classes = [...src.matchAll(/export class (\w+)/g)].map(
    (m) => m[1] as string,
  );
  expect(classes.length).toBeGreaterThan(5);
  return classes;
}

// Every refusal in `src` that pairs a LITERAL message with a key, in six spellings: `new <Class>(`,
// `super(`, `{ message, key }` built and thrown elsewhere, `phrase(key, msg)` (a reason a refusal
// quotes, src/lib/errors.ts), `translate(key, msg)` and `translateWithLocale(locale, key, msg)`. The class alternation is DERIVED from src/lib/errors.ts,
// since a hard-coded list goes stale with the next subclass. The key comes FIRST in the translate
// forms, so the groups are NAMED (a transposed positional reader still runs, reading a message as a
// key), and those forms are anchored to the CALL: by adjacency they would also pair neighbouring
// keys in an ARRAY of keys (src/graph/tools/documents.ts holds one).
async function throwSiteRes(): Promise<RegExp[]> {
  const classes = await errorClasses();
  return [
    new RegExp(
      `new (?:${classes.join("|")})\\(\\s*${MESSAGE}\\s*,\\s*${STATUS}${KEY}`,
      "gs",
    ),
    new RegExp(`super\\(\\s*${MESSAGE}\\s*,\\s*${STATUS}${KEY}`, "gs"),
    new RegExp(`message:\\s*${MESSAGE}\\s*,\\s*key:\\s*${KEY}`, "gs"),
    new RegExp(`\\bphrase\\(\\s*${KEY}\\s*,\\s*${MESSAGE}`, "gs"),
    new RegExp(`\\btranslate\\(\\s*${KEY}\\s*,\\s*${MESSAGE}`, "gs"),
    new RegExp(
      `\\btranslateWithLocale\\(\\s*\\w+\\s*,\\s*${KEY}\\s*,\\s*${MESSAGE}`,
      "gs",
    ),
  ];
}

// THE SEVENTH PRODUCER, and the only one that cannot be a regex over the tree: a subclass that
// hard-codes BOTH its sentence and its key, so `throw new ProEditionError()` names nothing for a
// sweep to find. The pair is split between the constructor's `message = "…"` default and the
// `super(...)` call, so the file is read class by class: a single greedy regex pairs a default with
// the NEXT class's key. A producer the reader cannot see is not a producer that agrees.
async function subclassDefaults(into: Map<string, Set<string>>): Promise<void> {
  const src = await readFile("src/lib/errors.ts", "utf8");
  const bodies = src.split(/\nexport class /).slice(1);
  expect(bodies.length).toBeGreaterThan(5);
  for (const body of bodies) {
    const message = body.match(
      /constructor\([^)]*?message\s*=\s*("(?:[^"\\]|\\.)*")/,
    )?.[1];
    const key = body
      .match(/super\(([^;]*?)\)\s*;/s)?.[1]
      ?.match(/"errors\.([A-Za-z0-9_]+)"/)?.[1];
    if (!message || !key) continue;
    const set = into.get(key) ?? new Set<string>();
    set.add(message.slice(1, -1));
    into.set(key, set);
  }
}

// Every producer in the tree, in one place: the tests below ask the same question, and a spelling
// added to one of them and not the others is the blind spot this file exists to close.
async function allSites(): Promise<Map<string, Set<string>>> {
  const res = await throwSiteRes();
  const sites = new Map<string, Set<string>>();
  for (const f of await sourceFiles("src")) {
    throwSites(await readFile(f, "utf8"), sites, res);
  }
  await subclassDefaults(sites);
  return sites;
}

function throwSites(
  body: string,
  into: Map<string, Set<string>>,
  res: readonly RegExp[],
): void {
  for (const re of res) {
    for (const m of body.matchAll(re)) {
      // Every reader above names both groups, so a match that is missing one is a broken reader and
      // not a shape in the tree: let it throw here rather than skip the site quietly.
      const { key, msg } = m.groups as { key: string; msg: string };
      const set = into.get(key) ?? new Set<string>();
      set.add(msg.slice(1, -1));
      into.set(key, set);
    }
  }
}

// A MESSAGE THAT VARIES, IN AN ENTRY THAT CANNOT CARRY ANYTHING THAT VARIES: a computed message
// needs no literal to be judged, since a placeholder-less entry cannot hold what varies (it drops
// the reason, or answers a different one). `super(` is deliberately absent: in src/lib/errors.ts the
// message position is the constructor's own parameter, read by `subclassDefaults`, and reading it
// here would flag the key-hard-coding subclasses against their own defaults. Still unseen: a caller
// passing a computed message INTO such a class, since that call site names no key.
async function computedSiteRes(): Promise<RegExp[]> {
  const classes = await errorClasses();
  // Anything in the message position that is not a literal (identifier, member chain, call),
  // not starting with a quote or backtick (the other reader's subject); `[^;]` bounds it to its own
  // statement. On a nested call the lazy match may stop early, which only shortens the report.
  const COMPUTED = '(?<msg>[^\\s;"`][^;]*?)';
  return [
    new RegExp(
      `new (?:${classes.join("|")})\\(\\s*${COMPUTED}\\s*,\\s*${STATUS}${KEY}`,
      "gs",
    ),
    new RegExp(`message:\\s*${COMPUTED}\\s*,\\s*key:\\s*${KEY}`, "gs"),
    new RegExp(`\\btranslate\\(\\s*${KEY}\\s*,\\s*${COMPUTED}\\s*[,)]`, "gs"),
    new RegExp(
      `\\btranslateWithLocale\\(\\s*\\w+\\s*,\\s*${KEY}\\s*,\\s*${COMPUTED}\\s*[,)]`,
      "gs",
    ),
  ];
}

async function computedSites(): Promise<Map<string, Set<string>>> {
  const res = await computedSiteRes();
  const sites = new Map<string, Set<string>>();
  for (const f of await sourceFiles("src")) {
    throwSites(await readFile(f, "utf8"), sites, res);
  }
  return sites;
}

// A key thrown with a message that varies has to have somewhere to put it. No grandfathered list:
// an offender is a refusal answering the wrong reason from the day it is written.
function keysThatCannotCarryTheirReason(
  computed: Map<string, Set<string>>,
  catalog: Record<string, string>,
): string[] {
  return [...computed.keys()]
    .filter((key) => {
      const entry = catalog[key];
      return entry !== undefined && !/\{\{\w+\}\}/.test(entry);
    })
    .sort();
}

// EMPTY, and pinned there. An offender is fixed, not waived: two FACTS split the key, one fact with
// a value that varies gets a placeholder, one fact written twice gets one sentence at both sites.
const SAY_LESS_GRANDFATHERED: readonly string[] = [];

describe("the error catalog cannot be bypassed", () => {
  // The spelling rule. A literal that LOOKS like a key and resolves to nothing is a typo or a
  // token one side invented. These three are stored values, not keys: `KnowledgeDocument.error` rows
  // may still carry the old dotted spelling, which the console maps onto today's tokens
  // (src/client/lib/knowledgeDocs.ts). Registering them would put a second dot in the API catalog.
  // Frozen at three: the producer emits only camel-case, so a fourth is a NEW dotted token.
  const STORED_LEGACY_TOKENS: readonly string[] = [
    "errors.embedding.embedding_not_configured",
    "errors.embedding.credential_pending",
    "errors.embedding.credential_empty",
  ];

  // A function with the control below: `src` holds no unregistered literal, so a sweep that
  // skipped every key would pass over the tree unchanged.
  const unregisteredLiterals = (
    body: string,
    catalog: Set<string>,
    api: Set<string>,
    waived: readonly string[],
  ): string[] =>
    [...body.matchAll(/["'](errors\.[A-Za-z0-9_.]+)["']/g)]
      .map((m) => m[1] as string)
      // The client reads server-written tokens off a column, so ITS side of a shared token resolves
      // against the API catalog, not its own.
      .filter((k) => !catalog.has(k) && !api.has(k) && !waived.includes(k));

  test("the literal sweep finds an unregistered key, and only that", () => {
    const api = new Set(["errors.real"]);
    const body = [
      'throw new AppError("x", 400, "errors.real");',
      "throw new AppError('x', 400, 'errors.ghost');",
      'const legacy = "errors.embedding.credential_empty";',
      'const notAKey = "errorsomething";',
    ].join("\n");
    expect(unregisteredLiterals(body, api, api, [])).toEqual([
      "errors.ghost",
      "errors.embedding.credential_empty",
    ]);
    expect(
      unregisteredLiterals(body, api, api, [
        "errors.embedding.credential_empty",
      ]),
    ).toEqual(["errors.ghost"]);
  });

  test("every errors.* literal in src names a real catalog entry", async () => {
    const offenders: string[] = [];
    for (const f of await sourceFiles("src")) {
      const body = await readFile(f, "utf8");
      const catalog = f.startsWith("src/client/") ? CLIENT : API;
      for (const key of unregisteredLiterals(
        body,
        catalog,
        API,
        STORED_LEGACY_TOKENS,
      )) {
        offenders.push(`${f}: ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // The exemption above is only honest while every entry in it is still REACHED, and only from the
  // one place that is allowed to know about the old spelling.
  test("a legacy token is exempt only where the console translates it", async () => {
    const alias = await readFile("src/client/lib/knowledgeDocs.ts", "utf8");
    for (const token of STORED_LEGACY_TOKENS) {
      expect(alias, `${token} is waived but nothing maps it`).toContain(token);
    }
    const elsewhere: string[] = [];
    for (const f of await sourceFiles("src")) {
      if (f === "src/client/lib/knowledgeDocs.ts") continue;
      const body = await readFile(f, "utf8");
      for (const token of STORED_LEGACY_TOKENS) {
        if (body.includes(token)) elsewhere.push(`${f}: ${token}`);
      }
    }
    // Notably the PRODUCER: a legacy spelling reappearing in src/modules/rag would mean the rename
    // was undone, and the waiver would then be hiding the very bug it was written around.
    expect(elsewhere).toEqual([]);
  });

  // The negative case for the rule above, stated as a rule of its own: a dotted key is how the
  // embedding token was spelled, and the API catalog is one level deep by construction, so a
  // second dot means the key was BUILT rather than declared.
  test("no API error key carries a second dot", () => {
    const dotted = [...API].filter((k) => k.split(".").length > 2);
    expect(dotted).toEqual([]);
  });

  // NOTE: a ledger is subtracted from a set DERIVED from the tree, so appending to it both silences
  // a new offender and satisfies the stale-waiver test. The size is the only fact the tree cannot
  // supply (tests/utils/ledger.ts).
  test("the legacy-token ledger may only shrink", () => {
    expectWaiverLedger("STORED_LEGACY_TOKENS", STORED_LEGACY_TOKENS, 3);
  });
});

describe("both languages answer, and answer differently", () => {
  test("the API catalogs hold the same keys", () => {
    expect([...flatten(apiPt)].sort()).toEqual([...API].sort());
  });

  // Compared on the BASE key, because i18next appends a plural category and the categories differ
  // by language: English has one/other, pt-BR has one/many. Eight client keys legitimately exist
  // only in pt-BR for that reason, and demanding a key-for-key match would have to be silenced with
  // a list that grows every time a counted noun is added.
  const base = (k: string): string =>
    k.replace(/_(zero|one|two|few|many|other)$/, "");
  // Same trap as the cast sweep: the eight real keys all end in `_many`, so a regex that stripped
  // ANY trailing `_word` would give this suite the identical answer while quietly merging
  // `agents.model_name` into `agents.model`. The boundary is asserted directly.
  test("only a plural category is stripped", () => {
    expect(base("knowledge.docCountPlural_many")).toBe(
      "knowledge.docCountPlural",
    );
    expect(base("knowledge.docCountPlural_other")).toBe(
      "knowledge.docCountPlural",
    );
    expect(base("agents.model_name")).toBe("agents.model_name");
    expect(base("errors.toolGrantIdRequired")).toBe(
      "errors.toolGrantIdRequired",
    );
  });

  test("the client catalogs cover the same base keys", () => {
    const en = new Set([...CLIENT].map(base));
    const pt = new Set([...flatten(clientPt)].map(base));
    expect([...pt].sort()).toEqual([...en].sort());
  });

  // The negative case: the plural relaxation above must not let a whole key go missing. A base key
  // present on one side only is still a hole.
  //
  // As a function, and with the control below, because live data has no hole: every pt-only key is a
  // plural variant, so blinding this predicate changes no answer and the assertion would pass over
  // the real catalogs unchanged.
  const pluralOnlyExtras = (en: Set<string>, pt: Set<string>): string[] =>
    [...pt].filter((k) => !en.has(k) && !en.has(`${base(k)}_other`));

  test("the plural relaxation accepts a plural variant and refuses a missing key", () => {
    const en = new Set(["a.count_other", "a.plain"]);
    expect(pluralOnlyExtras(en, new Set(["a.count_one", "a.plain"]))).toEqual(
      [],
    );
    expect(pluralOnlyExtras(en, new Set(["a.count_one", "a.ghost"]))).toEqual([
      "a.ghost",
    ]);
  });

  test("a plural category is the only thing that may differ", () => {
    expect(pluralOnlyExtras(CLIENT, flatten(clientPt))).toEqual([]);
  });

  // NOTE: the client rule has no word threshold (see `identicalInBoth`), and entries legitimately
  // identical in both languages are waived by name in CLIENT_IDENTICAL_BY_DESIGN.
  test("the rule flags what was never translated, at every length", () => {
    const en = new Map([
      ["a.sentence", "Drag and drop files here, or click to choose"],
      ["a.oneWord", "Texto"],
      ["a.withPlaceholder", "{{n}} trechos"],
      ["a.waived", "PDF, DOCX, TXT"],
    ]);
    // NOTE: the one-word and placeholder entries are the shapes a word threshold would let through,
    // so they are named here rather than left to the sweep over live data.
    expect(identicalInBoth(en, new Map(en), ["a.waived"])).toEqual([
      "a.sentence",
      "a.oneWord",
      "a.withPlaceholder",
    ]);
    // …and says nothing when the two languages differ, which is the whole point.
    const pt = new Map(en)
      .set("a.sentence", "Arraste e solte arquivos aqui")
      .set("a.oneWord", "Text")
      .set("a.withPlaceholder", "{{n}} chunks");
    expect(identicalInBoth(en, pt, ["a.waived"])).toEqual([]);
  });

  test("no client entry reads the same in both languages without being on the list", () => {
    expect(
      identicalInBoth(
        flattenValues(clientEn),
        flattenValues(clientPt),
        CLIENT_IDENTICAL_BY_DESIGN,
      ),
    ).toEqual([]);
  });

  // The other direction: the list is an argument about entries that EXIST, so a key that was renamed
  // or deleted has to leave it. Otherwise the list slowly becomes a place where a waiver outlives the
  // thing it waived, and nobody can tell which entries still mean anything.
  test("the stale-waiver rule flags a waiver whose key left, and one that got translated", () => {
    const en = new Map([
      ["a.stillSame", "Logo"],
      ["a.nowTranslated", "File"],
    ]);
    const pt = new Map([
      ["a.stillSame", "Logo"],
      ["a.nowTranslated", "Arquivo"],
    ]);
    expect(
      staleWaivers(en, pt, ["a.stillSame", "a.nowTranslated", "a.deleted"]),
    ).toEqual(["a.nowTranslated", "a.deleted"]);
    expect(staleWaivers(en, pt, ["a.stillSame"])).toEqual([]);
  });

  test("every waiver on the list names a key that is still identical in both languages", () => {
    expect(
      staleWaivers(
        flattenValues(clientEn),
        flattenValues(clientPt),
        CLIENT_IDENTICAL_BY_DESIGN,
      ),
    ).toEqual([]);
  });

  test("the say-less rule flags a dropped value and two facts sharing one key, and nothing else", () => {
    const catalog = {
      generic: "The request was refused.",
      withParam: "{{provider}} returned HTTP {{status}}.",
      onlyOne: "Business hours not found.",
    };
    // The fixture needs a literal `${…}`, since interpolation is exactly what the rule looks for.
    // Built from pieces: spelled out in a plain string Biome's noTemplateCurlyInString refuses it,
    // and in a template string it would interpolate away.
    const interpolated = `Drive returned HTTP ${"$"}{status}.`;
    const sites = new Map([
      // interpolates a value the entry has nowhere to put
      ["generic", new Set([interpolated])],
      // two different facts behind one sentence
      ["onlyOne", new Set(["not found here", "not found there"])],
      // a placeholder is exactly how a sentence carries what varies: exempt
      ["withParam", new Set([interpolated, "Calendar too"])],
      // one fact, one literal, nothing lost
      ["absent", new Set(["whatever"])],
    ]);
    expect(keysThatSayLess(sites, catalog, [])).toEqual(["generic", "onlyOne"]);
    // …and a waiver silences exactly its own key.
    expect(keysThatSayLess(sites, catalog, ["generic"])).toEqual(["onlyOne"]);
  });

  test("the throw-site reader finds the shapes the codebase actually writes", async () => {
    const into = new Map<string, Set<string>>();
    // Same reason as the fixture above: the interpolation has to survive into the SOURCE this reads.
    const dollar = "$";
    throwSites(
      [
        'throw new AppError("plain", 400, "errors.a");',
        `throw new AppError(\`with ${dollar}{x}\`, 502, "errors.b");`,
        'throw new NotFoundError("no status arg", "errors.c");',
        'throw new AppError("second message", 400, "errors.a");',
        'throw new AppError(someVariable, 400, "errors.d");',
        // NOTE: POSITIVE controls: a reader that stopped matching one of these would stop covering
        // a whole family of refusals and still go green over the tree.
        'super("from a subclass", 400, "errors.e");',
        // The status as an EXPRESSION. Both OAuth token helpers spell it this way, and a reader
        // pinned to `\\d+` reports their key with one producer fewer than it has.
        'throw new AppError("computed status", cond ? 400 : 502, "errors.k");',
        'return { message: "built, thrown elsewhere", key: "errors.f", params: {} };',
        // KEY FIRST in these two, and the message second. The auth and admin surfaces answer with a
        // body instead of throwing, and the schema boundary renders its own.
        'return { error: translate("errors.g", "answered, not thrown") };',
        'error: translateWithLocale(locale, "errors.h", "rendered at the boundary"),',
        // NOTE: NEGATIVE: a key beside its neighbour in an ARRAY of keys is not a key beside its
        // message. Read by adjacency instead of by call, `i` would get `j` as its sentence.
        'const DOCUMENT_KEYS = ["errors.i", "errors.j"];',
        // NEGATIVE, and the reason the status matcher is bounded to one argument. A call that
        // passes no status is one comma away from the next key on the line: a matcher that only
        // stops at a comma pairs "keyless status" with `m` and loses `l` entirely.
        'throw new NotFoundError("keyless status", "errors.l"); log(ctx, "errors.m");',
      ].join("\n"),
      into,
      await throwSiteRes(),
    );
    expect([...into.keys()].sort()).toEqual([
      "a",
      "b",
      "c",
      "e",
      "f",
      "g",
      "h",
      "k",
      "l",
    ]);
    // The captured MESSAGE must keep its `${…}`, or the say-less rule goes silent. Asserted as
    // a CHARACTER CODE (36 is `$`): an expectation built from `dollar` would move with the fixture.
    const captured = [...(into.get("b") ?? [])][0] ?? "";
    expect(captured.charCodeAt(captured.indexOf("{") - 1)).toBe(36);
    expect(into.get("a")?.size).toBe(2);
    // The pairing, not just the presence: the bounded status matcher has to attach the message to
    // the key of its OWN call, and leave the neighbouring key alone.
    expect([...(into.get("l") ?? [])]).toEqual(["keyless status"]);
    expect(into.has("m")).toBe(false);
    // A message built from a variable has nothing to compare, so it is not a site.
    expect(into.has("d")).toBe(false);
  });

  test("a subclass that hard-codes its own refusal is read from the class", async () => {
    const into = new Map<string, Set<string>>();
    await subclassDefaults(into);
    // The live pairs, which is what makes this a positive control rather than a shape test: a reader
    // that stopped pairing the default with the key would answer with an empty map and pass any
    // assertion written about "no bad pairs".
    expect(into.get("proEdition")).toEqual(
      new Set(["This feature requires the Pro edition"]),
    );
    expect(into.get("tenantTargetRequired")).toEqual(
      new Set(["A target tenant is required"]),
    );
    // A class whose key is a PARAMETER pairs its default with nothing: `new NotFoundError("…")` can
    // carry any key, so its "Not found" is not the sentence of any one of them.
    expect(into.has("tenantNotFound")).toBe(false);
  });

  // A subclass the alternation forgot is a whole family of refusals the rule cannot see.
  test("the reader covers every error class the module exports", async () => {
    const src = await readFile("src/lib/errors.ts", "utf8");
    const classes = [...src.matchAll(/export class (\w+)/g)].map(
      (m) => m[1] as string,
    );
    const res = await throwSiteRes();
    for (const cls of classes) {
      const into = new Map<string, Set<string>>();
      throwSites(`throw new ${cls}("m", 409, "errors.k");`, into, res);
      expect(
        [...into.keys()],
        `${cls} is not a throw site to the reader`,
      ).toEqual(["k"]);
    }
  });

  test("no key answers with less than its call sites already said", async () => {
    expect(
      keysThatSayLess(
        await allSites(),
        apiEn.errors as Record<string, string>,
        SAY_LESS_GRANDFATHERED,
      ),
    ).toEqual([]);
  });

  test("the computed-message reader finds every spelling, and reads no literal", async () => {
    const into = new Map<string, Set<string>>();
    // Same reason as the fixture above: the interpolation has to survive into the SOURCE this reads.
    const dollar = "$";
    throwSites(
      [
        'throw new AppError(problem, 400, "errors.a");',
        // the status is optional in the class form, and a call is as computed as an identifier
        'throw new NotFoundError(whyNot(id), "errors.b");',
        'return { message: parsed.reason, key: "errors.c", params: { reason } };',
        'return translate("errors.d", fallbackFor(row));',
        // a call that names NO key hands nothing over, however computed its message is
        "throw new AppError(computeIt(), 400, keyVariable);",
        // both literal spellings belong to the reader above, and neither may show up here
        'throw new AppError("plain", 400, "errors.lit");',
        `throw new AppError(\`with ${dollar}{x}\`, 502, "errors.tpl");`,
        'translateWithLocale(locale, "errors.e", buildIt());',
      ].join("\n"),
      into,
      await computedSiteRes(),
    );
    expect([...into.keys()].sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("the rule flags the entry with nowhere to put the reason, and only that one", () => {
    const catalog = {
      carries: "This document template is not valid: {{reason}}",
      cannot: "The document template name must be between 1 and 120 characters",
    };
    const computed = new Map([
      ["carries", new Set(["problem"])],
      ["cannot", new Set(["problem"])],
      // A key with no entry at all is the subject of the registration rules, not of this one.
      ["absent", new Set(["problem"])],
    ]);
    expect(keysThatCannotCarryTheirReason(computed, catalog)).toEqual([
      "cannot",
    ]);
  });

  test("no key answers a computed reason with a sentence that cannot hold it", async () => {
    const computed = await computedSites();
    expect(
      keysThatCannotCarryTheirReason(
        computed,
        apiEn.errors as Record<string, string>,
      ),
    ).toEqual([]);
    // NOTE: a liveness check, not a size pin: a reader that stopped matching reports the same empty
    // list as a clean tree, and a number calibrated on THIS tree is red in the smaller Free tree.
    expect(computed.size).toBeGreaterThan(3);
  });

  // WHAT THE READER CANNOT SEE, and why each may stay invisible. A blind spot is a number
  // nobody knows; this ledger makes it a decision. It is COMPARED to the sweep, not subtracted, so
  // it needs no size pin: appending a key the reader CAN see fails as loudly as forgetting one.
  const UNSEEN_BY_THE_READER: readonly string[] = [
    // NO MESSAGE AT ALL. A map from a reason enum to a key (src/lib/embedding-block.ts). The
    // sentence is chosen by whoever renders it, so there is nothing here for any reader to compare.
    "embeddingEmpty",
    "embeddingNotConfigured",
    "embeddingPending",
    // NOTE: A MESSAGE BUILT FROM A VARIABLE: invisible to the say-less reader, which needs a
    // literal, and covered instead by the computed-message rule, which requires a placeholder.
    "invalidCompanyField",
    "documentNumberAlreadyUsed",
    "invalidDocumentApprovalTtl",
    "invalidDocumentNextNumber",
    "invalidDocumentNumberPrefix",
    "invalidDocumentTemplateDescription",
    "invalidDocumentTemplateName",
    "invalidDocumentTemplateReason",
    "invalidDocumentValues",
    "invalidIdempotencyKey",
    "unstorableText",
    // One class, one computed message, seven keys picked by the kind of problem
    // (src/modules/agents/conditional-texts.ts).
    "promptConditionAttribute",
    "promptConditionExpression",
    "promptConditionLimit",
    "promptConditionSyntax",
    "promptConditionTag",
    "promptConditionUnavailable",
    "promptConditionVariable",
    // A table from the reason an agent cannot take a conversation to its sentence and key
    // (src/modules/conversations/handover-refusal.ts), compared below.
    "handoverAgentBotUnreadable",
    "handoverAgentCannotRun",
    "handoverAgentNoBot",
    "handoverAgentNotChecked",
    "handoverAgentObserves",
    "handoverAgentOff",
    "handoverAgentOutOfHours",
    "handoverAgentRedirects",
    "handoverAgentTestSilent",
    "handoverAnotherBot",
    "handoverClosed",
    "handoverInProgress",
    "handoverNoAgent",
    "handoverNoInboxAgent",
    "handoverNotHeld",
    "handoverNotTheResponder",
    "handoverSameAgent",
    "handoverVoiceAgent",
    // A LITERAL NEITHER READER CAN SPAN: a template message holding a nested template
    // (src/modules/business-hours/service.ts writes `${x ? `${a}..${b}` : c}`), so the literal
    // reader's `[^`]*` stops at the inner backtick and the computed reader skips it for starting
    // with one. Its entry interpolates already, so the rule above would have nothing to say about
    // it; what is unread is the say-less comparison, and this line is what says so.
    "invalidBusinessHoursDate",
  ];

  test("every key the reader cannot see is named, with the reason it may stay invisible", async () => {
    const named = new Set<string>();
    const seen = await allSites();
    for (const f of await sourceFiles("src")) {
      const body = await readFile(f, "utf8");
      // A ledger comment declares a key, it does not produce one, and it is spelled in single
      // quotes. Skipping comment lines keeps this honest even if that ever changes.
      for (const line of body.split("\n")) {
        if (line.trimStart().startsWith("//")) continue;
        for (const m of line.matchAll(/"errors\.([A-Za-z0-9_]+)"/g))
          named.add(m[1] as string);
      }
    }
    // Takes anything that can answer "do you have this key": the sweep hands back a Map of
    // key -> messages, and the blinded control below is an empty Set.
    const unseenGiven = (visible: { has: (k: string) => boolean }): string[] =>
      [...named].filter((k) => !visible.has(k)).sort();
    // NOTE: no floor on either count: both totals shrink with the edition while the ledger does not,
    // so a floor calibrated here is red in the derived tree. The comparison guards itself, since a
    // blinded reader reports every named key as unseen, and the first assertion proves it.
    expect(unseenGiven(new Set())).not.toEqual(
      [...UNSEEN_BY_THE_READER].sort(),
    );
    expect(unseenGiven(seen)).toEqual([...UNSEEN_BY_THE_READER].sort());
  });

  test("a refused handover says what its catalog entry says", () => {
    const sentences = Object.values(HANDOVER_REFUSALS);
    expect(sentences).not.toEqual([]);
    for (const [message, key] of sentences)
      expect((apiEn.errors as Record<string, string>)[key.slice(7)]).toBe(
        message,
      );
  });

  test("the grandfathered list only names keys that still offend", async () => {
    const sites = await allSites();
    const stillOffends = new Set(
      keysThatSayLess(sites, apiEn.errors as Record<string, string>, []),
    );
    // A waiver whose key was fixed, renamed or deleted has to leave: the list is the record of what
    // is left to do, and one that never shrinks stops being that.
    expect(SAY_LESS_GRANDFATHERED.filter((k) => !stillOffends.has(k))).toEqual(
      [],
    );
  });

  // A SUBCLASS IS A THROW SITE WITH NO ARGUMENTS. `throw new UnauthorizedError()` names no
  // key, so a keyless class answers in English whatever the caller's language, invisibly to every
  // call-site sweep. The waived one is argued at the class: a 503 the client retries, never shows.
  const KEYLESS_BY_DESIGN: readonly string[] = ["ServiceUnavailableError"];

  // Every class the module exports, constructed the way a caller would: a class whose key is a
  // parameter is handed one, and a class that fixes its own key ignores it. A class that ends up with
  // no key, or with one the API catalog does not have, answers in English whatever the language.
  const PASSED_KEY = "errors.forbidden";
  const keylessSubclasses = (): string[] =>
    Object.entries(errorsModule)
      .filter(
        ([, value]) =>
          typeof value === "function" &&
          value !== AppError &&
          value.prototype instanceof AppError,
      )
      .filter(([, Cls]) => {
        const err = new (Cls as new (...args: unknown[]) => AppError)(
          "probe",
          PASSED_KEY,
        );
        return (
          err.translationKey === undefined ||
          !API.has(err.translationKey as string)
        );
      })
      .map(([name]) => name)
      .sort();

  test("every error subclass carries the key its refusal is answered with", () => {
    expect(keylessSubclasses()).toEqual([...KEYLESS_BY_DESIGN]);
  });

  // NOTE: ENTRIES PINNED BY WORDING. `refusalBody` prefers the catalog over `AppError.message`, so a
  // shorter paraphrase SILENTLY drops what the message carried. The say-less rule catches that only
  // for an interpolated value or two facts on one key; plain more specific prose needs a reader.
  test("an entry keeps the instruction the message it replaced was carrying", () => {
    const en = apiEn.errors as Record<string, string>;
    const pt = apiPt.errors as Record<string, string>;
    // The recovery step: without "disconnect first", a 409 tells the operator they are stuck.
    expect(en.chatwootDifferentDeployment).toContain("Disconnect it first");
    expect(pt.chatwootDifferentDeployment).toContain("Desconecte");
    // The required SHAPE, not merely that something is wrong: a REST client cannot act on "invalid".
    expect(en.invalidModelConfig).toContain("object");
    expect(pt.invalidModelConfig).toContain("objeto");
    // Why one Chatwoot account cannot be shared, which is the whole answer to "so what do I do".
    expect(en.chatwootAccountTaken).toContain("single tenant");
    expect(pt.chatwootAccountTaken).toContain("único tenant");
  });

  test("no API entry answers pt-BR with the English sentence", () => {
    const en = apiEn.errors as Record<string, string>;
    const pt = apiPt.errors as Record<string, string>;
    const untranslated = Object.keys(en).filter(
      (k) => pt[k] === en[k] && !ALLOWED_UNTRANSLATED.includes(`errors.${k}`),
    );
    expect(untranslated).toEqual([]);
  });

  // Same rule, same reason as the cast and legacy-token pin above.
  test("the untranslated, keyless and say-less ledgers may only shrink", () => {
    expectWaiverLedger("ALLOWED_UNTRANSLATED", ALLOWED_UNTRANSLATED, 0);
    expectWaiverLedger("KEYLESS_BY_DESIGN", KEYLESS_BY_DESIGN, 1);
    // PER EDITION, asked of the CATALOG: the waived Pro-only keys leave the Free tree with
    // their waivers. Not `IS_FREE` (the flag of the run, "full" by default even in the Free tree),
    // not this file's `@full-only` markers (stripped in Pro too), not a hand-kept list (a second
    // ledger). The key read is a waived one, so renaming it turns the pin red in the full tree.
    const hasProOnlyKeys =
      "faviconTitle" in (clientEn.branding as Record<string, unknown>);
    expectWaiverLedger(
      "CLIENT_IDENTICAL_BY_DESIGN",
      CLIENT_IDENTICAL_BY_DESIGN,
      // A brand name reads the same in both languages, like every `vault.secretType.*` waived above.
      // Plus the Dashboards feature's name, in the menu and on its page, in both editions.
      hasProOnlyKeys ? 110 : 108,
    );
    // NOTE: the same in every edition, since the list is empty in every tree.
    expectWaiverLedger("SAY_LESS_GRANDFATHERED", SAY_LESS_GRANDFATHERED, 0);
  });
});

// A key can be registered and still answer with nothing useful. i18next leaves a placeholder it was
// given no value for exactly as written, so `Unknown timezone: {{timezone}}.` reaches the caller
// without throwing and without logging, the same invisibility as a missing key, one layer in. So
// the rendering is fail-safe, and the two catalogs must agree on what each sentence interpolates.
describe("a registered key still has to say something", () => {
  const placeholders = (v: string): Set<string> =>
    new Set([...v.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1] as string));

  test("both languages interpolate the same values", () => {
    const en = apiEn.errors as Record<string, string>;
    const pt = apiPt.errors as Record<string, string>;
    const disagree = Object.keys(en).filter(
      (k) =>
        [...placeholders(en[k] ?? "")].sort().join(",") !==
        [...placeholders(pt[k] ?? "")].sort().join(","),
    );
    expect(disagree).toEqual([]);
  });

  // The premise the fail-safe rests on: `{{` in a rendered string means an unfilled placeholder and
  // never a sentence that wanted braces. If an entry ever wants them, this fails first and the
  // fallback in translateWithLocale has to grow a real escape instead.
  test("no entry wants literal braces", () => {
    const odd = Object.entries(apiEn.errors as Record<string, string>).filter(
      ([, v]) => (v.match(/\{\{/g) ?? []).length !== placeholders(v).size,
    );
    expect(odd.map(([k]) => k)).toEqual([]);
  });

  // NOTE: over the whole catalog: a placeholder registered without its param gives no signal, so
  // the property that has to hold is that NO key can put braces on a caller's screen.
  test("no placeholder key can render braces to a caller", () => {
    const en = apiEn.errors as Record<string, string>;
    const withParams = Object.keys(en).filter(
      (k) => placeholders(en[k] ?? "").size,
    );
    expect(withParams.length).toBeGreaterThan(10);
    for (const k of withParams) {
      for (const locale of ["en", "pt-BR"] as const) {
        const out = translateWithLocale(
          locale,
          `errors.${k}` as never,
          `fallback for ${k}`,
        );
        expect(out, `${locale} ${k}`).toBe(`fallback for ${k}`);
      }
    }
  });

  // NOTE: the check reads the catalog TEMPLATE, not the rendered output, because an interpolated
  // VALUE can hold braces of its own (a document-template refusal quotes the token it rejected), and
  // reading the output would call a correct pt-BR sentence broken and answer in English instead.
  test("a value containing braces does not cancel the translation", () => {
    const out = translateWithLocale(
      "pt-BR",
      "errors.invalidDocumentTemplateReason",
      'blocks[2]: token "{{cliente}}" names no field',
      { reason: 'blocks[2]: token "{{cliente}}" names no field' },
    );
    expect(out).toContain("{{cliente}}");
    expect(out).not.toBe('blocks[2]: token "{{cliente}}" names no field');
  });

  test("an unfilled placeholder falls back to the interpolated message", () => {
    // The throw site always builds `message` with the value already in it, so the fallback is a
    // complete sentence: the wrong language, but it names what the caller has to change.
    expect(
      translateWithLocale(
        "pt-BR",
        "errors.invalidTimezone",
        "invalid timezone: America/Nowhere",
      ),
    ).toBe("invalid timezone: America/Nowhere");
    // …and the translation still wins when the value IS supplied.
    expect(
      translateWithLocale(
        "pt-BR",
        "errors.invalidTimezone",
        "invalid timezone: America/Nowhere",
        { timezone: "America/Nowhere" },
      ),
    ).toContain("Fuso horário desconhecido: America/Nowhere");
  });
});

// With the fail-safe above, a forgotten param breaks nothing visible: it silently downgrades a
// pt-BR caller to a correct ENGLISH sentence, and no other assertion notices. So the rule is read at
// the CALL SITE (a table of expected params proves only the table), by what sits in the params
// POSITION: a single-line throw, `undefined` passed to reach a later argument, and an EMPTY bag
// (`params: {}`) all hand nothing over.
describe("a key that interpolates is thrown with the values", () => {
  // The names an object literal binds, in BOTH spellings: `{ field: bad.what }` and
  // `{ field }` are the same fact, and a sweep knowing only one passes over half its subject. A
  // spread answers `null`: unknown, not fine, so a refusal spreading into its bag is not approved.
  function bagNames(inner: string): Set<string> | null {
    const names = new Set<string>();
    let depth = 0;
    let part = "";
    const take = (raw: string): boolean => {
      const t = raw.trim();
      if (!t) return true;
      if (t.startsWith("...")) return false;
      const m = t.match(/^(\w+)/);
      if (m) names.add(m[1] as string);
      return true;
    };
    for (const c of inner) {
      if ("{[(".includes(c)) depth++;
      else if ("}])".includes(c)) depth--;
      if (c === "," && depth === 0) {
        if (!take(part)) return null;
        part = "";
      } else part += c;
    }
    return take(part) ? names : null;
  }

  // What sits in the params position, in every spelling a refusal is written in: the argument after
  // the key, the `params:` field of a refusal built to be thrown elsewhere, and the bag
  // `translateWithLocale` takes behind its English fallback. Anything else in that position, be it
  // `undefined`, a field name or the end of the call, is a site that hands nothing over.
  function bagAfterKey(rest: string): Set<string> | null {
    let s = rest;
    for (const re of [
      /^\s*,\s*/,
      /^params\s*:\s*/,
      /^(?:"(?:[^"\\]|\\.)*"|`[^`]*`)\s*,\s*/,
    ]) {
      const m = s.match(re);
      if (m) s = s.slice(m[0].length);
    }
    if (!s.startsWith("{")) return null;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "{") depth++;
      else if (s[i] === "}") {
        depth--;
        if (depth === 0) return bagNames(s.slice(1, i));
      }
    }
    return null;
  }

  // Every place the key is WRITTEN, not every place it is thrown: a key used as a comparison
  // token carries no bag either. The ledger comments spell the key in single quotes, so they are
  // not sites and need no exception.
  function keySites(body: string, key: string): (Set<string> | null)[] {
    const needle = `"errors.${key}"`;
    const out: (Set<string> | null)[] = [];
    for (
      let i = body.indexOf(needle);
      i >= 0;
      i = body.indexOf(needle, i + 1)
    ) {
      out.push(bagAfterKey(body.slice(i + needle.length)));
    }
    return out;
  }

  test("the reader finds the bag, in every spelling, and says so when there is none", () => {
    // Proven against source that DOES offend before being pointed at a tree that does not: a reader
    // matching nothing passes a clean tree unchanged, which is a green that means nothing.
    expect(bagAfterKey(', { field: bad.what, codePoints: "1 2" })')).toEqual(
      new Set(["field", "codePoints"]),
    );
    expect(bagAfterKey(", { name })")).toEqual(new Set(["name"]));
    // A template literal inside the bag closes braces of its own, so the scan has to survive one.
    // Built from `dollar` for the same reason the throw-site fixture above is: the lint refuses a
    // literal interpolation written inside a plain string.
    const dollar = "$";
    expect(
      bagAfterKey(`, { date: x ? \`${dollar}{a}..${dollar}{b}\` : c })`),
    ).toEqual(new Set(["date"]));
    expect(bagAfterKey(",\n      params: { tool, name },")).toEqual(
      new Set(["tool", "name"]),
    );
    expect(
      bagAfterKey(', "The value sent in {{field}} is not valid.", { field })'),
    ).toEqual(new Set(["field"]));
    // NOTE: the four ways a site hands nothing over.
    expect(bagAfterKey(");")).toBeNull();
    expect(bagAfterKey(", undefined, field)")).toBeNull();
    expect(bagAfterKey(', "slug")')).toBeNull();
    expect(bagAfterKey(", params: {},")).toEqual(new Set());
    // …and the spread that cannot be read is unknown, not approved.
    expect(bagAfterKey(", { ...whatever })")).toBeNull();
    expect(keySites('new AppError(m, 400, "errors.x", { a });', "x")).toEqual([
      new Set(["a"]),
    ]);
    expect(keySites("// translate('errors.x', 'nope')", "x")).toEqual([]);
  });

  test("every interpolating key is thrown with its values", async () => {
    const en = apiEn.errors as Record<string, string>;
    const wanted = new Map(
      Object.entries(en)
        .map(
          ([k, v]) =>
            [
              k,
              [...v.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1] as string),
            ] as [string, string[]],
        )
        .filter(([, ph]) => ph.length > 0),
    );
    const unfilled: string[] = [];
    const seen = new Set<string>();
    for (const f of await sourceFiles("src")) {
      const body = await readFile(f, "utf8");
      for (const [key, expected] of wanted) {
        for (const bag of keySites(body, key)) {
          seen.add(key);
          const absent = expected.filter((p) => !bag?.has(p));
          if (absent.length) unfilled.push(`${f}: ${key} <- ${absent.join()}`);
        }
      }
    }
    expect(unfilled).toEqual([]);
    // A sweep whose subject went missing reports the same empty list as a clean tree.
    expect(seen.size).toBeGreaterThan(10);
  });
});
