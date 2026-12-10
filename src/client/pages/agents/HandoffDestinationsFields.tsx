import { useTranslation } from "react-i18next";
import { FormField, Input } from "@/client/components";
import { cn } from "@/client/lib/utils";
import { clipText } from "@/lib/text";
import {
  HANDOFF_DESTINATION_DESCRIPTION_MAX,
  HANDOFF_DESTINATION_NAME_MAX,
} from "@/modules/agents/text-caps";
import { HANDOFF_DESTINATIONS_MAX } from "@/modules/handoff/settings";
import type { HandoffDestinationUi, HandoffUiState } from "./types";

type Target = { kind: "agent" | "team"; id: number; name: string };

const keyOf = (t: { kind: string; id: number }) => `${t.kind}:${t.id}`;

// The closed list "Let the AI choose" picks from: the account's teams and the members of this agent's
// inboxes, each ticked with when to use it, one of them the default. Picking needs the single account
// the ids belong to (`instanceId`); a list saved elsewhere is shown and can only be unticked.
export function HandoffDestinationsFields({
  handoff,
  setHandoff,
  teams,
  agents,
  instanceId,
}: {
  handoff: HandoffUiState;
  setHandoff: (h: HandoffUiState) => void;
  teams: Array<{ id: number; name: string }>;
  agents: Array<{ id: number; name: string }>;
  // The account the listing is from, or null when it cannot be offered (no account, or several).
  instanceId: number | null;
}) {
  const { t } = useTranslation();
  const saved = handoff.destinations;
  const listed: Target[] =
    instanceId == null
      ? []
      : [
          ...teams.map((tm) => ({
            kind: "team" as const,
            id: tm.id,
            name: tm.name,
          })),
          ...agents.map((a) => ({
            kind: "agent" as const,
            id: a.id,
            name: a.name,
          })),
        ];
  // A list saved in another account names ids that mean something else here: none of it is matched
  // against this listing, and nothing new is ticked until it is cleared.
  const sameAccount =
    saved.length === 0 ||
    handoff.destinationsInstanceId == null ||
    handoff.destinationsInstanceId === instanceId;
  const listedKeys = new Set(sameAccount ? listed.map(keyOf) : []);
  // A saved destination the listing does not offer (another account, a team since deleted, a member
  // who left the inbox) stays visible so it can be unticked.
  const rows: Array<Target & { unlisted: boolean }> = [
    ...listed
      .filter((x) => sameAccount || !saved.some((d) => keyOf(d) === keyOf(x)))
      .map((x) => ({ ...x, unlisted: false })),
    ...saved
      .filter((d) => !listedKeys.has(keyOf(d)))
      .map((d) => ({ kind: d.kind, id: d.id, name: d.name, unlisted: true })),
  ];
  const savedOf = new Map(saved.map((d) => [keyOf(d), d]));
  const full = saved.length >= HANDOFF_DESTINATIONS_MAX || !sameAccount;

  // The account belongs to the list, not to this listing: a new list takes the listing's, and an edit
  // keeps the one the saved ids were picked in until the list is cleared.
  const write = (destinations: HandoffDestinationUi[]) =>
    setHandoff({
      ...handoff,
      destinations,
      destinationsInstanceId:
        destinations.length === 0
          ? null
          : saved.length === 0
            ? instanceId
            : handoff.destinationsInstanceId,
    });
  const toggle = (row: Target) => {
    const k = keyOf(row);
    if (savedOf.has(k)) write(saved.filter((d) => keyOf(d) !== k));
    else
      write([
        ...saved,
        {
          kind: row.kind,
          id: row.id,
          name: clipText(row.name, HANDOFF_DESTINATION_NAME_MAX),
          description: "",
          isDefault: false,
        },
      ]);
  };
  const update = (k: string, patch: Partial<HandoffDestinationUi>) =>
    write(
      saved.map((d) =>
        keyOf(d) === k
          ? { ...d, ...patch }
          : patch.isDefault
            ? { ...d, isDefault: false }
            : d,
      ),
    );

  const hasDefault = saved.some((d) => d.isDefault);
  return (
    <FormField
      label={t("editor.handoffDestinations", "Destinations the AI can choose")}
      group
      description={
        saved.length === 0
          ? t(
              "editor.handoffDestinationsHint",
              "Optional. Tick where the AI may send a conversation and say when to use each one: it sees only these. With none ticked, it sees the members of the conversation's inbox and all your teams.",
            )
          : hasDefault
            ? t(
                "editor.handoffDestinationsDefaultHint",
                "The AI sees only the ticked destinations. A choice off the list, or no choice, goes to the default. With none ticked, it sees the inbox's members and all your teams.",
              )
            : t(
                "editor.handoffDestinationsNoDefaultHint",
                "The AI sees only the ticked destinations. With no default, a choice off the list, or no choice, goes to Chatwoot routing. With none ticked, it sees the inbox's members and all your teams.",
              )
      }
    >
      {rows.length === 0 ? (
        <p className="text-text-muted text-xs">
          {t(
            "editor.handoffDestinationsNone",
            "No team or inbox member to choose from in Chatwoot.",
          )}
        </p>
      ) : (
        <ul
          className="divide-border border-border flex flex-col divide-y rounded-md border"
          aria-label={t(
            "editor.handoffDestinations",
            "Destinations the AI can choose",
          )}
        >
          {rows.map((row) => {
            const k = keyOf(row);
            const d = savedOf.get(k);
            const kindLabel =
              row.kind === "team"
                ? t("editor.handoffDestinationTeam", "Team")
                : t("editor.handoffDestinationAgent", "Agent");
            return (
              <li key={k} className="flex flex-col gap-2 px-3 py-2">
                <div className="flex items-center gap-3">
                  <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={!!d}
                      disabled={!d && (full || row.unlisted)}
                      onChange={() => toggle(row)}
                    />
                    <span className={cn("truncate", d && "text-text-primary")}>
                      {row.name}
                    </span>
                    <span className="text-text-muted text-xs">{kindLabel}</span>
                    {row.unlisted && (
                      <span className="text-warning text-xs" role="status">
                        {t(
                          "editor.handoffDestinationUnlisted",
                          "Not in this agent's Chatwoot list",
                        )}
                      </span>
                    )}
                  </label>
                  {d && (
                    <label className="text-text-secondary flex items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        className="accent-accent"
                        checked={d.isDefault}
                        onChange={() => update(k, { isDefault: !d.isDefault })}
                      />
                      {t("editor.handoffDestinationDefault", "Default")}
                    </label>
                  )}
                </div>
                {d && (
                  <Input
                    value={d.description}
                    onChange={(e) => update(k, { description: e.target.value })}
                    maxLength={HANDOFF_DESTINATION_DESCRIPTION_MAX}
                    aria-label={t(
                      "editor.handoffDestinationDescriptionAria",
                      "When to send to {{name}}",
                      { name: row.name },
                    )}
                    placeholder={t(
                      "editor.handoffDestinationDescription",
                      "When to send here, e.g. quotes, prices and purchases",
                    )}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </FormField>
  );
}
