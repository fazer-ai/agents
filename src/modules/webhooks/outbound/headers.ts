import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import {
  AppError,
  phrase,
  quotingReason,
  type TranslatedParam,
} from "@/lib/errors";
import { TokenRequestError } from "@/modules/vault/access-token";
import { resolveInjectableCredentialEntry } from "@/modules/vault/injectable";
import type { RenewableToken } from "@/modules/vault/renewing-fetch";
import {
  resolveSecretInjection,
  secretTypeGrant,
} from "@/modules/vault/secret-types";
import { readableVaultRef } from "@/modules/vault/service";

// The extra request headers an outbound subscription sends on every delivery (an access gateway's
// client id and secret, a receiver's bearer token). A header holds either a literal `value`, shown
// back to the account's admins, or a `secretRef` into the vault, whose value is read at send time and
// never leaves the delivery: not in a read, an audit row, a delivery record or a log line.

export const MAX_WEBHOOK_HEADERS = 20;
const MAX_NAME_CHARS = 128;
const MAX_VALUE_CHARS = 4096;

// RFC 9110 field-name: a token.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// What a header value can carry: printable ASCII and tab. A byte past it is Latin-1 to `Headers` and
// garbage to a receiver reading UTF-8, and a line break would end the header.
const HEADER_TEXT = /^[\t\x20-\x7e]*$/;

// Set by the delivery itself, or by the HTTP stack under it: a declared one would overwrite the
// payload's framing, the signature a receiver verifies, or the dedupe key it keys retries on.
const RESERVED_NAMES = new Set([
  "content-type",
  "content-length",
  "host",
  "connection",
  "transfer-encoding",
]);
const RESERVED_PREFIXES = ["x-fazerai-", "x-secretaria-"];

export interface StoredWebhookHeader {
  name: string;
  value?: string;
  secretRef?: string;
}

// What a read returns. A secret header shows its name and the vault reference it reads, never a
// value: `value` is null exactly when the header is secret.
export interface WebhookHeaderDto {
  name: string;
  value: string | null;
  secretRef: string | null;
}

export const webhookHeaderInput = z
  .object({
    name: z.string(),
    value: z.string().nullish(),
    secretRef: z.string().nullish(),
  })
  .strict();

export const webhookHeadersInput = z.array(webhookHeaderInput);

export type WebhookHeaderInput = z.infer<typeof webhookHeaderInput>;

export function isReservedWebhookHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    RESERVED_NAMES.has(lower) ||
    RESERVED_PREFIXES.some((p) => lower.startsWith(p))
  );
}

// Why `headers` cannot be stored as given, or null. Checks shape only: whether a `secretRef` names an
// entry of this tenant's vault is the write's question, asked inside its transaction.
export function webhookHeadersProblem(
  headers: readonly WebhookHeaderInput[],
): TranslatedParam | null {
  if (headers.length > MAX_WEBHOOK_HEADERS)
    return phrase(
      "errors.webhookHeadersTooMany",
      `at most ${MAX_WEBHOOK_HEADERS} headers`,
      { max: MAX_WEBHOOK_HEADERS },
    );
  const seen = new Set<string>();
  for (const h of headers) {
    const name = h.name;
    if (name.length > MAX_NAME_CHARS || !HEADER_NAME.test(name))
      return phrase(
        "errors.webhookHeaderBadName",
        `"${name}" is not a valid header name`,
        { name },
      );
    const lower = name.toLowerCase();
    if (seen.has(lower))
      return phrase(
        "errors.webhookHeaderDuplicate",
        `header "${name}" is declared twice`,
        { name },
      );
    seen.add(lower);
    if (isReservedWebhookHeader(name))
      return phrase(
        "errors.webhookHeaderReserved",
        `header "${name}" is set by the delivery itself`,
        { name },
      );
    const hasValue = typeof h.value === "string";
    const hasRef = typeof h.secretRef === "string" && h.secretRef !== "";
    if (hasValue === hasRef)
      return phrase(
        "errors.webhookHeaderValueOrSecret",
        `header "${name}" needs exactly one of a value or a vault secret`,
        { name },
      );
    if (hasValue) {
      const value = h.value as string;
      if (value.length > MAX_VALUE_CHARS)
        return phrase(
          "errors.webhookHeaderTooLong",
          `header "${name}" is longer than ${MAX_VALUE_CHARS} characters`,
          { name, max: MAX_VALUE_CHARS },
        );
      if (!HEADER_TEXT.test(value))
        return phrase(
          "errors.webhookHeaderUnsafeCharacter",
          `header "${name}" has a character a header cannot carry (printable ASCII only)`,
          { name },
        );
    }
  }
  return null;
}

