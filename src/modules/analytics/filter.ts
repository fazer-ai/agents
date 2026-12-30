import { Prisma } from "@/../generated/prisma/client";
import config from "@/config";
import { NON_AGENT_TURN_NODES, type UsageSource } from "@/graph/usage";
import type { ClientAudience } from "@/graph/usage-sources";
import { badQueryParam } from "@/lib/query-param";
import { dayStart, localDay } from "./days";
import type { Grain } from "./grain";

// THE DASHBOARD'S ONE FILTER. Every block of the page reads the same window, agent, inbox and source,
// so a number in one block can be checked against another, and the drill-down to the conversation
// list asks for exactly the rows a figure counted. The SQL fragments below are the only definition of
// "the conversations of this view" and "the ledger rows of this view": the KPIs, the trends, the
// dimension table and the conversation list all build on them (docs/dashboard.md).

export interface DashboardFilter {
  // Half-open window [since, until). Either side may be open.
  since?: Date;
  until?: Date;
  // Usage segment for ledger figures. Conversation figures are real traffic by construction (a
  // playground turn has no conversation), so they ignore it.
  source?: UsageSource;
  // Client-channel rows of one audience only: client traffic of that kind, ANDed with the source.
  audience?: ClientAudience;
  agentId?: bigint;
  inboxId?: bigint;
  // IANA zone the daily buckets are cut in; validated by the caller (normalizeTimeZone).
  tz?: string;
  // The instant the flow log's floor is taken at (flowLogFloor); now when absent. A route that reads
  // the flow log sets it and answers the floor it gives, so the console marks the same days as no data.
  flowLogNow?: number;
  // The tenant's sums mark, read by the route before its reads (`withRunsMark`,
  // ./conversation-sums.ts): "the agent ran" is then read from `conversation_agent_runs` and the
  // ledger rows the runs do not cover yet. Absent, it is read from the ledger.
  runsMark?: Date;
}

const NON_TURN = Prisma.join(NON_AGENT_TURN_NODES.map((n) => Prisma.sql`${n}`));

// A ledger row that is the agent taking a turn, as `getKpis` has always counted it: a row with no
// node is an agent turn (legacy rows), and vision, observer and suggestion review are not.
export function agentTurnSql(alias: string): Prisma.Sql {
  const a = Prisma.raw(alias);
  return Prisma.sql`(${a}.node IS NULL OR ${a}.node NOT IN (${NON_TURN}))`;
}

// The audience filter on a ledger row or a log line: client traffic of that kind. Written by the
// turn (`anonymous`), so a conversation an anonymous visitor passed to a signed-in user keeps what
// each of its turns was.
export function audienceSql(alias: string, f: DashboardFilter): Prisma.Sql {
  const a = Prisma.raw(alias);
  const audience = f.audience ?? null;
  return Prisma.sql`(${audience}::text IS NULL
    OR (${a}.source = 'client' AND ${a}.anonymous = (${audience}::text = 'anonymous')))`;
}

function windowSql(column: Prisma.Sql, f: DashboardFilter): Prisma.Sql {
  const since = f.since ?? null;
  const until = f.until ?? null;
  return Prisma.sql`(${since}::timestamptz IS NULL OR ${column} >= ${since})
    AND (${until}::timestamptz IS NULL OR ${column} < ${until})`;
}

