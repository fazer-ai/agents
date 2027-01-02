import type { TFunction } from "i18next";
import { ArrowRightLeft } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Input,
  Modal,
  Skeleton,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";

// "Hand to another agent" on the conversation page (docs/chatwoot.md, "A handover a person asks for"): every
// agent of the workspace, the ones that cannot take the conversation with the reason, and what the chosen one
// does first, said before the person confirms.

type OptionsResp = Awaited<
  ReturnType<
    ReturnType<typeof api.api.v1.conversations>["handover-options"]["get"]
  >
>;
type Options = NonNullable<OptionsResp["data"]>["options"];
type Option = Options["agents"][number];

// From how many agents on the list can be searched.
const SEARCHED_FROM = 8;

function blockedText(blocked: NonNullable<Options["blocked"]>, t: TFunction) {
  switch (blocked) {
    case "no-inbox-agent":
      return t(
        "conversation.handover.blocked.noInboxAgent",
        "No agent is bound to this conversation's inbox, so it cannot be handed to one.",
      );
    case "inbox-not-attached":
      return t(
        "conversation.handover.blocked.inboxNotAttached",
        "This conversation's inbox is not connected to its agent in Chatwoot. Reconnect the inbox in Channels.",
      );
    case "another-bot":
      return t(
        "conversation.handover.blocked.anotherBot",
        "Another system's bot has this conversation.",
      );
    case "in-progress":
      return t(
        "conversation.handover.blocked.inProgress",
        "This conversation is already being handed to an agent.",
      );
  }
}

function reasonText(reason: NonNullable<Option["reason"]>, t: TFunction) {
  switch (reason) {
    case "same-agent":
      return t("conversation.handover.reason.sameAgent", "Has it now");
    case "voice-agent":
      return t(
        "conversation.handover.reason.voice",
        "Answers calls, not messages",
      );
    case "off":
      return t("conversation.handover.reason.off", "Switched off");
    case "only-watches":
      return t("conversation.handover.reason.observes", "Only observes");
    case "no-bot":
      return t(
        "conversation.handover.reason.noBot",
        "No bot on this Chatwoot account yet: connect it to one of its inboxes once",
      );
    case "bot-unreadable":
      return t(
        "conversation.handover.reason.botUnreadable",
        "Its Chatwoot bot's token cannot be read: check the server's encryption key",
      );
    case "not-checked":
      return t(
        "conversation.handover.reason.notChecked",
        "Could not be checked: the server's log says why",
      );
    case "cannot-run":
      return t(
        "conversation.handover.reason.cannotRun",
        "Cannot run: check its model credential",
      );
    case "only-redirects":
      return t(
        "conversation.handover.reason.redirects",
        "Only sends this inbox's customers to the web chat",
      );
    case "test-mode":
      return t(
        "conversation.handover.reason.testMode",
        "In test mode, and /teste was not sent in this conversation",
      );
    case "outside-schedule":
      return t("conversation.handover.reason.schedule", "Outside its schedule");
  }
}

function firstText(first: Options["first"], agent: string, t: TFunction) {
  switch (first) {
    case "answers-now":
      return t(
        "conversation.handover.first.now",
        "The customer is waiting for an answer. {{agent}} answers as soon as you confirm.",
        { agent },
      );
    case "waits-for-next":
      return t(
        "conversation.handover.first.next",
        "No message is waiting for an answer. {{agent}} answers the customer's next one.",
        { agent },
      );
    case "being-answered":
      return t(
        "conversation.handover.first.beingAnswered",
        "An answer to the customer is already going out. {{agent}} answers the next message.",
        { agent },
      );
    case "unknown":
      return t(
        "conversation.handover.first.unknown",
        "Chatwoot did not say whether the customer is waiting. If so, {{agent}} answers as soon as you confirm. If not, it answers the next message.",
        { agent },
      );
  }
}

