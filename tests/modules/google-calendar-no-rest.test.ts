import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import type { TenantContext } from "@/lib/tenancy";
import { dbProbeFailed } from "@/tests/db-gate";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";
import { calendarHarness } from "../utils/calendar-toolpack-harness";
import { fakeGoogleCalendar } from "../utils/fake-google-calendar-mcp";

// Every path that reads or writes Google Calendar goes through the Calendar MCP server. The eight
// paths below run against one fake server installed as the process's fetch, which records every
// request it sees, so a call that left for the REST API (www.googleapis.com/calendar/v3) by any
// route, the default fetch included, is in `requests` and fails the last assertion.

const BunRequest = (globalThis as unknown as { BunRequest: typeof Request })
  .BunRequest;

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

setupPrismaMock();

const verify = await import("@/modules/api-keys/verify");
const realVerify = { ...verify };
mock.module("@/modules/api-keys/verify", () => ({
  ...realVerify,
  verifyApiKey: (token: string) => realVerify.verifyApiKey(token, app),
}));

const calendarService = await import(
  "@/modules/integrations/google-calendar-mcp.service"
);
const realCalendarService = { ...calendarService };
mock.module("@/modules/integrations/google-calendar-mcp.service", () => ({
  ...realCalendarService,
  listCredentialCalendarsOverMcp: (ctx: TenantContext, ref: string) =>
    realCalendarService.listCredentialCalendarsOverMcp(ctx, ref, app),
}));

const keys = await import("@/modules/api-keys/service");
const { recordAppointment } = await import("@/modules/appointments/record");
const { appointmentReminderHandler } = await import(
  "@/modules/appointments/reminders"
);
const server = (await import("@/app")).default;

const REST = /^https:\/\/www\.googleapis\.com\/calendar/;
const DAY = "2099-06-22";
const at = (hm: string) => `${DAY}T${hm}:00-03:00`;

const google = fakeGoogleCalendar({
  calendars: [{ id: "primary", summary: "Me", timeZone: "America/Sao_Paulo" }],
});
// Every URL any code in this file fetched, whoever passed it.
const requests: string[] = [];
const realFetch = globalThis.fetch;
const privateBefore = config.ssrf.allowPrivateTargets;
let tenantId = 0n;
let credentialRef = "";
let apiToken = "";
const paths = new Set<string>();

beforeAll(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(String(input instanceof Request ? input.url : input));
    return google.fetchImpl(input, init);
  }) as typeof fetch;
  config.ssrf.allowPrivateTargets = true;
  if (!dbUp) return;
  tenantId = (
    await suDb.tenant.create({
      data: { name: "GCAL-NOREST", slug: `gcal-norest-${process.pid}` },
    })
  ).id;
  const entry = await suDb.vaultEntry.create({
    data: {
      tenantId,
      name: "google",
      kind: "google_oauth",
      secret: encryptJson({
        clientId: "c",
        clientSecret: "s",
        accessToken: "fresh",
        refreshToken: "r",
        expiresAt: Date.now() + 3_600_000,
      }),
    },
    select: { id: true },
  });
  credentialRef = `vault:${entry.id}`;
  apiToken = (
    await keys.createApiKey(
      { tenantId, userId: 9532n, role: "TENANT_ADMIN" },
      { displayName: "calendar key" },
      appDb,
    )
  ).token;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  config.ssrf.allowPrivateTargets = privateBefore;
  mock.module("@/modules/api-keys/verify", () => realVerify);
  mock.module(
    "@/modules/integrations/google-calendar-mcp.service",
    () => realCalendarService,
  );
  if (!dbUp) return;
  await suDb.apiKey.deleteMany({ where: { tenantId } });
  await suDb.tenant.delete({ where: { id: tenantId } });
});

