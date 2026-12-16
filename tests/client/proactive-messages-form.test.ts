import { describe, expect, test } from "bun:test";
import {
  emptyProactiveForm,
  examplePayload,
  formFromTemplate,
  type ProactiveTemplateDef,
  proactiveFormBody,
  proactiveFormReady,
  receptorUrlFor,
  templateVariables,
  withoutTemplate,
} from "@/client/pages/agents/proactiveMessagesForm";

const named: ProactiveTemplateDef = {
  name: "lembrete",
  language: "pt_BR",
  category: "UTILITY",
  parameterFormat: "NAMED",
  header: { format: "TEXT", text: "Olá {{nome}}" },
  body: "Sua consulta é em {{data}} às {{hora}}, {{nome}}.",
  buttons: [
    { type: "QUICK_REPLY", text: "Confirmar", url: null },
    { type: "URL", text: "Ver", url: "https://x.test/{{1}}" },
    { type: "QUICK_REPLY", text: "Remarcar", url: null },
  ],
  examples: { header: [], body: [], buttons: [] },
};

describe("the proactive message form", () => {
  test("a named template maps each variable once, in reading order, to a field of its own name", () => {
    expect(templateVariables(named)).toEqual({
      header: ["nome"],
      body: ["data", "hora", "nome"],
    });
    const f = formFromTemplate(emptyProactiveForm([]), named);
    expect(f.bodyFields).toEqual(["data", "hora", "nome"]);
    expect(f.headerFields).toEqual(["nome"]);
    expect(f.buttonFields).toEqual(["", "link_2", ""]);
  });

  test("a positional template starts its fields as field_N", () => {
    const f = formFromTemplate(emptyProactiveForm([]), {
      ...named,
      parameterFormat: "POSITIONAL",
      header: null,
      body: "Consulta em {{1}} às {{2}}.",
      buttons: [],
    });
    expect(f.bodyFields).toEqual(["field_1", "field_2"]);
  });

  test("only quick-reply buttons become options, keeping the button's own index", () => {
    const f = formFromTemplate(emptyProactiveForm([]), named);
    expect(f.options.map((o) => [o.index, o.text])).toEqual([
      [0, "Confirmar"],
      [2, "Remarcar"],
    ]);
  });

  test("the body sent carries the template and an answer window read from the typed value", () => {
    const f = {
      ...formFromTemplate(emptyProactiveForm([]), named),
      key: " lembrete ",
      name: "Lembrete",
      inboxId: "7",
      answerWindowHours: "48",
    };
    const body = proactiveFormBody(f);
    expect(body.key).toBe("lembrete");
    expect(body.template.name).toBe("lembrete");
    expect(body.answerWindowHours).toBe(48);
    expect(
      proactiveFormBody({ ...f, answerWindowHours: "" }).answerWindowHours,
    ).toBe(168);
  });

  test("the example payload names every field the template needs, once", () => {
    const p = examplePayload("lembrete", {
      bodyFields: ["data", "nome"],
      headerFields: ["nome"],
      buttonFields: ["", "link_2"],
    });
    expect(p.kind).toBe("proactive_message");
    expect(p.message).toBe("lembrete");
    expect(Object.keys(p.data as object).sort()).toEqual([
      "data",
      "link_2",
      "nome",
    ]);
  });
});

describe("the picker never saves what it no longer shows", () => {
  const picked = {
    ...formFromTemplate(emptyProactiveForm([]), named),
    key: "lembrete",
    name: "Lembrete",
    inboxId: "5",
  };
  const sends = { supportsTemplates: true };

  test("clearing the template clears everything it brought, and the form cannot be saved", () => {
    const cleared = withoutTemplate(picked);
    expect(cleared).toMatchObject({
      templateKey: "",
      templateName: "",
      templateLanguage: "",
      templateCategory: "",
      bodyFields: [],
      options: [],
    });
    expect(proactiveFormBody(cleared).template.name).toBe("");
    expect(proactiveFormReady(cleared, sends)).toBe(false);
    expect(proactiveFormReady(picked, sends)).toBe(true);
  });

  test("an inbox that cannot send templates does not save", () => {
    expect(
      proactiveFormReady(
        { ...withoutTemplate(picked), inboxId: "6" },
        { supportsTemplates: false },
      ),
    ).toBe(false);
  });
});

describe("the receptor address follows the integration picked", () => {
  test("the previous integration's address is not shown while the new one loads", () => {
    const fetched = { integrationId: "1", url: "https://a.test/in/1" };
    expect(receptorUrlFor(fetched, "1")).toBe("https://a.test/in/1");
    expect(receptorUrlFor(fetched, "2")).toBeNull();
    expect(receptorUrlFor(null, "2")).toBeNull();
  });
});
