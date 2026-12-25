import { describe, expect, test } from "bun:test";
import {
  emptyProactiveForm,
  examplePayload,
  formFromDefinition,
  formFromTemplate,
  optionProblem,
  type ProactiveTemplateDef,
  proactiveFormBody,
  proactiveFormReady,
  receptorUrlFor,
  templateVariables,
  toolArgNames,
  withActionTool,
  withBehaviorType,
  withoutTemplate,
} from "@/client/pages/agents/proactiveMessagesForm";
import type { ProactiveActionBehavior } from "@/modules/proactive-messages/definition";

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
    expect(body.template?.name).toBe("lembrete");
    expect(body.answerWindowHours).toBe(48);
    expect(
      proactiveFormBody({ ...f, answerWindowHours: "" }).answerWindowHours,
    ).toBe(168);
  });

  test("the example payload names every field the template needs, once", () => {
    const p = examplePayload("lembrete", {
      kind: "template",
      template: {
        name: "lembrete",
        language: "pt_BR",
        category: "UTILITY",
        bodyFields: ["data", "nome"],
        headerFields: ["nome"],
        buttonFields: ["", "link_2"],
      },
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
  const sends = { content: "template" as const };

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
    expect(proactiveFormBody(cleared).template?.name).toBe("");
    expect(proactiveFormReady(cleared, sends)).toBe(false);
    expect(proactiveFormReady(picked, sends)).toBe(true);
  });

  test("an inbox that sends texts saves the text and nothing of the template picked before", () => {
    const text = { content: "text" as const };
    expect(proactiveFormReady({ ...picked, text: " " }, text)).toBe(false);
    expect(proactiveFormReady({ ...picked, text: "Oi {{nome}}" }, text)).toBe(
      false,
    );
    const form = { ...picked, text: " Oi {{data.nome}} " };
    expect(proactiveFormReady(form, text)).toBe(true);
    expect(proactiveFormBody(form, "text")).toMatchObject({
      text: "Oi {{data.nome}}",
      template: null,
      options: [],
    });
    expect(proactiveFormBody(form, "template")).toMatchObject({
      text: null,
      template: { name: "lembrete" },
    });
  });

  test("an inbox that sends nothing does not save", () => {
    expect(
      proactiveFormReady(
        { ...withoutTemplate(picked), inboxId: "6" },
        { content: null },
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

describe("what a tap on an option does, in the form", () => {
  const confirm = {
    index: 0,
    text: "Confirmar",
    behavior: { type: "agent" as const },
  };

  test("a fixed action starts with no tool, and the form waits for a tool and both texts", () => {
    const inbox = { content: "template" as const };
    const base = {
      ...formFromTemplate(emptyProactiveForm([]), named),
      key: "lembrete",
      name: "Lembrete",
      inboxId: "1",
    };
    const action = withBehaviorType(confirm, "action");
    expect(optionProblem(action)).toBe("tool");
    const withTool = {
      ...action,
      behavior: withActionTool(action.behavior as ProactiveActionBehavior, {
        kind: "code",
        id: "9",
        argNames: ["appointment_id", "note"],
      }),
    };
    expect(optionProblem(withTool)).toBe("success");
    expect(proactiveFormReady({ ...base, options: [withTool] }, inbox)).toBe(
      false,
    );
    const done = {
      ...withTool,
      behavior: {
        ...(withTool.behavior as ProactiveActionBehavior),
        reply: { success: "Confirmada!", failure: "Não deu.", field: null },
      },
    };
    expect(optionProblem(done)).toBeNull();
    expect(proactiveFormReady({ ...base, options: [done] }, inbox)).toBe(true);
  });

  test("a fixed action shows the retry's defaults, holds an out-of-range one only while it is on, and sends the failure's steps", () => {
    const action = withBehaviorType(confirm, "action");
    const b = action.behavior as ProactiveActionBehavior;
    expect(b.retry).toEqual({ enabled: true, attempts: 3, windowSeconds: 60 });
    expect(b.onFailure).toEqual({ labels: [], handoffTeamId: null });
    const ready = {
      ...action,
      behavior: {
        ...b,
        tool: { kind: "http" as const, id: "5" },
        reply: { success: "Ok", failure: "Não", field: null },
      },
    };
    const bad = {
      ...ready,
      behavior: {
        ...ready.behavior,
        retry: { enabled: true, attempts: 9, windowSeconds: 60 },
        onFailure: { labels: [" pendente ", " "], handoffTeamId: 22 },
      },
    };
    expect(optionProblem(bad)).toBe("attempts");
    const off = {
      ...bad,
      behavior: {
        ...bad.behavior,
        retry: { ...bad.behavior.retry, enabled: false },
      },
    };
    expect(optionProblem(off)).toBeNull();
    const body = proactiveFormBody({
      ...emptyProactiveForm([]),
      options: [off],
    });
    expect(body.options[0]?.behavior).toMatchObject({
      retry: { enabled: false, attempts: 3, windowSeconds: 60 },
      onFailure: { labels: ["pendente"], handoffTeamId: 22 },
    });
  });

  test("a picked tool maps each of its arguments to the data field of the same name, keeping what was typed", () => {
    const b = withActionTool(
      {
        ...(withBehaviorType(confirm, "action")
          .behavior as ProactiveActionBehavior),
        args: { note: "fixo" },
      },
      { kind: "http", id: "3", argNames: ["appointment_id", "note"] },
    );
    expect(b.tool).toEqual({ kind: "http", id: "3" });
    expect(b.args).toEqual({
      appointment_id: "{{data.appointment_id}}",
      note: "fixo",
    });
  });

  test("an HTTP tool's fixed fields are not arguments to map", () => {
    expect(
      toolArgNames({
        appointment_id: { type: "number", source: "ai" },
        token: { type: "string", source: "fixed", value: "{{secret}}" },
        note: { type: "string" },
      }),
    ).toEqual(["appointment_id", "note"]);
  });

  test("switching back to the agent drops the action, and the body sends trimmed settings", () => {
    const action = {
      ...confirm,
      behavior: {
        ...(withBehaviorType(confirm, "action")
          .behavior as ProactiveActionBehavior),
        tool: { kind: "http" as const, id: "3" },
        args: { appointment_id: " {{data.appointment_id}} ", note: "  " },
        labels: [" confirmado ", ""],
        reply: { success: " Ok! ", failure: " Não. ", field: "  " },
      },
    };
    expect(withBehaviorType(action, "agent").behavior).toEqual({
      type: "agent",
    });
    const body = proactiveFormBody({
      ...emptyProactiveForm([]),
      options: [action],
    });
    expect(body.options[0]?.behavior).toMatchObject({
      args: { appointment_id: "{{data.appointment_id}}" },
      labels: ["confirmado"],
      reply: { success: "Ok!", failure: "Não.", field: null },
    });
  });

  test("a saved fixed action comes back into the form as it was", () => {
    const behavior: ProactiveActionBehavior = {
      type: "action",
      tool: { kind: "code", id: "9" },
      args: { id: "{{data.id}}" },
      handoffTeamId: 4,
      labels: ["confirmado"],
      resolve: true,
      retry: { enabled: false, attempts: 4, windowSeconds: 90 },
      onFailure: { labels: ["pendente"], handoffTeamId: 7 },
      reply: { success: "Ok", failure: "Não", field: "msg" },
    };
    const f = formFromDefinition({
      key: "k",
      name: "n",
      inboxId: "1",
      description: "",
      template: null,
      text: null,
      options: [{ index: 0, text: "Confirmar", behavior }],
      answerWindowHours: 24,
    });
    expect(f.options[0]?.behavior).toEqual(behavior);
  });

  // An API of the earlier release (rolling deploy, rollback) omits the new fields: the editor opens.
  test("a fixed action without retry and onFailure opens with their defaults", () => {
    const {
      retry: _r,
      onFailure: _o,
      ...legacy
    } = {
      type: "action" as const,
      tool: { kind: "http" as const, id: "3" },
      args: {},
      handoffTeamId: null,
      labels: [],
      resolve: false,
      retry: { enabled: false, attempts: 2, windowSeconds: 10 },
      onFailure: { labels: ["x"], handoffTeamId: 1 },
      reply: { success: "Ok", failure: "Não", field: null },
    };
    const f = formFromDefinition({
      key: "k",
      name: "n",
      inboxId: "1",
      description: "",
      template: null,
      text: null,
      options: [
        {
          index: 0,
          text: "Confirmar",
          behavior: legacy as unknown as ProactiveActionBehavior,
        },
      ],
      answerWindowHours: 24,
    });
    const b = f.options[0]?.behavior as ProactiveActionBehavior;
    expect(b.retry).toEqual({ enabled: true, attempts: 3, windowSeconds: 60 });
    expect(b.onFailure).toEqual({ labels: [], handoffTeamId: null });
  });
});
