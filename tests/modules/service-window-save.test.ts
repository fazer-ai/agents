import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import { AppError } from "@/lib/errors";
import { createAgent, updateAgent } from "@/modules/agents/service";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { agentReminderOffsets } from "@/modules/chatwoot/management";
import { readFollowUpConfig } from "@/modules/followups/settings";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsGet, agentSettingsSet } from "@/modules/mcp/write";
import {
  assertServiceWindowTemplatesUsable,
  assertSettingsServiceWindow,
} from "@/modules/service-window/save";
import { parseTemplateDefinition } from "@/modules/service-window/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { seedChatwootInstance } from "../utils/chatwoot";

// The save judges a template choice against the inbox's synced templates (name, language and
// parameter counts), refuses the appointment's placeholders outside reminders, and never re-judges a
// block the write leaves as it was.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

const TEMPLATES = [
  {
    name: "chatwoot_test",
    language: "pt_BR",
    category: "UTILITY",
    status: "APPROVED",
    components: [
      {
        type: "BODY",
        text: "Olá, {{1}}. Sua {{2}} em {{3}} leva {{4}} minutos.",
      },
      {
        type: "BUTTONS",
        buttons: [
          { type: "URL", text: "Feedback", url: "https://x.test/{{1}}" },
        ],
      },
    ],
  },
  {
    name: "rascunho",
    language: "pt_BR",
    status: "PENDING",
    components: [{ type: "BODY", text: "Oi" }],
  },
];

let tenantId = 0n;
let agentId = 0n;
let requests = 0;
const ctx = () => ({ tenantId, userId: null, role: "TENANT_ADMIN" as const });
const deps = {
  makeClient: async () =>
    ({
      listTemplateDefinitions: async () => {
        requests++;
        return TEMPLATES.filter((t) => t.status === "APPROVED").map((t) =>
          parseTemplateDefinition(t),
        );
      },
    }) as unknown as ChatwootClient,
};

const ok = {
  name: "chatwoot_test",
  language: "pt_BR",
  params: ["{{primeiro_nome}}", "visita", "loja", "5"],
  buttonParams: ["abc"],
};

async function refusal(p: Promise<unknown>): Promise<AppError | null> {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
}

