import type { ScopedDb } from "@/lib/tenancy";

// Whether the agent has a proactive message definition: the fixed prompt section (./record.ts) rides
// only then. Its own file so the turn's config load does not import the channel adapter.
export async function agentHasProactiveDefinitions(
  db: ScopedDb,
  agentId: bigint,
): Promise<boolean> {
  const row = await db.proactiveMessageDefinition.findFirst({
    where: { agentId },
    select: { id: true },
  });
  return row !== null;
}
