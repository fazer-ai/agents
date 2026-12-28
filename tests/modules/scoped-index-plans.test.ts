import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@/../generated/prisma/client";
import { runScopedOn } from "@/lib/tenancy";
import {
  retireThreadRemindersSql,
  tombstoneRemindersSql,
} from "@/modules/appointments/reminders";
import { owedRowsSql, waitingResumesSql } from "@/modules/availability/resume";
import { forgetMediaFallbacksSql } from "@/modules/chatwoot/channel-failure";
import { bumpOpenBurstSql } from "@/modules/flowlog/alerts";
import { followUpSweepSelectionSql } from "@/modules/followups/handlers";
import { snoozedSweepSelectionSql } from "@/modules/followups/snoozed";
import { releaseStrandedScreeningSql } from "@/modules/rag/service";
import { syncedDocumentsSql } from "@/modules/rag/source";
import {
  strandedInboundPlanner,
  strandedInboundSql,
} from "@/modules/webhooks/inbound/sweep";
import { dbProbeFailed } from "@/tests/db-gate";

// Under the tenant policy an enum predicate never reaches an index (enum equality is not LEAKPROOF,
// docs/tenancy.md), so a selection matching its job by (tenant_id, kind, dedupe_key) walks every kind
// of the tenant per candidate: 8.4 s against a 5 s budget, measured in production. The plan is read as
// the app role with the tenant set: every read of scheduler_jobs is an index scan whose condition
// binds the index's leading columns through dedupe_key. With only the unique index, `kind` is the
// column the condition skips, and without the OFFSET 0 fence the planner hashes the whole tenant.
// On PostgreSQL 17.12 a key built from the outer row inside the lookup is a Filter too (docs/tenancy.md),
// so each statement computes the key beside the outer row and the lookup compares it bare.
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

// Enough rows of another kind that the planner picks an index over a scan, as it does in production.
const OTHER_KIND_ROWS = 30_000;
// The rows still open, few beside the finished ones.
const OPEN_ROWS = 5;
let tenantId = 0n;
let agentId = 0n;
let channelId = 0n;

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Plans?: PlanNode[];
}

function nodesOn(node: PlanNode, relation: string): PlanNode[] {
  // An UPDATE names its table on the node that writes; the read is the scan under it.
  const own =
    node["Relation Name"] === relation && node["Node Type"] !== "ModifyTable"
      ? [node]
      : [];
  return [...own, ...(node.Plans ?? []).flatMap((p) => nodesOn(p, relation))];
}

function bitmapScans(node: PlanNode): PlanNode[] {
  return (node.Plans ?? []).flatMap((p) =>
    p["Node Type"] === "Bitmap Index Scan" ? [p] : bitmapScans(p),
  );
}

// The indexes a table is read through, undefined for a read that uses none.
const indexesOn = (plan: PlanNode, relation: string): (string | undefined)[] =>
  nodesOn(plan, relation).flatMap((node) =>
    (node["Node Type"] === "Bitmap Heap Scan" ? bitmapScans(node) : [node]).map(
      (n) => n["Index Name"],
    ),
  );

