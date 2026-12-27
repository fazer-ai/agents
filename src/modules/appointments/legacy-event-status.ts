import type { PrismaClient } from "@/../generated/prisma/client";
import { assertSafeOutboundUrl } from "@/lib/ssrf";
import type { TenantContext } from "@/lib/tenancy";
import { parseStartMs } from "@/modules/appointments/context";
import type { EventStatus } from "@/modules/appointments/reminders";
import { ensureFreshGoogleAccessToken } from "@/modules/vault/google-oauth";
import { readVaultRefId } from "@/modules/vault/service";

// The reminder's live check for the legacy Google Calendar integration, over the REST API.

const GCAL_ORIGIN = "https://www.googleapis.com/calendar/v3";
const FETCH_TIMEOUT_MS = 10_000;

const sysCtx = (tenantId: bigint): TenantContext => ({
  tenantId,
  userId: null,
  role: "TENANT_ADMIN",
});

// Best-effort GET of the event (status/summary/start) to decide whether a reminder is still warranted.
// Returns undefined when the token/event cannot be resolved (a transient error); the caller then
// nudges anyway (a redundant reminder beats a missed one). Anti-SSRF on the fixed Google origin.
export async function fetchLegacyEventStatus(
  tenantId: bigint,
  credentialRef: string,
  calendarId: string,
  eventId: string,
  base: PrismaClient,
): Promise<EventStatus | undefined> {
  const entryId = readVaultRefId(credentialRef);
  if (entryId === null) return undefined;
  let token: string;
  try {
    token = await ensureFreshGoogleAccessToken(sysCtx(tenantId), entryId, base);
  } catch {
    return undefined;
  }
  const url = `${GCAL_ORIGIN}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?fields=status,summary,start`;
  await assertSafeOutboundUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "agents",
      },
      redirect: "error",
      signal: ctrl.signal,
    });
    if (res.status === 404 || res.status === 410)
      return { notFound: true, startISO: null, summary: "" };
    if (res.status < 200 || res.status >= 300) return undefined;
    const data = (await res.json()) as Record<string, unknown>;
    const start = (data.start ?? {}) as { dateTime?: unknown; date?: unknown };
    const startStr =
      typeof start.dateTime === "string"
        ? start.dateTime
        : typeof start.date === "string"
          ? start.date
          : null;
    return {
      cancelled: data.status === "cancelled",
      startISO:
        startStr && !Number.isNaN(parseStartMs(startStr)) ? startStr : null,
      summary: typeof data.summary === "string" ? data.summary : "",
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
