import { describe, expect, test } from "bun:test";
import {
  laterStepCanStillSend,
  readFollowUpConfig,
} from "@/modules/followups/settings";
import { readSnoozedFollowUpConfig } from "@/modules/followups/snoozed-settings";
import { assertSettingsStepTemplates } from "@/modules/service-window/save";
import {
  appointmentVars,
  buildTemplatePayload,
  isWithinServiceWindow,
  misplacedAppointmentVar,
  parseTemplateDefinition,
  proactiveSendMode,
  readServiceWindowConfig,
  readTemplateChoice,
  resolveTemplateChoice,
  SERVICE_WINDOW_DEFAULTS,
  type TemplateChoice,
  type TemplateDefinition,
  templateChoiceProblem,
  withFallbacks,
} from "@/modules/service-window/service";

const NOW = new Date("2026-06-06T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe("readServiceWindowConfig", () => {
  test("defaults: enabled, 24h, no template", () => {
    expect(readServiceWindowConfig(undefined)).toEqual(SERVICE_WINDOW_DEFAULTS);
    expect(readServiceWindowConfig({ serviceWindow: {} }).windowHours).toBe(24);
  });
  test("clamps windowHours and reads template fields", () => {
    const c = readServiceWindowConfig({
      serviceWindow: {
        windowHours: 9999,
        templateName: "reengajamento",
        templateParams: ["{primeiro_nome}", 5, "fixo"],
      },
    });
    expect(c.windowHours).toBe(168);
    expect(c.templateName).toBe("reengajamento");
    expect(c.templateParams).toEqual(["{primeiro_nome}", "fixo"]);
  });
});

describe("isWithinServiceWindow", () => {
  test("null inbound → outside (business-initiated)", () => {
    expect(isWithinServiceWindow(null, NOW, 24)).toBe(false);
  });
  test("recent inbound → inside; old → outside", () => {
    expect(isWithinServiceWindow(hoursAgo(2), NOW, 24)).toBe(true);
    expect(isWithinServiceWindow(hoursAgo(25), NOW, 24)).toBe(false);
  });
});

describe("proactiveSendMode", () => {
  const base = { ...SERVICE_WINDOW_DEFAULTS };
  // Official WhatsApp providers (have a 24h window): Cloud API + 360dialog (provider "default").
  const cloud = {
    channelType: "Channel::Whatsapp",
    provider: "whatsapp_cloud",
  };
  const dialog360 = { channelType: "Channel::Whatsapp", provider: "default" };
  test("gate disabled → freeform regardless", () => {
    expect(
      proactiveSendMode({ ...base, enabled: false }, hoursAgo(100), NOW, cloud),
    ).toBe("freeform");
  });
  test("inside window → freeform", () => {
    expect(proactiveSendMode(base, hoursAgo(2), NOW, cloud)).toBe("freeform");
  });
  test("outside window + template → template (Cloud + 360dialog)", () => {
    const withTpl = { ...base, templateName: "reengajamento" };
    expect(proactiveSendMode(withTpl, hoursAgo(48), NOW, cloud)).toBe(
      "template",
    );
    expect(proactiveSendMode(withTpl, hoursAgo(48), NOW, dialog360)).toBe(
      "template",
    );
  });
  test("outside window + no template → note", () => {
    expect(proactiveSendMode(base, hoursAgo(48), NOW, cloud)).toBe("note");
  });
  test("unofficial WhatsApp providers (baileys/zapi) → freeform even outside the window", () => {
    // baileys/zapi arrive as Channel::Whatsapp too, but with no 24h window — channel_type alone would
    // wrongly gate them; the provider is what excludes them. A template never overrides this.
    const withTpl = { ...base, templateName: "reengajamento" };
    for (const provider of ["baileys", "zapi"]) {
      const ch = { channelType: "Channel::Whatsapp", provider };
      expect(proactiveSendMode(base, hoursAgo(100), NOW, ch)).toBe("freeform");
      expect(proactiveSendMode(withTpl, hoursAgo(100), NOW, ch)).toBe(
        "freeform",
      );
    }
  });
  test("unknown/null provider or non-WhatsApp channel → freeform (no window)", () => {
    expect(
      proactiveSendMode(base, hoursAgo(100), NOW, {
        channelType: "Channel::Whatsapp",
        provider: null,
      }),
    ).toBe("freeform");
    expect(
      proactiveSendMode(base, hoursAgo(100), NOW, {
        channelType: "Channel::Api",
        provider: null,
      }),
    ).toBe("freeform");
  });
});

