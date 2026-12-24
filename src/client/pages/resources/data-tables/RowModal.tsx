import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  FormField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  NumberInput,
  RangeHolds,
  Select,
  Textarea,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { numberRange } from "@/lib/number-range";
import { MAX_NUMBER } from "@/modules/data-tables/columns";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import type { DataTable, TableColumn, TableRow } from "./types";
import { useOpeningKey } from "./useOpeningKey";

// One row as a form, a control per column. An edit sends only the cells that changed, against the
// version the row was read at, and by column id: the names may have moved since the form opened.

export interface RowModalPayload {
  table: DataTable;
  // Absent: a new row.
  row?: TableRow;
}

export const NUMBER_RANGE = numberRange(-MAX_NUMBER, MAX_NUMBER);

export function RowModal({
  modal,
  onSaved,
  onRefused,
}: {
  modal: ModalController<RowModalPayload>;
  onSaved: () => void;
  onRefused: () => void;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const payload = modal.payload;
  const opening = useOpeningKey(modal.payload);
  return (
    <Modal
      modal={modal}
      size="lg"
      busy={saving}
      title={
        payload?.row
          ? t("dataTables.editRowTitle", "Edit row")
          : t("dataTables.addRowTitle", "New row")
      }
    >
      {payload && (
        <RowForm
          key={opening}
          table={payload.table}
          row={payload.row}
          saving={saving}
          setSaving={setSaving}
          onSaved={() => {
            modal.close();
            onSaved();
          }}
          onRefused={onRefused}
        />
      )}
    </Modal>
  );
}

// What the control of a cell holds; empty is an empty cell.
function draftOf(column: TableColumn, row: TableRow | undefined): string {
  const value = row?.values[column.name];
  return value === null || value === undefined ? "" : String(value);
}

function cellOf(
  column: TableColumn,
  draft: string,
): string | number | boolean | null {
  if (draft.trim() === "") return null;
  if (column.type === "number") return Number(draft);
  if (column.type === "boolean") return draft === "true";
  return draft;
}

function RowForm({
  table,
  row,
  saving,
  setSaving,
  onSaved,
  onRefused,
}: {
  table: DataTable;
  row: TableRow | undefined;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: () => void;
  onRefused: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(table.columns.map((c) => [c.id, draftOf(c, row)])),
  );
  const [error, setError] = useState<string | null>(null);
  const changed = table.columns.filter(
    (c) => (drafts[c.id] ?? "") !== draftOf(c, row),
  );
  useUnsavedChanges(changed.length > 0);

  async function save() {
    const values = Object.fromEntries(
      changed.map((c) => [c.id, cellOf(c, drafts[c.id] ?? "")]),
    );
    const rows = api.api.v1["data-tables"]({ id: table.id }).rows;
    const fallback = t("dataTables.rowSaveError", "Could not save the row.");
    setSaving(true);
    setError(null);
    try {
      const { error: err } = row
        ? await rows({ rowId: row.id }).patch({
            version: row.version,
            values,
            keys: "id",
          })
        : await rows.post({ rows: [values], keys: "id" });
      if (err) {
        throw err;
      }
      showToast(t("dataTables.rowSaved", "Row saved."), "success");
      onSaved();
    } catch (e) {
      setError(apiErrorMessage(e) ?? fallback);
      onRefused();
    } finally {
      setSaving(false);
    }
  }

  const missing = table.columns.some(
    (c) => c.required && (drafts[c.id] ?? "").trim() === "",
  );

  return (
    <RangeHolds>
      {/* Locked while it saves: the answer closes the form, and an edit made meanwhile would go with it. */}
      <fieldset disabled={saving} className="flex min-w-0 flex-col gap-4">
        {table.columns.map((column) => (
          <FormField
            key={column.id}
            label={column.name}
            description={column.description ?? undefined}
            required={column.required}
          >
            <CellInput
              column={column}
              value={drafts[column.id] ?? ""}
              onChange={(value) =>
                setDrafts((all) => ({ ...all, [column.id]: value }))
              }
            />
          </FormField>
        ))}
        {error && (
          <p role="alert" className="text-error text-sm">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <ModalCancelButton disabled={saving} />
          <Button
            onClick={save}
            loading={saving}
            disabled={missing || (row !== undefined && changed.length === 0)}
            holdOnRange
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      </fieldset>
    </RangeHolds>
  );
}

function CellInput({
  column,
  value,
  onChange,
}: {
  column: TableColumn;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  switch (column.type) {
    case "number":
      return (
        <NumberInput
          range={NUMBER_RANGE}
          optional
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "date":
      return (
        <Input
          type="date"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case "boolean":
      return (
        <Select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{t("dataTables.emptyCell", "Empty")}</option>
          <option value="true">{t("common.yes", "Yes")}</option>
          <option value="false">{t("common.no", "No")}</option>
        </Select>
      );
    case "option":
      return (
        <Select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{t("dataTables.emptyCell", "Empty")}</option>
          {column.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </Select>
      );
    default:
      return (
        <Textarea
          rows={2}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          maxLength={DATA_TABLE_LIMITS.cellChars}
        />
      );
  }
}
