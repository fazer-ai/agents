import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  FormField,
  Input,
  NumberInput,
  Select,
  SwitchField,
  Textarea,
} from "@/client/components";
import {
  ChatwootTargetsWarning,
  useChatwootTargets,
} from "@/client/hooks/useChatwootTargets";
import { api } from "@/client/lib/api";
import {
  ACTION_ARG_VALUE_MAX,
  ACTION_REPLY_MAX,
  ACTION_RETRY_ATTEMPTS_RANGE,
  ACTION_RETRY_WINDOW_SECONDS_RANGE,
} from "@/modules/proactive-messages/definition";
import { type InboxLabelOption, LabelPicker } from "./LabelPicker";
import {
  type ActionToolView,
  optionProblem,
  type ProactiveOptionView,
  toolArgNames,
  toolPickerValue,
  withActionTool,
  withBehaviorType,
} from "./proactiveMessagesForm";

// What the option editors of one form share, read once per form: the workspace's HTTP and code
// tools (null while loading, or when the read failed), and the labels of the agent's account.
export function useActionChoices(agentId: string) {
  const [tools, setTools] = useState<ActionToolView[] | null>(null);
  const [toolsFailed, setToolsFailed] = useState(false);
  const [labels, setLabels] = useState<InboxLabelOption[]>([]);
  const [multiAccount, setMultiAccount] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [http, code] = await Promise.all([
          api.api.v1.tools.get(),
          api.api.v1["code-tools"].get(),
        ]);
        if (http.error || code.error || !http.data || !code.data)
          throw new Error("tools");
        const list: ActionToolView[] = [
          ...http.data.tools.map((x) => ({
            kind: "http" as const,
            id: String(x.id),
            label: x.label,
            enabled: x.enabled,
            argNames: toolArgNames(x.inputSchema),
          })),
          ...code.data.tools.map((x) => ({
            kind: "code" as const,
            id: String(x.id),
            label: x.label,
            enabled: x.enabled,
            argNames: toolArgNames(x.inputSchema),
          })),
        ].sort((a, b) => a.label.localeCompare(b.label));
        if (!cancelled) setTools(list);
      } catch {
        if (!cancelled) {
          setTools([]);
          setToolsFailed(true);
        }
      }
      try {
        const { data } = await api.api.v1.chatwoot.labels({ agentId }).get();
        if (!cancelled && data) {
          setLabels(data.labels);
          setMultiAccount(data.accountCount > 1);
        }
      } catch {
        // NOTE: best-effort, the picker still takes a typed label
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId]);
  return { tools, toolsFailed, labels, multiAccount };
}

export type ActionChoices = ReturnType<typeof useActionChoices>;

