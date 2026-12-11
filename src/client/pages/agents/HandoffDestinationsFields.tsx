import { useId } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Dropdown,
  FormField,
  Input,
  SelectableCard,
} from "@/client/components";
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
// inboxes, each selected with when to use it, plus where a call naming none of them goes. Picking
// needs the single account the ids belong to (`instanceId`); a list saved elsewhere is shown and can
// only be deselected.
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
  const idBase = useId();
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
    write(saved.map((d) => (keyOf(d) === k ? { ...d, ...patch } : d)));
  // The default is one choice over the selected destinations, and Chatwoot routing is the choice of
  // none: `isDefault` stays on the item, as stored.
  const ROUTE = "route";
  const setDefault = (value: string) =>
    write(saved.map((d) => ({ ...d, isDefault: keyOf(d) === value })));
  const defaultKey = saved.find((d) => d.isDefault);
  const kindLabel = (kind: "agent" | "team") =>
    kind === "team"
      ? t("editor.handoffDestinationTeam", "Team")
      : t("editor.handoffDestinationAgent", "Agent");

  return (
    <>
      <FormField
        label={t(
          "editor.handoffDestinations",
          "Destinations the AI can choose",
        )}
        group
        description={
          saved.length === 0
            ? t(
                "editor.handoffDestinationsHint",
                "Optional. Select where the AI may send a conversation and say when to use each one: it sees only these. With none selected, it sees the members of the conversation's inbox and all your teams.",
              )
            : t(
                "editor.handoffDestinationsListHint",
                "The AI sees only the selected destinations. With none selected, it sees the members of the conversation's inbox and all your teams.",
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
            className="flex flex-col gap-2"
            aria-label={t(
              "editor.handoffDestinations",
              "Destinations the AI can choose",
            )}
          >
            {rows.map((row) => {
              const k = keyOf(row);
              const d = savedOf.get(k);
              return (
                <li key={k}>
                  <SelectableCard
                    selected={!!d}
                    onToggle={() => toggle(row)}
                    disabled={!d && (full || row.unlisted)}
                    title={row.name}
                    badge={
                      <Badge variant="secondary">{kindLabel(row.kind)}</Badge>
                    }
                    description={
                      row.unlisted ? (
                        <span className="text-warning" role="status">
                          {t(
                            "editor.handoffDestinationUnlisted",
                            "Not in this agent's Chatwoot list",
                          )}
                        </span>
                      ) : undefined
                    }
                  >
                    {d && (
                      <div className="flex flex-col gap-1">
                        <label
                          htmlFor={`${idBase}-${k}`}
                          className="text-text-secondary text-xs font-medium"
                        >
                          {t(
                            "editor.handoffDestinationDescriptionLabel",
                            "When to send here",
                          )}
                        </label>
                        <Input
                          id={`${idBase}-${k}`}
                          value={d.description}
                          onChange={(e) =>
                            update(k, { description: e.target.value })
                          }
                          maxLength={HANDOFF_DESTINATION_DESCRIPTION_MAX}
                          aria-label={t(
                            "editor.handoffDestinationDescriptionAria",
                            "When to send here ({{name}})",
                            { name: row.name },
                          )}
                          placeholder={t(
                            "editor.handoffDestinationDescription",
                            "e.g. invoices, duplicate slips and late payments",
                          )}
                        />
                      </div>
                    )}
                  </SelectableCard>
                </li>
              );
            })}
          </ul>
        )}
      </FormField>
      {saved.length > 0 && (
        <FormField
          label={t(
            "editor.handoffDestinationsDefault",
            "If the AI picks none, or one off the list, the conversation goes to",
          )}
          group
        >
          <Dropdown
            value={defaultKey ? keyOf(defaultKey) : ROUTE}
            ariaLabel={t(
              "editor.handoffDestinationsDefault",
              "If the AI picks none, or one off the list, the conversation goes to",
            )}
            onChange={setDefault}
            items={[
              {
                value: ROUTE,
                label: t(
                  "editor.handoffDestinationsDefaultRoute",
                  "Chatwoot routing",
                ),
              },
              ...saved.map((d) => ({
                value: keyOf(d),
                label: d.name,
                description: kindLabel(d.kind),
              })),
            ]}
          />
        </FormField>
      )}
    </>
  );
}
