import { describe, expect, it, spyOn } from "bun:test";
import logger from "@/api/lib/logger";
import { interpolatePromptVars } from "@/graph/prompt";
import {
  CONDITION_TAGS_MAX,
  type ConditionValues,
  checkConditionalBlocks,
  conditionValuesFor,
  diagnoseConditionalText,
  explainConditionalBlocks,
  findPastDateConditions,
  renderConditionalBlocks,
} from "@/graph/prompt-conditions";
import { installPromptConditionsLog } from "@/graph/prompt-conditions-log";

const values = (over: Partial<ConditionValues> = {}): ConditionValues => ({
  contato: { plataforma: "ios", plano: "pro", idade: 30, vip: true },
  conversa: { origem: "site", tags: ["a", "b"] },
  hoje: "2026-12-13",
  agora: "14:30",
  canal: "WhatsApp",
  dentro_do_horario: true,
  ...over,
});

describe("renderConditionalBlocks", () => {
  it("keeps the branch whose condition holds and drops the others", () => {
    const tpl =
      'A{% if contato.plataforma == "ios" or contato.plataforma == "android" %} APP{% elsif contato.plataforma == "web" %} WEB{% else %} OUTRO{% endif %}.';
    expect(renderConditionalBlocks(tpl, values())).toBe("A APP.");
    expect(
      renderConditionalBlocks(tpl, values({ contato: { plataforma: "web" } })),
    ).toBe("A WEB.");
    expect(renderConditionalBlocks(tpl, values({ contato: {} }))).toBe(
      "A OUTRO.",
    );
  });

  it("an attribute named like a Liquid property reads as missing when unset", () => {
    for (const key of ["size", "first", "last"]) {
      const tpl = `{% if contato.${key} %}SET{% else %}UNSET{% endif %}`;
      expect(renderConditionalBlocks(tpl, values({ contato: {} }))).toBe(
        "UNSET",
      );
      expect(
        renderConditionalBlocks(tpl, values({ contato: { [key]: "x" } })),
      ).toBe("SET");
    }
  });

  it("supports unless, and, contains, nesting and the plain variables", () => {
    const tpl = [
      "{% unless dentro_do_horario %}FECHADO{% endunless %}",
      '{% if conversa.tags contains "b" and canal == "WhatsApp" %}TAG{% endif %}',
      '{% if hoje >= "2026-12-01" %}{% if agora < "18:00" %}DEZ-DIA{% endif %}{% endif %}',
      "{% if contato.idade > 18 and contato.vip %}ADULTO-VIP{% endif %}",
    ].join("|");
    expect(renderConditionalBlocks(tpl, values())).toBe(
      "|TAG|DEZ-DIA|ADULTO-VIP",
    );
    expect(
      renderConditionalBlocks(
        tpl,
        values({ dentro_do_horario: false, agora: "19:00" }),
      ),
    ).toBe("FECHADO|TAG||ADULTO-VIP");
  });

  it("never prints a value and leaves every {{ }} untouched", () => {
    const tpl =
      "{{ contato.plataforma }} {{nome_contato}} {% if contato.vip %}{{hora_atual:HH:mm}}{% endif %}";
    expect(renderConditionalBlocks(tpl, values())).toBe(
      "{{ contato.plataforma }} {{nome_contato}} {{hora_atual:HH:mm}}",
    );
  });

  it("returns a text without blocks as it is", () => {
    const tpl = "Olá {{nome_contato}}, 100% garantido %} fim";
    expect(renderConditionalBlocks(tpl, values())).toBe(tpl);
  });

  // The legacy contract: a text saved before conditions existed, or one written for Chatwoot's
  // own Liquid, renders exactly as it did, instead of losing a block or erroring the turn.
  it("leaves a text the checker refuses exactly as written", () => {
    for (const tpl of [
      "Use {% literal",
      "{% if contact.email %}e-mail{% endif %}",
      "{% assign x = 1 %}x",
      "{% if contato.plano | upcase %}x{% endif %}",
      "{% if contato.plano %}aberto",
    ]) {
      expect(renderConditionalBlocks(tpl, values())).toBe(tpl);
    }
  });

  // Falling back to the literal is silent for the customer, so the operator learns it from the log:
  // one warn per distinct text, naming the problem and the line, never the text.
  it("warns once per text it leaves as written, with the problem and the line", () => {
    installPromptConditionsLog();
    const warn = spyOn(logger, "warn");
    try {
      const tpl = "Linha um\n{% if contact.email %}e-mail{% endif %} #warn-1";
      renderConditionalBlocks(tpl, values());
      renderConditionalBlocks(tpl, values());
      const calls = warn.mock.calls.filter((c) =>
        String(c[1] ?? "").includes("conditional blocks"),
      );
      expect(calls.length).toBe(1);
      const [fields] = calls[0] as [Record<string, unknown>, string];
      expect(fields.issue).toBe("variable");
      expect(fields.line).toBe(2);
      expect(JSON.stringify(fields)).not.toContain("e-mail");
      warn.mockClear();
      renderConditionalBlocks("{% if hoje %}ok{% endif %}", values());
      renderConditionalBlocks("sem bloco nenhum", values());
      expect(
        warn.mock.calls.filter((c) =>
          String(c[1] ?? "").includes("conditional blocks"),
        ).length,
      ).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("reads a blank stored value as empty, which Liquid alone would call true", () => {
    const v = conditionValuesFor({
      now: new Date(),
      attributes: {
        contact: { plataforma: "  ", lista: [] },
        conversation: {},
      },
    });
    expect(
      renderConditionalBlocks(
        "{% if contato.plataforma or contato.lista %}SIM{% else %}NAO{% endif %}",
        v,
      ),
    ).toBe("NAO");
    const long = conditionValuesFor({
      now: new Date(),
      attributes: {
        contact: { plataforma: "x".repeat(5000) },
        conversation: {},
      },
    });
    expect(String(long.contato.plataforma).length).toBe(1000);
    const list = conditionValuesFor({
      now: new Date(),
      attributes: {
        contact: { tags: ["x".repeat(5000), "", 3] },
        conversation: {},
      },
    });
    expect(list.contato.tags).toEqual(["x".repeat(1000), 3]);
  });

  it("treats an attribute with no value, or not selected, as empty", () => {
    const tpl = "{% if contato.nao_selecionado %}SIM{% else %}NAO{% endif %}";
    expect(renderConditionalBlocks(tpl, values())).toBe("NAO");
  });

  it("does not reach object internals through an attribute name", () => {
    const tpl =
      "{% if contato.constructor or contato.__proto__ %}SIM{% else %}NAO{% endif %}";
    expect(renderConditionalBlocks(tpl, values({ contato: {} }))).toBe("NAO");
  });
});

describe("checkConditionalBlocks", () => {
  const scope = {
    attributes: { contact: ["plataforma", "plano"], conversation: ["origem"] },
  };

  it("accepts the allowed vocabulary", () => {
    expect(
      checkConditionalBlocks(
        '{% if contato.plataforma == "ios" and conversa.origem contains "site" %}a{% elsif hoje >= "2026-01-01" or agora < "12:00" %}b{% else %}c{% endif %}{% unless dentro_do_horario or canal == "x" %}d{% else %}e{% endunless %}',
        scope,
      ),
    ).toBeNull();
  });

  it("refuses a condition Liquid would parse but nobody finished writing", () => {
    for (const tpl of [
      "{% if hoje == %}x{% endif %}",
      "{% if contato.plano or %}x{% endif %}",
      '{% if contato.plano == "pro %}x{% endif %}',
      "{% if and contato.plano %}x{% endif %}",
      '{% if contato.plano "pro" %}x{% endif %}',
      '{% if contato.plano == "a" %}x{% elsif == "b" %}y{% endif %}',
      "{% unless contato.plano contains %}x{% endunless %}",
      '{% if canal <> "WhatsApp" %}x{% endif %}',
    ]) {
      expect(checkConditionalBlocks(tpl, scope)).toEqual({
        code: "syntax",
        line: 1,
      });
    }
    expect(
      checkConditionalBlocks(
        "{% if contato.plano == -1.5 or contato.plano != empty and hoje != nil %}x{% endif %}",
        scope,
      ),
    ).toBeNull();
  });

  it("refuses broken syntax and an unclosed block", () => {
    expect(checkConditionalBlocks("{% if contato.plano %}x", scope)?.code).toBe(
      "syntax",
    );
    expect(checkConditionalBlocks("{% if %}x{% endif %}", scope)?.code).toBe(
      "syntax",
    );
    expect(checkConditionalBlocks("texto {% if", scope)?.code).toBe("syntax");
    expect(checkConditionalBlocks("{% endif %}", scope)?.code).toBe("syntax");
  });

  it("refuses every tag that is not a condition", () => {
    for (const tag of [
      "{% assign a = 1 %}",
      "{% include 'x' %}",
      "{% render 'x' %}",
      "{% for a in contato.plano %}{% endfor %}",
      "{% capture a %}x{% endcapture %}",
      "{% raw %}x{% endraw %}",
      "{% comment %}x{% endcomment %}",
      "{% echo contato.plano %}",
      "{% liquid echo 1 %}",
      "{% # nota %}",
      "{% case contato.plano %}{% when 'a' %}x{% endcase %}",
      "{% cycle 'a' %}",
    ]) {
      const issue = checkConditionalBlocks(tag, scope);
      expect(issue?.code, tag).toBe("tag");
    }
  });

  it("refuses filters, ranges and bracket access", () => {
    for (const tpl of [
      "{% if contato.plano | upcase %}x{% endif %}",
      "{% if (1..3) contains 2 %}x{% endif %}",
      "{% if contato['plano'] %}x{% endif %}",
      "{% if contato[canal] %}x{% endif %}",
    ]) {
      expect(checkConditionalBlocks(tpl, scope)?.code, tpl).toBe("expression");
    }
  });

  it("refuses a name outside the vocabulary", () => {
    expect(
      checkConditionalBlocks("{% if contact.email %}x{% endif %}", scope),
    ).toMatchObject({ code: "variable", name: "contact.email" });
    expect(
      checkConditionalBlocks("{% if nome_contato %}x{% endif %}", scope),
    ).toMatchObject({ code: "variable", name: "nome_contato" });
    expect(
      checkConditionalBlocks("{% if contato %}x{% endif %}", scope),
    ).toMatchObject({ code: "variable", name: "contato" });
    expect(
      checkConditionalBlocks("{% if contato.plano.x %}x{% endif %}", scope),
    ).toMatchObject({ code: "variable", name: "contato.plano.x" });
    expect(
      checkConditionalBlocks("{% if hoje.ano %}x{% endif %}", scope),
    ).toMatchObject({ code: "variable", name: "hoje.ano" });
  });

  it("refuses an attribute the agent does not select", () => {
    expect(
      checkConditionalBlocks("{% if contato.idade > 1 %}x{% endif %}", scope),
    ).toMatchObject({ code: "attribute", name: "contato.idade" });
    expect(
      checkConditionalBlocks("{% if conversa.plano %}x{% endif %}", scope),
    ).toMatchObject({ code: "attribute", name: "conversa.plano" });
  });

  it("refuses what the text's surface cannot answer", () => {
    const narrow = { vars: ["hoje", "agora"] as const, attributes: null };
    expect(
      checkConditionalBlocks(
        '{% if hoje > "2026-01-01" %}x{% endif %}',
        narrow,
      ),
    ).toBeNull();
    expect(
      checkConditionalBlocks("{% if dentro_do_horario %}x{% endif %}", narrow),
    ).toMatchObject({ code: "unavailable", name: "dentro_do_horario" });
    expect(
      checkConditionalBlocks("{% if contato.plano %}x{% endif %}", narrow),
    ).toMatchObject({ code: "unavailable", name: "contato.plano" });
  });

  it("reports the line of the problem", () => {
    expect(
      checkConditionalBlocks("a\nb\n{% assign x = 1 %}", scope),
    ).toMatchObject({ code: "tag", line: 3 });
  });

  it("bounds how many tags a text may carry", () => {
    const many = "{% if hoje %}x{% endif %}".repeat(CONDITION_TAGS_MAX);
    expect(checkConditionalBlocks(many, scope)?.code).toBe("limit");
    const fits = "{% if hoje %}x{% endif %}".repeat(CONDITION_TAGS_MAX / 2);
    expect(checkConditionalBlocks(fits, scope)).toBeNull();
  });

  it("accepts a text with no tag at all, whatever it says", () => {
    expect(
      checkConditionalBlocks("100% {{contact.name}} %} {{ x }}", scope),
    ).toBeNull();
  });
});

describe("conditionValuesFor", () => {
  it("reads today and the clock in the given timezone", () => {
    const v = conditionValuesFor({
      now: new Date("2026-12-14T02:30:00Z"),
      timezone: "America/Sao_Paulo",
      canal: "Site",
      attributes: {
        contact: { plataforma: "ios", obj: { a: 1 }, lista: ["x", 2, {}] },
        conversation: {},
      },
    });
    expect(v.hoje).toBe("2026-12-13");
    expect(v.agora).toBe("23:30");
    expect(v.canal).toBe("Site");
    expect(v.dentro_do_horario).toBeUndefined();
    expect(v.contato.plataforma).toBe("ios");
    expect("obj" in v.contato).toBe(false);
    expect(v.contato.lista).toEqual(["x", 2]);
  });
});

describe("interpolatePromptVars with conditional blocks", () => {
  const now = new Date("2026-12-13T17:30:00Z"); // 14:30 in São Paulo

  it("resolves the blocks against the selected attributes before the variables", () => {
    const out = interpolatePromptVars(
      '{% if contato.plataforma == "ios" %}App de {{nome_contato}} às {{hora_atual:HH:mm}}{% else %}Web{% endif %}',
      { nome_contato: "Maria" },
      {
        now,
        timezone: "America/Sao_Paulo",
        attributes: { contact: { plataforma: "ios" }, conversation: {} },
      },
    );
    expect(out).toBe("App de Maria às 14:30");
  });

  it("never runs a value through the conditions", () => {
    const out = interpolatePromptVars(
      "Olá {{nome_contato}}",
      { nome_contato: "{% if hoje %}X{% endif %}" },
      { now },
    );
    expect(out).toBe("Olá {% if hoje %}X{% endif %}");
  });

  it("reads dentro_do_horario from the agent's schedule", () => {
    const tpl = "{% if dentro_do_horario %}ABERTO{% else %}FECHADO{% endif %}";
    expect(
      interpolatePromptVars(tpl, {}, { now, availability: { schedule: null } }),
    ).toBe("ABERTO");
  });

  it("reads canal from the inbox name variable", () => {
    expect(
      interpolatePromptVars(
        '{% if canal == "Site" %}S{% endif %}',
        { canal: "Site" },
        { now },
      ),
    ).toBe("S");
  });
});

describe("explainConditionalBlocks", () => {
  it("says which branch of each block is kept", () => {
    const tpl =
      'linha\n{% if contato.plataforma == "web" %}W{% elsif contato.plataforma == "ios" %}I{% else %}O{% endif %}\n{% unless dentro_do_horario %}F{% endunless %}';
    const out = explainConditionalBlocks(tpl, values());
    expect(out).toEqual([
      {
        line: 2,
        branches: [
          { condition: 'if contato.plataforma == "web"', kept: false },
          { condition: 'elsif contato.plataforma == "ios"', kept: true },
          { condition: "else", kept: false },
        ],
      },
      {
        line: 3,
        branches: [{ condition: "unless dentro_do_horario", kept: false }],
      },
    ]);
  });

  it("returns nothing for a text the checker refuses", () => {
    expect(explainConditionalBlocks("{% assign a = 1 %}", values())).toEqual(
      [],
    );
  });
});

describe("findPastDateConditions", () => {
  it("flags a block that can only hold on a date already gone", () => {
    const tpl = [
      '{% if hoje == "2026-12-01" %}a{% endif %}',
      '{% if hoje <= "2026-12-12" %}b{% endif %}',
      '{% if hoje < "2026-12-13" %}c{% endif %}',
      '{% if hoje >= "2026-12-01" %}d{% endif %}',
      '{% if hoje == "2026-12-13" %}e{% endif %}',
      '{% if "2026-11-30" >= hoje %}f{% endif %}',
    ].join("\n");
    expect(findPastDateConditions(tpl, "2026-12-13")).toEqual([
      { line: 1, date: "2026-12-01" },
      { line: 2, date: "2026-12-12" },
      { line: 3, date: "2026-12-13" },
      { line: 6, date: "2026-11-30" },
    ]);
  });
});

describe("diagnoseConditionalText", () => {
  // What the editor paints: every tag's place in the text, and the one the checker's issue is about.
  const tags = (text: string, scope = {}, perLine = false) => {
    const d = diagnoseConditionalText(text, scope, { perLine });
    return {
      issue: d.issue?.code ?? null,
      all: d.tags.map((t) => text.slice(t.start, t.end)),
      faulty: d.tags
        .filter((t) => t.faulty)
        .map((t) => text.slice(t.start, t.end)),
    };
  };

  it("finds every tag, none faulty, in a valid text", () => {
    const r = tags('A{% if contato.plano == "pro" %}B{% else %}C{% endif %}');
    expect(r).toEqual({
      issue: null,
      all: ['{% if contato.plano == "pro" %}', "{% else %}", "{% endif %}"],
      faulty: [],
    });
  });

  it("returns nothing for a text without tags", () => {
    expect(tags("Olá {{nome}}")).toEqual({ issue: null, all: [], faulty: [] });
  });

  it("marks the opener a block never closes", () => {
    expect(tags("{% if hoje %}x{% endif %}\n{% if agora %}y").faulty).toEqual([
      "{% if agora %}",
    ]);
  });

  it("marks a closer without an opener", () => {
    expect(tags("x\ny {% endif %}").faulty).toEqual(["{% endif %}"]);
  });

  it("marks the closer that does not match, not the opener on the same line", () => {
    const r = tags("{% if hoje %}\n{% unless agora %}x{% endif %}");
    expect(r.issue).toBe("syntax");
    expect(r.faulty).toEqual(["{% endif %}"]);
  });

  it("marks an else outside any block", () => {
    expect(tags("{% if hoje %}x{% endif %} {% else %}").faulty).toEqual([
      "{% else %}",
    ]);
  });

  it("marks an elsif outside any block, not the block before it", () => {
    expect(tags("{% if hoje %}x{% endif %}{% elsif agora %}").faulty).toEqual([
      "{% elsif agora %}",
    ]);
  });

  it("marks the tag that reads an unknown name, not its neighbor on the line", () => {
    const r = tags("{% if hoje %}a{% elsif plataforma %}b{% endif %}");
    expect(r.issue).toBe("variable");
    expect(r.faulty).toEqual(["{% elsif plataforma %}"]);
  });

  it("marks an attribute the agent does not select", () => {
    const r = tags(
      '{% if contato.plano %}a{% endif %}{% if contato.plataforma == "ios" %}b{% endif %}',
      { attributes: { contact: ["plano"], conversation: [] } },
    );
    expect(r.issue).toBe("attribute");
    expect(r.faulty).toEqual(['{% if contato.plataforma == "ios" %}']);
  });

  it("marks a name the surface cannot answer", () => {
    const r = tags("{% if hoje %}a{% endif %}{% if canal %}b{% endif %}", {
      vars: ["hoje", "agora"],
      attributes: null,
    });
    expect(r.issue).toBe("unavailable");
    expect(r.faulty).toEqual(["{% if canal %}"]);
  });

  it("marks a tag that is not allowed and a condition with a filter", () => {
    expect(
      tags("{% if hoje %}a{% endif %}{% for x in y %}{% endfor %}").faulty,
    ).toEqual(["{% for x in y %}"]);
    expect(
      tags("{% if hoje %}a{% endif %}{% if contato.x | upcase %}b{% endif %}")
        .faulty,
    ).toEqual(["{% if contato.x | upcase %}"]);
  });

  it("marks an incomplete condition", () => {
    expect(
      tags("{% if hoje %}a{% endif %}{% if agora == %}b{% endif %}").faulty,
    ).toEqual(["{% if agora == %}"]);
  });

  it("marks a tag left open up to the end of its line", () => {
    const r = tags("{% if hoje %}a{% endif %} {% if agora\nfim");
    expect(r.issue).toBe("syntax");
    expect(r.faulty).toEqual(["{% if agora"]);
  });

  it("judges each line on its own when every line is its own text", () => {
    // A template's params are one per line and each is checked alone, so a block split across two
    // lines is two broken params, not one valid block.
    const text = "{% if hoje %}a\nb{% endif %}\n{% if canal %}c{% endif %}";
    const r = diagnoseConditionalText(
      text,
      { vars: ["hoje", "agora"], attributes: null },
      { perLine: true },
    );
    expect(r.issue).toEqual({ code: "syntax", line: 1 });
    expect(
      r.tags.filter((t) => t.faulty).map((t) => text.slice(t.start, t.end)),
    ).toEqual(["{% if hoje %}", "{% endif %}", "{% if canal %}"]);
    expect(tags("{% if hoje %}a\nb{% endif %}", {}, false).issue).toBe(null);
  });
});
