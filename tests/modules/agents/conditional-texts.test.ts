import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import {
  assertConditionalTexts,
  conditionalTextFields,
} from "@/modules/agents/conditional-texts";
import { createAgent, getAgent, updateAgent } from "@/modules/agents/service";
import {
  AGENT_EXPORT_KIND,
  AGENT_EXPORT_VERSION,
  importAgent,
} from "@/modules/agents/transfer";
import {
  createExperiment,
  updateExperiment,
} from "@/modules/experiments/service";
import { promptSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

const keyOf = (fn: () => void): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as AppError).translationKey ?? "thrown";
  }
};

const selecting = {
  attributeContext: { contact: ["plataforma"], conversation: ["origem"] },
};

describe("assertConditionalTexts", () => {
  test("accepts a prompt that reads only selected attributes", () => {
    expect(
      keyOf(() =>
        assertConditionalTexts(
          {
            systemPrompt:
              '{% if contato.plataforma == "ios" and conversa.origem %}x{% endif %}',
          },
          { settings: selecting },
        ),
      ),
    ).toBeNull();
  });

  test("refuses each kind of problem with its own key", () => {
    const cases: Array<[string, string]> = [
      ["{% if contato.plataforma %}x", "errors.promptConditionSyntax"],
      ["{% assign a = 1 %}", "errors.promptConditionTag"],
      [
        "{% if contato.plataforma | upcase %}x{% endif %}",
        "errors.promptConditionExpression",
      ],
      ["{% if contact.email %}x{% endif %}", "errors.promptConditionVariable"],
      ["{% if contato.plano %}x{% endif %}", "errors.promptConditionAttribute"],
    ];
    for (const [systemPrompt, key] of cases) {
      expect(
        keyOf(() =>
          assertConditionalTexts({ systemPrompt }, { settings: selecting }),
        ),
      ).toBe(key);
    }
  });

  // A text that already held `{%` for another reason (a Chatwoot tag, a percent after a brace) is
  // refused on its first edit, so every refusal it can hit says how to keep `{%` as text.
  test("a refusal a literal {% can hit says how to write it as text", async () => {
    const en = (await import("@/api/locales/en.json")).default.errors;
    const pt = (await import("@/api/locales/pt-BR.json")).default.errors;
    const cases: Array<[string, keyof typeof en]> = [
      ["50{% de desconto", "promptConditionSyntax"],
      ["{% raw %}x{% endraw %}", "promptConditionTag"],
      ["{% if contact.email %}x{% endif %}", "promptConditionVariable"],
      [
        "{% if contact.email | upcase %}x{% endif %}",
        "promptConditionExpression",
      ],
    ];
    for (const [systemPrompt, key] of cases) {
      let message = "";
      try {
        assertConditionalTexts({ systemPrompt }, { settings: selecting });
      } catch (e) {
        message = (e as AppError).message;
      }
      expect(`${key}: ${message}`).toContain("put a space between");
      expect(`${key}: ${en[key]}`).toContain("put a space between");
      expect(`${key}: ${pt[key]}`).toContain("ponha um espaço entre");
    }
  });

  test("a prompt saved before, re-sent untouched, is not judged", () => {
    const legacy = "Use {% como no exemplo";
    expect(
      keyOf(() =>
        assertConditionalTexts(
          { systemPrompt: legacy },
          { systemPrompt: legacy, settings: selecting },
        ),
      ),
    ).toBeNull();
    expect(
      keyOf(() =>
        assertConditionalTexts(
          { systemPrompt: `${legacy}.` },
          { systemPrompt: legacy, settings: selecting },
        ),
      ),
    ).toBe("errors.promptConditionSyntax");
  });

  test("judges against the selection the write leaves", () => {
    expect(
      keyOf(() =>
        assertConditionalTexts(
          {
            systemPrompt: "{% if contato.plano %}x{% endif %}",
            settings: { attributeContext: { contact: ["plano"] } },
          },
          { settings: selecting },
        ),
      ),
    ).toBeNull();
  });

  test("covers the signature and the cross-inbox case texts", () => {
    for (const settings of [
      { signature: { text: "{% if hoje %}x" } },
      { crossInboxCase: { subjectTemplate: "{% if hoje %}x" } },
      { crossInboxCase: { openingTemplate: "{% if hoje %}x" } },
      { crossInboxCase: { noteTemplate: "{% if hoje %}x" } },
    ]) {
      expect(keyOf(() => assertConditionalTexts({ settings }))).toBe(
        "errors.promptConditionSyntax",
      );
    }
  });

  // The runtime reads these texts through readers that cut them at a cap. A block that closes past
  // the cut is a block the runtime refuses, and the literal fallback would hand its tags and both
  // branches to the other inbox, so the save judges the text the reader returns.
  test("judges a cross-inbox or signature text as the reader cuts it", () => {
    const block = "{% if hoje %}sim{% else %}nao{% endif %}";
    const cases: Array<[string, number, (t: string) => unknown]> = [
      [
        "crossInboxCase.subjectTemplate",
        500,
        (t) => ({ crossInboxCase: { subjectTemplate: t } }),
      ],
      [
        "crossInboxCase.openingTemplate",
        4000,
        (t) => ({ crossInboxCase: { openingTemplate: t } }),
      ],
      [
        "crossInboxCase.noteTemplate",
        2000,
        (t) => ({ crossInboxCase: { noteTemplate: t } }),
      ],
      ["signature.text", 500, (t) => ({ signature: { text: t } })],
    ];
    for (const [path, max, settingsOf] of cases) {
      const straddles = `${"a".repeat(max - 20)}${block}`;
      const fits = `${"a".repeat(max - block.length - 5)}${block}`;
      const fieldOf = (text: string) => {
        try {
          assertConditionalTexts({ settings: settingsOf(text) });
          return null;
        } catch (e) {
          return `${(e as AppError).translationKey} ${(e as { field?: string }).field ?? ""}`;
        }
      };
      expect(`${path}: ${fieldOf(straddles)}`).toBe(
        `${path}: errors.promptConditionSyntax ${path}`,
      );
      expect(`${path}: ${fieldOf(fits)}`).toBe(`${path}: null`);
    }
  });

  // Leading blank lines are trimmed by the reader, and the line the error names is still the line
  // the operator sees in the field.
  test("names the line of the field, not of the trimmed text", () => {
    let line: unknown = null;
    try {
      assertConditionalTexts({
        settings: { crossInboxCase: { noteTemplate: "\n\n{% if hoje %}x" } },
      });
    } catch (e) {
      line = (e as { line?: number }).line;
    }
    expect(line).toBe(3);
  });

  test("a WhatsApp template answers only the clock", () => {
    const choice = (params: string[]) => ({
      serviceWindow: {
        templates: { followup: { name: "t", language: "pt_BR", params } },
      },
    });
    expect(
      keyOf(() =>
        assertConditionalTexts({
          settings: choice(['{% if agora < "12:00" %}bom dia{% endif %}']),
        }),
      ),
    ).toBeNull();
    for (const p of [
      "{% if canal %}x{% endif %}",
      "{% if dentro_do_horario %}x{% endif %}",
      "{% if contato.plataforma %}x{% endif %}",
    ]) {
      expect(
        keyOf(() =>
          assertConditionalTexts({
            settings: { ...selecting, ...choice([p]) },
          }),
        ),
      ).toBe("errors.promptConditionUnavailable");
    }
  });

  test("the default template names its fields as the settings do", () => {
    const fieldOf = (sw: Record<string, unknown>) => {
      try {
        assertConditionalTexts({
          settings: { serviceWindow: { templateName: "t", ...sw } },
        });
        return null;
      } catch (e) {
        return (e as AppError).field;
      }
    };
    const bad = "{% if canal %}x{% endif %}";
    expect(fieldOf({ templateParams: ["ok", bad] })).toBe(
      "serviceWindow.templateParams.1",
    );
    expect(fieldOf({ templateHeaderParams: [bad] })).toBe(
      "serviceWindow.templateHeaderParams.0",
    );
    expect(fieldOf({ templateButtonParams: [bad] })).toBe(
      "serviceWindow.templateButtonParams.0",
    );
    expect(fieldOf({ templateContent: bad })).toBe(
      "serviceWindow.templateContent",
    );
  });

  test("a stored settings text re-sent untouched is not judged", () => {
    const stored = {
      signature: { text: "{% if contact.email %}x{% endif %}" },
    };
    expect(
      keyOf(() =>
        assertConditionalTexts(
          { settings: structuredClone(stored) },
          { settings: stored },
        ),
      ),
    ).toBeNull();
  });

  test("walks the follow-up step templates", () => {
    const fields = conditionalTextFields({
      followUp: {
        steps: [{ template: { name: "t", params: ["{% if hoje %}"] } }],
      },
    });
    expect(fields.map((f) => f.path)).toEqual([
      "followUp.steps.0.template.params.0",
    ]);
  });
});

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
let tenant = 0n;
let legacyId = 0n;
const ctx = (): TenantContext => ({
  tenantId: tenant,
  userId: null,
  role: "TENANT_ADMIN",
});
const rejection = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: AppError) => e.translationKey,
  );

