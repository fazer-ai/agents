import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "@/client/lib/api";

// THE ONE READER of `GET /v1/chatwoot/agents-teams` in the client (the one-chatwoot-targets-reader
// lint plugin refuses a second one). Every picker that offers a Chatwoot agent or team
// gets its list here, so the three answers the endpoint can give are told apart in one place
// instead of per picker: a listing, a listing with some lists Chatwoot did not return
// (`unreadable`), and a request that failed outright (`failed`), which says nothing about the
// agent's inboxes and must never read as "no inbox bound" or "no team".

export interface ChatwootTargets {
  agents: Array<{ id: number; name: string }>;
  teams: Array<{ id: number; name: string }>;
  accounts: Array<{
    instanceId: string;
    accountId: number;
    accountName: string | null;
  }>;
  inboxesWithoutMembers: Array<{ id: string; name: string }>;
  // The lists Chatwoot did not return: empty here without meaning "nobody".
  unreadable: Array<"members" | "teams">;
  // The accounts the agent answers in, the contact-auth runtime's fallback count.
  responderAccountCount: number;
  pinGaps: Record<string, string[]>;
  // The request itself failed: nothing is known, which is not an empty listing.
  failed: boolean;
}

const FAILED: ChatwootTargets = {
  agents: [],
  teams: [],
  accounts: [],
  inboxesWithoutMembers: [],
  unreadable: [],
  responderAccountCount: 0,
  pinGaps: {},
  failed: true,
};

// null while loading (or while `enabled` is false). Read once per agent, or per inbox when `inboxId`
// narrows the listing to one of the agent's inboxes and its account.
export function useChatwootTargets(
  agentId: string,
  enabled = true,
  inboxId?: string,
): ChatwootTargets | null {
  const [state, setState] = useState<{
    agentId: string;
    inboxId: string | undefined;
    data: ChatwootTargets;
  } | null>(null);
  const loaded = state?.agentId === agentId && state.inboxId === inboxId;
  useEffect(() => {
    if (!enabled || loaded) return;
    let cancelled = false;
    void (async () => {
      let data: ChatwootTargets = FAILED;
      try {
        const { data: d } = await api.api.v1.chatwoot["agents-teams"]({
          agentId,
        }).get({ query: { inboxId } });
        if (d)
          data = {
            agents: d.agents,
            teams: d.teams,
            accounts: d.accounts,
            inboxesWithoutMembers: d.inboxesWithoutMembers ?? [],
            unreadable: d.unreadable ?? [],
            responderAccountCount: d.responderAccountCount ?? d.accounts.length,
            pinGaps: d.pinGaps ?? {},
            failed: false,
          };
      } catch {
        // NOTE: the request failed, so FAILED stands.
      }
      if (!cancelled) setState({ agentId, inboxId, data });
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, inboxId, enabled, loaded]);
  return loaded ? (state?.data ?? null) : null;
}

// The warning every picker shows for a list it could not trust: the request failed, or Chatwoot did
// not return one of the lists the picker reads (`needs`). Renders nothing otherwise. `incomplete`
// replaces the generic incomplete-list text where a picker has a more specific one.
export function ChatwootTargetsWarning({
  data,
  needs,
  incomplete,
}: {
  data: ChatwootTargets | null;
  needs: Array<"members" | "teams">;
  incomplete?: string;
}) {
  const { t } = useTranslation();
  if (!data) return null;
  const text = data.failed
    ? t(
        "editor.handoffTargetsLoadFailed",
        "Could not load the agents and teams from Chatwoot. Reload the page to try again.",
      )
    : needs.some((n) => data.unreadable.includes(n))
      ? (incomplete ??
        t(
          "editor.handoffTargetsUnreadable",
          "Chatwoot did not return every list of inbox members and teams for this agent just now, so the agents and teams on this screen may be incomplete and a saved target is kept as it is. Reload the page to try again, and if an inbox was deleted in Chatwoot, remove it in the Channels tab.",
        ))
      : null;
  if (!text) return null;
  return (
    <p className="text-warning text-xs" role="status">
      {text}
    </p>
  );
}
