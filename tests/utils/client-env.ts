import { afterAll, mock } from "bun:test";
import * as env from "@/client/lib/env";

const REAL = { ...env };

// Replaces constants of the client's env module for the calling scope: at the top level of a test
// file, BEFORE importing what reads them, or inside a `describe`. Always through here, never with
// `mock.module` in the test: that mock is process-global, and a file that puts back values written by
// hand leaves the next files on the Full edition in a run of the Free one. This puts back what the
// process started with.
export function stubClientEnv(values: Partial<typeof env>): void {
  mock.module("@/client/lib/env", () => ({ ...REAL, ...values }));
  afterAll(() => {
    mock.module("@/client/lib/env", () => REAL);
  });
}
