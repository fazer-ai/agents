import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { FormField, Textarea } from "@/client/components";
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
        description={t(
          "editor.conversationPriority.allowedHint",
          "Optional. With none ticked, it may set any. Another value is refused and the agent is told which ones it may use.",
        )}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {CONVERSATION_PRIORITY_VALUES.map((value) => (
            <label
              key={value}
              className="text-text-secondary flex items-center gap-1.5 text-xs"
            >
              <input
                type="checkbox"
                checked={conversationPriority.allowed.includes(value)}
                onChange={(e) =>
                  setConversationPriority({
                    ...conversationPriority,
                    // Kept in catalog order, so unticking and reticking is not a hidden edit.
                    allowed: serializeAllowedPriorities(
                      e.target.checked
                        ? [...conversationPriority.allowed, value]
                        : conversationPriority.allowed.filter(
                            (v) => v !== value,
                          ),
                    ),
                  })
                }
              />
              {priorityLabel(t, value)}
            </label>
          ))}
        </div>
      </FormField>
    </div>
  );
}