// One quick-reply option of a proactive message and what a tap on it does: left to the agent, or a
// fixed action that runs a tool of the workspace and answers with a fixed text, without the model
// (docs/proactive-messages.md).
export function ProactiveOptionEditor({
  agentId,
  inboxId,
  option,
  choices,
  onChange,
}: {
  agentId: string;
  // The inbox the message sends from: the teams are those of its account.
  inboxId: string;
  option: ProactiveOptionView;
  choices: ActionChoices;
  onChange: (o: ProactiveOptionView) => void;
}) {
  const { t } = useTranslation();
  const b = option.behavior;
  const targets = useChatwootTargets(agentId, b.type === "action", inboxId);
  const problem = optionProblem(option);

  return (
    <li className="border-border flex flex-col gap-3 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-text-primary font-medium">{option.text}</span>
        <Select
          wrapperClassName="w-full sm:w-64"
          aria-label={t("proactive.behavior", "What a tap does")}
          value={b.type}
          onChange={(e) =>
            onChange(
              withBehaviorType(option, e.target.value as "agent" | "action"),
            )
          }
        >
          <option value="agent">
            {t("proactive.behaviorAgent", "Left to the agent")}
          </option>
          <option value="action">
            {t("proactive.behaviorAction", "Fixed action")}
          </option>
        </Select>
      </div>

      {b.type === "agent" ? (
        <p className="text-text-muted text-xs">
          {t(
            "proactive.behaviorAgentHint",
            "A tap reaches the agent as the customer's answer, with a record that no action ran, and the agent decides what to do.",
          )}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-text-muted text-xs">
            {t(
              "proactive.behaviorActionHint",
              "A tap runs the tool below and answers with a fixed text, without the agent, whoever holds the conversation. Each option runs at most once per send: a second tap resends the first answer.",
            )}
          </p>
          <FormField
            label={t("proactive.actionTool", "Tool")}
            required
            error={
              choices.toolsFailed
                ? t(
                    "proactive.actionToolsFailed",
                    "Could not load the workspace's tools. Reload the page to try again.",
                  )
                : null
            }
          >
            <Select
              value={toolPickerValue(b.tool)}
              disabled={choices.tools === null}
              onChange={(e) => {
                const picked =
                  choices.tools?.find(
                    (x) => toolPickerValue(x) === e.target.value,
                  ) ?? null;
                onChange({ ...option, behavior: withActionTool(b, picked) });
              }}
            >
              <option value="">
                {t("proactive.actionPickTool", "Pick an HTTP or code tool")}
              </option>
              {(choices.tools ?? []).map((x) => (
                <option key={toolPickerValue(x)} value={toolPickerValue(x)}>
                  {x.label}
                  {x.kind === "code"
                    ? ` (${t("proactive.actionToolCode", "code")})`
                    : ""}
                  {x.enabled
                    ? ""
                    : ` (${t("proactive.actionToolDisabled", "disabled")})`}
                </option>
              ))}
            </Select>
          </FormField>

          {Object.keys(b.args).length > 0 && (
            <FormField
              group
              label={t("proactive.actionArgs", "Arguments")}
              description={t(
                "proactive.actionArgsHint",
                "A fixed value, or {{data.field}} for a field of the send's data. A value that is only one field keeps its type, and an empty one is left out.",
              )}
            >
              <div className="grid gap-2 md:grid-cols-2">
                {Object.entries(b.args).map(([name, value]) => (
                  <div key={name} className="flex flex-col gap-1">
                    <code className="text-text-secondary text-xs">{name}</code>
                    <Input
                      aria-label={name}
                      maxLength={ACTION_ARG_VALUE_MAX}
                      value={value}
                      onChange={(e) =>
                        onChange({
                          ...option,
                          behavior: {
                            ...b,
                            args: { ...b.args, [name]: e.target.value },
                          },
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </FormField>
          )}

          <FormField
            label={t("proactive.actionReplySuccess", "Text when it works")}
            required
            error={
              problem === "success"
                ? t("proactive.actionReplyRequired", "Required.")
                : null
            }
          >
            <Textarea
              rows={2}
              maxLength={ACTION_REPLY_MAX}
              value={b.reply.success}
              onChange={(e) =>
                onChange({
                  ...option,
                  behavior: {
                    ...b,
                    reply: { ...b.reply, success: e.target.value },
                  },
                })
              }
            />
          </FormField>
          <FormField
            label={t("proactive.actionReplyFailure", "Text when it fails")}
            required
            description={t(
              "proactive.actionReplyFailureHint",
              "Sent when the tool fails or its system answers with an error status.",
            )}
            error={
              problem === "failure"
                ? t("proactive.actionReplyRequired", "Required.")
                : null
            }
          >
            <Textarea
              rows={2}
              maxLength={ACTION_REPLY_MAX}
              value={b.reply.failure}
              onChange={(e) =>
                onChange({
                  ...option,
                  behavior: {
                    ...b,
                    reply: { ...b.reply, failure: e.target.value },
                  },
                })
              }
            />
          </FormField>
          <FormField
            label={t(
              "proactive.actionReplyField",
              "Answer field of the response (optional)",
            )}
            description={t(
              "proactive.actionReplyFieldHint",
              "A field of the tool's response, like result.message, sent instead of the success text when it holds text. Empty: always the success text.",
            )}
          >
            <Input
              value={b.reply.field ?? ""}
              placeholder="result.message"
              onChange={(e) =>
                onChange({
                  ...option,
                  behavior: {
                    ...b,
                    reply: { ...b.reply, field: e.target.value || null },
                  },
                })
              }
            />
          </FormField>

          <div className="grid gap-3 md:grid-cols-2">
            <FormField
              label={t("proactive.actionHandoff", "Hand over to a team")}
              description={t(
                "proactive.actionHandoffHint",
                "After it works. Skipped when a person already holds the conversation.",
              )}
            >
              <TeamSelect
                value={b.handoffTeamId}
                teams={targets?.teams ?? []}
                onChange={(handoffTeamId) =>
                  onChange({ ...option, behavior: { ...b, handoffTeamId } })
                }
              />
              <ChatwootTargetsWarning data={targets} needs={["teams"]} />
            </FormField>
            <FormField
              group
              label={t("proactive.actionLabels", "Labels")}
              description={t(
                "proactive.actionLabelsHint",
                "Added to the conversation after it works.",
              )}
            >
              <LabelPicker
                values={b.labels}
                onChange={(labels) =>
                  onChange({ ...option, behavior: { ...b, labels } })
                }
                labels={choices.labels}
                multiAccount={choices.multiAccount}
                ariaLabel={t("proactive.actionLabels", "Labels")}
              />
            </FormField>
          </div>
          <SwitchField
            checked={b.resolve}
            onCheckedChange={(resolve) =>
              onChange({ ...option, behavior: { ...b, resolve } })
            }
            label={t(
              "proactive.actionResolve",
              "Resolve the conversation after it works",
            )}
          />

          <div className="border-border flex flex-col gap-3 border-t pt-3">
            <span className="text-text-primary font-medium">
              {t("proactive.actionWhenFails", "When the tool fails")}
            </span>
            <SwitchField
              checked={b.retry.enabled}
              onCheckedChange={(enabled) =>
                onChange({
                  ...option,
                  behavior: { ...b, retry: { ...b.retry, enabled } },
                })
              }
              label={t("proactive.actionRetry", "Try again before giving up")}
              help={t(
                "proactive.actionRetryHelp",
                "Calls the tool again when the failure may pass: a timeout, a network error, or HTTP 408, 429 or 5xx, for any method. Another error, like a 404, is not retried.\n\nThe next call comes after 10 s, then twice as long each time, with the same arguments. The customer gets nothing until the result is known.\n\nSo the tool's route must be idempotent: the same request, or the same key, has the same effect. Every call of one tap carries the same Idempotency-Key header for the system to spot the repeat. If it cannot, turn this off.",
              )}
            />
            <p className="text-text-muted text-xs">
              {t(
                "proactive.actionRetryHint",
                "Silent for the customer. The tool's route must be idempotent (same request or same Idempotency-Key, same effect), or turn this off. Default on, 3 attempts within 60 s.",
              )}
            </p>
            {b.retry.enabled && (
              <div className="grid gap-3 md:grid-cols-2">
                <FormField
                  label={t("proactive.actionRetryAttempts", "Attempts")}
                  description={t(
                    "proactive.actionRetryAttemptsHint",
                    "Calls in all, the first one included. Default 3.",
                  )}
                >
                  <NumberInput
                    range={ACTION_RETRY_ATTEMPTS_RANGE}
                    value={
                      Number.isNaN(b.retry.attempts) ? "" : b.retry.attempts
                    }
                    onChange={(e) =>
                      onChange({
                        ...option,
                        behavior: {
                          ...b,
                          retry: {
                            ...b.retry,
                            attempts:
                              e.target.value === ""
                                ? Number.NaN
                                : Number(e.target.value),
                          },
                        },
                      })
                    }
                  />
                </FormField>
                <FormField
                  label={t("proactive.actionRetryWindow", "Within (seconds)")}
                  description={t(
                    "proactive.actionRetryWindowHint",
                    "Counted from the first call: no new call starts after it. Default 60.",
                  )}
                >
                  <NumberInput
                    range={ACTION_RETRY_WINDOW_SECONDS_RANGE}
                    value={
                      Number.isNaN(b.retry.windowSeconds)
                        ? ""
                        : b.retry.windowSeconds
                    }
                    onChange={(e) =>
                      onChange({
                        ...option,
                        behavior: {
                          ...b,
                          retry: {
                            ...b.retry,
                            windowSeconds:
                              e.target.value === ""
                                ? Number.NaN
                                : Number(e.target.value),
                          },
                        },
                      })
                    }
                  />
                </FormField>
              </div>
            )}
            <div className="grid gap-3 md:grid-cols-2">
              <FormField
                label={t(
                  "proactive.actionFailureHandoff",
                  "Hand over to a team when it fails",
                )}
                description={t(
                  "proactive.actionFailureHandoffHint",
                  "After the last attempt failed, so a person finishes it. Skipped when a person already holds the conversation.",
                )}
              >
                <TeamSelect
                  value={b.onFailure.handoffTeamId}
                  teams={targets?.teams ?? []}
                  onChange={(handoffTeamId) =>
                    onChange({
                      ...option,
                      behavior: {
                        ...b,
                        onFailure: { ...b.onFailure, handoffTeamId },
                      },
                    })
                  }
                />
                <ChatwootTargetsWarning data={targets} needs={["teams"]} />
              </FormField>
              <FormField
                group
                label={t(
                  "proactive.actionFailureLabels",
                  "Labels when it fails",
                )}
                description={t(
                  "proactive.actionFailureLabelsHint",
                  "Added to the conversation after the last attempt failed.",
                )}
              >
                <LabelPicker
                  values={b.onFailure.labels}
                  onChange={(labels) =>
                    onChange({
                      ...option,
                      behavior: {
                        ...b,
                        onFailure: { ...b.onFailure, labels },
                      },
                    })
                  }
                  labels={choices.labels}
                  multiAccount={choices.multiAccount}
                  ariaLabel={t(
                    "proactive.actionFailureLabels",
                    "Labels when it fails",
                  )}
                />
              </FormField>
            </div>
          </div>
        </div>
      )}
    </li>
  );
}

// A Chatwoot team of the inbox's account, or none; a team the list no longer has stays picked by its id.
function TeamSelect({
  value,
  teams,
  onChange,
}: {
  value: number | null;
  teams: Array<{ id: number; name: string }>;
  onChange: (id: number | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <Select
      value={value === null ? "" : String(value)}
      onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
    >
      <option value="">{t("proactive.actionNoHandoff", "No hand-over")}</option>
      {teams.map((team) => (
        <option key={team.id} value={team.id}>
          {team.name}
        </option>
      ))}
      {value !== null && !teams.some((team) => team.id === value) && (
        <option value={value}>
          {t("proactive.actionTeamId", "Team {{id}}", { id: value })}
        </option>
      )}
    </Select>
  );
}

// The taps a send got, as the dispatch list shows them: the option, and how it went.
export function TapOutcomeBadge({ outcome }: { outcome: string }) {
  const { t } = useTranslation();
  const label: Record<string, string> = {
    succeeded: t("proactive.tapSucceeded", "action worked"),
    failed: t("proactive.tapFailed", "action failed"),
    repeated: t("proactive.tapRepeated", "repeated tap, answer resent"),
    repeat_unsent: t(
      "proactive.tapRepeatUnsent",
      "repeated tap, answer not delivered",
    ),
    running: t("proactive.tapRunning", "action running"),
    agent: t("proactive.tapAgent", "left to the agent"),
  };
  return <Badge>{label[outcome] ?? outcome}</Badge>;
}
