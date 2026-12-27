import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { sanitizeErrorMessage } from "@/lib/redact";
import type { TenantContext } from "@/lib/tenancy";
import {
  assertNoSecrets,
  assertNoSecretsInCode,
  buildToolWorkflow,
  SecretLeakError,
} from "@/modules/n8n-export/n8n";
import { exportToolWorkflow } from "@/modules/n8n-export/service";
import { dbProbeFailed } from "@/tests/db-gate";

// Built at run time so the repo holds no literal that reads as a credential.
const FAKE_TOKEN = ["abcd", "EFGH", "1234", "5678"].join("");

describe("assertNoSecrets: a key right after a percent-encoded separator", () => {
  const LEGACY = ["sk-", FAKE_TOKEN, FAKE_TOKEN].join("");
  const PREFIXED = ["sk-proj-", FAKE_TOKEN, "_", FAKE_TOKEN].join("");

  test.each(["%3D", "%3A", "%20", "%22", "%2C"])(
    "is refused after %s",
    (sep) => {
      for (const key of [LEGACY, PREFIXED]) {
        expect(() =>
          assertNoSecrets({ u: `https://x.test/v1?q${sep}${key}` }),
        ).toThrow(SecretLeakError);
      }
    },
  );

  test("prose after an encoded separator is accepted", () => {
    for (const text of [
      "%20risk-admin-dashboard_settings_v2",
      "%2Chelpdesk-ticket-escalation-queue",
      "x%3Dsk-learn-and-numpy-together",
    ]) {
      expect(() => assertNoSecrets({ u: text })).not.toThrow();
    }
  });
});

