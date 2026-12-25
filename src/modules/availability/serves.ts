import type { PrismaClient } from "@/../generated/prisma/client";
import { authorizeContact } from "@/modules/contact-auth/service";
import { readContactAuthConfig } from "@/modules/contact-auth/settings";

type Asked = Parameters<typeof authorizeContact>[0];

// Whether the agent serves this contact, asked before an out-of-hours conversation is opened for the
// team: the availability gate runs before the endpoint stage of the contact gate, and a contact the
// agent refuses does not reach the team's queue during the hours unless the operator says so.
// "unknown" is an endpoint that did not answer.
export async function servesContact(
  p: Omit<Asked, "stage" | "cfg" | "base"> & {
    settings: unknown;
    base: PrismaClient;
  },
): Promise<"served" | "refused" | "unknown"> {
  const { settings, ...asked } = p;
  const cfg = readContactAuthConfig(settings);
  if (!cfg.enabled) return "served";
  const { outcome } = await authorizeContact({ ...asked, stage: "both", cfg });
  if (outcome === "allowed") return "served";
  return outcome === "error" ? "unknown" : "refused";
}