describe("buildTemplatePayload", () => {
  test("interpolates the contact name and builds positional body params", () => {
    const cfg = {
      ...SERVICE_WINDOW_DEFAULTS,
      templateName: "reengajamento",
      templateLanguage: "pt_BR",
      templateParams: ["{{primeiro_nome}}", "promo"],
    };
    const payload = buildTemplatePayload(cfg, "Maria Silva");
    expect(payload).not.toBeNull();
    expect(payload?.name).toBe("reengajamento");
    expect(payload?.language).toBe("pt_BR");
    expect(payload?.processedParams).toEqual({
      body: { "1": "Maria", "2": "promo" },
    });
  });
  test("returns null when no template is configured", () => {
    expect(buildTemplatePayload(SERVICE_WINDOW_DEFAULTS, "Maria")).toBeNull();
  });
});

// A template per proactive kind, the appointment's placeholders on reminders, header and URL
// button params, and the synced definition the save judges a choice against.
const LEMBRETE_DEF = parseTemplateDefinition({
  name: "lembrete_agendamento",
  language: "pt_BR",
  category: "UTILITY",
  components: [
    { type: "HEADER", format: "TEXT", text: "Lembrete: sua visita {{1}}" },
    {
      type: "BODY",
      text: "Olá, {{1}}! Sua visita é em {{2}}, às {{3}}.",
    },
    { type: "FOOTER", text: "fazer.ai" },
    {
      type: "BUTTONS",
      buttons: [
        { type: "QUICK_REPLY", text: "Confirmo" },
        { type: "URL", text: "Ver", url: "https://x.test/{{1}}" },
      ],
    },
  ],
});
const REENGAJAMENTO_DEF = parseTemplateDefinition({
  name: "reengajamento",
  language: "pt_BR",
  category: "MARKETING",
  components: [{ type: "BODY", text: "Oi {{1}}, ainda tem interesse?" }],
});
const DEFS = [LEMBRETE_DEF, REENGAJAMENTO_DEF].filter(
  (d): d is TemplateDefinition => d !== null,
);

const lembrete = {
  name: "lembrete_agendamento",
  params: ["{{primeiro_nome}}", "{{data_agendamento}}", "{{hora_agendamento}}"],
  headerParams: ["{{dia_semana_agendamento}}"],
  buttonParams: ["", "agenda/{{agenda}}"],
};

describe("template per proactive kind", () => {
  const cfg = readServiceWindowConfig({
    serviceWindow: {
      templateName: "reengajamento",
      templateParams: ["{{primeiro_nome}}"],
      templates: {
        appointment_reminder: lembrete,
        inbound_event: null,
        bogus: { name: "x" },
      },
      reminderTemplates: {
        "2": { ...lembrete, name: "lembrete_2h" },
        "-1": { name: "never" },
      },
    },
  });

  test("the reader keeps the kinds it knows and drops null, unknown and invalid entries", () => {
    expect(Object.keys(cfg.templates)).toEqual(["appointment_reminder"]);
    expect(cfg.templates.appointment_reminder?.language).toBe("pt_BR");
    expect(Object.keys(cfg.reminderTemplates)).toEqual(["2"]);
  });

  test("a reminder's offset wins over its kind, its kind over the default", () => {
    expect(
      resolveTemplateChoice(cfg, {
        kind: "appointment_reminder",
        offsetHours: 2,
      })?.name,
    ).toBe("lembrete_2h");
    expect(
      resolveTemplateChoice(cfg, {
        kind: "appointment_reminder",
        offsetHours: 24,
      })?.name,
    ).toBe("lembrete_agendamento");
    expect(resolveTemplateChoice(cfg, { kind: "followup" })?.name).toBe(
      "reengajamento",
    );
    expect(resolveTemplateChoice(cfg)?.name).toBe("reengajamento");
  });

  test("a kind with its own template sends it even when the agent has no default; the others become notes", () => {
    const onlyReminder = readServiceWindowConfig({
      serviceWindow: { templates: { appointment_reminder: lembrete } },
    });
    const cloud = {
      channelType: "Channel::Whatsapp",
      provider: "whatsapp_cloud",
    };
    expect(
      proactiveSendMode(onlyReminder, hoursAgo(48), NOW, cloud, {
        kind: "appointment_reminder",
      }),
    ).toBe("template");
    expect(
      proactiveSendMode(onlyReminder, hoursAgo(48), NOW, cloud, {
        kind: "followup",
      }),
    ).toBe("note");
  });
});

