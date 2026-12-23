import type { TFunction } from "i18next";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { api } from "@/client/lib/api";

// What a change does to the conversations an agent is holding, asked of the server before the change is
// made (docs/chatwoot.md, "A conversation held by an agent that does not answer"). Null when it could not
// be asked: the change is still allowed, and the text then says what happens without a number.
export interface HeldPreview {
  count: number;
  goesTo: "team" | "agent" | "none";
}

export async function agentStopPreview(
  agentId: string,
): Promise<HeldPreview | null> {
  try {
    const { data } = await api.api.v1
      .agents({ id: agentId })
      ["held-conversations"].get();
    return data?.held ?? null;
  } catch {
    return null;
  }
}

export async function inboxChangePreview(
  inboxId: string,
  nextAgentId: string | null,
): Promise<HeldPreview | null> {
  try {
    const { data } = await api.api.v1.chatwoot
      .inboxes({ id: inboxId })
      ["held-conversations"].get({
        query: nextAgentId === null ? {} : { agentId: nextAgentId },
      });
    return data?.held ?? null;
  } catch {
    return null;
  }
}

// Null when the change moves nobody, so there is nothing to say.
export function heldText(
  t: TFunction,
  preview: HeldPreview | null,
): string | null {
  if (preview === null)
    return t(
      "held.unknown",
      "Conversations in progress move too. Their number could not be read now.",
    );
  if (preview.count === 0 || preview.goesTo === "none") return null;
  return preview.goesTo === "agent"
    ? t(
        "held.toAgent",
        "{{count}} conversations in progress go to the new agent.",
        {
          count: preview.count,
        },
      )
    : t(
        "held.toTeam",
        "{{count}} conversations in progress are opened for the team.",
        {
          count: preview.count,
        },
      );
}

export function heldConfirm(
  t: TFunction,
  text: string,
  onConfirm: () => Promise<void>,
): ConfirmPayload {
  return {
    title: t("held.confirmTitle", "Change who answers this inbox?"),
    message: text,
    confirmLabel: t("held.confirm", "Change"),
    onConfirm,
  };
}

// What an agent that is already off is still holding, in the present: nothing opens it by itself.
export function stillHeldText(
  t: TFunction,
  preview: HeldPreview | null,
): string | null {
  if (preview === null || preview.count === 0) return null;
  return t(
    "held.stillHeld",
    "{{count}} conversations are still waiting on this agent, and the team is not told.",
    { count: preview.count },
  );
}
