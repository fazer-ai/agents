import { AppError } from "@/lib/errors";
import type { ScopedDb } from "@/lib/tenancy";
import {
  isGoogleCalendar,
  LEGACY_CALENDAR_TYPE,
} from "./google-calendar-paths";

// The two Google Calendar integrations give the agent the same six tool names, and only one set would
// reach it. A disabled integration counts: enabling it later passes through no agent's save. The rows
// are locked so a switch of one of them (calendar-switch.ts) cannot land between this read and the
// grants' write.
export async function assertOneCalendarPath(
  db: ScopedDb,
  integrationIds: bigint[],
): Promise<void> {
  if (integrationIds.length < 2) return;
  const rows = await db.$queryRaw<
    Array<{ name: string; catalog_type: string }>
  >`
    SELECT name, catalog_type FROM integration_instances
    WHERE id = ANY(${integrationIds}) ORDER BY id FOR SHARE`;
  const calendars = rows.filter((r) => isGoogleCalendar(r.catalog_type));
  const legacy = calendars.find((r) => r.catalog_type === LEGACY_CALENDAR_TYPE);
  const current = calendars.find(
    (r) => r.catalog_type !== LEGACY_CALENDAR_TYPE,
  );
  if (!legacy || !current) return;
  throw new AppError(
    `an agent uses one Google Calendar integration at a time: this one would have "${legacy.name}" (legacy) and "${current.name}". Remove one of them from the agent, or switch the legacy one with integration_switch`,
    409,
    "errors.agentTwoCalendarIntegrations",
    { legacy: legacy.name, current: current.name },
  );
}