export function HandoverButton({
  conversationId,
  disabled,
  onDone,
}: {
  conversationId: string;
  disabled: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [options, setOptions] = useState<Options | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the last reading asked for is shown.
  const asked = useRef(0);

  const load = useCallback(async () => {
    asked.current += 1;
    const mine = asked.current;
    const failed = (e: unknown) =>
      apiErrorMessage(e) ||
      t("conversation.handover.loadFailed", "Could not list the agents.");
    setOptions(null);
    try {
      const { data, error: err } = await api.api.v1
        .conversations({ id: conversationId })
        ["handover-options"].get();
      if (mine !== asked.current) return;
      if (err || !data) setError(failed(err));
      else setOptions(data.options);
    } catch (e) {
      if (mine === asked.current) setError(failed(e));
    }
  }, [conversationId, t]);

  const modal = useModalController({
    onOpen: () => {
      setChosen(null);
      setSearch("");
      setError(null);
      void load();
    },
  });

  const agents = options?.agents ?? [];
  const wanted = search.trim().toLocaleLowerCase();
  const shown = agents
    .filter((a) => a.name.toLocaleLowerCase().includes(wanted))
    .sort((a, b) => Number(a.reason !== null) - Number(b.reason !== null));
  const agent = agents.find((a) => a.id === chosen && a.reason === null);

  const confirm = async () => {
    if (!agent || !options) return;
    setSending(true);
    setError(null);
    try {
      const { data, error: err } = await api.api.v1
        .conversations({ id: conversationId })
        .handover.post({ agentId: agent.id, holder: options.holder });
      if (err || !data) throw err ?? new Error("handover failed");
      if (data.outcome === "taken-over")
        showToast(
          t(
            "conversation.handover.takenOver",
            "Someone took the conversation while it was being handed over, so it stays with them.",
          ),
          "warning",
        );
      else if (data.outcome === "in-progress")
        showToast(
          t(
            "conversation.handover.inProgress",
            "Chatwoot has not confirmed yet. The handover goes on in the background, and this page shows when it is done.",
          ),
          "warning",
        );
      else
        showToast(
          data.answersNow
            ? t(
                "conversation.handover.doneNow",
                "{{agent}} has the conversation and is answering now.",
                { agent: agent.name },
              )
            : t(
                "conversation.handover.doneNext",
                "{{agent}} has the conversation and answers the next message.",
                { agent: agent.name },
              ),
          "success",
        );
      modal.close();
    } catch (e) {
      setError(
        apiErrorMessage(e) || t("conversation.opError", "Action failed."),
      );
      // What the list said no longer holds, and neither does a choice made from it.
      setChosen(null);
      void load();
    } finally {
      setSending(false);
      onDone();
    }
  };

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => modal.open()}
      >
        <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
        {t("conversation.handover.open", "Hand to another agent")}
      </Button>
      <Modal
        modal={modal}
        size="md"
        busy={sending}
        title={t("conversation.handover.title", "Hand to another agent")}
        description={t(
          "conversation.handover.description",
          "The agent you choose answers this conversation from now on.",
        )}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => modal.close()}
              disabled={sending}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              onClick={confirm}
              loading={sending}
              disabled={!agent || options?.blocked !== null}
            >
              {t("conversation.handover.confirm", "Hand over")}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {error && (
            <p role="alert" className="text-error text-sm">
              {error}
            </p>
          )}
          {options === null ? (
            !error && <Skeleton className="h-32 w-full" />
          ) : options.blocked !== null ? (
            <p className="text-text-secondary text-sm">
              {blockedText(options.blocked, t)}
            </p>
          ) : (
            <>
              {agents.length >= SEARCHED_FROM && (
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t(
                    "conversation.handover.search",
                    "Search agents",
                  )}
                  aria-label={t(
                    "conversation.handover.search",
                    "Search agents",
                  )}
                />
              )}
              <div
                role="radiogroup"
                aria-label={t("conversation.handover.agents", "Agents")}
                className="border-border divide-border max-h-96 divide-y overflow-y-auto rounded-lg border"
              >
                {shown.map((a) => (
                  <label
                    key={a.id}
                    className={cn(
                      "flex items-start gap-3 px-3 py-2.5 text-sm",
                      a.reason === null
                        ? "hover:bg-bg-hover cursor-pointer"
                        : "cursor-not-allowed",
                      a.id === chosen && "bg-accent-soft",
                    )}
                  >
                    <input
                      type="radio"
                      name="handover-agent"
                      className="accent-accent mt-0.5"
                      checked={a.id === chosen}
                      disabled={a.reason !== null || sending}
                      onChange={() => setChosen(a.id)}
                    />
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block break-words",
                          a.reason === null
                            ? "text-text-primary"
                            : "text-text-muted",
                        )}
                      >
                        {a.name}
                      </span>
                      {a.reason !== null && (
                        <span className="text-text-muted block text-xs">
                          {reasonText(a.reason, t)}
                        </span>
                      )}
                    </span>
                    {a.ofInbox && (
                      <Badge variant="secondary">
                        {t(
                          "conversation.handover.ofInbox",
                          "This inbox's agent",
                        )}
                      </Badge>
                    )}
                  </label>
                ))}
                {shown.length === 0 && (
                  <p className="text-text-muted px-3 py-2.5 text-sm">
                    {t("conversation.handover.noneFound", "No agent found.")}
                  </p>
                )}
              </div>
              {agent && (
                <div className="text-text-secondary space-y-1 text-sm">
                  <p>{firstText(options.first, agent.name, t)}</p>
                  {options.withTeam && (
                    <p>
                      {t(
                        "conversation.handover.leavesTeam",
                        "The conversation leaves the team. To take it back, hand it to a human.",
                      )}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
