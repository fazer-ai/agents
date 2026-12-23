import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { listCredentialCalendarsOverMcp } from "@/modules/integrations/google-calendar-mcp.service";
import { dbProbeFailed } from "@/tests/db-gate";
import { calendarHarness } from "../utils/calendar-toolpack-harness";
import {
  type FakeGoogleCalendar,
  fakeGoogleCalendar,
} from "../utils/fake-google-calendar-mcp";

// The arguments the backend sends, checked against the tool schemas Google's Calendar MCP server
// published (tests/fixtures/google-mcp/calendar-v1self-tools-list.json, recorded from tools/list).
// Every tools/call the code makes in this file is validated: an argument the schema does not
// declare, a required one missing, a value outside an enum, a wrong type, a field Google marks
// read-only, or a time with an offset (the server takes wall clock plus `timeZone`) fails naming
// the tool and the argument. Re-record the fixture when Google changes the server.

const FIXTURE = "tests/fixtures/google-mcp/calendar-v1self-tools-list.json";
const CONTRACT_TOOLS = [
  "list_events",
  "get_event",
  "create_event",
  "update_event",
  "list_calendars",
];

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  readOnly?: boolean;
  $ref?: string;
  $defs?: Record<string, Schema>;
};

const recorded = (await Bun.file(FIXTURE).json()) as {
  body: {
    result: { tools: { name: string; inputSchema: Schema }[] };
  };
};
const schemas = new Map(
  recorded.body.result.tools.map((t) => [t.name, t.inputSchema]),
);

const OFFSET = /(Z|[+-]\d\d:\d\d)$/;

// The violations of `value` against `schema`, each as "<path>: <reason>".
function violations(
  value: unknown,
  schema: Schema,
  root: Schema,
  path: string,
): string[] {
  if (schema.$ref) {
    const name = schema.$ref.replace("#/$defs/", "");
    const def = root.$defs?.[name];
    if (!def) return [`${path}: unresolvable ${schema.$ref}`];
    return violations(value, def, root, path);
  }
  if (schema.readOnly) return [`${path}: read-only in Google's schema`];
  if (schema.enum && !schema.enum.includes(value)) {
    return [`${path}: ${JSON.stringify(value)} is not in the enum`];
  }
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return [`${path}: not an object`];
      }
      const obj = value as Record<string, unknown>;
      const out: string[] = [];
      for (const req of schema.required ?? []) {
        if (obj[req] === undefined) out.push(`${path}.${req}: required`);
      }
      for (const [key, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        const prop = schema.properties?.[key];
        if (!prop) {
          out.push(`${path}.${key}: not declared by the schema`);
          continue;
        }
        out.push(...violations(v, prop, root, `${path}.${key}`));
      }
      return out;
    }
    case "array":
      if (!Array.isArray(value)) return [`${path}: not an array`];
      return value.flatMap((v, i) =>
        schema.items ? violations(v, schema.items, root, `${path}[${i}]`) : [],
      );
    case "string":
      return typeof value === "string" ? [] : [`${path}: not a string`];
    case "integer":
      return Number.isInteger(value) ? [] : [`${path}: not an integer`];
    case "boolean":
      return typeof value === "boolean" ? [] : [`${path}: not a boolean`];
    default:
      return [];
  }
}

function contractBreaks(fake: FakeGoogleCalendar): string[] {
  return fake.calls.flatMap((c) => {
    const schema = schemas.get(c.tool);
    if (!schema) return [`${c.tool}: not a tool Google's server publishes`];
    const out = violations(c.args, schema, schema, c.tool);
    // Measured live: with `timeZone` the server drops the offset and reads the wall clock, so the
    // repeated hour of a DST fallback lands on its first occurrence. Every time goes with its own
    // offset and the call carries no `timeZone`.
    for (const k of ["startTime", "endTime"]) {
      const v = c.args[k];
      if (typeof v === "string" && !OFFSET.test(v)) {
        out.push(`${c.tool}.${k}: ${v} carries no offset`);
      }
    }
    if (
      "timeZone" in c.args &&
      ("startTime" in c.args || "endTime" in c.args)
    ) {
      out.push(`${c.tool}: a timeZone would make Google drop the offset`);
    }
    return out;
  });
}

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
let tenantId = 0n;

beforeAll(async () => {
  if (!dbUp) return;
  tenantId = (
    await suDb.tenant.create({
      data: { name: "GCAL-CONTRACT", slug: `gcal-contract-${process.pid}` },
    })
  ).id;
});