// A transfer outside the window sends its own template or none: the default and the other
// kinds were written to pick a conversation back up, not to say it went to the team.
describe("the transfer's template", () => {
  const withHandoff = readServiceWindowConfig({
    serviceWindow: {
      templateName: "reengajamento",
      templates: {
        followup: { name: "retorno" },
        handoff: { name: "aviso_transferencia" },
      },
    },
  });
  const withoutHandoff = readServiceWindowConfig({
    serviceWindow: {
      templateName: "reengajamento",
      templates: { followup: { name: "retorno" } },
    },
  });

  test("the reader keeps it, and the transfer sends it", () => {
    expect(withHandoff.templates.handoff?.name).toBe("aviso_transferencia");
    expect(resolveTemplateChoice(withHandoff, { kind: "handoff" })?.name).toBe(
      "aviso_transferencia",
    );
  });

  test("without one, the transfer borrows neither the default nor another kind's", () => {
    expect(
      resolveTemplateChoice(withoutHandoff, { kind: "handoff" }),
    ).toBeNull();
    expect(
      buildTemplatePayload(withoutHandoff, "Ana", { kind: "handoff" }),
    ).toBeNull();
    // The other kinds still fall back as before.
    expect(
      resolveTemplateChoice(withoutHandoff, { kind: "inbound_event" })?.name,
    ).toBe("reengajamento");
  });
});

