// The decisions engine's trigger state (docs/decisions.md, "When a rule acts"): one row per rule
// that acted and is held back, keyed by `ruleStateKey`. THE INVARIANT: an older observation never
// changes the state a newer one read, except to withdraw its own reservation. Every read takes a
// generation of (agent, conversation) in decision_rule_claims, in the scheduler's order: the observe
// job's (row id, claim_seq), refused when a newer run took one first. A tick adds, releases or drops
// rows only while that generation is still the current one (checked and locked in the same
// transaction), and otherwise deletes only rows it wrote itself for actions that never wrote.

import type { PrismaClient } from "@/../generated/prisma/client";
import {
  customToolKeying,
  loadToolIdentities,
} from "@/graph/tools/name-owners";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { readMonitoringConfig } from "@/modules/observe/settings";
import {
  isNativeDecisionTool,
  readDecisionsConfig,
  ruleStateKey,
} from "./config";
import type { TriggerStateChange } from "./run";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export interface TriggerScope {
  tenantId: bigint;
  agentId: bigint;
  conversationId: bigint;
}

export interface Generation {
  jobId: bigint;
  seq: bigint;
}

export interface TriggerClaim {
  generation: Generation;
  latched: Set<string>;
}

// Takes a generation and reads the state under it, in one transaction. `run` is the scheduler's
// claim on the observe job: its (row id, claim_seq) is the generation, taken only when no newer run
// holds one (`null`: this run is superseded). Without one (a direct run) the counter advances.
export async function claimTriggerState(
  base: PrismaClient,
  scope: TriggerScope,
  run?: { jobId: bigint; claimSeq: number },
): Promise<TriggerClaim | null> {
  const where = {
    agentId: scope.agentId,
    conversationId: scope.conversationId,
  };
  return runScopedOn(base, sysCtx(scope.tenantId), async (db) => {
    await db.decisionRuleClaim.createMany({
      data: [{ tenantId: scope.tenantId, ...where }],
      skipDuplicates: true,
    });
    let generation: Generation;
    if (run) {
      // biome-ignore lint/plugin/no-bigint-cast: the scheduler's own claim counter, not a caller's id
      const seq = BigInt(run.claimSeq);
      const took = await db.decisionRuleClaim.updateMany({
        where: {
          ...where,
          OR: [
            { jobId: { lt: run.jobId } },
            { jobId: run.jobId, generation: { lte: seq } },
          ],
        },
        data: { jobId: run.jobId, generation: seq },
      });
      if (took.count === 0) return null;
      generation = { jobId: run.jobId, seq };
    } else {
      const claim = await db.decisionRuleClaim.update({
        where: { agentId_conversationId: where },
        data: { generation: { increment: 1n } },
        select: { jobId: true, generation: true },
      });
      generation = { jobId: claim.jobId, seq: claim.generation };
    }
    const rows = await db.decisionRuleState.findMany({
      where,
      select: { ruleKey: true },
    });
    return { generation, latched: new Set(rows.map((r) => r.ruleKey)) };
  });
}

// THE ONE PLACE A RULE'S KEY BY NAME IS DERIVED FOR A WRITE. A tick names a rule on a custom tool by
// its row key, and every writer of the state (latch, release, undo, keep) passes its keys through
// here, inside its own transaction, to get the key by name the rule has NOW added next to it. A tick
// that read the rules before a rename and writes after it then writes, releases and keeps the pair
// the rename left, not the old name (docs/decisions.md, "Trigger state across a rename"). Read again
// here because the tick's own read is from before whatever committed since. Other keys pass as given.
// Read once per transaction: the expander it returns serves every list that transaction writes.
export async function withCurrentNameKeys(
  db: ScopedDb,
  agentId: bigint,
): Promise<(keys: readonly string[]) => string[]> {
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { settings: true },
  });
  const read = readDecisionsConfig({
    decisions: readMonitoringConfig(agent?.settings).decisions,
  });
  const rules = read.ok
    ? read.config.rules.filter((r) => !isNativeDecisionTool(r.action.tool))
    : [];
  if (rules.length === 0) return (keys) => [...new Set(keys)];
  const ids = await loadToolIdentities(db, agentId);
  const byRow = new Map<string, string>();
  for (const r of rules) {
    const keying = customToolKeying(ids, r.action.tool);
    if (keying) byRow.set(ruleStateKey(r, keying.row), ruleStateKey(r));
  }
  return (keys) => [
    ...new Set(
      keys.flatMap((k) => {
        const name = byRow.get(k);
        return name === undefined ? [k] : [k, name];
      }),
    ),
  ];
}

