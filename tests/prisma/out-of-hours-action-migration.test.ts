import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { readAvailabilityConfig } from "@/modules/availability/away";
import { dbProbeFailed } from "@/tests/db-gate";

// Runs the ACTUAL migration file. An agent that already has business hours opens for the team and is
// marked as not confirmed; one without keeps no value, which reads as answering at the opening. A
// second run changes nothing, so a choice made in between is not undone.

const suUrl = process.env.MIGRATION_DATABASE_URL;
const MIGRATION =
  "prisma/migrations/20261225090000_out_of_hours_action/migration.sql";

let dbUp = false;
let sql = "";
let su: Client | undefined;
let prisma: PrismaClient | undefined;
if (suUrl) {
  try {
    su = new Client({ connectionString: suUrl });
    await su.connect();
    await su.query("SELECT 1");
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await prisma.$queryRaw`SELECT 1`;
    sql = await Bun.file(MIGRATION).text();
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const db = prisma as PrismaClient;

const CHOSEN = {
  outOfHoursAction: "open_for_team",
  outOfHoursUnconfirmed: true,
};

describe.skipIf(!dbUp)(
  "migration: what an existing agent does out of hours",
  () => {
    let tenantId = 0n;
    let hoursId = 0n;
    const made: Record<string, { id: bigint; updatedAt: Date }> = {};

    beforeAll(async () => {
      tenantId = (
        await db.tenant.create({
          data: { name: "Horário", slug: `ooh-action-${process.pid}` },
        })
      ).id;
      hoursId = (
        await db.businessHours.create({
          data: { tenantId, name: "Comercial", timezone: "UTC", windows: [] },
        })
      ).id;
      const agent = async (
        name: string,
        settings: object | string,
        scheduled: boolean,
      ) => {
        made[name] = await db.agent.create({
          data: {
            tenantId,
            name,
            systemPrompt: "Oi.",
            modelConfig: {},
            settings,
            businessHoursId: scheduled ? hoursId : null,
          },
          select: { id: true, updatedAt: true },
        });
      };
      await agent("vazio", {}, true);
      await agent(
        "ausência",
        { availability: { enabled: true, awayMessage: "oi" }, split: { a: 1 } },
        true,
      );
      await agent("bloco inválido", { availability: "x" }, true);
      await agent(
        "já escolheu",
        { availability: { outOfHoursAction: "note_only" } },
        true,
      );
      await agent("sem horário", { availability: { enabled: true } }, false);
    });
    afterAll(async () => {
      await db.agent.deleteMany({ where: { tenantId } });
      await db.businessHours.deleteMany({ where: { tenantId } });
      await db.tenant.delete({ where: { id: tenantId } });
      await db.$disconnect();
      await su?.end();
    });
    const read = async (name: string) =>
      db.agent.findUniqueOrThrow({
        where: { id: made[name]?.id as bigint },
        select: { settings: true, updatedAt: true },
      });

    test("marks the agents with a schedule, keeps everything else, and can run again", async () => {
      await (su as Client).query(sql);
      await (su as Client).query(sql);
      expect((await read("vazio")).settings).toEqual({ availability: CHOSEN });
      expect((await read("ausência")).settings).toEqual({
        availability: { enabled: true, awayMessage: "oi", ...CHOSEN },
        split: { a: 1 },
      });
      expect((await read("bloco inválido")).settings).toEqual({
        availability: CHOSEN,
      });
      expect((await read("já escolheu")).settings).toEqual({
        availability: { outOfHoursAction: "note_only" },
      });
      const without = await read("sem horário");
      expect(without.settings).toEqual({ availability: { enabled: true } });
      expect(readAvailabilityConfig(without.settings)).toMatchObject({
        outOfHoursAction: "answer_at_opening",
        outOfHoursUnconfirmed: false,
      });
      expect((await read("vazio")).updatedAt).toEqual(
        made.vazio?.updatedAt as Date,
      );
    });

    test("puts FORCE ROW LEVEL SECURITY back", async () => {
      const r = await (su as Client).query<{ f: boolean }>(
        "SELECT relforcerowsecurity AS f FROM pg_class WHERE relname = 'agents'",
      );
      expect(r.rows).toEqual([{ f: true }]);
    });
  },
);
