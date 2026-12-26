import type { PrismaClient } from "@/../generated/prisma/client";
import { retryWhileTransactionNeverStarted } from "@/lib/pool-retry";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { readVaultRefId } from "@/modules/vault/service";
import { ensureAccessToken } from "./access-token";
import {
  ensureFreshGoogleAccess,
  ensureFreshGoogleAccessToken,
} from "./google-oauth";
import { ensureFreshMcpAccessToken } from "./mcp-oauth";
import { secretTypeGrant, secretTypeHasOperatorFields } from "./secret-types";
import { storedOperatorFields, tryResolveVaultEntry } from "./service";

// Resolves a credential ref into what an outbound request injects. One resolver for every caller
// that sends a vault secret to a third party (HTTP tools, MCP connections, the contact authorization
// check), so they all agree on the two things that are easy to get wrong: a PENDING or missing entry
// resolves to nothing rather than to a placeholder, and the managed-OAuth kinds (`google_oauth`,
// `mcp_oauth`) and the kinds with a grant hand out a FRESH access token instead of the stored JSON
// blob. The refresh paths do their own scoped reads/writes plus a network call OUTSIDE any caller tx,
// so this must never be invoked inside one.

export interface InjectableCredential {
  // The string to send: the stored secret, or the refreshed access token for a managed-OAuth kind.
  value: string;
  // The entry's secret type, which names HOW it is sent (resolveSecretInjection). null = generic.
  kind: string | null;
  // Header/query name for the kinds whose name the operator supplies (VaultEntry.paramName).
  paramName: string | null;
  // What the entry writes before its token (resolveSecretInjection). Absent = the kind's own rule.
  tokenPrefix?: string | null;
  // Present on a kind that obtains its own token: a token other than the one an API just answered
  // 401 to (renewing-fetch.ts).
  renew?: (rejected: string) => Promise<string | null>;
}

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export async function resolveInjectableCredentialEntry(
  base: PrismaClient,
  tenantId: bigint,
  ref: string,
): Promise<InjectableCredential | null> {
  // Read before the request it serves, so a pool momentarily full would otherwise fail a tool
  // call over a read that runs again safely. The OAuth refreshes below are not retried
  // whole: they write, and talk to a provider between their reads.
  const entry = await retryWhileTransactionNeverStarted(
    () =>
      runScopedOn(base, sysCtx(tenantId), (db) =>
        tryResolveVaultEntry(db, ref),
      ),
    { label: "vault credential read" },
  );
  if (!entry) return null;
  if (entry.kind === "google_oauth" || entry.kind === "mcp_oauth") {
    const id = readVaultRefId(ref);
    if (id === null) return null;
    const value =
      entry.kind === "mcp_oauth"
        ? await ensureFreshMcpAccessToken(sysCtx(tenantId), id, base)
        : await ensureFreshGoogleAccessToken(sysCtx(tenantId), id, base);
    return { value, kind: entry.kind, paramName: entry.paramName };
  }
  if (secretTypeGrant(entry.kind)) {
    const id = readVaultRefId(ref);
    if (id === null) return null;
    const value = await ensureAccessToken(sysCtx(tenantId), id, base);
    if (value === null) return null;
    return {
      value,
      kind: entry.kind,
      paramName: entry.paramName,
      tokenPrefix: entry.tokenPrefix,
      renew: (rejected) =>
        ensureAccessToken(sysCtx(tenantId), id, base, { rejected }),
    };
  }
  return typeof entry.secret === "string"
    ? { value: entry.secret, kind: entry.kind, paramName: entry.paramName }
    : null;
}

// The injectable string alone, for callers that apply their own injection rule. null when the
// entry is missing, pending, or does not hold a string secret.
export async function resolveInjectableCredential(
  base: PrismaClient,
  tenantId: bigint,
  ref: string,
): Promise<string | null> {
  const entry = await resolveInjectableCredentialEntry(base, tenantId, ref);
  return entry?.value ?? null;
}

// A token other than `rejected`, for a caller that resolved only the value and got a 401 with it. Null
// when the entry is not of a kind that obtains its own token, so no caller has to ask which it is.
export async function renewInjectableCredential(
  base: PrismaClient,
  tenantId: bigint,
  ref: string,
  rejected: string,
): Promise<string | null> {
  const id = readVaultRefId(ref);
  return id === null
    ? null
    : ensureAccessToken(sysCtx(tenantId), id, base, { rejected });
}

// The fields of a `multi_field` credential, for an HTTP tool's `{{secret.<field>}}`. Null when the
// entry is missing, pending, of another kind, or holds anything but string fields: a field that
// resolves nothing is reported by the tool, so a malformed value must not pass as an empty one.
export async function resolveCredentialFields(
  base: PrismaClient,
  tenantId: bigint,
  ref: string,
): Promise<Record<string, string> | null> {
  const entry = await retryWhileTransactionNeverStarted(
    () =>
      runScopedOn(base, sysCtx(tenantId), (db) =>
        tryResolveVaultEntry(db, ref),
      ),
    { label: "vault credential read" },
  );
  if (!entry || !secretTypeHasOperatorFields(entry.kind)) return null;
  return storedOperatorFields(entry.secret);
}

// A `google_oauth` credential's fresh access token and the Google account it is connected to (the
// consent's verified email, lowercased, null when it holds none), from ONE read of the entry. A
// reconnect through OAuth can put another account under the same reference, so a booking records
// the account, and it has to be the account the token belongs to. Null when the entry is missing or
// of another kind.
export async function resolveGoogleCredentialAccess(
  base: PrismaClient,
  tenantId: bigint,
  ref: string,
): Promise<{
  token: string;
  account: string | null;
  subject: string | null;
  clientId: string;
} | null> {
  const entry = await retryWhileTransactionNeverStarted(
    () =>
      runScopedOn(base, sysCtx(tenantId), (db) =>
        tryResolveVaultEntry(db, ref),
      ),
    { label: "vault credential read" },
  );
  if (entry?.kind !== "google_oauth") return null;
  const id = readVaultRefId(ref);
  if (id === null) return null;
  const { accessToken, email, sub, clientId } = await ensureFreshGoogleAccess(
    sysCtx(tenantId),
    id,
    base,
  );
  return { token: accessToken, account: email, subject: sub, clientId };
}
