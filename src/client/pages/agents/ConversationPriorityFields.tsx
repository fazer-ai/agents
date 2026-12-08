import type { TFunction } from "i18next";
import {
  CircleAlert,
  type LucideIcon,
  SignalHigh,
  SignalLow,
  SignalMedium,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { FormField, SwitchField, Textarea } from "@/client/components";
import { cn } from "@/client/lib/utils";
import {
  CONVERSATION_PRIORITY_VALUES,
  type ConversationPriorityValue,
} from "@/graph/tools/catalog";
import { TOOL_INSTRUCTIONS_MAX } from "@/modules/agents/text-caps";
import { readAllowedPriorities } from "@/modules/agents/tool-guidance";
import { FieldSize } from "./CallFloor";

// Mirrors the two places set_conversation_priority is configured: its note in
// agent.settings.toolGuidance and the priorities it may set in agent.settings.setConversationPriority.
export interface ConversationPriorityState {
  instructions: string;
  allowed: ConversationPriorityValue[];
}

export function readConversationPriorityState(
  settings: Record<string, unknown>,
): ConversationPriorityState {
  const guidance = settings.toolGuidance;
  const note =
    guidance && typeof guidance === "object" && !Array.isArray(guidance)
      ? (guidance as Record<string, unknown>).set_conversation_priority
      : undefined;
  return {
    instructions: typeof note === "string" ? note : "",
    allowed: readAllowedPriorities(settings),
  };
}

// In catalog order, so ticking in a different order is not an edit.
export function serializeAllowedPriorities(
  allowed: readonly ConversationPriorityValue[],
): ConversationPriorityValue[] {
  return CONVERSATION_PRIORITY_VALUES.filter((v) => allowed.includes(v));
}

export function priorityLabel(
  t: TFunction,
  value: ConversationPriorityValue,
): string {
  switch (value) {
    case "urgent":
      return t("editor.conversationPriority.urgent", "Urgent");
    case "high":
      return t("editor.conversationPriority.high", "High");
    case "medium":
      return t("editor.conversationPriority.medium", "Medium");
    case "low":
      return t("editor.conversationPriority.low", "Low");
    case "none":
      return t("editor.conversationPriority.none", "None (clear)");
  }
}

// Props named after the block, not `value`: the editor's text-cap fence reads the textarea by the
// expression it renders (tests/client/editor-text-caps.test.ts).
export function ConversationPriorityFields({
  conversationPriority,
  setConversationPriority,
  showInstructions,
  instructionsError,
}: {
  conversationPriority: ConversationPriorityState;
  setConversationPriority: (v: ConversationPriorityState) => void;
  showInstructions: boolean;
  instructionsError?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      {showInstructions && (
        <FormField
          label={t(
            "editor.conversationPriority.instructions",
            "Usage guidance",
          )}
          error={instructionsError}
          group
          description={t(
            "editor.conversationPriority.instructionsHint",
            "Optional. When the agent should raise or clear the conversation's priority.",
          )}
        >
          <Textarea
            value={conversationPriority.instructions}
            onChange={(e) =>
              setConversationPriority({
                ...conversationPriority,
                instructions: e.target.value,
              })
            }
            rows={3}
            maxLength={TOOL_INSTRUCTIONS_MAX}
            placeholder={t(
              "editor.conversationPriority.instructionsPlaceholder",
              "e.g. Set urgent right before handing off a clinical case or an emergency.",
            )}
          />
          <FieldSize
            max={TOOL_INSTRUCTIONS_MAX}
            text={conversationPriority.instructions}
            sentWith="toolDescription"
          />
        </FormField>
      )}
      <FormField
        label={t(
          "editor.conversationPriority.allowed",
          "Priorities it may set",
        )}
        group
        description={
          isRestricted(conversationPriority.allowed)
            ? t(
                "editor.conversationPriority.allowedHint",
                "Optional. Another value is refused and the agent is told which ones it may use.",
              )
            : t(
                "editor.conversationPriority.anyHint",
                "Optional. With no priority picked, the agent may set any of them.",
              )
        }
      >
        <AllowedPriorities
          allowed={conversationPriority.allowed}
          onChange={(allowed) =>
            setConversationPriority({ ...conversationPriority, allowed })
          }
        />
      </FormField>
    </div>
  );
}

// An empty list means any value; anything in it restricts the tool to the list.
function isRestricted(allowed: readonly ConversationPriorityValue[]): boolean {
  return allowed.length > 0;
}

type SettablePriority = Exclude<ConversationPriorityValue, "none">;

// Chatwoot's own priority look: an alert for urgent, signal bars for the rest, one status color
// each, from the theme tokens so both console themes keep their contrast. A picked pill is the
// color over its own soft tint; an unpicked one is neutral. Literal class strings, so Tailwind
// keeps them.
const PILL_LOOK: Record<SettablePriority, { icon: LucideIcon; on: string }> = {
  urgent: { icon: CircleAlert, on: "border-error bg-error-soft text-error" },
  high: { icon: SignalHigh, on: "border-warning bg-warning-soft text-warning" },
  medium: { icon: SignalMedium, on: "border-info bg-info-soft text-info" },
  low: {
    icon: SignalLow,
    on: "border-text-muted bg-bg-hover text-text-primary",
  },
};

const PILL_OFF =
  "border-border-hover text-text-muted hover:bg-bg-hover hover:text-text-secondary";

const SETTABLE = CONVERSATION_PRIORITY_VALUES.filter(
  (v): v is SettablePriority => v !== "none",
);

// The stored list keeps its shape (`none` is one more value in it); the screen splits it. With no
// priority picked the list is empty and the tool may set any value, clearing included, so the
// switch reads on and cannot be changed. A stored ["none"] (only clearing) is shown as such, with
// the switch on so it can be turned back to "any". Unpicking the last priority leaves "any".
function AllowedPriorities({
  allowed,
  onChange,
}: {
  allowed: ConversationPriorityValue[];
  onChange: (allowed: ConversationPriorityValue[]) => void;
}) {
  const { t } = useTranslation();
  const picked = SETTABLE.filter((v) => allowed.includes(v));
  const canClear = allowed.includes("none");
  const onlyClear = picked.length === 0 && canClear;
  const any = picked.length === 0 && !canClear;

  function toggle(value: SettablePriority) {
    const next = picked.includes(value)
      ? picked.filter((v) => v !== value)
      : [...picked, value];
    // Kept in catalog order, so unpicking and picking again is not a hidden edit.
    onChange(
      serializeAllowedPriorities(
        next.length > 0 && canClear ? [...next, "none"] : next,
      ),
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <fieldset
        aria-label={t(
          "editor.conversationPriority.allowed",
          "Priorities it may set",
        )}
        className="m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0"
      >
        {SETTABLE.map((value) => {
          const look = PILL_LOOK[value];
          const Icon = look.icon;
          const on = picked.includes(value);
          return (
            <button
              key={value}
              type="button"
              aria-pressed={on}
              onClick={() => toggle(value)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-medium transition-colors",
                on ? look.on : PILL_OFF,
              )}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              {priorityLabel(t, value)}
            </button>
          );
        })}
        {(any || onlyClear) && (
          <span
            className="text-text-muted text-xs"
            data-testid="priority-scope"
          >
            {any
              ? t("editor.conversationPriority.any", "Any priority")
              : t("editor.conversationPriority.onlyClear", "Only clearing")}
          </span>
        )}
      </fieldset>
      <SwitchField
        checked={any || canClear}
        disabled={any}
        onCheckedChange={(on) =>
          onChange(
            serializeAllowedPriorities(on ? [...picked, "none"] : picked),
          )
        }
        label={t(
          "editor.conversationPriority.canClear",
          "May clear the priority",
        )}
        help={
          onlyClear
            ? t(
                "editor.conversationPriority.onlyClearHelp",
                "Only clearing: setting a priority is refused. Turn this off to allow any priority again.",
              )
            : t(
                "editor.conversationPriority.canClearHelp",
                "Lets the agent remove the conversation's priority. With no priority picked above it may set any, clearing included.",
              )
        }
      />
    </div>
  );
}
