import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  callGoogleMcpTool,
  type GoogleMcpCallRecord,
} from "@/modules/integrations/google-mcp/client";
import { recordGoogleMcpUsage } from "@/modules/integrations/google-mcp/usage";
import {
  askToReconnect,
  ensureFreshGoogleAccessToken,
} from "@/modules/vault/google-oauth";
import { readVaultRefId, tryResolveVaultEntry } from "@/modules/vault/service";

// Lists the calendars a connected google_oauth credential can see, so the integration modal lets the
// operator PICK which agendas the agent may operate on (instead of typing opaque calendar ids) and
// captures their friendly names for the tool descriptions. Read-only, through Google's Calendar MCP
// server (list_calendars); the bearer is resolved by reference from the vault (never the secret to
// the client), tenant-scoped via RLS.

const TIMEOUT_MS = 12_000;
const MAX_RESPONSE_CHARS = 500_000;
// list_calendars pages at 250; four pages is a thousand calendars, past what a picker can show.
const MAX_PAGES = 4;

export interface CalendarListItem {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
}

// Pure projection of a list_calendars answer (`{calendars: [...]}`) → the slim shape the UI
// consumes. list_calendars says neither which calendar is the account's primary nor the access
// role, so those two read false and "". Exported for hermetic tests.
export function mapCalendarListResponse(json: unknown): CalendarListItem[] {
  const items =
    json &&
    typeof json === "object" &&
    Array.isArray((json as { items?: unknown }).items)
      ? ((json as { items: unknown[] }).items as unknown[])
      : json &&
          typeof json === "object" &&
          Array.isArray((json as { calendars?: unknown }).calendars)
        ? ((json as { calendars: unknown[] }).calendars as unknown[])
        : [];
  const out: CalendarListItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    if (typeof c.id !== "string") continue;
    const summary =
      typeof c.summaryOverride === "string" && c.summaryOverride.trim()
        ? c.summaryOverride
        : typeof c.summary === "string"
          ? c.summary
          : c.id;
    out.push({
      id: c.id,
      summary,
      primary: c.primary === true,
      accessRole: typeof c.accessRole === "string" ? c.accessRole : "",
    });
  }
  return out;
}

export interface CalendarListDeps {
  // Resolves the credential entry (default: tenant-scoped vault read). Returns { kind } | null.
  resolveEntry?: (ref: string) => Promise<{ kind: string } | null>;
  // Returns a fresh google_oauth access token for the entry id (default: ensureFreshGoogleAccessToken).
  resolveToken?: (entryId: bigint) => Promise<string>;
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<unknown>;
  onCall?: (record: GoogleMcpCallRecord) => void;
}

// Resolves and lists the calendars for a credential ref. Throws when the ref is missing, not this
// tenant's (RLS → null), not a google_oauth entry, or malformed. The deps make it hermetically testable.
export async function listCredentialCalendarsOverMcp(
  ctx: TenantContext,
  credentialRef: string,
  base: PrismaClient = basePrisma,
  deps: CalendarListDeps = {},
): Promise<CalendarListItem[]> {
  const resolveEntry =
    deps.resolveEntry ??
    ((ref: string) =>
      runScopedOn(base, ctx, (db) => tryResolveVaultEntry(db, ref)));
  const entry = await resolveEntry(credentialRef);
  if (!entry)
    throw new NotFoundError(
      "Credential not found.",
      "errors.googleCredentialNotFound",
    );
  if (entry.kind !== "google_oauth") {
    throw new AppError(
      "Credential is not a connected Google account.",
      400,
      "errors.googleCredentialNotConnected",
    );
  }
  const entryId = readVaultRefId(credentialRef);
  if (entryId === null) {
    throw new AppError(
      "Invalid credential reference.",
      400,
      "errors.invalidCredentialRef",
    );
  }
  const token = deps.resolveToken
    ? await deps.resolveToken(entryId)
    : await ensureFreshGoogleAccessToken(ctx, entryId, base).catch(
        (err: unknown) => {
          throw askToReconnect(err);
        },
      );

  const assertSafe = deps.assertSafe;
  const onCall =
    deps.onCall ??
    ((record: GoogleMcpCallRecord) => {
      const tenantId = ctx.tenantId;
      if (tenantId != null)
        void recordGoogleMcpUsage(tenantId, credentialRef, { record }, base);
    });
  const out: CalendarListItem[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await callGoogleMcpTool({
      product: "calendar",
      tool: "list_calendars",
      args: { pageSize: 250, ...(pageToken ? { pageToken } : {}) },
      token,
      timeoutMs: TIMEOUT_MS,
      cap: MAX_RESPONSE_CHARS,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(assertSafe
        ? {
            assertSafe: async (url: string) => {
              await assertSafe(url);
            },
          }
        : {}),
      onCall,
    });
    if (!res.ok) {
      throw new AppError(
        `Google Calendar could not list the calendars (${res.kind}): ${res.message}`,
        502,
        "errors.integrationHttpError",
        { provider: "Google Calendar", status: res.httpStatus ?? 0 },
      );
    }
    out.push(...mapCalendarListResponse(res.data));
    const next = (res.data as { nextPageToken?: unknown } | null)
      ?.nextPageToken;
    if (typeof next !== "string" || !next) break;
    pageToken = next;
  }
  return out;
}
