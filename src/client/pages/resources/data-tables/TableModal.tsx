import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  FormField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  Select,
  SwitchField,
  Textarea,
  useModalController,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { readRefusal } from "@/client/lib/fieldRefusal";
import { COLUMN_TYPES, type ColumnType } from "@/modules/data-tables/columns";
import type { SuggestedColumn } from "@/modules/data-tables/csv";
import type { CsvHeader } from "@/modules/data-tables/csv-plan";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import type { DataTable } from "./types";
import { useOpeningKey } from "./useOpeningKey";

// Creating a table, or editing its name, its switches and its columns. The rows are edited on the
// table's page; here a change of columns carries them along, and one that would erase filled cells
// is refused by the server with the count and sent again only after the operator accepts the loss.

export interface TableModalPayload {
  // Absent: a new table.
  table?: DataTable;
  // What a file suggests for a new one.
  draft?: { name: string; columns: SuggestedColumn[] };
}

interface ColumnDraft {
  // Of this form only; a column that already exists also carries its `id`.
  key: number;
  id?: string;
  // The column of the file it came from.
  header?: string;
  name: string;
  type: ColumnType;
  required: boolean;
  description: string;
  // One option per line.
  options: string;
  agentVisible: boolean;
}

const FIELDS = ["name", "description", "columns"] as const;

// t('dataTables.type.text', 'Text')
// t('dataTables.type.number', 'Number')
// t('dataTables.type.boolean', 'Yes or no')
// t('dataTables.type.date', 'Date')
// t('dataTables.type.option', 'List of options')