// Runs `write` only while `generation` is still the current one; false when a newer observation
// has read the state since.
async function owned(
  base: PrismaClient,
  scope: TriggerScope,
  generation: Generation,
  write: (db: ScopedDb) => Promise<unknown>,
): Promise<boolean> {
  return runScopedOn(base, sysCtx(scope.tenantId), async (db) => {
    const held = await db.decisionRuleClaim.updateMany({
      where: {
        agentId: scope.agentId,
        conversationId: scope.conversationId,
        jobId: generation.jobId,
        generation: generation.seq,
      },
      data: { generation: generation.seq },
    });
    if (held.count === 0) return false;
    await write(db);
    return true;
  });
}

// Latches written by the tick before it dispatches the actions they answer for (run.ts,
// LatchAhead).
export async function latchRules(
  base: PrismaClient,
  scope: TriggerScope,
  generation: Generation,
  keys: string[],
): Promise<boolean> {
  return owned(base, scope, generation, async (db) =>
    db.decisionRuleState.createMany({
      data: (await withCurrentNameKeys(db, scope.agentId))(keys).map(
        (ruleKey) => ({
          tenantId: scope.tenantId,
          agentId: scope.agentId,
          conversationId: scope.conversationId,
          ruleKey,
          jobId: generation.jobId,
          generation: generation.seq,
        }),
      ),
      skipDuplicates: true,
    }),
  );
}

// A tick's own latches for actions that wrote nothing or never started: deleted whoever holds the
// claim now, since the row is this tick's and no newer one wrote it.
async function undoOwn(
  db: ScopedDb,
  scope: TriggerScope,
  generation: Generation,
  keys: string[],
): Promise<void> {
  if (keys.length === 0) return;
  await db.decisionRuleState.deleteMany({
    where: {
      agentId: scope.agentId,
      conversationId: scope.conversationId,
      ruleKey: { in: (await withCurrentNameKeys(db, scope.agentId))(keys) },
      jobId: generation.jobId,
      generation: generation.seq,
    },
  });
}

// What a tick that finished owes (`release`, `undo`), and the keys no rule of the block has any
// more (an edited or deleted rule's state goes with it); also what a tick the deadline ended owes,
// with `keep` left out. Its `latch` is not written here: every latch went out ahead of its action
// (latchRules). `false` when a newer observation holds the claim: only `undo` was applied.
export async function writeTriggerState(
  base: PrismaClient,
  scope: TriggerScope,
  generation: Generation,
  change: Pick<TriggerStateChange, "release" | "undo"> & { keep?: string[] },
): Promise<boolean> {
  const held = await owned(base, scope, generation, async (db) => {
    const pairs = await withCurrentNameKeys(db, scope.agentId);
    const keep = change.keep ? pairs(change.keep) : null;
    const drop = pairs([...change.release, ...change.undo]);
    return db.decisionRuleState.deleteMany({
      where: {
        agentId: scope.agentId,
        conversationId: scope.conversationId,
        OR: [
          ...(keep ? [{ ruleKey: { notIn: keep } }] : []),
          ...(drop.length > 0 ? [{ ruleKey: { in: drop } }] : []),
        ],
      },
    });
  });
  if (!held) {
    await runScopedOn(base, sysCtx(scope.tenantId), (db) =>
      undoOwn(db, scope, generation, change.undo),
    );
  }
  return held;
}

// The rules held back in a conversation, read without taking a generation: for a caller that only
// shows what the rules would do (a test from the conversation page) and must not order itself
// against the ticks, since it writes nothing.
export async function readLatchedRules(
  base: PrismaClient,
  scope: TriggerScope,
): Promise<Set<string>> {
  const rows = await runScopedOn(base, sysCtx(scope.tenantId), (db) =>
    db.decisionRuleState.findMany({
      where: { agentId: scope.agentId, conversationId: scope.conversationId },
      select: { ruleKey: true },
    }),
  );
  return new Set(rows.map((r) => r.ruleKey));
}