// "The agent ran on this conversation": a real-traffic agent turn on it, by the filtered agent when
// there is one. Involvement, and the agent filter on conversations, are both this predicate.
export function agentRanSql(
  convAlias: string,
  agentId: bigint | null | undefined,
  runsMark?: Date,
): Prisma.Sql {
  const c = Prisma.raw(convAlias);
  const agent = agentId ?? null;
  const turn = Prisma.sql`ar.source = 'inbox'
       AND ${agentTurnSql("ar")}
       AND (${agent}::bigint IS NULL OR ar.agent_id = ${agent})`;
  if (!runsMark) {
    return Prisma.sql`EXISTS (
    SELECT 1 FROM llm_usage ar
     WHERE ar.conversation_id = ${c}.id
       AND ${turn})`;
  }
  // The runs cover every ledger row below the mark outside a marked quarter, and a conversation
  // with a mark of its own has runs being recomputed, so its rows decide. The rest of the ledger is
  // read once per statement, as the set of conversations it ran on: small, since a route sets the
  // mark only while it is recent and few quarters are marked (`withRunsMark`).
  const kept = Prisma.sql`(EXISTS (
      SELECT 1 FROM conversation_agent_runs r
       WHERE r.conversation_id = ${c}.id AND (${agent}::bigint IS NULL OR r.agent_id = ${agent}))
     AND NOT EXISTS (SELECT 1 FROM conversation_sum_marks rm WHERE rm.conversation_id = ${c}.id))`;
  return Prisma.sql`(${kept}
    OR ${c}.id IN (
      SELECT ar.conversation_id FROM llm_usage ar WHERE ${turn} AND ar.created_at >= ${runsMark}
      UNION ALL
      SELECT ar.conversation_id FROM conversation_sum_marks rm
        JOIN llm_usage ar ON ar.conversation_id = rm.conversation_id
       WHERE ${turn}
      UNION ALL
      SELECT x.conversation_id FROM (SELECT DISTINCT quarter FROM ledger_sum_marks WHERE quarter < ${runsMark}) lm
       CROSS JOIN LATERAL (
         SELECT ar.conversation_id FROM llm_usage ar
          WHERE ar.created_at >= lm.quarter AND ar.created_at < lm.quarter + interval '15 minutes' AND ${turn}
         OFFSET 0) x))`;
}

// The conversations a view counts: created in the window (our row's `created_at`, the moment the
// conversation reached us), in the inbox when one is filtered, and, under an agent filter, the ones
// whose inbox is bound to that agent or that the agent ran on. The second arm keeps a conversation
// the agent answered before its inbox was re-bound; the first keeps the ones it never got to, so
// involvement under an agent filter can still be below 100%.
export function cohortWhereSql(
  convAlias: string,
  f: DashboardFilter,
): Prisma.Sql {
  const c = Prisma.raw(convAlias);
  const inbox = f.inboxId ?? null;
  const agent = f.agentId ?? null;
  // biome-ignore lint/plugin/one-conversation-responder: a segment of the dashboard, the agent's inboxes; who answered is `agentRanSql` beside it.
  return Prisma.sql`${windowSql(Prisma.sql`${c}.created_at`, f)}
    AND NOT ${c}.sweep_only
    AND (${inbox}::bigint IS NULL OR ${c}.inbox_id = ${inbox})
    AND (${agent}::bigint IS NULL
         OR EXISTS (SELECT 1 FROM inboxes bi WHERE bi.id = ${c}.inbox_id AND bi.agent_id = ${agent})
         OR ${agentRanSql(convAlias, agent, f.runsMark)})`;
}

// The ledger rows a view sums: billed in the window, in the segment, by the agent and in the inbox
// filtered. Every money and request figure on the page is a sum over these rows.
export function usageWhereSql(alias: string, f: DashboardFilter): Prisma.Sql {
  const u = Prisma.raw(alias);
  const source = f.source ?? null;
  const agent = f.agentId ?? null;
  const inbox = f.inboxId ?? null;
  return Prisma.sql`${windowSql(Prisma.sql`${u}.created_at`, f)}
    AND (${source}::text IS NULL OR ${u}.source = ${source})
    AND ${audienceSql(alias, f)}
    AND (${agent}::bigint IS NULL OR ${u}.agent_id = ${agent})
    AND (${inbox}::bigint IS NULL OR ${u}.inbox_id = ${inbox})`;
}