async function planOf(
  sql: Prisma.Sql,
  settings?: Prisma.Sql,
): Promise<PlanNode> {
  const rows = await runScopedOn(
    appDb,
    { tenantId, userId: null, role: "TENANT_ADMIN" },
    async (db) => {
      if (settings) await db.$executeRaw(settings);
      return db.$queryRaw<{ "QUERY PLAN": [{ Plan: PlanNode }] }[]>(
        Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`,
      );
    },
  );
  const plan = rows[0]?.["QUERY PLAN"][0]?.Plan;
  if (!plan) throw new Error("no plan");
  return plan;
}

async function indexColumns(name: string): Promise<string[]> {
  const rows = await suDb.$queryRaw<{ col: string }[]>`
    SELECT a.attname AS col
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE c.relname = ${name}
     ORDER BY k.ord`;
  return rows.map((r) => r.col);
}

// Every read of scheduler_jobs by dedupe key is an index scan whose condition binds each column of the
// index up to dedupe_key: a skipped leading column (kind) means the scan walks it.
async function expectDedupeLookups(plan: PlanNode): Promise<void> {
  const reads = nodesOn(plan, "scheduler_jobs");
  expect(reads.length).toBeGreaterThan(0);
  // A bitmap scan names the index and the condition on the nodes under it, one per side of an OR.
  const lookups = reads.flatMap((node) =>
    node["Node Type"] === "Bitmap Heap Scan" ? bitmapScans(node) : [node],
  );
  for (const node of lookups) {
    expect(node["Node Type"]).not.toBe("Seq Scan");
    const cond = node["Index Cond"] ?? "";
    expect(cond).toContain("dedupe_key");
    const cols = await indexColumns(node["Index Name"] ?? "");
    const prefix = cols.slice(0, cols.indexOf("dedupe_key") + 1);
    expect(prefix.length).toBeGreaterThan(0);
    for (const col of prefix) expect(cond).toContain(col);
  }
}

describe.skipIf(!dbUp)(
  "these reads reach their index under the tenant policy",
  () => {
    beforeAll(async () => {
      const t = await suDb.tenant.create({
        data: { name: "Plans 1700", slug: `plans1700-${process.pid}` },
      });
      tenantId = t.id;
      const a = await suDb.agent.create({
        data: {
          tenantId,
          name: "plans",
          systemPrompt: "x",
          followUpArmedAt: new Date(),
          snoozedFollowUpArmedAt: new Date(),
          modelConfig: { provider: "openai", model: "gpt-4o-mini" },
        },
        select: { id: true },
      });
      agentId = a.id;
      await suDb.$executeRaw`
        INSERT INTO scheduler_jobs (tenant_id, kind, dedupe_key, payload, status, run_at, updated_at)
        SELECT ${tenantId}, 'OBSERVE', 'observe:plans:' || g, '{}'::jsonb, 'DONE', now(), now()
          FROM generate_series(1, ${OTHER_KIND_ROWS}) AS g`;
      const instance = await suDb.integrationInstance.create({
        data: {
          tenantId,
          catalogType: "GENERIC",
          name: "plans",
          enabled: true,
          config: {},
          inboundAuthStrategy: "NONE",
        },
        select: { id: true },
      });
      await suDb.$executeRaw`
        INSERT INTO inbound_deliveries (tenant_id, integration_instance_id, dedupe_key, status, received_at)
        SELECT ${tenantId}, ${instance.id}, 'd' || g, 'PROCESSED', now() - interval '1 day'
          FROM generate_series(1, ${OTHER_KIND_ROWS}) AS g`;
      await suDb.$executeRaw`
        INSERT INTO inbound_deliveries (tenant_id, integration_instance_id, dedupe_key, status, received_at)
        SELECT ${tenantId}, ${instance.id}, 's' || g, 'PENDING', now() - interval '1 day'
          FROM generate_series(1, ${OPEN_ROWS}) AS g`;
      await suDb.$executeRaw`
        INSERT INTO approval_queue_items (tenant_id, knowledge_base_id, proposed_content, status, updated_at)
        SELECT ${tenantId}, 1, 'x',
               (CASE WHEN g <= ${OPEN_ROWS} THEN 'SCREENING' ELSE 'APPROVED' END)::"ApprovalStatus", now()
          FROM generate_series(1, ${OTHER_KIND_ROWS}) AS g`;
      const channel = await suDb.alertChannel.create({
        data: { tenantId, name: "plans", type: "webhook", url: "x" },
        select: { id: true },
      });
      channelId = channel.id;
      await suDb.$executeRaw`
        INSERT INTO alert_deliveries (tenant_id, channel_id, stage, level, summary, status, updated_at)
        SELECT ${tenantId}, ${channelId}, 'generate', 'error', 'x', 'DELIVERED', now()
          FROM generate_series(1, ${OTHER_KIND_ROWS})`;
      await suDb.$executeRawUnsafe(
        "ANALYZE scheduler_jobs, inbound_deliveries, approval_queue_items, alert_deliveries",
      );
    });

    afterAll(async () => {
      await suDb.schedulerJob.deleteMany({ where: { tenantId } });
      await suDb.$executeRaw`DELETE FROM inbound_deliveries WHERE tenant_id = ${tenantId}`;
      await suDb.$executeRaw`DELETE FROM alert_deliveries WHERE tenant_id = ${tenantId}`;
      await suDb.agent.deleteMany({ where: { tenantId } });
      await suDb.tenant.delete({ where: { id: tenantId } });
      await suDb.$disconnect();
      await appDb.$disconnect();
    });

    test("the snoozed selection", async () => {
      const plan = await planOf(
        snoozedSweepSelectionSql(tenantId, [agentId], new Date()),
      );
      await expectDedupeLookups(plan);
    });

    test("the inactivity selection", async () => {
      const now = new Date();
      const plan = await planOf(
        followUpSweepSelectionSql({
          tenantId,
          followUpAgentIds: [agentId],
          unfencedAgentIds: [],
          cutoff: new Date(now.getTime() - 15 * 60_000),
          now,
        }),
      );
      await expectDedupeLookups(plan);
    });

    test("the answers owed at the opening, and those of some agents", async () => {
      await expectDedupeLookups(await planOf(owedRowsSql()));
      await expectDedupeLookups(await planOf(waitingResumesSql([1n, 2n])));
    });

    test("the stamps on an event's and on a conversation's reminders", async () => {
      await expectDedupeLookups(
        await planOf(tombstoneRemindersSql(tenantId, "google", "ev_1", true)),
      );
      await expectDedupeLookups(
        await planOf(retireThreadRemindersSql(tenantId, "1:2:3")),
      );
    });

    test("a reset's two updates on the media fallbacks", async () => {
      await expectDedupeLookups(
        await planOf(forgetMediaFallbacksSql("retire", 7n, 11)),
      );
      await expectDedupeLookups(
        await planOf(forgetMediaFallbacksSql("clear", 7n, 11)),
      );
    });

    test("the stranded inbound deliveries: the unfinished ones, and each one's job by key", async () => {
      const plan = await planOf(
        strandedInboundSql(tenantId, new Date()),
        strandedInboundPlanner,
      );
      await expectDedupeLookups(plan);
      expect(indexesOn(plan, "inbound_deliveries")).toEqual([
        "inbound_deliveries_unfinished_idx",
      ]);
    });

    test("the proposals still in screening, and each one's review by key", async () => {
      const plan = await planOf(releaseStrandedScreeningSql());
      await expectDedupeLookups(plan);
      expect(indexesOn(plan, "approval_queue_items")).toContain(
        "approval_queue_items_screening_idx",
      );
      expect(nodesOn(plan, "approval_queue_items")).not.toContainEqual(
        expect.objectContaining({ "Node Type": "Seq Scan" }),
      );
    });

    test("the alert waiting to go out", async () => {
      const plan = await planOf(
        bumpOpenBurstSql(channelId, "generate", "error"),
      );
      expect(indexesOn(plan, "alert_deliveries")).toEqual([
        "alert_deliveries_open_burst_idx",
      ]);
    });

    test("the portal sync's read of its documents", async () => {
      const plan = await planOf(syncedDocumentsSql(1n));
      await expectDedupeLookups(plan);
    });
  },
);