describe.skipIf(!dbUp)(
  "Google Calendar is reached only through its MCP server",
  () => {
    test("the six calendar_* tools", async () => {
      const h = calendarHarness({ tenantId, db: appDb, fake: google });
      const tool = (name: string) =>
        h.tool(name, { createMeetLink: false }, { fetchImpl: undefined });
      await tool("calendar_check_availability").invoke({
        timeMin: at("09:00"),
        timeMax: at("12:00"),
      });
      paths.add("calendar_check_availability");
      const created = JSON.parse(
        (await tool("calendar_create_event").invoke({
          summary: "Consulta",
          start: at("10:00"),
          end: at("11:00"),
        })) as string,
      ) as { id: string };
      paths.add("calendar_create_event");
      await tool("calendar_list_events").invoke({});
      paths.add("calendar_list_events");
      await tool("calendar_update_event").invoke({
        eventId: created.id,
        summary: "Retorno",
      });
      paths.add("calendar_update_event");
      await tool("calendar_confirm_appointment").invoke({
        eventId: created.id,
      });
      paths.add("calendar_confirm_appointment");
      await tool("calendar_cancel_event").invoke({ eventId: created.id });
      paths.add("calendar_cancel_event");
      expect(google.callsTo("create_event")).toHaveLength(1);
      expect(google.callsTo("update_event")).toHaveLength(3);
    });

    test("the APPOINTMENT_REMINDER handler", async () => {
      await recordAppointment({
        tenantId,
        threadId: `${tenantId}:1:1`,
        externalId: "evt-gone",
        startISO: at("10:00"),
        calendarId: "primary",
        googlePath: "mcp",
        base: appDb,
      });
      const row = await suDb.schedulerJob.create({
        data: {
          tenantId,
          kind: "APPOINTMENT_REMINDER",
          dedupeKey: "reminder:no-rest:60",
          status: "CLAIMED",
          runAt: new Date(),
          payload: {
            threadId: `${tenantId}:1:1`,
            eventId: "evt-gone",
            calendarId: "primary",
            credentialRef,
            startISO: at("10:00"),
            isLast: true,
          },
        },
      });
      const before = google.callsTo("get_event").length;
      const out = await appointmentReminderHandler(
        {
          id: row.id,
          tenantId,
          kind: "APPOINTMENT_REMINDER",
          payload: row.payload as Record<string, unknown>,
          attempts: 0,
          claimSeq: row.claimSeq,
        },
        appDb,
      );
      paths.add("APPOINTMENT_REMINDER");
      expect(out).toEqual({ outcome: "done" });
      expect(google.callsTo("get_event").slice(before)).toHaveLength(1);
    });

    test("the calendar picker route, GET /v1/integrations/google/calendars", async () => {
      const res = await server.handle(
        new BunRequest(
          `http://localhost/api/v1/integrations/google/calendars?credentialRef=${credentialRef}&catalogType=GOOGLE_CALENDAR_MCP`,
          {
            headers: {
              "accept-language": "en",
              authorization: `Bearer ${apiToken}`,
            },
          },
        ),
      );
      paths.add("GET /v1/integrations/google/calendars");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { calendars: { id: string }[] };
      expect(body.calendars.map((c) => c.id)).toEqual(["primary"]);
      expect(google.callsTo("list_calendars")).toHaveLength(1);
    });

    test("none of the eight left for www.googleapis.com/calendar", () => {
      expect([...paths].sort()).toEqual(
        [
          "APPOINTMENT_REMINDER",
          "GET /v1/integrations/google/calendars",
          "calendar_cancel_event",
          "calendar_check_availability",
          "calendar_confirm_appointment",
          "calendar_create_event",
          "calendar_list_events",
          "calendar_update_event",
        ].sort(),
      );
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.filter((u) => REST.test(u))).toEqual([]);
      expect(
        requests.filter(
          (u) => !u.startsWith("https://calendarmcp.googleapis.com/mcp/"),
        ),
      ).toEqual([]);
    });
  },
);
