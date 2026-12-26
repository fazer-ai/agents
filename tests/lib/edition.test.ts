import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import config from "@/config";
import { IS_FREE } from "@/lib/edition";
import { ProEditionError } from "@/lib/errors";

// Only the tree the editions are derived from carries the derivation. It always runs as Full, flag or
// not: a flipped default would silently gate and strip the Pro surfaces there and break their tests.
const derives = existsSync(
  join(import.meta.dir, "..", "..", "tooling", "derivation"),
);
const edition =
  !derives && process.env.BUN_PUBLIC_EDITION === "free" ? "free" : "full";

describe("edition", () => {
  test(`runs as the ${edition} edition`, () => {
    expect(config.edition).toBe(edition);
    expect(IS_FREE).toBe(edition === "free");
  });

  test("ProEditionError is a 403 carrying the user-facing i18n key", () => {
    const err = new ProEditionError();
    expect(err.statusCode).toBe(403);
    expect(err.translationKey).toBe("errors.proEdition");
  });
});
