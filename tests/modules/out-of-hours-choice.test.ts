import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import type { TenantContext } from "@/lib/tenancy";
import { readAgentConfigHealth } from "@/modules/agents/config-health-read";
import { cloneAgent, getAgent, updateAgent } from "@/modules/agents/service";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import {
  outOfHoursNoticeDue,
  readAvailabilityConfig,
} from "@/modules/availability/away";
import { keepOutOfHoursChoice } from "@/modules/availability/choice";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { agentSettingsSet } from "@/modules/mcp/write";
import { dbProbeFailed } from "@/tests/db-gate";

// What an agent does with a message received out of hours, from the settings side: who may change it,
// what counts as confirming the option the upgrade chose, and what a copy of the agent carries.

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
const suDb = su as PrismaClient;
const appDb = app as PrismaClient;

const UPGRADED = {
  outOfHoursAction: "open_for_team",
  outOfHoursUnconfirmed: true,
};
const CONFIRMED = { outOfHoursAction: "open_for_team" };

describe("the stored value", () => {
  test("absent answers at the opening; unknown opens for the team", () => {
    const read = (v: unknown) =>
      readAvailabilityConfig({ availability: { outOfHoursAction: v } })
        .outOfHoursAction;
    expect(read(undefined)).toBe("answer_at_opening");
    expect(read("note_only")).toBe("note_only");
    expect(read("answer")).toBe("open_for_team");
  });
});

describe("a write that replaces the settings bag", () => {
  const written = (
    availability: unknown,
    stored: unknown = UPGRADED,
    replace = false,
  ) => {
    const next: Record<string, unknown> = { split: { enabled: true } };
    if (availability !== undefined) next.availability = availability;
    keepOutOfHoursChoice(next, { availability: stored }, { replace });
    return next.availability;
  };

  test.each<[string, unknown, unknown]>([
    ["no availability block", undefined, UPGRADED],
    ["another field only", { enabled: true }, { enabled: true, ...UPGRADED }],
    ["the block cleared", null, UPGRADED],
    ["the block as it was read", UPGRADED, UPGRADED],
    ["the same option without the mark", CONFIRMED, CONFIRMED],
    ["the mark cleared by hand", { outOfHoursUnconfirmed: false }, CONFIRMED],
    [
      "another option, the mark still on",
      { outOfHoursAction: "note_only", outOfHoursUnconfirmed: true },
      { outOfHoursAction: "note_only" },
    ],
  ])("%s", (_n, sent, stored) => {
    expect(written(sent)).toEqual(stored);
  });

  test("a mark nobody stored is not taken", () => {
    expect(written(UPGRADED, CONFIRMED)).toEqual(CONFIRMED);
    expect(written({ outOfHoursUnconfirmed: true }, {})).toEqual({});
    expect(written(null, {})).toBeNull();
  });

  test("a dropped block with more in it is left for the refusal to name, unless the bag is complete", () => {
    const stored = { ...UPGRADED, awayMessage: "oi" };
    expect(written(undefined, stored)).toBeUndefined();
    expect(written(undefined, stored, true)).toEqual(UPGRADED);
  });
});

describe("when the operator's note goes out again", () => {
  const weekday = {
    windows: [1, 2, 3, 4, 5].map((day) => ({
      day,
      start: "09:00",
      end: "18:00",
    })),
    exceptions: [],
    timezone: "UTC",
  };
  const due = (sentAt: string | null, now: string, fate = "not-answered") =>
    outOfHoursNoticeDue(
      weekday,
      new Date(now),
      { sentAt: sentAt ? new Date(sentAt) : null, fate: "not-answered" },
      fate as "not-answered",
    );
  test("once from the closing to the next opening, midnight and weekend included", () => {
    expect(due(null, "2026-12-18T20:00:00Z")).toBe(true);
    // Friday night to Sunday night is one period.
    expect(due("2026-12-18T20:00:00Z", "2026-12-20T23:00:00Z")).toBe(false);
    expect(due("2026-12-18T20:00:00Z", "2026-12-21T20:00:00Z")).toBe(true);
  });
  test("again in the same period when what will happen changed", () => {
    expect(
      due("2026-12-18T20:00:00Z", "2026-12-18T21:00:00Z", "opened-for-team"),
    ).toBe(true);
  });
  test("a schedule that never opens again is one period", () => {
    const never = {
      windows: weekday.windows,
      exceptions: [
        { date: "2026-01-01", dateEnd: "2030-01-01", label: "x", ranges: [] },
      ],
      timezone: "UTC",
    };
    expect(
      outOfHoursNoticeDue(
        never,
        new Date("2026-12-20T10:00:00Z"),
        { sentAt: new Date("2026-12-01T10:00:00Z"), fate: "never-opens" },
        "never-opens",
      ),
    ).toBe(false);
  });
});

