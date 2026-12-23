import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Badge } from "@/client/components";
import type { api } from "@/client/lib/api";

type References = Awaited<
  ReturnType<
    ReturnType<(typeof api.api.v1)["data-tables"]>["references"]["get"]
  >
>["data"];
export type TableReferences = NonNullable<References>["references"];

// Who looks the table up, and what that means for what is written in it.
export function TableUsage({ references }: { references: TableReferences }) {
  const { t } = useTranslation();
  const { agents, mentions } = references;
  const granted = new Set(agents.map((a) => a.id));
  const only = mentions.filter((a) => !granted.has(a.id));
  return (
    <div className="text-text-muted flex flex-col gap-1.5 text-sm">
      {agents.length === 0 ? (
        <p>
          {t(
            "dataTables.usedByNone",
            "No agent looks this table up yet. Turn it on in an agent's Tools tab.",
          )}
        </p>
      ) : (
        <>
          <AgentLinks
            label={t("dataTables.usedBy", "Looked up by")}
            agents={agents}
          />
          <p>
            {t(
              "dataTables.sayable",
              "What these agents read here can be said to the customer. Hide a column from agents if it should stay inside.",
            )}
          </p>
        </>
      )}
      {only.length > 0 && (
        <AgentLinks
          label={t(
            "dataTables.mentionedBy",
            "Named in the instructions or settings of agents that do not have it",
          )}
          agents={only}
        />
      )}
    </div>
  );
}

function AgentLinks({
  label,
  agents,
}: {
  label: string;
  agents: TableReferences["agents"];
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span>{label}</span>
      {agents.map((a) => (
        <Link key={a.id} to={`/agents/${a.id}/tools`}>
          <Badge
            variant="secondary"
            className="hover:bg-bg-hover transition-colors"
          >
            {a.name}
          </Badge>
        </Link>
      ))}
    </div>
  );
}
