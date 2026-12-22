import {
  AlertTriangle,
  Bot,
  ChevronRight,
  Eye,
  FileClock,
  MessagesSquare,
  Search,
  User,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import {
  Badge,
  Button,
  Card,
  DataBoundary,
  type FilterPillItem,
  FilterPills,
  OutOfHoursBadge,
  PageContainer,
  Select,
  Skeleton,
} from "@/client/components";
import { useTenantEvents } from "@/client/hooks/useTenantEvents";
import { api } from "@/client/lib/api";

// Types derived from the Eden treaty — never hand-declared (see docs/eden-treaty.md).
type ConversationsData = Awaited<
  ReturnType<typeof api.api.v1.conversations.get>
>["data"];
type AgentOption = NonNullable<
  Awaited<ReturnType<typeof api.api.v1.conversations.agents.get>>["data"]
>["agents"][number];
type Conversation = NonNullable<ConversationsData>["conversations"][number];

type BadgeVariant = "primary" | "secondary" | "success" | "warning" | "info";

// t('conversations.status.open', 'Open')
// t('conversations.status.pending', 'Pending')
// t('conversations.status.resolved', 'Resolved')
// t('conversations.status.snoozed', 'Snoozed')
const STATUS_VARIANT: Record<string, BadgeVariant> = {
  open: "info",
  pending: "warning",
  resolved: "success",
  snoozed: "secondary",
};

function ConversationRow({ c, active }: { c: Conversation; active: boolean }) {
  const { t, i18n } = useTranslation();
  const isHuman = c.assigneeType === "User";
  const when = c.lastEventAt
    ? new Date(c.lastEventAt).toLocaleString(i18n.language)
    : null;
  return (
    <li>
      <Link
        to={`/conversations/${c.id}`}
        className="hover:bg-bg-hover flex items-center justify-between gap-4 rounded-lg px-3 py-2.5 transition-colors"
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-text-primary truncate font-medium">
              {c.contact?.name ??
                t("conversations.unknownContact", "Unknown contact")}
            </span>
            <Badge variant={STATUS_VARIANT[c.status] ?? "secondary"}>
              {/* biome-ignore lint/plugin/no-dynamic-i18n-key: status keys extracted via magic comments above STATUS_VARIANT */}
              {t(`conversations.status.${c.status}`, c.status)}
            </Badge>
            {c.lastError && (
              <Badge variant="error" className="flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                {t("conversations.errorBadge", "Error")}
              </Badge>
            )}
            {c.outOfHours && <OutOfHoursBadge />}
            {c.awaitingApproval && (
              <Badge variant="warning" className="flex items-center gap-1">
                <FileClock className="h-3 w-3" aria-hidden="true" />
                {t(
                  "conversations.awaitingApproval",
                  "Document awaiting approval",
                )}
              </Badge>
            )}
            {c.observerNames.length > 0 && (
              <Badge variant="secondary" className="flex items-center gap-1">
                <Eye className="h-3 w-3" aria-hidden="true" />
                <span className="sr-only">
                  {t("conversations.observedBy", "Observed by {{names}}", {
                    names: c.observerNames.join(", "),
                  })}
                </span>
                <span aria-hidden="true">{c.observerNames.join(", ")}</span>
              </Badge>
            )}
          </div>
          <p className="text-text-muted mt-0.5 truncate text-xs">
            {c.inbox?.name ?? t("conversations.noInbox", "No inbox")}
            {when ? ` · ${when}` : ""}
          </p>
        </div>
        <div className="text-text-secondary flex shrink-0 items-center gap-1.5 text-xs">
          {active && (
            <span
              className="text-accent flex items-center gap-1"
              aria-live="polite"
            >
              <span
                className="bg-accent-solid h-1.5 w-1.5 animate-pulse rounded-full"
                aria-hidden="true"
              />
              {t("conversations.working", "Working…")}
            </span>
          )}
          {isHuman ? (
            <>
              <User className="h-3.5 w-3.5" aria-hidden="true" />
              {c.assigneeName ??
                t("conversations.assignee.human", "Human #{{id}}", {
                  id: c.assigneeId ?? "?",
                })}
            </>
          ) : (
            <>
              <Bot className="text-accent h-3.5 w-3.5" aria-hidden="true" />
              {c.agentName ?? t("conversations.assignee.ai", "AI")}
            </>
          )}
          <ChevronRight
            className="text-text-muted h-4 w-4"
            aria-hidden="true"
          />
        </div>
      </Link>
    </li>
  );
}

// How often a row flagged as awaiting approval is asked again while the list stays open. An object so
// a test can shorten it.
export const flagRefresh = { ms: 30_000 };

// Static keys so the skeleton rows don't key off the array index.
const CONV_SKELETON_KEYS = [
  "conv-0",
  "conv-1",
  "conv-2",
  "conv-3",
  "conv-4",
  "conv-5",
];

// Bespoke loading placeholder mirroring the conversation list rows
// (title + status badge, contact sub-line, the working dot + timestamp + chevron).
function ConversationsSkeleton() {
  return (
    <Card className="p-1.5">
      <ul aria-hidden="true" className="flex flex-col gap-0.5">
        {CONV_SKELETON_KEYS.map((key) => (
          <li
            key={key}
            className="flex items-center justify-between gap-4 rounded-lg px-3 py-2.5"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-5 w-16" />
              </div>
              <Skeleton className="mt-0.5 h-3 w-56" />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Skeleton className="h-3.5 w-3.5 rounded-full" />
              <Skeleton className="h-3 w-12" />
              <Skeleton className="h-4 w-4" />
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function ConversationsPage() {
  const { t, i18n } = useTranslation();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [status, setStatus] = useState("");
  // The agent filter lives in the URL, so a view narrowed to one persona can be linked and
  // survives a reload. Empty means every agent.
  const [searchParams, setSearchParams] = useSearchParams();
  const agentId = searchParams.get("agentId") ?? "";
  // A dashboard figure's conversations (its window of creation, inbox and outcome), when the list
  // was opened from one. The agent filter above then reads as the dashboard's.
  const createdSince = searchParams.get("createdSince") ?? "";
  const createdUntil = searchParams.get("createdUntil") ?? "";
  const inboxId = searchParams.get("inboxId") ?? "";
  const outcome = searchParams.get("outcome") ?? "";
  const fromDashboard = Boolean(
    createdSince || createdUntil || inboxId || outcome,
  );
  const setAgentId = useCallback(
    (next: string) =>
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (next) params.set("agentId", next);
          else params.delete("agentId");
          return params;
        },
        { replace: true },
      ),
    [setSearchParams],
  );
  // Read from the conversations' own agent list, not `/v1/agents`, which is admin-only: a user who
  // can read this screen must be able to see and clear the filter. Null while loading or unreadable.
  const [agents, setAgents] = useState<AgentOption[] | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  // Keyset pagination: the cursor for the next (older) page, null when fully loaded.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Conversations with a live agent turn in flight (the "working" indicator).
  const [activeIds, setActiveIds] = useState<Set<string>>(new Set());
  const activityTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );

  // Debounce the search box so each keystroke doesn't fire a request.
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(id);
  }, [search]);

  const drillQuery = useMemo(
    () => ({
      ...(createdSince ? { createdSince } : {}),
      ...(createdUntil ? { createdUntil } : {}),
      ...(inboxId ? { inboxId } : {}),
      ...(outcome ? { outcome } : {}),
    }),
    [createdSince, createdUntil, inboxId, outcome],
  );
  const outcomeLabel: Record<string, string> = {
    all: t("conversations.drill.all", "every conversation"),
    involved: t("conversations.drill.involved", "handled by the agent"),
    resolved_by_agent: t(
      "conversations.drill.resolved",
      "resolved by the agent",
    ),
    handoff: t("conversations.drill.handoff", "handed over to a person"),
  };

  const fetchConversations = useCallback(async () => {
    const { data, error: err } = await api.api.v1.conversations.get({
      query: {
        ...(status ? { status } : {}),
        ...(debouncedSearch ? { q: debouncedSearch } : {}),
        ...(agentId ? { agentId } : {}),
        ...drillQuery,
      },
    });
    if (err || !data) {
      setError(true);
      return;
    }
    setError(false);
    setConversations(data.conversations);
    setNextCursor(data.nextCursor);
  }, [status, debouncedSearch, agentId, drillQuery]);

  // Append the next page (older conversations), de-duping by id since a live re-sort may have
  // pulled a row into an earlier page meanwhile.
  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const { data, error: err } = await api.api.v1.conversations.get({
        query: {
          ...(status ? { status } : {}),
          ...(debouncedSearch ? { q: debouncedSearch } : {}),
          ...(agentId ? { agentId } : {}),
          ...drillQuery,
          cursor: nextCursor,
        },
      });
      if (err || !data) return;
      setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        return [...prev, ...data.conversations.filter((c) => !seen.has(c.id))];
      });
      setNextCursor(data.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, status, debouncedSearch, agentId, drillQuery]);

  useEffect(() => {
    let active = true;
    void api.api.v1.conversations.agents.get().then(({ data }) => {
      if (active) setAgents(data?.agents ?? null);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchConversations().finally(() => {
      if (active) setLoading(false);
    });
    // Refetch on reconnect catches anything missed while disconnected (Bun
    // publish is a no-op for an absent socket).
    return () => {
      active = false;
    };
  }, [fetchConversations]);

  // A conversation event can come with an approval decided, opened or expired, and the row's flag is
  // not in the event: it is asked again, for that conversation alone.
  // Only the latest read per conversation is applied: two events close together ask twice, and the
  // older answer arriving last would put back a flag the newer one cleared.
  const flagReads = useRef(new Map<string, number>());
  // The conversations with a flag read still out: the slow clock skips them, so a read slower than
  // the clock is answered instead of being superseded on every tick.
  const flagInFlight = useRef(new Set<string>());
  const refreshAwaitingApproval = useCallback(
    async (conversationId: string) => {
      const read = (flagReads.current.get(conversationId) ?? 0) + 1;
      flagReads.current.set(conversationId, read);
      flagInFlight.current.add(conversationId);
      try {
        const { data } = await api.api.v1["document-approvals"].get({
          query: { conversationId, waiting: "true", limit: "1" },
        });
        if (!data || flagReads.current.get(conversationId) !== read) return;
        const awaiting = data.requests.length > 0;
        setConversations((prev) =>
          prev.map((c) =>
            c.id === conversationId && c.awaitingApproval !== awaiting
              ? { ...c, awaitingApproval: awaiting }
              : c,
          ),
        );
      } catch {
        // The flag stays as the list last read it; the next event or load asks again.
      } finally {
        if (flagReads.current.get(conversationId) === read) {
          flagInFlight.current.delete(conversationId);
        }
      }
    },
    [],
  );

  // A flagged row is also read again on a slow clock: a decision does not always leave an event (no
  // bot left to write the note), and the flag must not outlive the request it stands for.
  // The clock runs while anything is flagged and reads which rows are through a ref: tied to the list
  // itself, every live event that re-sorts it would restart the clock before it ever fired.
  const flaggedIds = useRef<string[]>([]);
  flaggedIds.current = conversations
    .filter((c) => c.awaitingApproval)
    .map((c) => c.id);
  const anyFlagged = flaggedIds.current.length > 0;
  useEffect(() => {
    if (!anyFlagged) return;
    const timer = setInterval(() => {
      for (const id of flaggedIds.current) {
        if (!flagInFlight.current.has(id)) void refreshAwaitingApproval(id);
      }
    }, flagRefresh.ms);
    return () => clearInterval(timer);
  }, [anyFlagged, refreshAwaitingApproval]);

  // Live updates on the active tenant's channel. Known rows merge in place (and
  // re-sort by recency); an unknown id (a brand-new conversation) triggers a
  // lightweight refetch so it appears without a full reload.
  useTenantEvents({
    onConversation: (event) => {
      void refreshAwaitingApproval(event.conversationId);
      setConversations((prev) => {
        const current = prev.find((c) => c.id === event.conversationId);
        if (!current) {
          void fetchConversations();
          return prev;
        }
        // Narrowed to an outcome (a dashboard figure's conversations), a change can move a row out
        // of the list (a reopen, a person taking over) and the event does not carry what decides
        // it, so the server answers again instead of the row being merged in place.
        if (outcome && outcome !== "all") {
          void fetchConversations();
          return prev;
        }
        const merged: Conversation = {
          ...current,
          status: event.status ?? current.status,
          assigneeId: event.assigneeId,
          assigneeType: event.assigneeType,
          lastEventAt: event.lastEventAt ?? current.lastEventAt,
        };
        return prev
          .map((c) => (c.id === merged.id ? merged : c))
          .sort((a, b) => {
            const ta = a.lastEventAt ? Date.parse(a.lastEventAt) : 0;
            const tb = b.lastEventAt ? Date.parse(b.lastEventAt) : 0;
            return tb - ta;
          });
      });
    },
    // Toggle the per-row "working" indicator. A per-id TTL is the safety net for
    // a "finished" lost to a socket gap (the runtime always emits it otherwise).
    onAgentActivity: (event) => {
      const timers = activityTimers.current;
      const existing = timers.get(event.conversationId);
      if (existing) clearTimeout(existing);
      const clear = () => {
        timers.delete(event.conversationId);
        setActiveIds((prev) => {
          if (!prev.has(event.conversationId)) return prev;
          const next = new Set(prev);
          next.delete(event.conversationId);
          return next;
        });
      };
      if (event.phase === "finished") {
        clear();
        return;
      }
      setActiveIds((prev) => {
        if (prev.has(event.conversationId)) return prev;
        const next = new Set(prev);
        next.add(event.conversationId);
        return next;
      });
      timers.set(event.conversationId, setTimeout(clear, 30_000));
    },
  });

  // Clear all pending TTL timers on unmount.
  useEffect(() => {
    const timers = activityTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  return (
    <PageContainer className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <MessagesSquare className="text-accent h-6 w-6" aria-hidden="true" />
          <div>
            <h1 className="text-text-primary text-xl font-semibold">
              {t("conversations.title", "Conversations")}
            </h1>
            <p className="text-text-muted mt-0.5 text-sm">
              {t(
                "conversations.subtitle",
                "Live conversations with their assignment status (AI or a human).",
              )}
            </p>
          </div>
        </div>
      </header>

      <div className="relative min-w-0">
        <Search
          className="text-text-muted pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2"
          aria-hidden="true"
        />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t(
            "conversations.search",
            "Search by contact or conversation #…",
          )}
          aria-label={t(
            "conversations.search",
            "Search by contact or conversation #…",
          )}
          className="border-border-hover bg-bg-tertiary text-text-primary placeholder-text-placeholder focus:border-border-focus focus:ring-accent-soft h-8 w-full rounded-md border pr-2.5 pl-8 text-sm transition-colors focus:ring-2 focus:outline-none"
        />
      </div>

      {agents && (agents.length > 1 || agentId) && (
        <Select
          wrapperClassName="sm:max-w-xs"
          value={agentId}
          onChange={(e) => setAgentId(e.target.value)}
          aria-label={t("conversations.filterAgent", "Filter by agent")}
        >
          <option value="">{t("conversations.allAgents", "All agents")}</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          {/* A linked or stale id this tenant has no agent for: shown, so the list being empty
              reads as the filter's answer rather than as a broken page. */}
          {agentId && !agents.some((a) => a.id === agentId) && (
            <option value={agentId}>
              {t("conversations.unknownAgent", "Unknown agent")}
            </option>
          )}
        </Select>
      )}

      {fromDashboard && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="border-border bg-bg-tertiary text-text-secondary inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs">
            {t("conversations.drill.label", "From the dashboard: {{outcome}}", {
              outcome: outcomeLabel[outcome || "all"] ?? outcome,
            })}
            {createdSince && createdUntil
              ? ` · ${t(
                  "conversations.drill.range",
                  "started {{from}} to {{to}}",
                  {
                    from: new Date(createdSince).toLocaleDateString(
                      i18n.language,
                    ),
                    to: new Date(
                      new Date(createdUntil).getTime() - 1,
                    ).toLocaleDateString(i18n.language),
                  },
                )}`
              : ""}
            <button
              type="button"
              onClick={() =>
                setSearchParams(
                  (prev) => {
                    const next = new URLSearchParams(prev);
                    for (const k of [
                      "createdSince",
                      "createdUntil",
                      "inboxId",
                      "outcome",
                    ])
                      next.delete(k);
                    return next;
                  },
                  { replace: true },
                )
              }
              aria-label={t(
                "conversations.drill.clear",
                "Clear the dashboard filter",
              )}
              className="text-text-muted hover:text-text-primary"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </span>
        </div>
      )}

      <FilterPills
        value={status}
        onChange={setStatus}
        aria-label={t("conversations.filterStatus", "Filter by status")}
        items={
          [
            { key: "", label: t("conversations.allStatuses", "All") },
            { key: "open", label: t("conversations.status.open", "Open") },
            {
              key: "pending",
              label: t("conversations.status.pending", "Pending"),
            },
            {
              key: "resolved",
              label: t("conversations.status.resolved", "Resolved"),
            },
            {
              key: "snoozed",
              label: t("conversations.status.snoozed", "Snoozed"),
            },
          ] satisfies FilterPillItem[]
        }
      />

      <DataBoundary
        loading={loading}
        error={error}
        isEmpty={conversations.length === 0}
        onRetry={fetchConversations}
        loadingLabel={t("conversations.loading", "Loading conversations…")}
        errorLabel={t("conversations.error", "Could not load conversations.")}
        skeleton={<ConversationsSkeleton />}
        empty={
          <p className="text-text-muted px-4 py-10 text-center text-sm">
            {t("conversations.empty", "No conversations yet.")}
          </p>
        }
      >
        <div className="flex flex-col gap-3">
          <Card className="p-1.5">
            <ul className="flex flex-col gap-0.5">
              {conversations.map((c) => (
                <ConversationRow
                  key={c.id}
                  c={c}
                  active={activeIds.has(c.id)}
                />
              ))}
            </ul>
          </Card>
          {nextCursor && (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                onClick={loadMore}
                loading={loadingMore}
              >
                {t("conversations.loadMore", "Load more")}
              </Button>
            </div>
          )}
        </div>
      </DataBoundary>
    </PageContainer>
  );
}