describe.skipIf(!dbUp)("service-window templates at save", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "SW", slug: `sw-save-${process.pid}` },
    });
    tenantId = t.id;
    const inst = await seedChatwootInstance(suDb, {
      tenantId,
      accountId: 5,
      baseUrl: "https://chat.sw-save.example",
      adminToken: encryptJson("ADMIN"),
    });
    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "Lembretes",
        systemPrompt: "x",
        modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
        settings: {},
      },
    });
    agentId = agent.id;
    await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: inst.id,
        chatwootInboxId: 18,
        name: "Validação WhatsApp",
        agentId,
      },
    });
  });

  afterAll(async () => {
    if (!dbUp) return;
    for (const table of [
      "audit_events",
      "agent_tool_selections",
      "tool_definitions",
      "integration_instances",
      "inboxes",
      "agents",
      "chatwoot_instances",
      "chatwoot_deployments",
      "tenants",
    ]) {
      await suDb
        .$executeRawUnsafe(
          table === "tenants"
            ? `DELETE FROM tenants WHERE id = ${tenantId}`
            : `DELETE FROM ${table} WHERE tenant_id = ${tenantId}`,
        )
        .catch(() => {});
    }
    await suDb.$disconnect();
  });

  test("the editor offers the offsets the agent's booking tools and calendars arm, nothing else", async () => {
    const tool = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "agendar",
        label: "Agendar",
        urlTemplate: "https://x.test/agendar",
        appointment: {
          action: "book",
          idPath: "id",
          startPath: "start",
          reminderOffsetsHours: [24, 1],
        },
      },
    });
    const calendar = (enabled: boolean, offsetsHours: number[]) =>
      suDb.integrationInstance.create({
        data: {
          tenantId,
          catalogType: "GOOGLE_CALENDAR",
          name: `cal-${offsetsHours.join("-")}`,
          enabled,
          config: { appointmentReminders: { enabled: true, offsetsHours } },
        },
      });
    const on = await calendar(true, [48, 24]);
    // A disabled integration arms nothing, so its offset is not offered.
    const off = await calendar(false, [5]);
    // A calendar whose reminders are switched off arms nothing either.
    const silent = await suDb.integrationInstance.create({
      data: {
        tenantId,
        catalogType: "GOOGLE_CALENDAR",
        name: "cal-silent",
        config: { appointmentReminders: { enabled: false, offsetsHours: [7] } },
      },
    });
    await suDb.agentToolSelection.createMany({
      data: [
        {
          tenantId,
          agentId,
          source: "HTTP",
          toolDefinitionId: tool.id,
          knowledgeBaseIds: [],
          enabledTools: [],
        },
        ...[on, off, silent].map((i) => ({
          tenantId,
          agentId,
          source: "INTEGRATION" as const,
          integrationInstanceId: i.id,
          knowledgeBaseIds: [],
          enabledTools: [],
        })),
      ],
    });
    expect(await agentReminderOffsets(ctx(), agentId, suDb)).toEqual([
      48, 24, 1,
    ]);
    await suDb.agentToolSelection.deleteMany({ where: { agentId } });
  });

  const check = (settings: unknown, stored: unknown = {}) =>
    assertServiceWindowTemplatesUsable(
      ctx(),
      agentId,
      settings,
      stored,
      deps,
      suDb,
    );

  test("a choice that matches the synced template passes", async () => {
    expect(
      await refusal(check({ serviceWindow: { templates: { followup: ok } } })),
    ).toBeNull();
  });

  test("a template the inbox does not have, or only has unapproved, is refused", async () => {
    for (const name of ["nao_existe", "rascunho"]) {
      const e = await refusal(
        check({
          serviceWindow: { templates: { followup: { ...ok, name } } },
        }),
      );
      expect(e?.statusCode).toBe(422);
      expect(e?.translationKey).toBe("errors.serviceWindowTemplateNotFound");
      expect(e?.message).toContain("serviceWindow.templates.followup");
    }
  });

  test("a language the template does not have is refused, naming the ones it has", async () => {
    const e = await refusal(
      check({
        serviceWindow: {
          templates: { followup: { ...ok, language: "en_US" } },
        },
      }),
    );
    expect(e?.translationKey).toBe("errors.serviceWindowTemplateLanguage");
    expect(e?.translationParams?.available).toBe("pt_BR");
  });

  test("a parameter count that differs from the template is refused, per component", async () => {
    const body = await refusal(
      check({
        serviceWindow: {
          templateName: "chatwoot_test",
          templateParams: ["a"],
          templateButtonParams: ["abc"],
        },
      }),
    );
    expect(body?.translationKey).toBe("errors.serviceWindowTemplateBodyCount");
    const button = await refusal(
      check({
        serviceWindow: {
          reminderTemplates: { "24": { ...ok, buttonParams: [] } },
        },
      }),
    );
    expect(button?.translationKey).toBe(
      "errors.serviceWindowTemplateButtonNeedsSuffix",
    );
  });

  test("with two inboxes holding the same template differently, a choice has to fit both", async () => {
    const other = await suDb.inbox.create({
      data: {
        tenantId,
        chatwootInstanceId: (
          await suDb.chatwootInstance.findFirstOrThrow({
            where: { tenantId },
            select: { id: true },
          })
        ).id,
        chatwootInboxId: 19,
        name: "Outra conta",
        agentId,
      },
    });
    try {
      const twoInboxes = {
        makeClient: async () =>
          ({
            listTemplateDefinitions: async (inboxId: number) =>
              [
                inboxId === 19
                  ? {
                      ...TEMPLATES[0],
                      components: [{ type: "BODY", text: "Oi {{1}}" }],
                    }
                  : TEMPLATES[0],
              ].map((t) => parseTemplateDefinition(t)),
          }) as unknown as ChatwootClient,
      };
      const e = await refusal(
        assertServiceWindowTemplatesUsable(
          ctx(),
          agentId,
          { serviceWindow: { templates: { followup: ok } } },
          {},
          twoInboxes,
          suDb,
        ),
      );
      expect(e?.translationKey).toBe("errors.serviceWindowTemplateBodyCount");
    } finally {
      await suDb.inbox.delete({ where: { id: other.id } });
    }
  });

  test("a choice the write leaves as it was is not re-judged, and an untouched block reads nothing", async () => {
    const stored = {
      serviceWindow: { templates: { followup: { ...ok, name: "retirado" } } },
    };
    requests = 0;
    expect(await refusal(check(stored, stored))).toBeNull();
    expect(requests).toBe(0);
    expect(
      await refusal(
        check(
          { serviceWindow: { ...stored.serviceWindow, windowHours: 12 } },
          stored,
        ),
      ),
    ).toBeNull();
    expect(requests).toBe(0);
  });

  test("the appointment's placeholders are refused outside reminders, through the save itself", async () => {
    const e = await refusal(
      updateAgent(
        ctx(),
        agentId,
        {
          settings: {
            serviceWindow: {
              templates: {
                followup: {
                  ...ok,
                  params: ["{{data_agendamento}}", "b", "c", "d"],
                },
              },
            },
          },
        },
        suDb,
      ),
    );
    expect(e?.translationKey).toBe("errors.serviceWindowAppointmentVar");
    expect(e?.translationParams?.where).toBe(
      "serviceWindow.templates.followup",
    );
    const row = await suDb.agent.findUniqueOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    expect(row.settings).toEqual({});
  });

  test("MCP refuses a malformed choice before its merge would drop it, in the preview and the apply", async () => {
    const principal: VerifiedToken = {
      userId: 1n,
      tenantId,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    };
    for (const dry_run of [true, false]) {
      const r = await agentSettingsSet(
        principal,
        {
          agent_id: String(agentId),
          serviceWindow: { templates: { followup: { name: "" } } },
          dry_run,
        },
        { base: suDb },
      );
      expect(r.ok ? "" : r.error).toContain("serviceWindow.templates.followup");
    }
    const row = await suDb.agent.findUniqueOrThrow({
      where: { id: agentId },
      select: { settings: true },
    });
    expect(row.settings).toEqual({});
  });

  test("creating an agent applies the same rules", async () => {
    const e = await refusal(
      createAgent(
        ctx(),
        {
          name: "Criado com variável de agendamento",
          systemPrompt: "x",
          modelConfig: { provider: "openai", model: "gpt-5.4-mini" },
          settings: {
            serviceWindow: {
              templateName: "chatwoot_test",
              templateParams: ["{{data_agendamento}}", "b", "c", "d"],
            },
          },
        },
        suDb,
      ),
    );
    expect(e?.translationKey).toBe("errors.serviceWindowAppointmentVar");
  });

  test("MCP takes a partial patch of a stored choice, the name coming from what is stored", async () => {
    await suDb.agent.update({
      where: { id: agentId },
      data: { settings: { serviceWindow: { templates: { followup: ok } } } },
    });
    try {
      const r = await agentSettingsSet(
        {
          userId: 1n,
          tenantId,
          role: "TENANT_ADMIN",
          scopes: ["mcp:read", "mcp:write"],
          clientId: "c",
          jti: "j",
        },
        {
          agent_id: String(agentId),
          serviceWindow: {
            templates: {
              followup: { params: ["{{nome_contato}}", "x", "y", "z"] },
            },
          },
          dry_run: true,
        },
        { base: suDb },
      );
      expect(r.ok ? "ok" : r.error).toBe("ok");
    } finally {
      await suDb.agent.update({
        where: { id: agentId },
        data: { settings: {} },
      });
    }
  });

  test("a stale editor gets the 409 its conflict flow handles before any template is judged", async () => {
    const e = await refusal(
      updateAgent(
        ctx(),
        agentId,
        {
          settings: {
            serviceWindow: {
              templates: { followup: { ...ok, name: "nao_existe" } },
            },
          },
        },
        suDb,
        { expectedUpdatedAt: new Date(0), chatwoot: deps },
      ),
    );
    expect(e?.statusCode).toBe(409);
    const fresh = await refusal(
      updateAgent(
        ctx(),
        agentId,
        {
          settings: {
            serviceWindow: {
              templates: { followup: { ...ok, name: "nao_existe" } },
            },
          },
        },
        suDb,
        { chatwoot: deps },
      ),
    );
    expect(fresh?.translationKey).toBe("errors.serviceWindowTemplateNotFound");
  });

  describe("a follow-up step's own template", () => {
    const principal: VerifiedToken = {
      userId: 1n,
      tenantId: 0n,
      role: "TENANT_ADMIN",
      scopes: ["mcp:read", "mcp:write"],
      clientId: "c",
      jti: "j",
    };
    const asTenant = () => ({ ...principal, tenantId });
    const stored = async () =>
      (
        await suDb.agent.findUniqueOrThrow({
          where: { id: agentId },
          select: { settings: true },
        })
      ).settings;
    const reset = () =>
      suDb.agent.update({ where: { id: agentId }, data: { settings: {} } });

    test("is judged against the inbox like any other choice, in both ladders, named by its step", async () => {
      expect(
        await refusal(
          check({
            followUp: { steps: [{ delayValue: 1, template: ok }] },
            snoozedFollowUp: {
              cadences: [{ label: null, steps: [{ template: ok }] }],
            },
          }),
        ),
      ).toBeNull();
      const followUp = await refusal(
        check({
          followUp: {
            steps: [
              { delayValue: 1 },
              { delayValue: 1, template: { ...ok, name: "nao_existe" } },
            ],
          },
        }),
      );
      expect(followUp?.translationKey).toBe(
        "errors.serviceWindowTemplateNotFound",
      );
      expect(followUp?.translationParams?.where).toBe(
        "followUp.steps.1.template",
      );
      const snoozed = await refusal(
        check({
          snoozedFollowUp: {
            cadences: [
              { label: null, steps: [{ template: { ...ok, params: ["a"] } }] },
            ],
          },
        }),
      );
      expect(snoozed?.translationKey).toBe(
        "errors.serviceWindowTemplateBodyCount",
      );
      expect(snoozed?.translationParams?.where).toBe(
        "snoozedFollowUp.cadences.0.steps.0.template",
      );
    });

    test("a step template the write leaves as it was is not re-judged", async () => {
      const kept = {
        followUp: {
          steps: [{ delayValue: 1, template: { ...ok, name: "retirado" } }],
        },
      };
      requests = 0;
      expect(
        await refusal(
          check(
            {
              followUp: {
                ...kept.followUp,
                steps: [{ ...kept.followUp.steps[0], instructions: "x" }],
              },
            },
            kept,
          ),
        ),
      ).toBeNull();
      expect(requests).toBe(0);
    });

    test("deleting an earlier cadence or step does not re-judge the unchanged templates that moved", async () => {
      const retired = { ...ok, name: "retirado" };
      const twoCadences = {
        snoozedFollowUp: {
          cadences: [
            { label: null, steps: [{ delayValue: 1 }] },
            { label: "lento", steps: [{ delayValue: 2, template: retired }] },
          ],
        },
      };
      const twoSteps = {
        followUp: {
          steps: [{ delayValue: 1 }, { delayValue: 2, template: retired }],
        },
      };
      requests = 0;
      expect(
        await refusal(
          check(
            {
              snoozedFollowUp: {
                cadences: [twoCadences.snoozedFollowUp.cadences[1]],
              },
            },
            twoCadences,
          ),
        ),
      ).toBeNull();
      expect(
        await refusal(
          check(
            { followUp: { steps: [twoSteps.followUp.steps[1]] } },
            twoSteps,
          ),
        ),
      ).toBeNull();
      expect(
        await refusal(
          check(
            {
              followUp: {
                steps: [
                  { delayValue: 1, template: retired },
                  { delayValue: 2 },
                ],
              },
              snoozedFollowUp: {
                cadences: [{ label: null, steps: [{ delayValue: 1 }] }],
              },
            },
            { ...twoSteps, ...twoCadences },
          ),
        ),
      ).toBeNull();
      expect(requests).toBe(0);
    });

    test("a moved step whose template changed, or a new step copying a stored one, is judged by its submitted path", async () => {
      const retired = { ...ok, name: "retirado" };
      const storedBag = {
        snoozedFollowUp: {
          cadences: [
            { label: null, steps: [{ delayValue: 1 }] },
            { label: "lento", steps: [{ delayValue: 2, template: ok }] },
          ],
        },
      };
      const changed = await refusal(
        check(
          {
            snoozedFollowUp: {
              cadences: [
                {
                  label: "lento",
                  steps: [{ delayValue: 2, template: retired }],
                },
              ],
            },
          },
          storedBag,
        ),
      );
      expect(changed?.translationParams?.where).toBe(
        "snoozedFollowUp.cadences.0.steps.0.template",
      );
      const reparam = await refusal(
        check(
          {
            followUp: {
              steps: [
                { delayValue: 2, template: { ...retired, params: ["a"] } },
              ],
            },
          },
          {
            followUp: {
              steps: [{ delayValue: 1 }, { delayValue: 2, template: retired }],
            },
          },
        ),
      );
      expect(reparam?.translationParams?.where).toBe(
        "followUp.steps.0.template",
      );
      const kept = {
        label: "lento",
        steps: [{ delayValue: 2, template: retired }],
      };
      const copied = await refusal(
        check(
          {
            snoozedFollowUp: {
              cadences: [
                { label: null, steps: [{ delayValue: 1 }] },
                {
                  ...kept,
                  steps: [...kept.steps, { delayValue: 3, template: retired }],
                },
              ],
            },
          },
          {
            snoozedFollowUp: {
              cadences: [{ label: null, steps: [{ delayValue: 1 }] }, kept],
            },
          },
        ),
      );
      expect(copied?.translationKey).toBe(
        "errors.serviceWindowTemplateNotFound",
      );
      expect(copied?.translationParams?.where).toBe(
        "snoozedFollowUp.cadences.1.steps.1.template",
      );
      const copiedBefore = await refusal(
        check(
          {
            followUp: {
              steps: [
                { delayValue: 1, template: retired },
                { delayValue: 2, template: retired },
              ],
            },
          },
          {
            followUp: {
              steps: [{ delayValue: 1 }, { delayValue: 2, template: retired }],
            },
          },
        ),
      );
      expect(copiedBefore?.translationParams?.where).toBe(
        "followUp.steps.0.template",
      );
      const otherLadder = await refusal(
        check(
          {
            followUp: { steps: [{ delayValue: 1, template: retired }] },
            snoozedFollowUp: {
              cadences: [{ label: null, steps: [{ delayValue: 1 }] }],
            },
          },
          {
            snoozedFollowUp: {
              cadences: [
                { label: null, steps: [{ delayValue: 1, template: retired }] },
              ],
            },
          },
        ),
      );
      expect(otherLadder?.translationParams?.where).toBe(
        "followUp.steps.0.template",
      );
    });

    test("REST deletes the cadence before a retired template's step, and the row keeps only the moved one", async () => {
      const retired = { ...ok, name: "retirado" };
      try {
        await suDb.agent.update({
          where: { id: agentId },
          data: {
            settings: {
              snoozedFollowUp: {
                enabled: true,
                cadences: [
                  { label: null, steps: [{ delayValue: 1 }] },
                  {
                    label: "lento",
                    steps: [{ delayValue: 2, template: retired }],
                  },
                ],
              },
            },
          },
        });
        await updateAgent(
          ctx(),
          agentId,
          {
            settings: {
              snoozedFollowUp: {
                enabled: true,
                cadences: [
                  {
                    label: "lento",
                    steps: [{ delayValue: 2, template: retired }],
                  },
                ],
              },
            },
          },
          suDb,
          { chatwoot: deps },
        );
        const saved = (await stored()) as {
          snoozedFollowUp: {
            cadences: Array<{
              label: string | null;
              steps: Array<{ template?: { name: string } }>;
            }>;
          };
        };
        expect(saved.snoozedFollowUp.cadences.map((c) => c.label)).toEqual([
          "lento",
        ]);
        expect(
          saved.snoozedFollowUp.cadences[0]?.steps[0]?.template?.name,
        ).toBe("retirado");
      } finally {
        await reset();
      }
    });

    test("REST saves it, reads it back, removes it with null, and refuses a malformed one by its path", async () => {
      try {
        await updateAgent(
          ctx(),
          agentId,
          {
            settings: {
              followUp: {
                steps: [{ delayValue: 1, template: ok }, { delayValue: 2 }],
              },
              snoozedFollowUp: {
                cadences: [{ label: null, steps: [{ template: ok }] }],
              },
            },
          },
          suDb,
        );
        const saved = (await stored()) as {
          followUp: { steps: Array<{ template?: { name: string } }> };
          snoozedFollowUp: {
            cadences: Array<{ steps: Array<{ template?: { name: string } }> }>;
          };
        };
        expect(saved.followUp.steps[0]?.template?.name).toBe("chatwoot_test");
        expect(saved.followUp.steps[1]?.template).toBeUndefined();
        expect(
          saved.snoozedFollowUp.cadences[0]?.steps[0]?.template?.name,
        ).toBe("chatwoot_test");

        for (const [settings, path] of [
          [
            { followUp: { steps: [{ delayValue: 1, template: "passo" }] } },
            "followUp.steps.0.template",
          ],
          [
            {
              snoozedFollowUp: {
                cadences: [
                  { label: null, steps: [{ template: { name: "" } }] },
                ],
              },
            },
            "snoozedFollowUp.cadences.0.steps.0.template",
          ],
        ] as const) {
          const e = await refusal(
            updateAgent(
              ctx(),
              agentId,
              { settings: { ...saved, ...settings } },
              suDb,
            ),
          );
          expect(e?.statusCode).toBe(400);
          expect(e?.message).toContain(path);
        }
        expect(
          ((await stored()) as typeof saved).followUp.steps[0]?.template?.name,
        ).toBe("chatwoot_test");

        await updateAgent(
          ctx(),
          agentId,
          {
            settings: {
              ...saved,
              followUp: { steps: [{ delayValue: 1, template: null }] },
            },
          },
          suDb,
        );
        expect(readFollowUpConfig(await stored()).steps[0]?.template).toBe(
          undefined,
        );
      } finally {
        await reset();
      }
    });

    test("an appointment placeholder in a step's template is refused, REST and MCP", async () => {
      const bad = { ...ok, params: ["{{data_agendamento}}", "b", "c", "d"] };
      const e = await refusal(
        updateAgent(
          ctx(),
          agentId,
          {
            settings: {
              followUp: { steps: [{ delayValue: 1, template: bad }] },
            },
          },
          suDb,
        ),
      );
      expect(e?.translationKey).toBe("errors.serviceWindowAppointmentVar");
      expect(e?.translationParams?.where).toBe("followUp.steps.0.template");
      for (const dry_run of [true, false]) {
        const r = await agentSettingsSet(
          asTenant(),
          {
            agent_id: String(agentId),
            snoozedFollowUp: {
              cadences: [{ label: null, steps: [{ template: bad }] }],
            },
            dry_run,
          },
          { base: suDb },
        );
        expect(r.ok ? "" : r.error).toContain(
          "snoozedFollowUp.cadences.0.steps.0.template",
        );
      }
      expect(await stored()).toEqual({});
    });

    test("MCP sets it, reads it back through agent_settings_get, and refuses a malformed one by its path", async () => {
      try {
        for (const dry_run of [true, false]) {
          const r = await agentSettingsSet(
            asTenant(),
            {
              agent_id: String(agentId),
              followUp: { steps: [{ delayValue: 1, template: "passo" }] },
              dry_run,
            },
            { base: suDb },
          );
          expect(r.ok ? "" : r.error).toContain("followUp.steps.0.template");
        }
        const r = await agentSettingsSet(
          asTenant(),
          {
            agent_id: String(agentId),
            followUp: { steps: [{ delayValue: 1, template: ok }] },
            dry_run: false,
          },
          { base: suDb },
        );
        expect(r.ok ? "ok" : r.error).toBe("ok");
        const read = await agentSettingsGet(
          asTenant(),
          { agent_id: String(agentId) },
          { base: suDb },
        );
        expect(read.ok).toBe(true);
        const body = JSON.stringify(read.ok ? read.data : null);
        expect(body).toContain('"template":{"name":"chatwoot_test"');
      } finally {
        await reset();
      }
    });
  });

  // The transfer outside the window has a kind of its own, and the save judges it like any other.
  test("the transfer's template is a kind, judged at save like the others", async () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { templates: { handoff: ok } } },
        {},
      ),
    ).not.toThrow();
    expect(
      await refusal(check({ serviceWindow: { templates: { handoff: ok } } })),
    ).toBeNull();
    const missing = await refusal(
      check({
        serviceWindow: {
          templates: { handoff: { ...ok, name: "nao_existe" } },
        },
      }),
    );
    expect(missing?.translationKey).toBe(
      "errors.serviceWindowTemplateNotFound",
    );
    expect(missing?.message).toContain("serviceWindow.templates.handoff");
    const count = await refusal(
      check({
        serviceWindow: { templates: { handoff: { ...ok, params: ["a"] } } },
      }),
    );
    expect(count?.translationKey).toBe("errors.serviceWindowTemplateBodyCount");
    const appointment = await refusal(
      Promise.resolve().then(() =>
        assertSettingsServiceWindow(
          {
            serviceWindow: {
              templates: {
                handoff: {
                  ...ok,
                  params: ["{{data_agendamento}}", "b", "c", "d"],
                },
              },
            },
          },
          {},
        ),
      ),
    );
    expect(appointment?.translationKey).toBe(
      "errors.serviceWindowAppointmentVar",
    );
  });

  test("two keys for one offset are refused, since only one would be kept", () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { reminderTemplates: { "24": ok, "24.0": ok } } },
        {},
      ),
    ).toThrow(AppError);
  });

  test("a blank name is a malformed choice, not a removal", () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { templates: { followup: { name: "   " } } } },
        {},
      ),
    ).toThrow(AppError);
  });

  test("an approved document is not a kind: it travels as an attachment", () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { templates: { document_approval: ok } } },
        {},
      ),
    ).toThrow(AppError);
  });

  test("a kind the product does not have is refused", () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { templates: { lembrete: ok } } },
        {},
      ),
    ).toThrow(AppError);
  });

  test("a reminder offset that is not a number of hours is refused", () => {
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { reminderTemplates: { amanha: ok } } },
        {},
      ),
    ).toThrow(AppError);
    expect(() =>
      assertSettingsServiceWindow(
        { serviceWindow: { reminderTemplates: { "24": { nome: "x" } } } },
        {},
      ),
    ).toThrow(AppError);
  });
});