describe.skipIf(!dbUp)("the choice on a real agent", () => {
  let tenantId = 0n;
  let hoursId = 0n;
  let otherHoursId = 0n;
  let seq = 0;
  const ctx = (): TenantContext => ({
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  });
  const principal = (): VerifiedToken => ({
    userId: 1n,
    tenantId,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  });

  beforeAll(async () => {
    tenantId = (
      await suDb.tenant.create({
        data: { name: "OOH", slug: `ooh-choice-${process.pid}` },
      })
    ).id;
    const schedule = async (name: string) =>
      (
        await suDb.businessHours.create({
          data: {
            tenantId,
            name,
            timezone: "UTC",
            windows: [{ day: 1, start: "09:00", end: "18:00" }],
          },
        })
      ).id;
    hoursId = await schedule("Comercial");
    otherHoursId = await schedule("Plantão");
  });
  afterAll(async () => {
    await suDb.agent.deleteMany({ where: { tenantId } });
    await suDb.businessHours.deleteMany({ where: { tenantId } });
    await suDb.$executeRawUnsafe(
      `DELETE FROM audit_logs WHERE tenant_id = ${tenantId}`,
    );
    await suDb.tenant.delete({ where: { id: tenantId } });
    await suDb.$disconnect();
    await appDb.$disconnect();
  });

  // As the upgrade leaves it (tests/prisma/out-of-hours-action-migration.test.ts).
  const upgraded = async (
    availability: Record<string, unknown> | null = UPGRADED,
    businessHoursId: bigint | null = hoursId,
  ) => {
    seq += 1;
    return (
      await suDb.agent.create({
        data: {
          tenantId,
          name: `A${seq}`,
          systemPrompt: "p",
          settings: (availability ? { availability } : {}) as object,
          businessHoursId,
        },
      })
    ).id;
  };
  const stored = async (id: bigint) =>
    (
      (await getAgent(ctx(), id, appDb)).settings as {
        availability?: Record<string, unknown>;
      }
    ).availability;
  const choice = async (id: bigint) => {
    const c = readAvailabilityConfig({ availability: await stored(id) });
    return [c.outOfHoursAction, c.outOfHoursUnconfirmed];
  };
  const warned = async (id: bigint) =>
    (await readAgentConfigHealth(ctx(), id, { base: appDb })).issues.some(
      (i) => i.key === "outOfHoursUnconfirmed",
    );
  const mcp = (id: bigint, availability: Record<string, unknown>) =>
    agentSettingsSet(
      principal(),
      { agent_id: String(id), dry_run: false, availability } as never,
      { base: appDb },
    );

  test("the warning stands until somebody confirms, through the REST write", async () => {
    const id = await upgraded();
    expect(await warned(id)).toBe(true);
    // The console saving another field of the block sends the mark back.
    await updateAgent(
      ctx(),
      id,
      { settings: { availability: { ...UPGRADED, enabled: true } } },
      appDb,
    );
    // A client that never heard of the choice.
    await updateAgent(
      ctx(),
      id,
      { settings: { availability: { enabled: false } } },
      appDb,
    );
    await updateAgent(ctx(), id, { name: `B${seq}` }, appDb);
    expect(await choice(id)).toEqual(["open_for_team", true]);
    expect(await warned(id)).toBe(true);

    await updateAgent(
      ctx(),
      id,
      { settings: { availability: { ...CONFIRMED, enabled: false } } },
      appDb,
    );
    expect(await choice(id)).toEqual(["open_for_team", false]);
    expect(await warned(id)).toBe(false);
  });

  test("over MCP: another field keeps the warning, naming the option clears it", async () => {
    const id = await upgraded();
    expect((await mcp(id, { awayMessage: "oi" })).ok).toBe(true);
    expect(await choice(id)).toEqual(["open_for_team", true]);
    expect((await mcp(id, { outOfHoursAction: "open_for_team" })).ok).toBe(
      true,
    );
    expect(await choice(id)).toEqual(["open_for_team", false]);
    expect(await stored(id)).toMatchObject({ awayMessage: "oi" });
    await expect(
      updateAgent(
        ctx(),
        id,
        { settings: { availability: { outOfHoursAction: "whatever" } } },
        appDb,
      ),
    ).rejects.toThrow("outOfHoursAction");
  });

  test("an agent with no schedule answers at the opening the day it gets one, and is not warned about", async () => {
    const id = await upgraded(null, null);
    await updateAgent(ctx(), id, { businessHoursId: String(hoursId) }, appDb);
    expect(await choice(id)).toEqual(["answer_at_opening", false]);
    expect(await warned(id)).toBe(false);
  });

  test("changing or removing the schedule keeps the choice; two agents on one schedule choose apart", async () => {
    const id = await upgraded();
    const neighbour = await upgraded();
    await updateAgent(
      ctx(),
      id,
      { businessHoursId: String(otherHoursId) },
      appDb,
    );
    expect(await choice(id)).toEqual(["open_for_team", true]);
    await updateAgent(ctx(), id, { businessHoursId: null }, appDb);
    // Nothing closes, so nothing to warn about.
    expect(await warned(id)).toBe(false);
    await updateAgent(ctx(), id, { businessHoursId: String(hoursId) }, appDb);
    expect(await warned(id)).toBe(true);
    await mcp(id, { outOfHoursAction: "note_only" });
    expect(await choice(id)).toEqual(["note_only", false]);
    expect(await choice(neighbour)).toEqual(["open_for_team", true]);
  });

  test("a clone and an exported copy carry the choice and whether it was confirmed", async () => {
    for (const availability of [UPGRADED, { outOfHoursAction: "note_only" }]) {
      const id = await upgraded(availability);
      const clone = await cloneAgent(ctx(), id, `clone-${seq}`, appDb);
      expect(await stored(BigInt(clone.id))).toEqual(availability);
      const bundle = await exportAgent(ctx(), id, appDb);
      const { agent } = await importAgent(ctx(), bundle, appDb);
      expect(await stored(BigInt(agent.id))).toEqual(availability);
    }
  });

  test("a bundle that does not say answers at the opening, schedule or not", async () => {
    const id = await upgraded(null);
    const { agent } = await importAgent(
      ctx(),
      await exportAgent(ctx(), id, appDb),
      appDb,
    );
    expect(await choice(BigInt(agent.id))).toEqual([
      "answer_at_opening",
      false,
    ]);
    expect(await warned(BigInt(agent.id))).toBe(false);
  });
});
