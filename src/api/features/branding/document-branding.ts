import { heldBranding } from "@/api/lib/branded-document";
import logger from "@/api/lib/logger";
import { getDocumentBranding } from "./branding.service";

// The one identity this process serves its documents with. The branding writes of the Pro edition
// report here what they committed (`written`).
export const documentBranding = heldBranding(() => getDocumentBranding(), {
  warn: (reason, error) =>
    logger.warn(
      { error },
      "Reading the branding for the served document %s; serving the last one known, or the built document when there is none (at most one line a minute)",
      reason === "late" ? "is taking too long" : "failed",
    ),
});
