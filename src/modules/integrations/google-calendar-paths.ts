// Google Calendar has two integrations with the same six tools: the legacy one, over the REST API,
// and the one over Google's Calendar MCP server. This names them, for everything that treats either
// as "the calendar" or has to tell them apart. Pure: the console reads it too.

export const LEGACY_CALENDAR_TYPE = "GOOGLE_CALENDAR";
export const MCP_CALENDAR_TYPE = "GOOGLE_CALENDAR_MCP";
export type CalendarType =
  | typeof LEGACY_CALENDAR_TYPE
  | typeof MCP_CALENDAR_TYPE;

// What an appointment's record keeps (`appointments.google_path`): the integration that last wrote it.
export type GoogleCalendarPath = "rest" | "mcp";

export function calendarPathOf(catalogType: string): GoogleCalendarPath | null {
  if (catalogType === LEGACY_CALENDAR_TYPE) return "rest";
  return catalogType === MCP_CALENDAR_TYPE ? "mcp" : null;
}

export function isGoogleCalendar(catalogType: string): boolean {
  return calendarPathOf(catalogType) !== null;
}

// The integration the switch turns this one into, or null for one that has no other.
export function otherCalendarType(catalogType: string): string | null {
  const path = calendarPathOf(catalogType);
  if (path === null) return null;
  return path === "rest" ? MCP_CALENDAR_TYPE : LEGACY_CALENDAR_TYPE;
}
