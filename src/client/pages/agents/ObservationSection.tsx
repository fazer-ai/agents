import { Eye } from "lucide-react";
import type React from "react";
import { useTranslation } from "react-i18next";
import {
  FormField,
  NumberInput,
  Select,
  SwitchField,
} from "@/client/components";
import { MONITORING_RANGES } from "@/modules/agents/number-ranges";
import {
  OBSERVATION_LIMITS,
  type ObservationState,
} from "./observationFormState";
import { Section } from "./SectionNav";

// The Behavior tab's Observation block: WHEN a monitoring agent looks and how much of the
// conversation it reads. What decides (the engine, its classifier, its questions and rules) is on
// General and on the Questions and rules tab (agents#1224). Drawn only for an agent in monitoring mode.
export function ObservationSection({
  observation,
  setObservation,
}: {
  observation: ObservationState;
  setObservation: React.Dispatch<React.SetStateAction<ObservationState>>;
}) {
  const decides = observation.engine === "decisions";
  const { t } = useTranslation();
  const lim = OBSERVATION_LIMITS;
  const patch = (p: Partial<ObservationState>) =>
    setObservation((prev) => ({ ...prev, ...p }));

  return (
    <Section
      id="observation"
      icon={Eye}
      title={t("editor.observation", "Observation")}
      description={t(
        "editor.observationHint",
        "When this agent looks at the conversation, and how much of it it reads.",
      )}
      help={
        decides
          ? t(
              "editor.observationHelpDecisions",
              "A monitoring agent reads every message of the inboxes it observes and answers none of them. This one decides with questions and rules: what it asks and what each answer does is on the Questions and rules tab, and the classifier that answers is on General.\n\nThis block is only about when it looks. It runs after each burst of customer messages, or only when the conversation is resolved, and, if you switch it on, once more when the customer leaves a reply from the team unanswered for some hours. To switch it off, disable the agent or take it off the inbox.",
            )
          : t(
              "editor.observationHelp",
              "A monitoring agent reads every message of the inboxes it observes and answers none of them. It is the ordinary agent, with its prompt, its tools, its knowledge and its MCP servers, minus the one thing it cannot do: post something the customer sees.\n\nSo what it DOES is configured where every agent's behaviour is: the prompt says what to watch for, and the Tools tab says what it may act with. Labelling the conversation, leaving a private note, setting an attribute and moving a card are all tools it can be given.\n\nThis block is only about when it looks. It runs after each burst of customer messages, or only when the conversation is resolved, and, if you switch it on, once more when the customer leaves a reply from the team unanswered for some hours. To switch it off, disable the agent or take it off the inbox.",
            )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField
          label={t("editor.observationAnalysis", "When to classify")}
          description={t(
            "editor.observationAnalysisHint",
            "Per burst also runs a final pass when the conversation is resolved.",
          )}
        >
          <Select
            value={observation.analysis}
            onChange={(e) =>
              patch({
                analysis:
                  e.target.value === "on_resolve"
                    ? "on_resolve"
                    : "incremental",
              })
            }
          >
            <option value="incremental">
              {t(
                "editor.observationAnalysisIncremental",
                "After each burst of customer messages",
              )}
            </option>
            <option value="on_resolve">
              {t(
                "editor.observationAnalysisOnResolve",
                "Only when the conversation is resolved",
              )}
            </option>
          </Select>
        </FormField>
        <FormField
          label={t("editor.observationWindow", "Messages read")}
          description={
            decides
              ? t(
                  "editor.observationWindowHintDecisions",
                  "The newest messages the questions are asked about on each pass. {{min}}-{{max}}.",
                  { min: lim.windowMessagesMin, max: lim.windowMessagesMax },
                )
              : t(
                  "editor.observationWindowHint",
                  "The newest messages the model reads on each pass. {{min}}-{{max}}.",
                  { min: lim.windowMessagesMin, max: lim.windowMessagesMax },
                )
          }
        >
          <NumberInput
            range={MONITORING_RANGES.windowMessages}
            value={observation.windowMessages}
            onChange={(e) => patch({ windowMessages: e.target.value })}
          />
        </FormField>
        <FormField
          label={t("editor.observationBurst", "Burst window (seconds)")}
          description={
            decides
              ? t(
                  "editor.observationBurstHintDecisions",
                  "Customer messages closer than this are judged together. {{min}}-{{max}}. With 0 every message is judged as it arrives, one classifier call per message.",
                  { min: lim.secondsMin, max: lim.secondsMax },
                )
              : t(
                  "editor.observationBurstHint",
                  "Customer messages closer than this are judged together. {{min}}-{{max}}. With 0 every message is judged as it arrives, one model call per message.",
                  { min: lim.secondsMin, max: lim.secondsMax },
                )
          }
        >
          <NumberInput
            range={MONITORING_RANGES.windowSeconds}
            value={observation.windowSeconds}
            onChange={(e) => patch({ windowSeconds: e.target.value })}
          />
        </FormField>
        <FormField
          label={t("editor.observationBurstMax", "Burst ceiling (seconds)")}
          description={t(
            "editor.observationBurstMaxHint",
            "A customer who keeps writing is judged at the latest this long after the first message.",
          )}
        >
          <NumberInput
            range={MONITORING_RANGES.maxWindowSeconds}
            value={observation.maxWindowSeconds}
            onChange={(e) => patch({ maxWindowSeconds: e.target.value })}
          />
        </FormField>
      </div>
      {/* The language model's pass only: questions and rules read what was said, not how long
          nobody answered. */}
      {!decides && (
        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <SwitchField
              checked={observation.idleEnabled}
              onCheckedChange={(v) => patch({ idleEnabled: v })}
              label={t(
                "editor.observationIdle",
                "Also look when the customer stops answering",
              )}
            />
            <p className="text-text-muted text-xs">
              {t(
                "editor.observationIdleHint",
                "After someone on the team writes to the customer, this agent looks at the conversation once more if the customer has not answered within the time below. A new reply from the team starts the count again. An answer from the customer, or resolving the conversation, cancels it.",
              )}
            </p>
          </div>
          {/* Hidden while the switch is off, not cleared: the hours are kept and saved either way. */}
          {observation.idleEnabled && (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                label={t(
                  "editor.observationIdleHours",
                  "Hours without an answer",
                )}
                description={t(
                  "editor.observationIdleHoursHint",
                  "Counted from the team's last message. {{min}}-{{max}} (up to 30 days).",
                  { min: lim.idleHoursMin, max: lim.idleHoursMax },
                )}
              >
                <NumberInput
                  range={MONITORING_RANGES.idleHours}
                  value={observation.idleHours}
                  onChange={(e) => patch({ idleHours: e.target.value })}
                />
              </FormField>
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
