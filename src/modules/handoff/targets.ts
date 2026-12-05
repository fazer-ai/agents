import logger from "@/api/lib/logger";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { parseLiveConversation } from "@/modules/chatwoot/normalize";

// The people and teams a conversation can be handed to, used to GROUND the agent_choice handoff: the
// names are surfaced in the tool description (so the model picks a real one instead of guessing) and
// resolve the model's pick back to a Chatwoot id. The agents are the members of the conversation's
// inbox and nobody else: someone outside the inbox does not see it, so a conversation assigned to them
// lands in a queue nobody watches. An inbox with no members offers no agent, never the account roster.
export interface HandoffTargets {
  agents: Array<{ id: number; name: string }>;
  teams: Array<{ id: number; name: string }>;
}

type Member = { id: number; name: string };

// Per-inbox TTL cache so a bursty inbox does not re-list on every turn. The TTL is short, so an
// operator who adds a member or a team in Chatwoot sees it reflected within the window.
const TTL_MS = 60_000;
const memberCache = new Map<string, { value: Member[]; expires: number }>();
const teamCache = new Map<string, { value: Member[]; expires: number }>();

// An inbox id means something only inside its Chatwoot instance, so the key carries both.
function inboxKey(instanceId: bigint, inboxId: number): string {
  return `${String(instanceId)}:${inboxId}`;
}

async function cached(
  cache: Map<string, { value: Member[]; expires: number }>,
  key: string,
  now: number,
  read: () => Promise<Member[]>,
): Promise<Member[]> {
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.value;
  const value = await read();
  cache.set(key, { value, expires: now + TTL_MS });
  return value;
}

// The members of one inbox (cached). Does NOT swallow errors.
function loadInboxMembers(
  client: Pick<ChatwootClient, "listInboxMembers">,
  instanceId: bigint,
  inboxId: number,
  now: number = Date.now(),
): Promise<Member[]> {
  return cached(memberCache, inboxKey(instanceId, inboxId), now, () =>
    client.listInboxMembers(inboxId),
  );
}

// The targets of a conversation in `inboxId` (null when the conversation's inbox is not known, which
// offers no agent). `now` is injectable for tests. The two lists come from independent reads and each
// fails on its own: a member read that fails leaves the agents empty and keeps the teams, and the
// reverse. Throws only when both fail, which the caller treats as "no targets" (the tool still
// works, just ungrounded). The model's pick is accepted only if it names someone on this list.
export async function loadHandoffTargets(
  client: Pick<ChatwootClient, "listInboxMembers" | "listTeams">,
  instanceId: bigint,
  inboxId: number | null,
  now: number = Date.now(),
): Promise<HandoffTargets> {
  const [agents, teams] = await Promise.allSettled([
    inboxId === null
      ? Promise.resolve([])
      : loadInboxMembers(client, instanceId, inboxId, now),
    cached(teamCache, String(instanceId), now, () => client.listTeams()),
  ]);
  if (agents.status === "rejected" && teams.status === "rejected")
    throw agents.reason;
  if (agents.status === "rejected")
    logger.warn(
      { err: agents.reason, inboxId },
      "handoff targets: the inbox members could not be read, only the teams are offered",
    );
  if (teams.status === "rejected")
    logger.warn(
      { err: teams.reason },
      "handoff targets: the teams could not be read, only the inbox members are offered",
    );
  return {
    agents: agents.status === "fulfilled" ? agents.value : [],
    teams: teams.status === "fulfilled" ? teams.value : [],
  };
}

// The Chatwoot inbox a conversation is in, read live, or null when it cannot be read.
export async function conversationInboxId(
  client: Pick<ChatwootClient, "getConversation">,
  conversationId: number,
): Promise<number | null> {
  try {
    return (
      parseLiveConversation(await client.getConversation(conversationId))
        ?.inboxId ?? null
    );
  } catch {
    return null;
  }
}

// Case-insensitive name → target match (agents first, then teams). Pure; null when nothing matches.
export function matchHandoffTarget(
  targets: HandoffTargets,
  name: string,
): { kind: "agent" | "team"; id: number; name: string } | null {
  const lc = name.trim().toLowerCase();
  if (!lc) return null;
  const agent = targets.agents.find((a) => a.name.toLowerCase() === lc);
  if (agent) return { kind: "agent", id: agent.id, name: agent.name };
  const team = targets.teams.find((tm) => tm.name.toLowerCase() === lc);
  if (team) return { kind: "team", id: team.id, name: team.name };
  return null;
}

// Test-only: drop all cached entries so cases don't leak TTL state into one another.
export function __resetHandoffTargetsCache(): void {
  memberCache.clear();
  teamCache.clear();
}
