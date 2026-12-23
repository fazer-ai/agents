import type { PrismaClient } from "@/../generated/prisma/client";
import {
  cancelAppointmentRecord,
  recordAppointment,
} from "@/modules/appointments/record";
import type { GoogleMcpUsageEvent } from "@/modules/integrations/google-mcp/usage";
import { googleCalendarMcpToolpack } from "@/modules/integrations/toolpacks/google-calendar-mcp";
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
  ctx: (
    over?: Partial<ToolpackCtx> & {
      account?: string | null;
      subject?: string | null;
    },
  ) => ToolpackCtx;
  tool: (
    name: string,
    config?: Record<string, unknown>,
    over?: Partial<ToolpackCtx> & {
      account?: string | null;
      subject?: string | null;
    },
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
    catalogType: "GOOGLE_CALENDAR_MCP",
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
    googleAccount?: string | null;
    googleSubject?: string | null;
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
      googleAccount: a.googleAccount ?? null,
      googleSubject: a.googleSubject ?? null,
      base: opts.db,
    });
  // `account` is the Google account the credential is connected to: the token comes from the ctx's
  // own `resolveCredential` (a test that replaces it still decides the bearer), paired with it.
  const ctx = (
    over: Partial<ToolpackCtx> & {
      account?: string | null;
      subject?: string | null;
    } = {},
  ): ToolpackCtx => {
    const { account = "clinica@example.com", subject = null, ...rest } = over;
    const built: ToolpackCtx = {
      tenantId: opts.tenantId,
      base: opts.db,
      threadId,
      contactDbId,
      resolveCredential: async () => "tok_live",
      assertSafe: async () => undefined,
      readContactEmail: async () => "ana@example.com",
      fetchImpl: fake.fetchImpl,
      onGoogleMcpUsage: (_ref, ev) => usage.push(ev),
      appointmentBooked: async (a) => {
        await record(a);
      },
      cancelAppointment: async (eventId, o) => {
        await cancelAppointmentRecord(
          opts.tenantId,
          eventId,
          opts.db,
          undefined,
          o?.unconfirmed,
        );
      },
      ...rest,
    };
    if (!rest.resolveGoogleAccess) {
      built.resolveGoogleAccess = async (ref) => {
        const token = await built.resolveCredential(ref);
        return token ? { token, account, subject, clientId: "client" } : null;
      };
    }
    return built;
  };
  return {
    fake,
    usage,
    threadId,
    contactDbId,
    ctx,
    tool: (name, config = {}, over = {}) =>
      googleCalendarMcpToolpack.build(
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
        // The account `ctx` answers for by default: a booking of today's names the one it was made with.
        googleAccount: "clinica@example.com",
      });
    },
  };
}
