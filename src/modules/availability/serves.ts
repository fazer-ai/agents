import type { PrismaClient } from "@/../generated/prisma/client";
import { authorizeContact } from "@/modules/contact-auth/service";
import { readContactAuthConfig } from "@/modules/contact-auth/settings";

type Asked = Omit<
  Parameters<typeof authorizeContact>[0],
  "stage" | "cfg" | "base"
> & {
  settings: unknown;
  base: PrismaClient;
};

// Whether the agent serves this contact, by its whole contact gate. "unknown" is an endpoint that did
// not answer.
export async function servesContact(
  p: Asked,
): Promise<"served" | "refused" | "unknown"> {
  const { settings, ...asked } = p;
  const cfg = readContactAuthConfig(settings);
  if (!cfg.enabled) return "served";
  const { outcome } = await authorizeContact({ ...asked, stage: "both", cfg });
  if (outcome === "allowed") return "served";
  return outcome === "error" ? "unknown" : "refused";
}

// Whether the operator keeps this contact out of the team's queue: refused by the gate, with the
// hand-off of refused contacts off. With it on a refused contact goes to the team during the hours
// too, so there is nothing to ask. An endpoint that does not answer keeps nobody out: what follows is
// a person.
export async function keptFromTheTeam(p: Asked): Promise<boolean> {
  const cfg = readContactAuthConfig(p.settings);
  if (!cfg.enabled || cfg.handoffEnabled) return false;
  return (await servesContact(p)) === "refused";
}