export function assertWebhookHeaders(
  headers: readonly WebhookHeaderInput[],
): void {
  const problem = webhookHeadersProblem(headers);
  if (problem) {
    const error = new AppError(
      `invalid headers: ${problem.message}`,
      400,
      "errors.webhookHeadersInvalid",
      { reason: problem.message },
      "headers",
    );
    throw quotingReason(error, problem);
  }
}

// The stored column as the list it was written as. A row from before the column, or an entry a
// path wrote without validation, reads as the entries that keep their shape.
export function readWebhookHeaders(raw: unknown): StoredWebhookHeader[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredWebhookHeader[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const { name, value, secretRef } = e as Record<string, unknown>;
    if (typeof name !== "string") continue;
    if (typeof secretRef === "string") out.push({ name, secretRef });
    else if (typeof value === "string") out.push({ name, value });
  }
  return out;
}

export function webhookHeadersForRead(raw: unknown): WebhookHeaderDto[] {
  return readWebhookHeaders(raw).map((h) =>
    h.secretRef !== undefined
      ? { name: h.name, value: null, secretRef: readableVaultRef(h.secretRef) }
      : { name: h.name, value: h.value ?? "", secretRef: null },
  );
}

// What the audit row keeps: names and the vault references, never a value. A literal value is
// still not shown: an operator can type a key into a header that is not marked secret, and the row
// outlives every correction. The whole column is compared as undisclosed instead.
export function webhookHeadersForAudit(
  raw: unknown,
): { name: string; secretRef: string | null }[] {
  return readWebhookHeaders(raw).map((h) => ({
    name: h.name,
    secretRef: h.secretRef !== undefined ? readableVaultRef(h.secretRef) : null,
  }));
}

export type ExtraHeadersResult =
  | {
      ok: true;
      headers: Record<string, string>;
      // The tokens among them that their credential can renew when the receiver answers 401.
      renewable?: RenewableToken[];
    }
  | { ok: false; error: string };

// The headers one delivery adds, with every secret read from the vault now. A secret that does not
// resolve, or resolves to text a header cannot carry, fails the attempt and names the HEADER: the
// receiver these go to is one that refuses a request without them, so sending it anyway only turns
// a credential problem into a rejection the operator reads in someone else's log.
export async function resolveWebhookHeaders(
  base: PrismaClient,
  tenantId: bigint,
  raw: unknown,
): Promise<ExtraHeadersResult> {
  const headers: Record<string, string> = {};
  const renewable: RenewableToken[] = [];
  for (const h of readWebhookHeaders(raw)) {
    // A row that reached the table another way still never overrides the delivery's own headers.
    if (isReservedWebhookHeader(h.name) || !HEADER_NAME.test(h.name)) continue;
    if (h.secretRef === undefined) {
      if (HEADER_TEXT.test(h.value ?? "")) headers[h.name] = h.value ?? "";
      continue;
    }
    const entry = await resolveInjectableCredentialEntry(
      base,
      tenantId,
      h.secretRef,
    ).catch((err) => (err instanceof TokenRequestError ? err : null));
    // Filled, and refused or unreachable at its token endpoint: its message is our own sentence.
    if (entry instanceof TokenRequestError)
      return { ok: false, error: `header "${h.name}": ${entry.message}` };
    if (!entry)
      return {
        ok: false,
        error: `header "${h.name}": its vault credential is missing or has no value`,
      };
    // The value the credential's own type sends in a header: a bearer token as `Bearer <token>`,
    // a Basic pair as `Basic <pair>`, anything else as stored.
    // A token's default prefix depends on the header it goes in, which here is the subscription's.
    const inj = resolveSecretInjection(
      entry.kind,
      entry.value,
      secretTypeGrant(entry.kind) ? h.name : entry.paramName,
      entry.tokenPrefix,
    );
    const value = inj?.target === "header" ? inj.value : entry.value;
    if (!HEADER_TEXT.test(value))
      return {
        ok: false,
        error: `header "${h.name}": its vault credential holds a character a header cannot carry`,
      };
    headers[h.name] = value;
    if (entry.renew) renewable.push({ token: entry.value, renew: entry.renew });
  }
  return { ok: true, headers, renewable };
}
