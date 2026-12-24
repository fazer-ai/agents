import { AppError } from "@/lib/errors";
import type { ScopedDb } from "@/lib/tenancy";
import {
  isGoogleCalendar,
  LEGACY_CALENDAR_TYPE,
} from "./google-calendar-paths";

// The two Google Calendar integrations give the agent the same six tool names, and only one set would
// reach it. A disabled integration counts: enabling it later passes through no agent's save. The rows
// are locked so a switch of one of them (calendar-switch.ts) cannot land between this read and the
// grants' write. `agentId` names the agent whose tools are being replaced, so the refusal can say which
// of the two it already has; asked before its grants are written.
export async function assertOneCalendarPath(
  db: ScopedDb,
  integrationIds: bigint[],
  agentId?: bigint,
): Promise<void> {
  if (integrationIds.length < 2) return;
  const rows = await db.$queryRaw<
    Array<{ id: bigint; name: string; catalog_type: string }>
  >`
    SELECT id, name, catalog_type FROM integration_instances
    WHERE id = ANY(${integrationIds}) ORDER BY id FOR SHARE`;
  const calendars = rows.filter((r) => isGoogleCalendar(r.catalog_type));
  const ofLegacy = calendars.filter(
    (r) => r.catalog_type === LEGACY_CALENDAR_TYPE,
  );
  const ofCurrent = calendars.filter(
    (r) => r.catalog_type !== LEGACY_CALENDAR_TYPE,
  );
  if (!ofLegacy[0] || !ofCurrent[0]) return;
  const held =
    agentId === undefined
      ? []
      : await db.agentToolSelection.findMany({
          where: {
            agentId,
            integrationInstanceId: { in: calendars.map((r) => r.id) },
          },
          select: { integrationInstanceId: true },
        });
  const has = new Set(held.map((h) => h.integrationInstanceId));
  const heldLegacy = ofLegacy.find((r) => has.has(r.id));
  const heldCurrent = ofCurrent.find((r) => has.has(r.id));
  const legacy = (heldLegacy ?? ofLegacy[0]).name;
  const current = (heldCurrent ?? ofCurrent[0]).name;
  // The field tells the console this 409 from the one that says the agent was changed elsewhere.
  if (heldLegacy && !heldCurrent)
    throw new AppError(
      `an agent uses one Google Calendar integration at a time: this one already uses "${legacy}" (legacy) and cannot use "${current}" as well. Remove one of them from the agent, or switch the legacy one with integration_switch`,
      409,
      "errors.agentHasLegacyCalendar",
      { legacy, current },
      "grants",
    );
  if (heldCurrent && !heldLegacy)
    throw new AppError(
      `an agent uses one Google Calendar integration at a time: this one already uses "${current}" and cannot use "${legacy}" (legacy) as well. Remove one of them from the agent, or switch the legacy one with integration_switch`,
      409,
      "errors.agentHasCurrentCalendar",
      { legacy, current },
      "grants",
    );
  throw new AppError(
    `an agent uses one Google Calendar integration at a time: this one would have "${legacy}" (legacy) and "${current}". Remove one of them from the agent, or switch the legacy one with integration_switch`,
    409,
    "errors.agentTwoCalendarIntegrations",
    { legacy, current },
    "grants",
  );
}