// The export refuses by the redaction's own shapes, so a key glued to the word before it
// (`textosk-proj-…`), which the logs scrub, cannot leave in an export either.
describe("a key glued to the preceding word", () => {
  const JWT_HEAD = ["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("");
  const KEYS: Array<[string, string]> = [
    ["OpenAI legacy", ["sk-", FAKE_TOKEN, FAKE_TOKEN].join("")],
    ["OpenAI project", ["sk-proj-", FAKE_TOKEN, "_", FAKE_TOKEN].join("")],
    ["Anthropic", ["sk-ant-api03-", FAKE_TOKEN, "-", FAKE_TOKEN].join("")],
    ["OpenRouter", ["sk-or-v1-", "0123456789abcdef".repeat(2)].join("")],
    ["GitHub", ["ghp_", FAKE_TOKEN, FAKE_TOKEN].join("")],
    ["Slack", ["xoxb-", "1234567890-", "0987654321-", FAKE_TOKEN].join("")],
    ["AWS", ["AKIA", "FAKE1234ABCD5678"].join("")],
    [
      "JWT",
      [JWT_HEAD, "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "FAKEsig_1234"].join("."),
    ],
    ["Bearer", ["Bearer ", FAKE_TOKEN].join("")],
  ];

  test.each(KEYS)("a glued %s key is refused", (_label, key) => {
    for (const before of ["texto", "123", "_"]) {
      const text = `${before}${key} fim`;
      expect(() => assertNoSecrets({ note: text })).toThrow(SecretLeakError);
      expect(() =>
        assertNoSecretsInCode(`const t = "${text}";`, "$.code"),
      ).toThrow(SecretLeakError);
    }
  });

  test("the export refuses exactly what the logs scrub", () => {
    const texts = [
      ...KEYS.map(([, key]) => `x${key} fim`),
      "open risk-admin-dashboard_settings_v2 and task-internationalization",
      "read surveyJsonExportSettings.defaultConfig.values twice",
      "%2Chelpdesk-FAKEaaaaBBBBcccc1234",
    ];
    for (const text of texts) {
      const scrubbed = sanitizeErrorMessage(text) !== text;
      let refused = false;
      try {
        assertNoSecrets({ note: text });
      } catch (e) {
        refused = e instanceof SecretLeakError;
      }
      expect({ text, refused }).toEqual({ text, refused: scrubbed });
    }
  });

  test("ordinary words that hold a key prefix are exported", () => {
    for (const text of [
      "open risk-admin-dashboard_settings_v2 and risk-proj-management-overview",
      "the task-internationalization effort and risk-institutionalization review",
      "read surveyJsonExportSettings.defaultConfig.values twice",
      "THE SLOVAKIANPARLIAMENTVOTES",
    ]) {
      expect(() => assertNoSecrets({ note: text })).not.toThrow();
      expect(() => assertNoSecretsInCode(`// ${text}`, "$.code")).not.toThrow();
    }
  });

  // The end of a whole value is not a cut, so a JWT header there is metadata, not a token.
  test("a JWT header at the end of a value is exported", () => {
    expect(() => assertNoSecrets({ note: `config ${JWT_HEAD}` })).not.toThrow();
    expect(() =>
      assertNoSecrets({ note: `config=x${JWT_HEAD}` }),
    ).not.toThrow();
  });
});

describe("assertNoSecrets (value scan)", () => {
  test("passes clean content", () => {
    expect(() =>
      assertNoSecrets({
        name: "Create charge",
        url: "https://api.x.com/v1/pay",
      }),
    ).not.toThrow();
    // The same object with one token in it is refused, so the pass above is the scan's answer.
    expect(() =>
      assertNoSecrets({
        name: "Create charge",
        url: `https://api.x.com/v1/pay?access_token=${FAKE_TOKEN}`,
      }),
    ).toThrow(SecretLeakError);
  });

  test("allows our {{secret}} vault placeholder (a reference, not a secret)", () => {
    expect(() =>
      assertNoSecrets({ headers: { Authorization: "{{secret}}" } }),
    ).not.toThrow();
    expect(() =>
      assertNoSecrets({
        headers: { Authorization: `Bearer ${FAKE_TOKEN}` },
      }),
    ).toThrow(SecretLeakError);
  });

  test("catches a Bearer token anywhere (even under an innocent key)", () => {
    expect(() =>
      assertNoSecrets({ note: "use Bearer sk-abcd1234efgh5678 this" }),
    ).toThrow(SecretLeakError);
  });

  test("catches a secret embedded in a URL", () => {
    expect(() =>
      assertNoSecrets({
        url: `https://api.x.com?access_token=${FAKE_TOKEN}`,
      }),
    ).toThrow(SecretLeakError);
  });

  test("catches an OpenAI-style key and a JWT", () => {
    expect(() => assertNoSecrets("sk-ABCDEFGHIJKLMNOP12345")).toThrow(
      SecretLeakError,
    );
    expect(() =>
      assertNoSecrets(
        "eyJhbGciOiJIUzI1Nied.eyJzdWIiOiIxMjM0NQ.SflKxwRJSMeKKF2QT4",
      ),
    ).toThrow(SecretLeakError);
  });

  test.each([
    "sk-proj-FAKE_aaaa-BBBB_cccc-DDDD_1234",
    "sk-svcacct-FAKE_aaaa-BBBB_cccc-DDDD",
    "sk-admin-FAKE_aaaa-BBBB_cccc-DDDD_1234",
    "sk-ant-api03-FAKE_aaaa-BBBB_cccc-DDDD-AA",
  ])("catches the provider key %s", (key) => {
    expect(() => assertNoSecrets({ note: `key ${key}` })).toThrow(
      SecretLeakError,
    );
  });

  test("scans recursively through arrays and nested objects", () => {
    expect(() =>
      assertNoSecrets({ a: [{ b: { c: "ghp_ABCDEFGHIJKLMNOPQRST" } }] }),
    ).toThrow(SecretLeakError);
  });
});

describe("buildToolWorkflow", () => {
  test("produces a valid Manual Trigger → HTTP Request workflow without auth material", () => {
    const wf = buildToolWorkflow({
      name: "Asaas charge",
      method: "post",
      url: "https://api.asaas.com/v3/payments",
    });
    expect(wf.active).toBe(false);
    expect(wf.nodes).toHaveLength(2);
    const http = wf.nodes.find((n) => n.type === "n8n-nodes-base.httpRequest");
    expect(http?.parameters.method).toBe("POST");
    expect(http?.parameters.authentication).toBe("none");
    expect(wf.connections["When clicked"]).toBeDefined();
  });

  test("refuses to build when the url carries a secret (backstop)", () => {
    expect(() =>
      buildToolWorkflow({
        name: "leaky",
        method: "get",
        url: "https://x.com?api_key=SECRETVALUE123456",
      }),
    ).toThrow(SecretLeakError);
  });
});

// ── DB-gated: tenant-scoped export ──
const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantA = 0n;
let tenantB = 0n;
let toolAId = 0n;
function ctx(t: bigint): TenantContext {
  return { tenantId: t, userId: null, role: "TENANT_ADMIN" };
}

describe.skipIf(!dbUp)("exportToolWorkflow (tenant-scoped)", () => {
  beforeAll(async () => {
    const a = await suDb.tenant.create({
      data: { name: "N8nA", slug: `n8n-a-${process.pid}` },
    });
    tenantA = a.id;
    const b = await suDb.tenant.create({
      data: { name: "N8nB", slug: `n8n-b-${process.pid}` },
    });
    tenantB = b.id;
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId: tenantA,
        name: "Create charge",
        label: "Create charge",
        method: "POST",
        urlTemplate: "https://api.asaas.com/v3/payments",
        allowedHosts: ["api.asaas.com"],
        // A credential placeholder lives in headers — it must NOT appear in the export.
        headers: { Authorization: "{{secret}}" },
        credentialRef: "asaas-token",
      },
    });
    toolAId = tool.id;
  });

  afterAll(async () => {
    for (const tid of [tenantA, tenantB]) {
      if (!tid) continue;
      await suDb.$executeRawUnsafe(
        `DELETE FROM tool_definitions WHERE tenant_id = ${tid}`,
      );
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tid}`);
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("exports the tool as a workflow with no credential material", async () => {
    const { workflow, credentialsNote } = await exportToolWorkflow(
      ctx(tenantA),
      toolAId,
      appDb,
    );
    expect(workflow.name).toBe("Create charge");
    const json = JSON.stringify(workflow);
    expect(json).not.toContain("asaas-token");
    expect(json).not.toContain("{{secret}}");
    expect(credentialsNote).toContain("no credentials");
  });

  test("a tenant cannot export another tenant's tool", async () => {
    await expect(
      exportToolWorkflow(ctx(tenantB), toolAId, appDb),
    ).rejects.toThrow();
  });
});