describe("a follow-up step's own template", () => {
  const cfg = readServiceWindowConfig({
    serviceWindow: {
      templateName: "retorno_padrao",
      templates: {
        followup: { name: "retorno_geral" },
        snoozed_followup: { name: "snooze_geral" },
      },
    },
  });
  const step = readTemplateChoice({ name: "passo_visita", params: ["x"] });

  test("wins over its kind and the default, and only when the step has one", () => {
    expect(
      resolveTemplateChoice(cfg, {
        kind: "followup",
        stepChoice: step ?? undefined,
      })?.name,
    ).toBe("passo_visita");
    expect(resolveTemplateChoice(cfg, { kind: "followup" })?.name).toBe(
      "retorno_geral",
    );
    expect(resolveTemplateChoice(cfg, { kind: "snoozed_followup" })?.name).toBe(
      "snooze_geral",
    );
    expect(
      buildTemplatePayload(cfg, "Ana", {
        kind: "snoozed_followup",
        stepChoice: step ?? undefined,
      })?.name,
    ).toBe("passo_visita");
  });

  test("a step's template makes the send a template even where the agent has none", () => {
    const outside = new Date(Date.now() - 48 * 3_600_000);
    const official = {
      channelType: "Channel::Whatsapp",
      provider: "whatsapp_cloud",
    };
    const bare = readServiceWindowConfig({});
    expect(
      proactiveSendMode(bare, outside, new Date(), official, {
        kind: "followup",
      }),
    ).toBe("note");
    expect(
      proactiveSendMode(bare, outside, new Date(), official, {
        kind: "followup",
        stepChoice: step ?? undefined,
      }),
    ).toBe("template");
    expect(
      proactiveSendMode(bare, new Date(), new Date(), official, {
        kind: "followup",
        stepChoice: step ?? undefined,
      }),
    ).toBe("freeform");
  });

  test("both ladders read it off the step, and drop a choice with no name", () => {
    const fu = readFollowUpConfig({
      followUp: {
        steps: [
          { delayValue: 1, template: { name: "passo_visita" } },
          { delayValue: 1, template: { name: "" } },
          { delayValue: 1, template: null },
        ],
      },
    });
    expect(fu.steps.map((s) => s.template?.name ?? null)).toEqual([
      "passo_visita",
      null,
      null,
    ]);
    expect(fu.steps[0]?.template?.language).toBe("pt_BR");
    const sn = readSnoozedFollowUpConfig({
      snoozedFollowUp: {
        cadences: [
          { label: null, steps: [{ template: { name: "passo_snooze" } }] },
        ],
      },
    });
    expect(sn.cadences[0]?.steps[0]?.template?.name).toBe("passo_snooze");
  });

  test("a window note keeps a ladder going only for a LATER step that sends ANOTHER template", () => {
    const t = readTemplateChoice({ name: "passo" }) ?? undefined;
    const kind = readTemplateChoice({ name: "retorno_geral" });
    const plain = {
      delayValue: 1,
      delayUnit: "hours" as const,
      instructions: "x",
    };
    const withT = { ...plain, template: t };
    const closer = { ...withT, instructions: "", resolve: true };
    const own = (s: { template?: TemplateChoice }) => s.template ?? null;
    const inherit = (s: { template?: TemplateChoice }) => s.template ?? kind;
    expect(laterStepCanStillSend([plain, withT], 0, own)).toBe(true);
    expect(laterStepCanStillSend([withT, plain], 1, own)).toBe(false);
    expect(laterStepCanStillSend([withT, plain], 0, own)).toBe(false);
    expect(laterStepCanStillSend([plain, closer], 0, own)).toBe(false);
    expect(
      laterStepCanStillSend([plain, { ...closer, resolve: false }], 0, own),
    ).toBe(true);
    // The step's own template failed (a value rendered empty): a later step on the kind's goes on.
    expect(laterStepCanStillSend([withT, plain], 0, inherit)).toBe(true);
    // The same template would fail the same way.
    expect(laterStepCanStillSend([plain, plain], 0, inherit)).toBe(false);
    expect(laterStepCanStillSend([withT, withT], 0, inherit)).toBe(false);
  });

  test("an appointment placeholder in a step's template is refused at its path", () => {
    expect(() =>
      assertSettingsStepTemplates(
        {
          followUp: {
            steps: [
              { delayValue: 1 },
              {
                delayValue: 1,
                template: { name: "x", params: ["{{agenda}}"] },
              },
            ],
          },
        },
        {},
      ),
    ).toThrow("followUp.steps.1.template");
    const stored = {
      followUp: {
        steps: [
          { delayValue: 1, template: { name: "x", params: ["{{agenda}}"] } },
        ],
      },
    };
    expect(() => assertSettingsStepTemplates(stored, stored)).not.toThrow();
  });
});

