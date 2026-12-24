import { Plus, Search, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  FormField,
  Input,
  Modal,
  type ModalController,
  Select,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import {
  AMBIGUOUS_NUMBER,
  cellText,
  parseCell,
} from "@/modules/data-tables/columns";
import { unambiguous } from "@/modules/data-tables/csv";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import { type LookupOp, OPS_BY_TYPE } from "@/modules/data-tables/lookup";
import type { DataTable, TableColumn } from "./types";

// The lookup an agent would make, run by the operator: the same conditions, and the very text the
// model reads.

export interface TestLookupPayload {
  table: DataTable;
}

const NUMBER = { type: "number" as const, options: [] };

interface Condition {
  key: number;
  column: string;
  op: LookupOp;
  value: string;
}

// t('dataTables.op.eq', 'is')
// t('dataTables.op.contains', 'contains')
// t('dataTables.op.gt', 'is greater than')
// t('dataTables.op.gte', 'is at least')
// t('dataTables.op.lt', 'is less than')
// t('dataTables.op.lte', 'is at most')
// t('dataTables.op.is_empty', 'is empty')

export function TestLookupModal({
  modal,
}: {
  modal: ModalController<TestLookupPayload>;
}) {
  const { t } = useTranslation();
  const table = modal.payload?.table;
  return (
    <Modal
      modal={modal}
      size="lg"
      title={t("dataTables.testTitle", "Test a lookup")}
    >
      {table && <LookupForm key={table.id} table={table} />}
    </Modal>
  );
}

function LookupForm({ table }: { table: DataTable }) {
  const { t, i18n } = useTranslation();
  const columns = table.columns.filter((c) => c.agentVisible);
  const nextKey = useRef(0);
  const start = (column: TableColumn | undefined): Condition => ({
    key: nextKey.current++,
    column: column?.name ?? "",
    op: column ? (OPS_BY_TYPE[column.type][0] ?? "eq") : "eq",
    value: "",
  });
  const [conditions, setConditions] = useState<Condition[]>(() => [
    start(columns[0]),
  ]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [answer, setAnswer] = useState<{
    matched: number;
    shown: number;
    text: string;
  } | null>(null);
  const nf = new Intl.NumberFormat(i18n.language);

  if (columns.length === 0) {
    return (
      <p className="text-text-muted text-sm">
        {t(
          "dataTables.testNoColumns",
          "Every column is hidden from agents, so there is nothing to look up. Turn on “Agents see this column” in at least one of them.",
        )}
      </p>
    );
  }

  const isNumber = (name: string) =>
    columns.find((c) => c.name === name)?.type === "number";

  const patch = (key: number, next: Partial<Condition>) =>
    setConditions((all) =>
      all.map((c) => (c.key === key ? { ...c, ...next } : c)),
    );

  // A number as this language writes it, sent in the one spelling the lookup takes. The agent's own
  // lookup takes no comma, because nobody can ask a model which mark it meant.
  function valueProblem(column: string, text: string): string | null {
    if (text.trim() === "") {
      return t(
        "dataTables.testNoValue",
        'Column "{{column}}": type a value, or choose “{{option}}” to find the rows without one.',
        { column, option: t("dataTables.op.is_empty", "is empty") },
      );
    }
    if (!isNumber(column)) return null;
    const cell = parseCell(NUMBER, text);
    if (cell.ok) return null;
    const mark = nf.formatToParts(1.5).find((p) => p.type === "decimal");
    const local = (n: unknown) => String(n).replace(".", mark?.value ?? ".");
    const { params } = cell.problem;
    return AMBIGUOUS_NUMBER.test(text.trim())
      ? t(
          "dataTables.testAmbiguousNumber",
          'Column "{{column}}": "{{value}}" can be read two ways. Write {{whole}} or {{decimal}}.',
          {
            column,
            value: text.trim(),
            whole: params?.whole,
            decimal: local(params?.decimal),
          },
        )
      : t(
          "dataTables.testNotNumber",
          'Column "{{column}}": write a number like {{example}}, with up to 15 digits and no currency or thousands separator.',
          { column, example: local("1234.56") },
        );
  }

  const sent = ({ column, op, value }: Condition) => {
    if (op === "is_empty") return { column, op };
    const cell = isNumber(column) ? parseCell(NUMBER, value) : null;
    const read =
      cell?.ok && cell.value !== null
        ? unambiguous(cellText(cell.value))
        : value;
    return { column, op, value: read };
  };

  async function run() {
    const problem = conditions
      .filter((c) => c.op !== "is_empty")
      .map((c) => valueProblem(c.column, c.value))
      .find((p) => p !== null);
    if (problem) {
      setAnswer(null);
      setFailure(problem);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const { data, error } = await api.api.v1["data-tables"]({
        id: table.id,
      }).query.post({
        filters: conditions.map(sent),
      });
      if (error || !data) throw error;
      setAnswer({
        matched: data.matched,
        shown: data.rows.length,
        text: data.text,
      });
    } catch (e) {
      setAnswer(null);
      setFailure(
        apiErrorMessage(e) ??
          t("dataTables.testError", "Could not run the lookup."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run();
      }}
    >
      <p className="text-text-muted text-sm">
        {t(
          "dataTables.testHint",
          "Runs the same lookup an agent makes and shows the text it reads. Without a condition, it reads the first rows.",
        )}
      </p>
      <FormField group label={t("dataTables.testConditions", "Conditions")}>
        <div className="flex flex-col gap-2">
          {conditions.map((condition, i) => {
            const column = columns.find((c) => c.name === condition.column);
            const n = i + 1;
            return (
              <div
                key={condition.key}
                className="grid grid-cols-[1fr_auto] items-center gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]"
              >
                <Select
                  className="col-span-2 sm:col-span-1"
                  aria-label={t(
                    "dataTables.testColumn",
                    "Column of condition {{n}}",
                    { n },
                  )}
                  value={condition.column}
                  onChange={(e) => {
                    const next = columns.find((c) => c.name === e.target.value);
                    patch(condition.key, {
                      column: e.target.value,
                      op: next ? (OPS_BY_TYPE[next.type][0] ?? "eq") : "eq",
                      value: "",
                    });
                  }}
                >
                  {columns.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </Select>
                <Select
                  className="col-span-2 sm:col-span-1"
                  aria-label={t(
                    "dataTables.testOp",
                    "Comparison of condition {{n}}",
                    { n },
                  )}
                  value={condition.op}
                  onChange={(e) =>
                    patch(condition.key, { op: e.target.value as LookupOp })
                  }
                >
                  {(column ? OPS_BY_TYPE[column.type] : []).map((op) => (
                    <option key={op} value={op}>
                      {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments */}
                      {t(`dataTables.op.${op}`)}
                    </option>
                  ))}
                </Select>
                {condition.op === "is_empty" ? (
                  <span />
                ) : (
                  <Input
                    type={column?.type === "date" ? "date" : "text"}
                    inputMode={
                      column?.type === "number" ? "decimal" : undefined
                    }
                    aria-label={t(
                      "dataTables.testValue",
                      "Value of condition {{n}}",
                      { n },
                    )}
                    value={condition.value}
                    onChange={(e) =>
                      patch(condition.key, { value: e.target.value })
                    }
                  />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setConditions((all) =>
                      all.filter((c) => c.key !== condition.key),
                    )
                  }
                  aria-label={t(
                    "dataTables.testRemove",
                    "Remove condition {{n}}",
                    { n },
                  )}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              </div>
            );
          })}
          <div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={conditions.length >= DATA_TABLE_LIMITS.lookupFilters}
              onClick={() =>
                setConditions((all) => [...all, start(columns[0])])
              }
            >
              <Plus aria-hidden="true" />
              {t("dataTables.testAdd", "Add condition")}
            </Button>
          </div>
        </div>
      </FormField>
      {failure && (
        <p role="alert" className="text-error text-sm">
          {failure}
        </p>
      )}
      {answer && (
        <div className="flex flex-col gap-1.5" aria-live="polite">
          <p className="text-text-secondary text-sm">
            {t(
              "dataTables.testAnswer",
              "Rows that match: {{matched}}. The agent reads {{shown}} of them:",
              { matched: nf.format(answer.matched), shown: answer.shown },
            )}
          </p>
          <pre className="border-border bg-bg-tertiary text-text-primary max-h-80 overflow-auto rounded-lg border p-3 text-xs break-words whitespace-pre-wrap">
            {answer.text}
          </pre>
        </div>
      )}
      <div className="flex justify-end">
        <Button type="submit" loading={busy}>
          <Search aria-hidden="true" />
          {t("dataTables.testRun", "Look up")}
        </Button>
      </div>
    </form>
  );
}
