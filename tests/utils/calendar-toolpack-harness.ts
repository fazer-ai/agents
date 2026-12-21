import type { PrismaClient } from "@/../generated/prisma/client";
import {
  cancelAppointmentRecord,
  recordAppointment,
} from "@/modules/appointments/record";
import type { GoogleMcpUsageEvent } from "@/modules/integrations/google-mcp/usage";
import { googleCalendarToolpack } from "@/modules/integrations/toolpacks/google-calendar";
import type {
  IntegrationSelection,
  ToolpackCtx,
} from "@/modules/integrations/toolpacks/types";
import {
  type FakeEvent,
  type FakeGoogleCalendar,
  fakeGoogleCalendar,
} from "./fake-google-calendar-mcp";

// One customer's conversation driving the Calendar toolpack against the fake Google Calendar: the
// record closures write what prepare.ts's do, with the contact bound from the trusted context, so
// the ownership the tools check is the real table on the test database.

export interface CalendarHarness {
  fake: FakeGoogleCalendar;
  usage: GoogleMcpUsageEvent[];
  threadId: string;
  contactDbId: bigint | null;
  ctx: (over?: Partial<ToolpackCtx>) => ToolpackCtx;
  tool: (
    name: string,
    config?: Record<string, unknown>,
    over?: Partial<ToolpackCtx>,
  ) => {
    invoke: (args: Record<string, unknown>) => Promise<unknown>;
    description: string;
    schema: unknown;
  };
  // Makes an event already in the fake this conversation's appointment, as a booking through the
  // tool would have: through `vault:1`, the credential `tool` builds with, unless another is named.
  own: (ev: FakeEvent, credentialRef?: string) => Promise<void>;
}

export function calendarSel(
  over: Partial<IntegrationSelection> = {},
): IntegrationSelection {
  return {
    instanceId: 1n,
    catalogType: "GOOGLE_CALENDAR",
    config: {},
    credentialRef: "vault:1",
    enabledTools: [],
    ...over,
  };
}

let threadSeq = 0;

export function calendarHarness(opts: {
  tenantId: bigint;
  db: PrismaClient;
  contactDbId?: bigint | null;
  fake?: FakeGoogleCalendar;
}): CalendarHarness {
  const fake = opts.fake ?? fakeGoogleCalendar();
  const usage: GoogleMcpUsageEvent[] = [];
  const contactDbId = opts.contactDbId === undefined ? 7n : opts.contactDbId;
  threadSeq += 1;
  const threadId = `${opts.tenantId}:1:${process.pid}${threadSeq}`;
  const record = (a: {
    eventId: string;
    startISO: string;
    summary?: string | null;
    calendarId?: string | null;
    calendarLabel?: string | null;
    credentialRef?: string | null;
  }) =>
    recordAppointment({
      tenantId: opts.tenantId,
      threadId,
      externalId: a.eventId,
      startISO: a.startISO,
      summary: a.summary ?? null,
      calendarId: a.calendarId ?? null,
      calendarLabel: a.calendarLabel ?? null,
      contactId: contactDbId,
      credentialRef: a.credentialRef ?? null,
      base: opts.db,
    });
  const ctx = (over: Partial<ToolpackCtx> = {}): ToolpackCtx => ({
    tenantId: opts.tenantId,
    base: opts.db,
    threadId,
    contactDbId,
    resolveCredential: async () => "tok_live",
    resolveCredentialAccount: async () => "clinica@example.com",
    assertSafe: async () => undefined,
    readContactEmail: async () => "ana@example.com",
    fetchImpl: fake.fetchImpl,
    onGoogleMcpUsage: (_ref, ev) => usage.push(ev),
    appointmentBooked: async (a) => {
      await record(a);
    },
    cancelAppointment: async (eventId) => {
      await cancelAppointmentRecord(opts.tenantId, eventId, opts.db);
    },
    ...over,
  });
  return {
    fake,
    usage,
    threadId,
    contactDbId,
    ctx,
    tool: (name, config = {}, over = {}) =>
      googleCalendarToolpack.build(
        calendarSel({
          enabledTools: [name],
          config: { calendarIds: ["primary"], ...config },
        }),
        ctx(over),
      )[0] as unknown as ReturnType<CalendarHarness["tool"]>,
    own: async (ev, credentialRef = "vault:1") => {
      await record({
        eventId: ev.id,
        startISO: ev.start.dateTime ?? ev.start.date ?? "",
        summary: ev.summary,
        calendarId: ev.calendarId,
        credentialRef,
      });
    },
  };
}