afterAll(async () => {
  if (!dbUp) return;
  await suDb.tenant.delete({ where: { id: tenantId } });
});

const DAY = "2099-06-22";
const at = (hm: string) => `${DAY}T${hm}:00-03:00`;

describe("the recorded Calendar MCP schemas", () => {
  test("cover every tool the backend calls", () => {
    for (const name of CONTRACT_TOOLS) {
      expect([name, schemas.has(name)]).toEqual([name, true]);
    }
  });

  test("the validator refuses what it should (an undeclared argument, a missing required one, a bad enum)", () => {
    const fake = fakeGoogleCalendar();
    fake.calls.push(
      {
        url: "",
        authorization: "",
        headers: new Headers(),
        tool: "get_event",
        args: { calendarId: "x" },
      },
      {
        url: "",
        authorization: "",
        headers: new Headers(),
        tool: "list_events",
        args: { timeZone: "UTC", colour: "red" },
      },
      {
        url: "",
        authorization: "",
        headers: new Headers(),
        tool: "update_event",
        args: { eventId: "e", notificationLevel: "LOUD" },
      },
    );
    expect(contractBreaks(fake)).toEqual([
      "get_event.eventId: required",
      "list_events.colour: not declared by the schema",
      'update_event.notificationLevel: "LOUD" is not in the enum',
    ]);
  });
});

describe.skipIf(!dbUp)(
  "every call the backend makes fits Google's schema",
  () => {
    test("the six tools across their branches", async () => {
      const fake = fakeGoogleCalendar();
      const h = calendarHarness({ tenantId, db: appDb, fake });
      fake.addEvent({ start: at("08:00"), end: at("09:00") });
      fake.addEvent({
        calendarId: "feriados",
        start: at("13:00"),
        end: at("14:00"),
      });
      const cfg = {
        inviteCustomer: "contact",
        blockingCalendarIds: ["feriados"],
        slotDurationMinutes: 60,
        slotGranularityMinutes: 60,
      };
      await h.tool("calendar_check_availability", cfg).invoke({
        timeMin: at("08:00"),
        timeMax: at("18:00"),
      });
      const created = JSON.parse(
        (await h.tool("calendar_create_event", cfg).invoke({
          summary: "Consulta",
          description: "Retorno",
          start: at("10:00"),
          end: at("11:00"),
        })) as string,
      ) as { id: string };
      await h.tool("calendar_list_events", cfg).invoke({});
      await h.tool("calendar_update_event", cfg).invoke({
        eventId: created.id,
        start: at("15:00"),
        end: at("16:00"),
        summary: "Consulta (remarcada)",
      });
      await h.tool("calendar_confirm_appointment", cfg).invoke({
        eventId: created.id,
      });
      await h
        .tool("calendar_cancel_event", cfg)
        .invoke({ eventId: created.id });
      // The fallbacks a refusal takes: the create without the guest, the cancel without the removal.
      fake.refuse = (tool, args) =>
        (tool === "create_event" && Array.isArray(args.attendees)) ||
        (tool === "update_event" && Array.isArray(args.removedAttendeeEmails))
          ? "approval"
          : null;
      const second = JSON.parse(
        (await h.tool("calendar_create_event", cfg).invoke({
          summary: "Consulta",
          start: at("16:00"),
          end: at("17:00"),
        })) as string,
      ) as { id: string };
      await h.tool("calendar_cancel_event", cfg).invoke({ eventId: second.id });
      const used = new Set(fake.calls.map((c) => c.tool));
      for (const name of [
        "list_events",
        "get_event",
        "create_event",
        "update_event",
      ]) {
        expect([name, used.has(name)]).toEqual([name, true]);
      }
      expect(contractBreaks(fake)).toEqual([]);
    });

    test("the calendar picker's list_calendars", async () => {
      const fake = fakeGoogleCalendar({
        calendars: Array.from({ length: 300 }, (_, i) => ({
          id: `c${i}`,
          summary: `C${i}`,
          timeZone: "UTC",
        })),
      });
      await listCredentialCalendarsOverMcp(
        { tenantId, userId: null, role: "TENANT_ADMIN" } as TenantContext,
        "vault:1",
        appDb,
        {
          resolveEntry: async () => ({ kind: "google_oauth" }),
          resolveToken: async () => "tok",
          assertSafe: async () => undefined,
          fetchImpl: fake.fetchImpl,
          onCall: () => undefined,
        },
      );
      expect(fake.callsTo("list_calendars").length).toBeGreaterThan(1);
      expect(contractBreaks(fake)).toEqual([]);
    });
  },
);
