import { describe, expect, test } from "bun:test";
import type { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import {
  type CalendarListDeps,
  listCredentialCalendarsOverMcp,
  mapCalendarListResponse,
} from "@/modules/integrations/google-calendar-mcp.service";
import {
  type FakeGoogleCalendar,
  fakeGoogleCalendar,
} from "../utils/fake-google-calendar-mcp";

const ctx = {
  tenantId: 1n,
  userId: null,
  role: "TENANT_ADMIN",
} as TenantContext;

const noBase = undefined as unknown as PrismaClient;

// Hermetic deps: a connected google_oauth entry, a stub token, the fake Calendar MCP server.
function deps(
  fake: FakeGoogleCalendar,
  over: Partial<CalendarListDeps> = {},
): CalendarListDeps {
  return {
    resolveEntry: async () => ({ kind: "google_oauth" }),
    resolveToken: async () => "tok",
    assertSafe: async () => undefined,
    fetchImpl: fake.fetchImpl,
    onCall: () => undefined,
    ...over,
  };
}

describe("google-calendar.service — mapCalendarListResponse", () => {
  test("maps id/summary/primary/accessRole; summaryOverride wins; bad items skipped", () => {
    const out = mapCalendarListResponse({
      items: [
        {
          id: "a@example.com",
          summary: "Ana",
          primary: true,
          accessRole: "owner",
        },
        {
          id: "b@example.com",
          summary: "Bruno",
          summaryOverride: "Dr. Bruno",
          accessRole: "writer",
        },
        { summary: "no id" },
        "garbage",
      ],
    });
    expect(out).toEqual([
      {
        id: "a@example.com",
        summary: "Ana",
        primary: true,
        accessRole: "owner",
      },
      {
        id: "b@example.com",
        summary: "Dr. Bruno",
        primary: false,
        accessRole: "writer",
      },
    ]);
  });

  test("non-object / missing items → empty", () => {
    expect(mapCalendarListResponse(null)).toEqual([]);
    expect(mapCalendarListResponse({})).toEqual([]);
  });
});

describe("google-calendar.service — listCredentialCalendarsOverMcp", () => {
  test("lists through list_calendars on the MCP server, never the Calendar REST API", async () => {
    const fake = fakeGoogleCalendar({
      calendars: [
        { id: "a@example.com", summary: "Me", timeZone: "America/Sao_Paulo" },
      ],
    });
    const calls: string[] = [];
    const out = await listCredentialCalendarsOverMcp(
      ctx,
      "vault:464",
      noBase,
      deps(fake, { onCall: (r) => calls.push(`${r.tool}:${r.outcome}`) }),
    );
    expect(out).toEqual([
      { id: "a@example.com", summary: "Me", primary: false, accessRole: "" },
    ]);
    expect(fake.callsTo("list_calendars")).toHaveLength(1);
    expect(fake.foreign).toEqual([]);
    expect(calls).toEqual(["list_calendars:ok"]);
  });

  test("follows the next page token", async () => {
    const calendars = Array.from({ length: 260 }, (_, i) => ({
      id: `c${i}@example.com`,
      summary: `C${i}`,
      timeZone: "UTC",
    }));
    const fake = fakeGoogleCalendar({ calendars });
    const out = await listCredentialCalendarsOverMcp(
      ctx,
      "vault:464",
      noBase,
      deps(fake),
    );
    expect(out).toHaveLength(260);
    expect(fake.callsTo("list_calendars")).toHaveLength(2);
  });

  test("a non-google credential is rejected", async () => {
    await expect(
      listCredentialCalendarsOverMcp(ctx, "vault:464", noBase, {
        resolveEntry: async () => ({ kind: "asaas" }),
      }),
    ).rejects.toThrow(/not a connected Google account/i);
  });

  test("a missing / other-tenant credential is rejected", async () => {
    await expect(
      listCredentialCalendarsOverMcp(ctx, "vault:999", noBase, {
        resolveEntry: async () => null,
      }),
    ).rejects.toThrow(/not found/i);
  });

  test("a refusal from Google is surfaced as an error naming what failed", async () => {
    const fake = fakeGoogleCalendar();
    fake.refuse = () => ({ http: 403, body: {} });
    await expect(
      listCredentialCalendarsOverMcp(ctx, "vault:464", noBase, deps(fake)),
    ).rejects.toThrow(/could not list the calendars \(forbidden\)/);
  });
});