describe("appointment placeholders", () => {
  const facts = (startISO: string) => ({
    startISO,
    calendarLabel: "Clínica Centro",
    fallbackTimezone: "America/Sao_Paulo",
  });

  test("a start with a stated offset is read in that wall clock, never converted", () => {
    const v = appointmentVars(facts("2026-10-22T14:30:00-03:00"), "pt_BR");
    expect(v.data_agendamento).toBe("22/10/2026");
    expect(v.hora_agendamento).toBe("14:30");
    expect(v.dia_semana_agendamento).toBe("quinta-feira");
    expect(v.agenda).toBe("Clínica Centro");
    expect(v.appointment_date).toBe(v.data_agendamento);
  });

  test("a calendar in another zone than the agent's keeps its own wall clock", () => {
    const v = appointmentVars(facts("2026-10-22T14:30:00+01:00"), "pt_BR");
    expect(v.hora_agendamento).toBe("14:30");
    expect(v.data_agendamento).toBe("22/10/2026");
  });

  test("a wall clock with no zone is printed as written, whatever the host's zone", () => {
    const v = appointmentVars(facts("2026-10-22T14:30:00"), "pt_BR");
    expect(v.hora_agendamento).toBe("14:30");
    expect(v.data_agendamento).toBe("22/10/2026");
  });

  test("an explicit +00:00 is a wall clock, not UTC", () => {
    const v = appointmentVars(facts("2026-12-22T01:30:00+00:00"), "pt_BR");
    expect(v.data_agendamento).toBe("22/12/2026");
    expect(v.hora_agendamento).toBe("01:30");
  });

  test("a start in UTC is read in the agent's zone, which can be the previous day", () => {
    const v = appointmentVars(facts("2026-10-23T01:30:00Z"), "pt_BR");
    expect(v.data_agendamento).toBe("22/10/2026");
    expect(v.hora_agendamento).toBe("22:30");
    expect(v.dia_semana_agendamento).toBe("quinta-feira");
  });

  test("an all-day appointment has a date and a weekday but no time", () => {
    const v = appointmentVars(facts("2026-10-22"), "pt_BR");
    expect(v.data_agendamento).toBe("22/10/2026");
    expect(v.hora_agendamento).toBe("");
  });

  test("the template's language words the weekday", () => {
    const v = appointmentVars(facts("2026-10-22T14:30:00-03:00"), "en_US");
    expect(v.appointment_weekday).toBe("Thursday");
  });
});

describe("buildTemplatePayload with header and buttons", () => {
  const cfg = readServiceWindowConfig({
    serviceWindow: { templates: { appointment_reminder: lembrete } },
  });
  const occasion = {
    kind: "appointment_reminder" as const,
    appointment: {
      startISO: "2026-10-22T14:30:00-03:00",
      calendarLabel: "centro",
      fallbackTimezone: "America/Sao_Paulo",
    },
  };

  test("fills body, header and the dynamic button, keeping the static button's slot", () => {
    const p = buildTemplatePayload(cfg, "Maria Silva", occasion);
    expect(p?.processedParams).toEqual({
      body: { "1": "Maria", "2": "22/10/2026", "3": "14:30" },
      header: { "1": "quinta-feira" },
      buttons: [
        { type: "static" },
        { type: "url", parameter: "agenda/centro" },
      ],
    });
    // Chatwoot's converter reads the payload as enhanced only when every button names a type;
    // otherwise it falls back to legacy body params and the buttons are lost.
    expect(p?.processedParams.buttons?.every((b) => Boolean(b.type))).toBe(
      true,
    );
  });

  test("with the synced definition, content is the text the customer reads", () => {
    const p = buildTemplatePayload(cfg, "Maria Silva", occasion, DEFS);
    expect(p?.content).toBe(
      "*Lembrete: sua visita quinta-feira*\n\nOlá, Maria! Sua visita é em 22/10/2026, às 14:30.\n\nfazer.ai",
    );
  });

  test("a value that renders empty means no payload, so the caller leaves its note", () => {
    const allDay = {
      ...occasion,
      appointment: { ...occasion.appointment, startISO: "2026-10-22" },
    };
    expect(buildTemplatePayload(cfg, "Maria", allDay)).toBeNull();
    expect(buildTemplatePayload(cfg, null, occasion)).toBeNull();
  });

  test("a NAMED template is keyed by its placeholder names", () => {
    const named = parseTemplateDefinition({
      name: "lembrete_agendamento",
      language: "pt_BR",
      parameter_format: "NAMED",
      components: [
        { type: "BODY", text: "Oi {{nome}}, dia {{data}} às {{hora}}." },
      ],
    }) as TemplateDefinition;
    const p = buildTemplatePayload(cfg, "Maria", occasion, [named]);
    expect(p?.processedParams.body).toEqual({
      nome: "Maria",
      data: "22/10/2026",
      hora: "14:30",
    });
  });

  test("a default with only body params is sent exactly as before kinds existed", () => {
    const legacy = readServiceWindowConfig({
      serviceWindow: {
        templateName: "reengajamento",
        templateParams: ["{{primeiro_nome}}"],
      },
    });
    expect(
      buildTemplatePayload(legacy, "Maria Silva", { kind: "followup" })
        ?.processedParams,
    ).toEqual({ body: { "1": "Maria" } });
  });
});

