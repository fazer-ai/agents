import { Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  DataBoundary,
  FormField,
  Modal,
  ModalCancelButton,
  type ModalController,
  Select,
  Tooltip,
  useToast,
} from "@/client/components";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { readRefusal } from "@/client/lib/fieldRefusal";
import type {
  CsvDateOrder,
  CsvDecimal,
  CsvDelimiter,
} from "@/modules/data-tables/csv";
import type { CsvHeader, CsvMode } from "@/modules/data-tables/csv-plan";
import { CellText } from "./CellText";
import type { CsvPreview, DataTable, TableColumn } from "./types";
import { useCsvFile } from "./useCsvFile";
import { useOpeningKey } from "./useOpeningKey";

// A CSV into a table. The server reads the file on every choice and answers what it would do; the
// import button only ever sends the choices the preview on screen was made with, and its revision.

export interface ImportCsvPayload {
  table: DataTable;
  text?: string;
  mapping?: CsvHeader[];
}

interface Choices {
  text: string;
  mode: CsvMode;
  keyColumn: string;
  delimiter: CsvDelimiter | "";
  decimal: CsvDecimal | "";
  dates: CsvDateOrder | "";
  mapping: CsvHeader[];
}

const FIELDS = ["keyColumn"] as const;
// A header nobody decided about. No column can have this name: names are one line.
const UNDECIDED = "\n";
// The same number under each decimal mark, which says it without a word to translate.
const EXAMPLES = { ",": "1.234,56", ".": "1,234.56" } as const;

const bodyOf = (c: Choices) => ({
  csv: c.text,
  mode: c.mode,
  ...(c.mode === "update" ? { keyColumn: c.keyColumn } : {}),
  ...(c.delimiter ? { delimiter: c.delimiter } : {}),
  ...(c.decimal ? { decimal: c.decimal } : {}),
  ...(c.dates ? { dates: c.dates } : {}),
  mapping: c.mapping,
});

