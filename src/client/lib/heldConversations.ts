import type { TFunction } from "i18next";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { api } from "@/client/lib/api";

// What a change does to the conversations an agent is holding, asked of the server before the change is
// made (docs/chatwoot.md, "A conversation held by an agent that does not answer"). Null when it could not
// be asked: the change is still allowed, and the text then says what happens without a number.
export interface HeldPreview {
  count: number;
  goesTo: "team" | "agent" | "none";
  // Besides `count`: the ones of an inbox another agent answers now, which go to that agent.
  toAgent?: number;
  // Being moved already, so the number is on its way down.
  underway?: true;
  // Of an agent: some inbox has it as its agent, so its switch is what opens the customers' messages there.
  answers?: true;
}

// What the agent's General tab says under the switch: what saving does, what is still held with the way
// to open it, or that it is being opened (`done`).
export interface HeldNotice {
  text: string;
  done?: true;
  action?: { label: string; busy: boolean; run: () => Promise<void> };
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
  if (preview.goesTo === "agent")
    return t(
      "held.toAgent",
      "{{count}} conversations in progress go to the agent that has the inbox.",
      { count: preview.count },
    );
  const toTeam = t(
    "held.toTeam",
    "{{count}} conversations in progress are opened for the team.",
    { count: preview.count },
  );
  if (!preview.toAgent) return toTeam;
  const toAgent = t(
    "held.alsoToAgent",
    "{{count}} more go to the agent that has their inbox.",
    { count: preview.toAgent },
  );
  return `${toTeam} ${toAgent}`;
}

// The same, of a switch turned off in the form and not saved yet.
export function heldOnSaveText(
  t: TFunction,
  preview: HeldPreview | null,
): string | null {
  if (preview === null)
    return t(
      "held.onSaveUnknown",
      "When you save, the conversations in progress move too. Their number could not be read now.",
    );
  const what = heldText(t, preview);
  return what && t("held.onSave", "When you save, {{what}}", { what });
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

// What an agent that is already off is still holding, in the present: nothing moves it by itself. Silent
// while a pass is moving it, right after the switch included.
export function stillHeldText(
  t: TFunction,
  preview: HeldPreview | null,
): string | null {
  if (preview === null || preview.count === 0 || preview.underway) return null;
  return t(
    "held.stillHeld",
    "{{count}} conversations are still waiting on this agent, and the team is not told.",
    { count: preview.count + (preview.toAgent ?? 0) },
  );
}

// The button's name says where they go, and where they go to two places it only says they leave.
export function releaseLabel(t: TFunction, preview: HeldPreview): string {
  return preview.goesTo === "team" && !preview.toAgent
    ? t("held.release", "Open for the team")
    : t("held.releaseMixed", "Release them");
}
