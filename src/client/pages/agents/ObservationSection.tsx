import { Eye } from "lucide-react";
import type React from "react";
import { useTranslation } from "react-i18next";
import {
  FormField,
  Input,
  NumberInput,
  Select,
  SwitchField,
} from "@/client/components";
import { MONITORING_RANGES } from "@/modules/agents/number-ranges";
import {
  OBSERVATION_LIMITS,
  type ObservationState,
  timingMissing,
} from "./observationFormState";
import { Section } from "./SectionNav";

const TRANSCRIPT_EXAMPLE =
  "[#6847 · 15/12/2026 14:32] Cliente (Maria Souza): pode mandar o boleto?";

// The Behavior tab's Observation block: WHEN a monitoring agent looks and how much of the
// conversation it reads. What decides (the engine, its classifier, its questions and rules) is on
// General and on the Questions and rules tab (agents#1224). Drawn only for an agent in monitoring mode.
export function ObservationSection({
  observation,
  setObservation,
  showErrors = false,
}: {
  observation: ObservationState;
  setObservation: React.Dispatch<React.SetStateAction<ObservationState>>;
  // A Save was pressed with something missing: what is missing turns into an error.
  showErrors?: boolean;
}) {
  const decides = observation.engine === "decisions";
  const notesOnly = !decides && observation.analysis === "notes_only";
  // The setting fences customer bursts, and `on_resolve` arms none.
  const onResolveOnly = observation.analysis === "on_resolve";
  const { t } = useTranslation();
  const unchosen = timingMissing(observation);
  const chooseTiming = t(
    "editor.observationAnalysisChoose",
    "Questions and rules answer no notes. Choose when this agent looks at the conversation.",
  );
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
              "A monitoring agent reads every message of the inboxes it observes and answers none of them. This one decides with questions and rules: what it asks and what each answer does is on the Questions and rules tab, and the classifier that answers is on General.\n\nThis block is only about when it looks. It runs after each burst of customer messages, or only when the conversation is resolved. To switch it off, disable the agent or take it off the inbox.",
            )
          : t(
              "editor.observationHelp",
              "A monitoring agent reads every message of the inboxes it observes and answers none of them. It is the ordinary agent, with its prompt, its tools, its knowledge and its MCP servers, minus the one thing it cannot do: post something the customer sees.\n\nSo what it DOES is configured where every agent's behaviour is: the prompt says what to watch for, and the Tools tab says what it may act with. Labelling the conversation, leaving a private note, setting an attribute and moving a card are all tools it can be given.\n\nThis block is only about when it looks. It runs after each burst of customer messages, or only when the conversation is resolved, and it can answer in a private note a note your team writes to it (Private notes). To switch it off, disable the agent or take it off the inbox.",
            )
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField
          label={t("editor.observationAnalysis", "When to classify")}
          error={unchosen && showErrors ? chooseTiming : undefined}
          description={
            unchosen
              ? chooseTiming
              : notesOnly
                ? t(
                    "editor.observationAnalysisHintNotesOnly",
                    "Runs only when your team writes it a private note. Customer messages and the resolve start nothing.",
                  )
                : onResolveOnly
                  ? t(
                      "editor.observationAnalysisHintOnResolve",
                      "One pass, when the conversation is resolved. Customer messages start none.",
                    )
                  : t(
                      "editor.observationAnalysisHint",
                      "Per burst also runs a final pass when the conversation is resolved.",
                    )
          }
        >
          <Select
            value={unchosen ? "" : observation.analysis}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "notes_only")
                // Notes only with the note trigger off would never run: the reader takes it as
                // every note, and the form shows what the reader runs.
                patch({
                  analysis: "notes_only",
                  ...(observation.noteTrigger === "off"
                    ? { noteTrigger: "all" as const }
                    : {}),
                });
              else
                patch({
                  analysis: v === "on_resolve" ? "on_resolve" : "incremental",
                });
            }}
          >
            {unchosen && (
              <option value="" disabled>
                {t("editor.observationAnalysisUnchosen", "Choose")}
              </option>
            )}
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
            {/* The decisions engine answers no note: notes only is offered to the model engine. */}
            {!decides && (
              <option value="notes_only">
                {t(
                  "editor.observationAnalysisNotesOnly",
                  "Only when asked in a note",
                )}
              </option>
            )}
          </Select>
        </FormField>
        {/* Notes only runs on a person's note alone, which this setting never fences. */}
        {!notesOnly && (
          <FormField
            label={t("editor.observationAttendedBy", "Who is attending")}
            description={
              onResolveOnly
                ? t(
                    "editor.observationAttendedByOnResolve",
                    "Applies to the pass after each burst only, so not when this agent looks only at the resolve.",
                  )
                : t(
                    "editor.observationAttendedByHint",
                    "While the other side is attending, a burst is skipped with no model call, asked again right before each pass. The final pass on resolve and team notes always run.",
                  )
            }
          >
            <Select
              disabled={onResolveOnly}
              value={observation.attendedBy}
              onChange={(e) => {
                const v = e.target.value;
                patch({
                  attendedBy: v === "human" || v === "ai" ? v : "any",
                });
              }}
            >
              <option value="any">
                {t("editor.observationAttendedByAny", "Always")}
              </option>
              <option value="human">
                {t(
                  "editor.observationAttendedByHuman",
                  "Only while a person is attending",
                )}
              </option>
              <option value="ai">
                {t(
                  "editor.observationAttendedByAi",
                  "Only while an AI agent is attending",
                )}
              </option>
            </Select>
          </FormField>
        )}
        {!decides && (
          <FormField
            label={t("editor.observationNotes", "Private notes")}
            description={t(
              "editor.observationNotesHint",
              "Which private notes written by your team make this agent read the conversation and answer in a private note. Its own notes, other bots' and automations' never do.",
            )}
          >
            <Select
              value={observation.noteTrigger}
              onChange={(e) => {
                const v = e.target.value;
                patch({
                  noteTrigger: v === "all" || v === "prefix" ? v : "off",
                });
              }}
            >
              {observation.analysis !== "notes_only" && (
                <option value="off">
                  {t("editor.observationNotesOff", "None")}
                </option>
              )}
              <option value="all">
                {t("editor.observationNotesAll", "Every note")}
              </option>
              <option value="prefix">
                {t(
                  "editor.observationNotesPrefix",
                  "Only notes starting with a prefix",
                )}
              </option>
            </Select>
          </FormField>
        )}
        {!decides && observation.noteTrigger === "prefix" && (
          <FormField
            label={t("editor.observationNotesPrefixField", "Prefix")}
            description={t(
              "editor.observationNotesPrefixHint",
              "A note starting with this text, ignoring case, for example /ask.",
            )}
          >
            <Input
              value={observation.notePrefix}
              maxLength={lim.notePrefixMax}
              placeholder="/ask"
              onChange={(e) => patch({ notePrefix: e.target.value })}
            />
          </FormField>
        )}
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
          group
          className="sm:col-span-2"
          label={t("editor.observationTranscript", "Transcript")}
          description={t(
            "editor.observationTranscriptHint",
            "What each message line shows besides who wrote it and the text. With all three, the line the agent reads, always in Portuguese: {{example}}",
            // Not translated: it is the line the model reads, which the runtime writes in Portuguese.
            { example: TRANSCRIPT_EXAMPLE },
          )}
        >
          <div className="flex flex-col gap-2">
            <SwitchField
              checked={observation.transcriptMessageIds}
              onCheckedChange={(v) => patch({ transcriptMessageIds: v })}
              label={t("editor.observationTranscriptIds", "Message id")}
              help={t(
                "editor.observationTranscriptIdsHelp",
                "Each line starts with the Chatwoot message id, as #6847. Only the Language model engine passes it to a tool, as an argument naming the exact message the agent acted on. Under Questions and rules it is read, but no rule fills an argument with it.",
              )}
            />
            <SwitchField
              checked={observation.transcriptDates}
              onCheckedChange={(v) => patch({ transcriptDates: v })}
              label={t("editor.observationTranscriptDates", "Date and time")}
              help={t(
                "editor.observationTranscriptDatesHelp",
                "Each line shows when it was sent, in the timezone of the agent's business hours (America/Sao_Paulo when it has none).",
              )}
            />
            <SwitchField
              checked={observation.transcriptSenderNames}
              onCheckedChange={(v) => patch({ transcriptSenderNames: v })}
              label={t(
                "editor.observationTranscriptSenderNames",
                "Name of who sent it",
              )}
              help={t(
                "editor.observationTranscriptSenderNamesHelp",
                "A customer line shows the sender's name. In a WhatsApp group that is the participant who wrote it, so the agent knows who asked for what.",
              )}
            />
          </div>
        </FormField>
        <FormField
          label={t("editor.observationBurst", "Burst window (seconds)")}
          description={
            // Notes only: the window coalesces the team's notes, the only thing that starts a turn.
            notesOnly
              ? t(
                  "editor.observationBurstHintNotes",
                  "Team notes closer than this get one answer. {{min}}-{{max}}. With 0 every note is answered as it arrives.",
                  { min: lim.secondsMin, max: lim.secondsMax },
                )
              : decides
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
          description={
            notesOnly
              ? t(
                  "editor.observationBurstMaxHintNotes",
                  "Someone writing note after note gets the answer at the latest this long after the first note.",
                )
              : t(
                  "editor.observationBurstMaxHint",
                  "A customer who keeps writing is judged at the latest this long after the first message.",
                )
          }
        >
          <NumberInput
            range={MONITORING_RANGES.maxWindowSeconds}
            value={observation.maxWindowSeconds}
            onChange={(e) => patch({ maxWindowSeconds: e.target.value })}
          />
        </FormField>
      </div>
    </Section>
  );
}