// Same for the flow log, which carries the same agent, inbox and source columns, with one
// difference: some lines name the conversation and not the inbox (a person taking over is written
// from the webhook, before any inbox is resolved), so under an inbox filter a line with no inbox is
// the inbox of its conversation. The Logs page reads the same rule (`buildLogWhere`).
// Where the flow log starts for a read made now: the start of the local day the retention cutoff
// falls in. A day before it may still have lines the daily sweep has not reached yet, and reading
// them would make a figure that changes when the sweep runs; it reads as no data instead, as it did
// when the console kept its days.
export function flowLogFloor(tz: string, now: number = Date.now()): Date {
  return dayStart(
    localDay(now - config.flowlog.retentionDays * 86_400_000, tz),
    tz,
  );
}

// normalizeTimeZone's rule, here so the floor can use it without importing the service: an unknown
// zone is the caller's 400 naming `tz`, never a RangeError's 500.
function zoneOrRefuse(tz: string | undefined): string {
  if (tz === undefined) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    badQueryParam("tz");
  }
}

export function logWhereSql(alias: string, f: DashboardFilter): Prisma.Sql {
  const l = Prisma.raw(alias);
  const source = f.source ?? null;
  const agent = f.agentId ?? null;
  const inbox = f.inboxId ?? null;
  // As text: node-pg writes a Date in the process's zone, which a test file may have changed.
  const floor = flowLogFloor(zoneOrRefuse(f.tz), f.flowLogNow).toISOString();
  return Prisma.sql`${windowSql(Prisma.sql`${l}.created_at`, f)}
    AND ${l}.created_at >= (${floor}::timestamptz AT TIME ZONE 'UTC')
    AND (${source}::text IS NULL OR ${l}.source = ${source})
    AND ${audienceSql(alias, f)}
    AND (${agent}::bigint IS NULL OR ${l}.agent_id = ${agent})
    AND (${inbox}::bigint IS NULL OR ${l}.inbox_id = ${inbox}
         OR (${l}.inbox_id IS NULL AND EXISTS (
               SELECT 1 FROM conversations lc
                WHERE lc.id = ${l}.conversation_id AND lc.inbox_id = ${inbox})))`;
}

// The local day of a `timestamp without time zone` column holding UTC wall-clock: shifted to an
// instant first, then rendered in the zone (a single shift would read it as already local). With a
// grain, the first local day of its group (./grain.ts).
export function localDaySql(
  column: Prisma.Sql,
  tz: string,
  grain: Grain = "day",
): Prisma.Sql {
  return Prisma.sql`to_char(${localDayStartSql(column, tz, grain)}, 'YYYY-MM-DD')`;
}

// The local midnight, as wall-clock time, that a UTC `timestamp` falls after in `tz`: `localDaySql`
// before it is printed, cheaper to group by. With a grain, the local midnight its group starts at:
// Postgres's week starts on Monday.
export function localDayStartSql(
  column: Prisma.Sql,
  tz: string,
  grain: Grain = "day",
): Prisma.Sql {
  return Prisma.sql`date_trunc('${Prisma.raw(GRAIN_UNIT[grain])}', ${column} AT TIME ZONE 'UTC' AT TIME ZONE ${tz}::text)`;
}

// From the closed set, never from input: written into the SQL as a literal so a statement that
// repeats the expression groups by one expression.
const GRAIN_UNIT: Record<Grain, string> = {
  day: "day",
  week: "week",
  month: "month",
};

// classifyOutcome (src/modules/conversations/resolution-origin.ts) in SQL, so a figure can group by it.
// The order is that function's: a human owner wins over any origin. Fenced against the TS rule by
// tests/modules/analytics-outcome-sql.test.ts.
export function outcomeSql(convAlias: string): Prisma.Sql {
  const c = Prisma.raw(convAlias);
  return Prisma.sql`(CASE
    WHEN ${c}.assignee_type = 'User' THEN 'handoff'
    WHEN ${c}.status <> 'resolved' THEN 'unresolved'
    WHEN ${c}.resolved_by = 'agent' THEN 'resolved_by_agent'
    WHEN ${c}.resolved_by = 'legacy_unknown' THEN 'resolved_before_tracking'
    ELSE 'resolved_by_other' END)`;
}