export function TableModal({
  modal,
  onSaved,
  onRefused,
}: {
  modal: ModalController<TableModalPayload>;
  // `headers` pairs each column of the draft that was kept with the one it became.
  onSaved: (table: DataTable, headers: CsvHeader[]) => void;
  onRefused?: () => void;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const table = modal.payload?.table;
  const opening = useOpeningKey(modal.payload);
  return (
    <Modal
      modal={modal}
      size="lg"
      busy={saving}
      title={
        table
          ? t("dataTables.editTitle", "Edit table")
          : t("dataTables.addTitle", "New table")
      }
    >
      <TableForm
        key={opening}
        open={modal.isOpen}
        table={table}
        draft={modal.payload?.draft}
        saving={saving}
        setSaving={setSaving}
        onSaved={(saved, headers) => {
          modal.close();
          onSaved(saved, headers);
        }}
        onRefused={onRefused}
      />
    </Modal>
  );
}

function TableForm({
  open,
  table,
  draft,
  saving,
  setSaving,
  onSaved,
  onRefused,
}: {
  open: boolean;
  table: DataTable | undefined;
  draft: TableModalPayload["draft"];
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: (table: DataTable, headers: CsvHeader[]) => void;
  onRefused?: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const nextKey = useRef(0);
  const blank = (): ColumnDraft => ({
    key: nextKey.current++,
    name: "",
    type: "text",
    required: false,
    description: "",
    options: "",
    agentVisible: true,
  });
  const [name, setName] = useState(table?.name ?? draft?.name ?? "");
  const [description, setDescription] = useState(table?.description ?? "");
  const [enabled, setEnabled] = useState(table?.enabled ?? true);
  const [sensitive, setSensitive] = useState(table?.sensitive ?? false);
  const [columns, setColumns] = useState<ColumnDraft[]>(() =>
    table
      ? table.columns.map((c) => ({
          key: nextKey.current++,
          id: c.id,
          name: c.name,
          type: c.type,
          required: c.required,
          description: c.description ?? "",
          options: c.options.join("\n"),
          agentVisible: c.agentVisible,
        }))
      : draft
        ? draft.columns.map((c) => ({ ...blank(), ...c }))
        : [blank()],
  );
  const confirm = useModalController<ConfirmPayload>();
  const refusal = useFieldRefusal(open ? FIELDS : []);

  const sentColumns = columns.map((c) => ({
    // Never left out: a column added under the name of one removed here is another column.
    id: c.id ?? null,
    name: c.name,
    type: c.type,
    required: c.required,
    description: c.description.trim() || null,
    options: c.type === "option" ? c.options.split("\n") : [],
    agentVisible: c.agentVisible,
  }));
  const shape = JSON.stringify(sentColumns);
  const [initialShape] = useState(shape);
  const columnsMoved = shape !== initialShape;
  const isDirty =
    name !== (table?.name ?? "") ||
    description !== (table?.description ?? "") ||
    enabled !== (table?.enabled ?? true) ||
    sensitive !== (table?.sensitive ?? false) ||
    columnsMoved;
  useUnsavedChanges(isDirty);

  const now = { name, description, columns: shape };
  const latest = useRef(now);
  latest.current = now;

  function patchColumn(key: number, patch: Partial<ColumnDraft>) {
    setColumns((all) =>
      all.map((c) => (c.key === key ? { ...c, ...patch } : c)),
    );
  }
  function moveColumn(from: number, to: number) {
    setColumns((all) => {
      const next = [...all];
      const [column] = next.splice(from, 1);
      if (column) next.splice(to, 0, column);
      return next;
    });
  }

  // `acceptedAt`: the revision whose loss was accepted. The table may have moved since, and then the
  // server counts again and the new count is what waits for a yes. Answers whether it does.
  async function save(acceptedAt?: number): Promise<boolean> {
    const sent = { ...now };
    let asking = false;
    const failed = (e: unknown) => {
      onRefused?.();
      const loss = readRefusal(e);
      if (loss?.field === "confirmDataLoss" && loss.revision !== undefined) {
        const { message, revision } = loss;
        asking = true;
        confirm.open({
          title:
            acceptedAt === undefined
              ? t("dataTables.lossTitle", "Erase filled cells?")
              : t(
                  "dataTables.lossMovedTitle",
                  "The table changed. Erase what it has now?",
                ),
          message,
          danger: true,
          confirmLabel: t("dataTables.lossConfirm", "Erase and save"),
          onConfirm: async () => {
            // The dialog closes unless this throws, and it is already showing the new count.
            if (await save(revision)) throw new Error("asked again");
          },
        });
        return;
      }
      refusal.capture(
        e,
        t("dataTables.saveError", "Could not save the table."),
        sent,
        latest.current,
      );
    };
    setSaving(true);
    refusal.clear();
    try {
      const fields = {
        name,
        description: description.trim() || null,
        enabled,
        sensitive,
      };
      // An edit sends only what moved: a form opened before someone else's change must not undo it.
      const moved = {
        ...(name !== table?.name ? { name } : {}),
        ...(description !== (table?.description ?? "")
          ? { description: fields.description }
          : {}),
        ...(enabled !== table?.enabled ? { enabled } : {}),
        ...(sensitive !== table?.sensitive ? { sensitive } : {}),
      };
      const { data, error } = table
        ? await api.api.v1["data-tables"]({ id: table.id }).patch({
            ...moved,
            ...(columnsMoved
              ? { columns: sentColumns, schemaVersion: table.schemaVersion }
              : {}),
            ...(acceptedAt === undefined
              ? {}
              : { confirmDataLoss: true, revision: acceptedAt }),
          })
        : await api.api.v1["data-tables"].post({
            ...fields,
            columns: sentColumns,
          });
      if (error || !data) {
        failed(error);
        return asking;
      }
      showToast(
        table
          ? t("dataTables.saved", "Table saved.")
          : t("dataTables.created", "Table created."),
        "success",
      );
      onSaved(
        data.table,
        (draft?.columns ?? []).map(({ header }) => ({
          header,
          column: columns.find((c) => c.header === header)?.name ?? null,
        })),
      );
    } catch (e) {
      failed(e);
    } finally {
      setSaving(false);
    }
    return asking;
  }

  const nameError = refusal.at("name", name);
  const descriptionError = refusal.at("description", description);
  const columnsError = refusal.at("columns", shape);
  const unplaced = refusal.field === null ? refusal.message : null;

  return (
    // Locked while it saves: the answer closes the form, and an edit made meanwhile would go with it.
    <fieldset disabled={saving} className="flex min-w-0 flex-col gap-4">
      {draft && (
        <p className="text-text-muted text-sm">
          {t(
            "dataTables.draftHint",
            "Check the columns read from the file. The rows come next, and you see them before anything is imported.",
          )}
        </p>
      )}
      <FormField
        label={t("dataTables.name", "Name")}
        error={nameError}
        required
      >
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={DATA_TABLE_LIMITS.nameChars}
          placeholder={t("dataTables.namePlaceholder", "Prices")}
        />
      </FormField>
      <FormField
        label={t("dataTables.description", "Description")}
        description={t(
          "dataTables.descriptionHint",
          "The agent reads it to know what the table holds and when to look it up.",
        )}
        error={descriptionError}
      >
        <Textarea
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={DATA_TABLE_LIMITS.descriptionChars}
        />
      </FormField>

      <FormField
        group
        label={t("dataTables.columns", "Columns")}
        help={
          table
            ? t(
                "dataTables.columnsHelpEdit",
                "Renaming or reordering a column keeps its cells. Changing its type converts them, and nothing is saved when one does not convert. Removing it erases them, after you confirm.",
              )
            : undefined
        }
        error={columnsError}
      >
        <div className="flex flex-col gap-3">
          {columns.map((column, i) => (
            <ColumnCard
              key={column.key}
              column={column}
              position={i + 1}
              onChange={(patch) => patchColumn(column.key, patch)}
              onUp={i > 0 ? () => moveColumn(i, i - 1) : null}
              onDown={
                i < columns.length - 1 ? () => moveColumn(i, i + 1) : null
              }
              onRemove={
                columns.length > 1
                  ? () =>
                      setColumns((all) =>
                        all.filter((c) => c.key !== column.key),
                      )
                  : null
              }
            />
          ))}
          <div>
            <Button
              variant="secondary"
              size="sm"
              disabled={columns.length >= DATA_TABLE_LIMITS.columns}
              onClick={() => setColumns((all) => [...all, blank()])}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t("dataTables.addColumn", "Add column")}
            </Button>
          </div>
        </div>
      </FormField>

      <div className="flex flex-col items-start gap-3">
        <SwitchField
          checked={enabled}
          onCheckedChange={setEnabled}
          label={t("dataTables.enabled", "Agents can look it up")}
          help={t(
            "dataTables.enabledHelp",
            "Off, no agent sees this table. The rows and the agents it was granted to stay as they are.",
          )}
        />
        <SwitchField
          checked={sensitive}
          onCheckedChange={setSensitive}
          label={t("dataTables.sensitive", "Sensitive content")}
          help={t(
            "dataTables.sensitiveHelp",
            "Keeps what an agent looks up here out of the logs and of Langfuse. The agent still reads it and can repeat it to the customer.",
          )}
        />
      </div>

      {unplaced && (
        <p role="alert" className="text-error text-sm">
          {unplaced}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <ModalCancelButton disabled={saving} />
        <Button
          onClick={() => save()}
          loading={saving}
          disabled={
            (table !== undefined && !isDirty) ||
            !name.trim() ||
            columns.some((c) => !c.name.trim())
          }
        >
          {t("common.save", "Save")}
        </Button>
      </div>
      <ConfirmDialog modal={confirm} />
    </fieldset>
  );
}

function ColumnCard({
  column,
  position,
  onChange,
  onUp,
  onDown,
  onRemove,
}: {
  column: ColumnDraft;
  position: number;
  onChange: (patch: Partial<ColumnDraft>) => void;
  onUp: (() => void) | null;
  onDown: (() => void) | null;
  onRemove: (() => void) | null;
}) {
  const { t } = useTranslation();
  const named =
    column.name.trim() ||
    t("dataTables.columnNumber", "Column {{n}}", { n: position });
  return (
    <Card className="flex flex-col gap-3 p-3">
      <div className="flex flex-wrap items-end gap-2">
        <FormField
          label={t("dataTables.columnName", "Column name")}
          className="min-w-40 flex-1"
        >
          <Input
            value={column.name}
            onChange={(e) => onChange({ name: e.target.value })}
            maxLength={DATA_TABLE_LIMITS.columnNameChars}
          />
        </FormField>
        <FormField
          label={t("dataTables.columnType", "Type")}
          className="w-40 shrink-0"
        >
          <Select
            value={column.type}
            onChange={(e) => onChange({ type: e.target.value as ColumnType })}
          >
            {COLUMN_TYPES.map((type) => (
              <option key={type} value={type}>
                {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above TableModal */}
                {t(`dataTables.type.${type}`)}
              </option>
            ))}
          </Select>
        </FormField>
        <div className="flex gap-1">
          <Button
            variant="ghost"
            className="px-2"
            disabled={!onUp}
            onClick={() => onUp?.()}
            aria-label={t("dataTables.columnUp", "Move {{name}} up", {
              name: named,
            })}
          >
            <ArrowUp aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            className="px-2"
            disabled={!onDown}
            onClick={() => onDown?.()}
            aria-label={t("dataTables.columnDown", "Move {{name}} down", {
              name: named,
            })}
          >
            <ArrowDown aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            className="px-2"
            disabled={!onRemove}
            onClick={() => onRemove?.()}
            aria-label={t("dataTables.columnRemove", "Remove {{name}}", {
              name: named,
            })}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </div>
      {column.type === "option" && (
        <FormField
          label={t("dataTables.options", "Options")}
          description={t("dataTables.optionsHint", "One per line.")}
        >
          <Textarea
            rows={3}
            value={column.options}
            onChange={(e) => onChange({ options: e.target.value })}
          />
        </FormField>
      )}
      <FormField label={t("dataTables.columnDescription", "What it holds")}>
        <Input
          value={column.description}
          onChange={(e) => onChange({ description: e.target.value })}
          maxLength={DATA_TABLE_LIMITS.columnDescriptionChars}
          placeholder={t(
            "dataTables.columnDescriptionPlaceholder",
            "Optional. Read by the agent.",
          )}
        />
      </FormField>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <SwitchField
          checked={column.required}
          onCheckedChange={(required) => onChange({ required })}
          label={t("dataTables.required", "Required")}
        />
        <SwitchField
          checked={column.agentVisible}
          onCheckedChange={(agentVisible) => onChange({ agentVisible })}
          label={t("dataTables.agentVisible", "Agents see this column")}
          help={t(
            "dataTables.agentVisibleHelp",
            "Off, no agent learns the column exists: neither its name nor its cells. Use it for costs, margins and internal notes.",
          )}
        />
      </div>
    </Card>
  );
}
