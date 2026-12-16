import { AlertTriangle, CalendarClock, Check, X } from "lucide-react";
import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/client/components";
import { HighlightedTemplateField } from "@/client/components/HighlightedTemplateField";
import { cn } from "@/client/lib/utils";
import {
  type ConditionBlockReport,
  type ConditionIssue,
  type ConditionScope,
  diagnoseConditionalText,
} from "@/graph/prompt-conditions";

// The pieces of the prompt editor that speak about conditional blocks: the problem the save would
// refuse, the blocks that can only hold on a date already gone, and, in the preview, the simulated
// values with the branch each block keeps.

export interface ConditionAttributes {
  contact: string[];
  conversation: string[];
}

export interface ConditionSimulation {
  date: string;
  time: string;
  attributes: Record<string, string>;
}

export function ConditionIssueLine({
  issue,
  id,
}: {
  issue: ConditionIssue;
  // For the field to point `aria-describedby` at: the underline in the field is hidden from
  // assistive tech, so this line is how the problem is heard.
  id?: string;
}) {
  const { t } = useTranslation();
  const name = issue.name ?? "";
  const line = issue.line ?? 1;
  const text = (() => {
    switch (issue.code) {
      case "syntax":
        return t(
          "editor.conditionIssueSyntax",
          "Line {{line}}: a conditional block is malformed or not closed. To write {% as text, put a space between the two characters.",
          { line },
        );
      case "tag":
        return t(
          "editor.conditionIssueTag",
          "Line {{line}}: the tag {{name}} is not allowed. Use only if, elsif, else and unless, closed by endif or endunless. To write {% as text, put a space between the two characters.",
          { line, name },
        );
      case "expression":
        return t(
          "editor.conditionIssueExpression",
          "Line {{line}}: a condition cannot use filters (|), ranges or brackets. To write {% as text, put a space between the two characters.",
          { line },
        );
      case "attribute":
        return t(
          "editor.conditionIssueAttribute",
          "Line {{line}}: {{name}} is not selected in Data in context (Behavior tab), so it is always empty.",
          { line, name },
        );
      case "unavailable":
        return t(
          "editor.conditionIssueUnavailable",
          "Line {{line}}: {{name}} has no value in this text. A WhatsApp template only knows hoje and agora.",
          { line, name },
        );
      case "limit":
        return t(
          "editor.conditionIssueLimit",
          "Too many conditional tags in this text.",
        );
      default:
        return t(
          "editor.conditionIssueVariable",
          "Line {{line}}: {{name}} is not a name a condition can read. To write {% as text, put a space between the two characters.",
          { line, name },
        );
    }
  })();
  return (
    <span
      id={id}
      className="text-error flex items-start gap-1 text-xs"
      data-testid="prompt-condition-issue"
    >
      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

export function PastDateWarnings({
  items,
}: {
  items: Array<{ line: number; date: string }>;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="prompt-condition-past">
      {items.map(({ line, date }) => (
        <span
          key={`${line}-${date}`}
          className="text-warning flex items-start gap-1 text-xs"
        >
          <CalendarClock
            className="mt-0.5 h-3 w-3 shrink-0"
            aria-hidden="true"
          />
          <span>
            {t(
              "editor.conditionPastDate",
              "Line {{line}}: this block depends on {{date}}, which has passed, so it no longer enters the prompt. Remove it or update the date.",
              { line, date },
            )}
          </span>
        </span>
      ))}
    </div>
  );
}

export function ConditionSimulator({
  attributes,
  value,
  onChange,
  blocks,
}: {
  attributes: ConditionAttributes;
  value: ConditionSimulation;
  onChange: (next: ConditionSimulation) => void;
  blocks: ConditionBlockReport[];
}) {
  const { t } = useTranslation();
  const names = [
    ...attributes.contact.map((k) => `contato.${k}`),
    ...attributes.conversation.map((k) => `conversa.${k}`),
  ];
  return (
    <div
      className="border-border flex shrink-0 flex-col gap-2 rounded-lg border px-3 py-2"
      data-testid="prompt-condition-simulator"
    >
      <span className="text-text-secondary text-xs font-medium">
        {t("editor.conditionSimulateTitle", "Simulate the conditional blocks")}
      </span>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Input
          type="date"
          value={value.date}
          onChange={(e) => onChange({ ...value, date: e.target.value })}
          aria-label={t("editor.conditionSimulateDate", "Date (hoje)")}
        />
        <Input
          type="time"
          value={value.time}
          onChange={(e) => onChange({ ...value, time: e.target.value })}
          aria-label={t("editor.conditionSimulateTime", "Time (agora)")}
        />
        {names.map((name) => (
          <Input
            key={name}
            value={value.attributes[name] ?? ""}
            onChange={(e) =>
              onChange({
                ...value,
                attributes: { ...value.attributes, [name]: e.target.value },
              })
            }
            placeholder={name}
            aria-label={name}
            className="font-mono"
          />
        ))}
      </div>
      {names.length === 0 && (
        <span className="text-text-muted text-xs">
          {t(
            "editor.conditionSimulateNoAttributes",
            "Select attributes in Data in context (Behavior tab) to test conditions on them.",
          )}
        </span>
      )}
      {blocks.length > 0 && (
        <ul
          className="flex flex-col gap-1"
          data-testid="prompt-condition-blocks"
        >
          {blocks.map((block) => (
            <li
              key={`${block.line}-${block.branches[0]?.condition ?? ""}`}
              className="flex flex-col gap-0.5 text-xs"
            >
              <span className="text-text-muted">
                {t("editor.conditionBlockLine", "Line {{line}}", {
                  line: block.line,
                })}
              </span>
              {block.branches.map((b, i) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: branches have no identity but their place
                  key={i}
                  className={cn("flex items-center gap-1 font-mono", {
                    "text-success": b.kept,
                    "text-text-muted": !b.kept,
                  })}
                  data-kept={b.kept ? "yes" : "no"}
                >
                  {b.kept ? (
                    <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <X className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  <span className="sr-only">
                    {b.kept
                      ? t("editor.conditionBranchKept", "enters")
                      : t("editor.conditionBranchDropped", "left out")}
                  </span>
                  {`{% ${b.condition} %}`}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// A text field that takes conditional blocks outside the prompt editor (the signature has its own
// editor and the same two pieces): the tags painted in the field, the one at fault underlined, and
// the save's refusal written under it. `scope` is what this text's surface can read, as the save
// judges it. With `perLine` each line is a text of its own (a template's params, one per line).
export function ConditionalTemplateField({
  value,
  onChange,
  scope,
  perLine = false,
  multiline = false,
  rows,
  maxLength,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  scope: ConditionScope;
  perLine?: boolean;
  multiline?: boolean;
  rows?: number;
  maxLength?: number;
  placeholder?: string;
}) {
  const diagnosis = useMemo(
    () => diagnoseConditionalText(value, scope, { perLine }),
    [value, scope, perLine],
  );
  const issueId = useId();
  return (
    <div className="flex flex-col gap-1">
      <HighlightedTemplateField
        value={value}
        onChange={onChange}
        multiline={multiline}
        rows={rows}
        maxLength={maxLength}
        placeholder={placeholder}
        conditionTags={diagnosis.tags}
        aria-describedby={diagnosis.issue ? issueId : undefined}
      />
      {diagnosis.issue && (
        <ConditionIssueLine id={issueId} issue={diagnosis.issue} />
      )}
    </div>
  );
}