describe("templateChoiceProblem", () => {
  const choice = (over: Partial<TemplateChoice>): TemplateChoice => ({
    name: "lembrete_agendamento",
    language: "pt_BR",
    category: "UTILITY",
    params: ["a", "b", "c"],
    headerParams: ["d"],
    buttonParams: ["", "e"],
    content: null,
    ...over,
  });

  test("a choice that matches the definition passes", () => {
    expect(templateChoiceProblem(choice({}), DEFS)).toBeNull();
  });

  test("each mismatch names its own key", () => {
    const key = (over: Partial<TemplateChoice>) =>
      templateChoiceProblem(choice(over), DEFS)?.key;
    expect(key({ name: "nope" })).toBe("serviceWindowTemplateNotFound");
    expect(key({ language: "en_US" })).toBe("serviceWindowTemplateLanguage");
    expect(key({ params: ["a", "b"] })).toBe("serviceWindowTemplateBodyCount");
    expect(key({ headerParams: [] })).toBe("serviceWindowTemplateHeaderCount");
    expect(key({ buttonParams: ["", "e", "f"] })).toBe(
      "serviceWindowTemplateButtonCount",
    );
    expect(key({ buttonParams: [] })).toBe(
      "serviceWindowTemplateButtonNeedsSuffix",
    );
    expect(key({ buttonParams: ["x", "e"] })).toBe(
      "serviceWindowTemplateButtonTakesNone",
    );
  });

  test("a blank parameter is refused: Chatwoot drops it and the count no longer matches", () => {
    const key = (over: Partial<TemplateChoice>) =>
      templateChoiceProblem(choice(over), DEFS)?.key;
    expect(key({ params: ["a", " ", "c"] })).toBe(
      "serviceWindowTemplateBlankBody",
    );
    expect(key({ headerParams: [""] })).toBe(
      "serviceWindowTemplateBlankHeader",
    );
  });

  test("the language matches without regard to case", () => {
    expect(
      templateChoiceProblem(choice({ language: "PT_br" }), DEFS),
    ).toBeNull();
  });

  test("a media header is refused, since nothing fills it", () => {
    const media = parseTemplateDefinition({
      name: "promo",
      language: "pt_BR",
      components: [
        { type: "HEADER", format: "IMAGE" },
        { type: "BODY", text: "Oi" },
      ],
    }) as TemplateDefinition;
    expect(
      templateChoiceProblem(
        choice({
          name: "promo",
          params: [],
          headerParams: [],
          buttonParams: [],
        }),
        [media],
      )?.key,
    ).toBe("serviceWindowTemplateMediaHeader");
  });
});

describe("misplacedAppointmentVar", () => {
  test("allowed on reminders, refused on the default and on other kinds", () => {
    expect(
      misplacedAppointmentVar(
        readServiceWindowConfig({
          serviceWindow: {
            templates: { appointment_reminder: lembrete },
            reminderTemplates: { "24": lembrete },
          },
        }),
      ),
    ).toBeNull();
    expect(
      misplacedAppointmentVar(
        readServiceWindowConfig({
          serviceWindow: {
            templateName: "reengajamento",
            templateParams: ["{{data_agendamento}}"],
          },
        }),
      ),
    ).toEqual({ where: "serviceWindow", placeholder: "data_agendamento" });
    expect(
      misplacedAppointmentVar(
        readServiceWindowConfig({
          serviceWindow: {
            templates: {
              followup: { name: "x", buttonParams: ["{{ hora_agendamento }}"] },
            },
          },
        }),
      ),
    ).toEqual({
      where: "serviceWindow.templates.followup",
      placeholder: "hora_agendamento",
    });
  });
});