describe.skipIf(!dbUp)("conditional texts on every write door", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "Cond", slug: `cond-${process.pid}` },
    });
    tenant = t.id;
    const legacy = await suDb.agent.create({
      data: {
        tenantId: tenant,
        name: "Legacy",
        systemPrompt: "Escreva {% exatamente assim",
        settings: selecting,
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
      },
    });
    legacyId = legacy.id;
  });

  afterAll(async () => {
    if (tenant) {
      await suDb.$executeRawUnsafe(
        `DELETE FROM experiments WHERE tenant_id = ${tenant}`,
      );
      await suDb.$executeRawUnsafe(
        `DELETE FROM agents WHERE tenant_id = ${tenant}`,
      );
      await suDb.$executeRawUnsafe(`DELETE FROM tenants WHERE id = ${tenant}`);
    }
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  test("create refuses an attribute the new agent does not select", async () => {
    expect(
      await rejection(
        createAgent(
          ctx(),
          {
            name: "C1",
            systemPrompt: "{% if contato.plano %}x{% endif %}",
            settings: selecting,
          },
          appDb,
        ),
      ),
    ).toBe("errors.promptConditionAttribute");
  });

  test("update refuses a broken prompt and a broken signature", async () => {
    expect(
      await rejection(
        updateAgent(ctx(), legacyId, { systemPrompt: "{% if hoje %}x" }, appDb),
      ),
    ).toBe("errors.promptConditionSyntax");
    expect(
      await rejection(
        updateAgent(
          ctx(),
          legacyId,
          {
            settings: {
              ...selecting,
              signature: {
                enabled: true,
                text: "{% for x in y %}{% endfor %}",
              },
            },
          },
          appDb,
        ),
      ),
    ).toBe("errors.promptConditionTag");
  });

  test("a legacy prompt survives a save of something else", async () => {
    const a = await updateAgent(ctx(), legacyId, { name: "Legacy 2" }, appDb);
    expect(a.systemPrompt).toBe("Escreva {% exatamente assim");
    const b = await updateAgent(
      ctx(),
      legacyId,
      { systemPrompt: "Escreva {% exatamente assim", settings: selecting },
      appDb,
    );
    expect(b.systemPrompt).toBe("Escreva {% exatamente assim");
  });

  test("a valid prompt saves", async () => {
    await updateAgent(
      ctx(),
      legacyId,
      {
        systemPrompt:
          '{% if contato.plataforma == "ios" %}App{% else %}Web{% endif %}',
      },
      appDb,
    );
    const a = await getAgent(ctx(), legacyId, appDb);
    expect(a.systemPrompt).toContain("{% if contato.plataforma");
  });

  test("the MCP dry run refuses what the apply refuses", async () => {
    const r = await promptSet(
      {
        userId: 1n,
        tenantId: tenant,
        role: "TENANT_ADMIN",
        scopes: ["mcp:read", "mcp:write"],
        clientId: "c",
        jti: "j",
      },
      {
        agent_id: String(legacyId),
        system_prompt: "{% if contato.cpf %}x{% endif %}",
      },
      { base: appDb },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("contato.cpf");
  });

  test("import refuses what a save refuses", async () => {
    const exported = {
      version: AGENT_EXPORT_VERSION,
      kind: AGENT_EXPORT_KIND,
      agent: {
        name: "Imp",
        systemPrompt: "{% capture x %}y{% endcapture %}",
        modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        settings: {},
        transferWithSummary: false,
        businessHours: null,
        followUpHours: null,
        tools: [],
        credentials: [],
      },
    };
    expect(await rejection(importAgent(ctx(), exported, appDb))).toBe(
      "errors.promptConditionTag",
    );
  });

  test("an experiment variant is judged against its agent's selection", async () => {
    expect(
      await rejection(
        createExperiment({
          ctx: ctx(),
          name: "exp-bad",
          agentId: legacyId,
          variants: [
            { key: "a", systemPrompt: "{% if conversa.plano %}x{% endif %}" },
          ],
          base: appDb,
        }),
      ),
    ).toBe("errors.promptConditionAttribute");
    const { id } = await createExperiment({
      ctx: ctx(),
      name: "exp-ok",
      agentId: legacyId,
      variants: [
        { key: "a", systemPrompt: "{% if conversa.origem %}x{% endif %}" },
      ],
      base: appDb,
    });
    expect(
      await rejection(
        updateExperiment({
          ctx: ctx(),
          id,
          variants: [{ key: "a", systemPrompt: "{% raw %}x{% endraw %}" }],
          base: appDb,
        }),
      ),
    ).toBe("errors.promptConditionTag");
  });
});