export function ImportCsvModal({
  modal,
}: {
  modal: ModalController<ImportCsvPayload>;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const payload = modal.payload;
  const opening = useOpeningKey(modal.payload);
  return (
    <Modal
      modal={modal}
      size="xl"
      busy={saving}
      title={t("dataTables.importTitle", "Import a CSV into {{name}}", {
        name: payload?.table.name ?? "",
      })}
    >
      {payload && (
        <ImportForm
          key={opening}
          open={modal.isOpen}
          payload={payload}
          saving={saving}
          setSaving={setSaving}
          onImported={modal.close}
        />
      )}
    </Modal>
  );
}

function ImportForm({
  open,
  payload,
  saving,
  setSaving,
  onImported,
}: {
  open: boolean;
  payload: ImportCsvPayload;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onImported: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { table } = payload;
  const nf = new Intl.NumberFormat(i18n.language);
  // As of the last answer: the page may have loaded the table before someone changed its columns.
  const [columns, setColumns] = useState(table.columns);
  const keys = columns.filter((c) => c.type !== "boolean");
  const [choices, setChoices] = useState<Choices>({
    text: payload.text ?? "",
    mode: "append",
    keyColumn: keys[0]?.name ?? "",
    delimiter: "",
    decimal: "",
    dates: "",
    mapping: payload.mapping ?? [],
  });
  const [seen, setSeen] = useState<{
    of: Choices;
    preview: CsvPreview;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  // The revision of an import whose answer never came: it may have been stored. The next preview
  // knows by the table having moved, and sending the file again would then repeat every row.
  const [unanswered, setUnanswered] = useState<number | null>(null);
  const refusal = useFieldRefusal(
    open && choices.mode === "update" ? FIELDS : [],
    open ? FIELDS : [],
  );
  const { capture, clear } = refusal;
  const change = (patch: Partial<Choices>) =>
    setChoices((now) => ({ ...now, ...patch }));
  const file = useCsvFile(({ text }) => {
    if (text !== choices.text) setUnanswered(null);
    // The columns and the marks belong to the file they were chosen for.
    change({ text, mapping: [], delimiter: "", decimal: "", dates: "" });
  });

  const latest = useRef(choices);
  latest.current = choices;
  const load = useCallback(
    async (of: Choices) => {
      if (of.text === "") return;
      setFailed(false);
      clear();
      const fallback = t(
        "dataTables.previewError",
        "Could not preview the file.",
      );
      const refused = (e: unknown) => {
        if (of !== latest.current) return;
        setSeen(null);
        setFailed(true);
        capture(e, fallback, { ...of }, { ...latest.current });
        void api.api.v1["data-tables"]({ id: table.id })
          .get()
          .then(({ data }) => {
            if (data && of === latest.current) setColumns(data.table.columns);
          })
          .catch(() => {});
      };
      try {
        const { data, error } = await api.api.v1["data-tables"]({
          id: table.id,
        }).import.preview.post(bodyOf(of));
        if (error || !data) {
          refused(error);
          return;
        }
        if (of !== latest.current) return;
        setColumns(data.columns);
        setSeen({ of, preview: data });
      } catch (e) {
        refused(e);
      }
    },
    [table.id, capture, clear, t],
  );
  useEffect(() => {
    void load(choices);
  }, [load, choices]);

  const current = seen?.of === choices ? seen.preview : null;
  const loading = choices.text !== "" && !current && !failed;

  async function run() {
    if (!current) return;
    const sent = choices;
    const refused = (e: unknown) => {
      const lost = readRefusal(e) === null;
      if (lost) setUnanswered(current.revision);
      refusal.capture(
        e,
        lost
          ? t(
              "dataTables.importLost",
              "The answer did not arrive, so it is not known whether the file was imported. Preview it again to find out.",
            )
          : t("dataTables.importError", "Could not import the file."),
        { ...sent },
        { ...latest.current },
      );
      // Whatever refused it, the table is not what the preview showed.
      setSeen(null);
      setFailed(true);
    };
    setSaving(true);
    refusal.clear();
    try {
      const { data, error } = await api.api.v1["data-tables"]({
        id: table.id,
      }).import.post({ ...bodyOf(sent), revision: current.revision });
      if (error || !data) {
        refused(error);
        return;
      }
      showToast(t("dataTables.imported", "File imported."), "success");
      onImported();
    } catch (e) {
      refused(e);
    } finally {
      setSaving(false);
    }
  }

  const map = (header: string, column: string) =>
    change({
      mapping: [
        ...choices.mapping.filter((m) => m.header !== header),
        { header, column: column === "" ? null : column },
      ],
    });

  const moves = current
    ? current.created + current.updated + current.removed
    : 0;
  const maybeIn =
    current !== null && unanswered !== null && current.revision !== unanswered;
  const unplaced = refusal.field === null ? refusal.message : null;

  return (
    <div className="flex flex-col gap-4">
      {file.input}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={file.pick} disabled={saving}>
          <Upload aria-hidden="true" />
          {choices.text === ""
            ? t("dataTables.chooseCsv", "Choose the file")
            : t("dataTables.changeCsv", "Choose another file")}
        </Button>
        <p className="text-text-muted text-sm">
          {t(
            "dataTables.csvHint",
            "The first line has the column names. Nothing is imported before you see what changes.",
          )}
        </p>
      </div>

      {choices.text !== "" && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label={t("dataTables.csvMode", "What to do")}>
              <Select
                value={choices.mode}
                disabled={saving}
                onChange={(e) => change({ mode: e.target.value as CsvMode })}
              >
                <option value="append">
                  {t("dataTables.csvAppend", "Add every line as a new row")}
                </option>
                <option value="update" disabled={keys.length === 0}>
                  {t(
                    "dataTables.csvUpdate",
                    "Update the rows that exist and add the others",
                  )}
                </option>
                <option value="replace">
                  {t("dataTables.csvReplace", "Replace all the rows")}
                </option>
              </Select>
            </FormField>
            {choices.mode === "update" && (
              <FormField
                label={t("dataTables.csvKey", "Column that identifies the row")}
                help={t(
                  "dataTables.csvKeyHelp",
                  "A line of the file updates the row with the same value in this column. No value can repeat, in the file or in the table.",
                )}
                error={refusal.at("keyColumn", choices.keyColumn)}
              >
                <Select
                  value={choices.keyColumn}
                  disabled={saving}
                  onChange={(e) => change({ keyColumn: e.target.value })}
                >
                  {!keys.some((c) => c.name === choices.keyColumn) && (
                    <option value={choices.keyColumn} disabled>
                      {choices.keyColumn}
                    </option>
                  )}
                  {keys.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </FormField>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <FormField label={t("dataTables.csvDelimiter", "Separator")}>
              <Select
                value={choices.delimiter}
                disabled={saving}
                onChange={(e) =>
                  change({ delimiter: e.target.value as CsvDelimiter | "" })
                }
              >
                <option value="">{t("dataTables.csvAuto", "Automatic")}</option>
                <option value=",">{t("dataTables.csvComma", "Comma")}</option>
                <option value=";">
                  {t("dataTables.csvSemicolon", "Semicolon")}
                </option>
                <option value={"\t"}>{t("dataTables.csvTab", "Tab")}</option>
              </Select>
            </FormField>
            <FormField label={t("dataTables.csvDecimal", "Numbers")}>
              <Select
                value={choices.decimal}
                disabled={saving}
                onChange={(e) =>
                  change({ decimal: e.target.value as CsvDecimal | "" })
                }
              >
                <option value="">{t("dataTables.csvAuto", "Automatic")}</option>
                <option value=",">{EXAMPLES[","]}</option>
                <option value=".">{EXAMPLES["."]}</option>
              </Select>
            </FormField>
            <FormField label={t("dataTables.csvDates", "Dates")}>
              <Select
                value={choices.dates}
                disabled={saving}
                onChange={(e) =>
                  change({ dates: e.target.value as CsvDateOrder | "" })
                }
              >
                <option value="">{t("dataTables.csvAuto", "Automatic")}</option>
                <option value="dmy">
                  {t("dataTables.csvDayFirst", "Day/month/year")}
                </option>
                <option value="mdy">
                  {t("dataTables.csvMonthFirst", "Month/day/year")}
                </option>
              </Select>
            </FormField>
          </div>
          {!failed && (
            <DataBoundary
              loading={loading}
              error={false}
              isEmpty={false}
              onRetry={() => void load(choices)}
            >
              {maybeIn && (
                <p
                  role="alert"
                  className="border-warning bg-warning-soft text-text-primary rounded-lg border px-3 py-2 text-sm"
                >
                  {t(
                    "dataTables.importMaybeIn",
                    "The table changed since the import whose answer did not arrive, so this file may already be in it. Check the rows before importing again.",
                  )}
                </p>
              )}
              {current && (
                <PreviewOf
                  columns={columns}
                  preview={current}
                  disabled={saving}
                  onMap={map}
                />
              )}
            </DataBoundary>
          )}
        </>
      )}

      {unplaced && (
        <p role="alert" className="text-error text-sm">
          {unplaced}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <ModalCancelButton disabled={saving} />
        {failed ? (
          <Button onClick={() => setChoices((now) => ({ ...now }))}>
            {t("dataTables.previewAgain", "Preview again")}
          </Button>
        ) : (
          <Button
            variant={current && current.removed > 0 ? "danger" : "primary"}
            onClick={() => void run()}
            loading={saving}
            disabled={!current || current.problemCount > 0 || moves === 0}
          >
            {current && current.removed > 0
              ? t(
                  "dataTables.replaceRows",
                  "Erase {{removed}} and import {{created}}",
                  {
                    removed: nf.format(current.removed),
                    created: nf.format(current.created),
                  },
                )
              : t("dataTables.import", "Import")}
          </Button>
        )}
      </div>
    </div>
  );
}

function PreviewOf({
  columns,
  preview,
  disabled,
  onMap,
}: {
  columns: TableColumn[];
  preview: CsvPreview;
  disabled: boolean;
  onMap: (header: string, column: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const nf = new Intl.NumberFormat(i18n.language);
  const filled = columns.filter((c) =>
    preview.headers.some((h) => h.column === c.name),
  );
  const { problems, problemCount } = preview;
  return (
    <div className="flex flex-col gap-4">
      <FormField
        group
        label={t("dataTables.csvColumns", "Columns of the file")}
      >
        <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
          {preview.headers.map((h, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: a file may repeat a header, and the order is the file's
              key={i}
              className="grid grid-cols-2 items-center gap-2"
            >
              <Tooltip content={h.header} disabled={h.header === ""}>
                <span
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: the name is cut, and the tooltip has to open by keyboard
                  tabIndex={0}
                  className="text-text-secondary truncate text-sm"
                >
                  {h.header || t("dataTables.csvNoName", "(no name)")}
                </span>
              </Tooltip>
              <Select
                value={h.column ?? (h.ignored ? "" : UNDECIDED)}
                disabled={disabled}
                onChange={(e) => onMap(h.header, e.target.value)}
                aria-label={t(
                  "dataTables.csvColumnFor",
                  "Column that {{header}} fills",
                  { header: h.header },
                )}
              >
                {h.column === null && !h.ignored && (
                  <option value={UNDECIDED} disabled>
                    {t("dataTables.csvUndecided", "Choose a column")}
                  </option>
                )}
                <option value="">
                  {t("dataTables.csvIgnore", "Leave it out")}
                </option>
                {columns.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
          ))}
        </div>
      </FormField>

      {problemCount > 0 ? (
        <div role="alert" className="flex flex-col gap-1 text-sm">
          <p className="text-error font-medium">
            {t(
              "dataTables.csvProblems",
              "Problems to fix before importing: {{total}}",
              { total: nf.format(problemCount) },
            )}
          </p>
          <ul className="text-text-secondary max-h-48 list-disc overflow-y-auto pl-5">
            {problems.map((p, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list, replaced whole by the next preview
              <li key={i}>
                {p.column === null
                  ? t("dataTables.csvProblem", "Line {{line}}: {{reason}}", {
                      line: nf.format(p.line),
                      reason: p.reason,
                    })
                  : t(
                      "dataTables.csvProblemAt",
                      "Line {{line}}, “{{column}}”: {{reason}}",
                      {
                        line: nf.format(p.line),
                        column: p.column,
                        reason: p.reason,
                      },
                    )}
              </li>
            ))}
          </ul>
          {problemCount > problems.length && (
            <p className="text-text-muted">
              {t(
                "dataTables.csvProblemsShown",
                "Only the first {{shown}} are listed.",
                { shown: nf.format(problems.length) },
              )}
            </p>
          )}
        </div>
      ) : (
        <p className="text-text-primary text-sm">
          {t(
            "dataTables.csvCounts",
            "New rows: {{created}} · Updated: {{updated}} · Unchanged: {{unchanged}} · Erased: {{removed}}",
            {
              created: nf.format(preview.created),
              updated: nf.format(preview.updated),
              unchanged: nf.format(preview.unchanged),
              removed: nf.format(preview.removed),
            },
          )}
        </p>
      )}
      {preview.unguarded > 0 && (
        <p className="text-text-muted text-sm">
          {t(
            "dataTables.csvUnguarded",
            "Cells that lose the apostrophe that kept a spreadsheet from running them as a formula: {{cells}}",
            { cells: nf.format(preview.unguarded) },
          )}
        </p>
      )}

      {filled.length > 0 && preview.sample.length > 0 && (
        <FormField
          group
          label={t("dataTables.csvSample", "First rows, as they were read")}
        >
          <div className="border-border overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="border-border border-b">
                <tr>
                  {filled.map((c) => (
                    <th
                      key={c.id}
                      className="text-text-muted px-3 py-2 text-left text-xs font-medium whitespace-nowrap"
                    >
                      {c.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.sample.map((row) => (
                  <tr
                    key={row.line}
                    className="border-border border-b last:border-b-0"
                  >
                    {filled.map((c) => (
                      <td
                        key={c.id}
                        className="text-text-secondary max-w-xs truncate px-3 py-1.5"
                      >
                        <CellText column={c} value={row.values[c.name]} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </FormField>
      )}
    </div>
  );
}
