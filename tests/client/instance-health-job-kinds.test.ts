import { describe, expect, test } from "bun:test";
import en from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";
import { jobKindLabel } from "@/client/pages/admin/instance-health/job-kinds";
import { JOB_LANE } from "@/modules/scheduler/lanes";

// Every scheduler job kind has a name on the screen in both languages, and a kind the console does
// not know reads as a background task, never as its identifier.

const { default: i18n } = await import("@/client/lib/i18n");
const KINDS = Object.keys(JOB_LANE);
const catalogs = { en, "pt-BR": ptBR } as const;

describe("job kind labels", () => {
  for (const [locale, catalog] of Object.entries(catalogs)) {
    test(`every kind has a ${locale} name that is not its identifier (catches a new kind shown in SCREAM_CASE)`, () => {
      const names = (
        catalog.instanceHealth as { jobKind: Record<string, string> }
      ).jobKind;
      const missing = KINDS.filter((k) => !names[k]);
      expect(missing).toEqual([]);
      const raw = KINDS.filter(
        (k) => names[k]?.includes(k) || /[A-Z]{2,}_[A-Z]/.test(names[k] ?? ""),
      );
      expect(raw).toEqual([]);
    });
  }

  test("a kind the console does not know reads as a background task, in both languages (catches a newer server's kind shown raw)", async () => {
    await i18n.changeLanguage("en");
    expect(jobKindLabel("SOME_FUTURE_KIND", i18n.t)).toBe(
      "Another background task",
    );
    expect(jobKindLabel("DELIVERY_RECOVERY", i18n.t)).toBe(
      "Recovery of unanswered messages",
    );
    expect(jobKindLabel("INBOUND_SWEEP", i18n.t)).toContain("webhook");
    expect(jobKindLabel("INBOUND_REDISPATCH", i18n.t)).toContain("webhook");
    expect(jobKindLabel("MEDIA_TEXT_FALLBACK", i18n.t)).toContain(
      "undelivered reply",
    );
    await i18n.changeLanguage("pt-BR");
    expect(jobKindLabel("SOME_FUTURE_KIND", i18n.t)).toBe(
      "Outra tarefa em segundo plano",
    );
    await i18n.changeLanguage("en");
  });
});