describe("a fallback after the bar", () => {
  const cfg = (param: string) =>
    readServiceWindowConfig({
      serviceWindow: { templateName: "reengajamento", templateParams: [param] },
    });

  test("stands in when the variable renders empty, so the template still goes out", () => {
    expect(
      buildTemplatePayload(cfg("{{primeiro_nome|cliente}}"), null)
        ?.processedParams.body,
    ).toEqual({ "1": "cliente" });
    expect(
      buildTemplatePayload(cfg("{{primeiro_nome|cliente}}"), "Ana Lima")
        ?.processedParams.body,
    ).toEqual({ "1": "Ana" });
  });

  test("without one an empty variable still means no payload, and so the note", () => {
    expect(buildTemplatePayload(cfg("{{primeiro_nome}}"), null)).toBeNull();
  });

  test("a variable this send does not know is left for the prompt's own renderer", () => {
    expect(withFallbacks("{{hora_atual|agora}}", { primeiro_nome: "" })).toBe(
      "{{hora_atual|agora}}",
    );
  });

  test("an appointment fact with a fallback is still an appointment fact outside a reminder", () => {
    expect(
      misplacedAppointmentVar(
        readServiceWindowConfig({
          serviceWindow: {
            templates: { followup: { name: "x", params: ["{{agenda|sede}}"] } },
          },
        }),
      ),
    ).toEqual({
      where: "serviceWindow.templates.followup",
      placeholder: "agenda",
    });
  });
});

describe("Meta's approved examples", () => {
  test("are read per component, a button's as the end of its URL", () => {
    const def = parseTemplateDefinition({
      name: "t",
      components: [
        {
          type: "HEADER",
          format: "TEXT",
          text: "Oi {{1}}",
          example: { header_text: ["amanhã"] },
        },
        {
          type: "BODY",
          text: "{{1}} e {{2}}",
          example: { body_text: [["Gabriel", "14:30"]] },
        },
        {
          type: "BUTTONS",
          buttons: [
            { type: "QUICK_REPLY", text: "Ok" },
            {
              type: "URL",
              text: "Ver",
              url: "https://x.test/{{1}}",
              example: ["https://x.test/abc-123"],
            },
          ],
        },
      ],
    });
    expect(def?.examples).toEqual({
      header: ["amanhã"],
      body: ["Gabriel", "14:30"],
      buttons: ["", "abc-123"],
    });
  });

  test("a NAMED template's come by name, in order", () => {
    const def = parseTemplateDefinition({
      name: "t",
      parameter_format: "NAMED",
      components: [
        {
          type: "BODY",
          text: "{{nome}} às {{hora}}",
          example: {
            body_text_named_params: [
              { param_name: "nome", example: "Ana" },
              { param_name: "hora", example: "9h" },
            ],
          },
        },
      ],
    });
    expect(def?.examples.body).toEqual(["Ana", "9h"]);
  });
});

describe("a one-time-code template", () => {
  test("is refused for a proactive message even when its parameters match", () => {
    const code = parseTemplateDefinition({
      name: "codigo",
      language: "pt_BR",
      category: "AUTHENTICATION",
      components: [{ type: "BODY", text: "Seu código é {{1}}" }],
    });
    expect(
      templateChoiceProblem(
        {
          name: "codigo",
          language: "pt_BR",
          category: "AUTHENTICATION",
          params: ["1"],
          headerParams: [],
          buttonParams: [],
          content: null,
        },
        code ? [code] : [],
      )?.key,
    ).toBe("serviceWindowTemplateAuthentication");
  });
});

describe("buildTemplatePayload with conditional blocks", () => {
  test("resolves the block on the operator's text, never on the contact's value", () => {
    const cfg = {
      ...SERVICE_WINDOW_DEFAULTS,
      templateName: "reengajamento",
      templateParams: [
        '{% if hoje >= "2000-01-01" %}Oi {{nome_contato|cliente}}{% else %}Olá{% endif %}',
      ],
    };
    const payload = buildTemplatePayload(cfg, "{% if hoje %}X{% endif %}");
    expect(payload?.processedParams.body).toEqual({
      "1": "Oi {% if hoje %}X{% endif %}",
    });
  });
});
