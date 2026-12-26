import { Plus, Table2, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { readRefusal } from "@/client/lib/fieldRefusal";
import { afterTrapRelease } from "@/client/lib/unsavedGuard";
import {
  openQuoteLine,
  repeatedHeader,
  shortened,
  suggestColumns,
} from "@/modules/data-tables/csv";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";
import { ImportCsvModal, type ImportCsvPayload } from "./ImportCsvModal";
import { TableModal, type TableModalPayload } from "./TableModal";
import type { DataTable } from "./types";
import { useCsvFile } from "./useCsvFile";

// Components → Tables: the workspace's tables, each opening on its own page of rows.
export function DataTablesPanel() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [items, setItems] = useState<DataTable[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const editModal = useModalController<TableModalPayload>();
  const confirm = useModalController<ConfirmPayload>();
  // A form that just closed still holds the Back button, and letting go of it takes a step back in the
  // history, which would undo a navigation made before it.
  const goTo = (id: string | null) =>
    afterTrapRelease(() => navigate(`/resources/tables/${id}`));
  // Closed with or without importing, the table exists: its page is where to go on.
  const created = useRef<string | null>(null);
  const importModal = useModalController<ImportCsvPayload>({
    onClose: () => goTo(created.current),
  });
  // The file a new table is being made from, which its rows come from once it exists.
  const source = useRef<string | null>(null);
  const csvFile = useCsvFile((file) => {
    const openQuote = openQuoteLine(file.text);
    if (openQuote !== null) {
      showToast(
        t(
          "dataTables.csvOpenQuote",
          "The quote opened on line {{line}} of the file never closes. Fix it there and choose the file again.",
          { line: openQuote },
        ),
        "error",
      );
      return;
    }
    const columns = suggestColumns(file.text);
    if (columns.length === 0) {
      showToast(
        t(
          "dataTables.csvNoColumns",
          "No columns were found in this file. Its first line has to be the column names.",
        ),
        "error",
      );
      return;
    }
    const repeated = repeatedHeader(columns);
    if (repeated !== null) {
      showToast(
        repeated === ""
          ? t(
              "dataTables.csvUnnamedColumns",
              "More than one column of the file has no name. Name them on its first line.",
            )
          : t(
              "dataTables.csvRepeatedColumn",
              "The file has two columns called “{{name}}”. Rename one of them in the file.",
              { name: repeated },
            ),
        "error",
      );
      return;
    }
    stopAsking();
    source.current = file.text;
    const name = file.name.replace(/\.[^.]+$/, "");
    editModal.open({
      draft: { name: shortened(name, DATA_TABLE_LIMITS.nameChars), columns },
    });
  });
  const nf = new Intl.NumberFormat(i18n.language);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const { data, error: err } = await api.api.v1["data-tables"].get();
      if (err || !data) {
        setError(true);
        return;
      }
      setItems(data.tables);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Which question the answer being waited for belongs to. A late answer to an older one, or one that
  // comes after the operator moved on to a form, must not open the dialog or change what it deletes.
  const asked = useRef(0);
  const [asking, setAsking] = useState<string | null>(null);
  const stopAsking = () => {
    asked.current++;
    setAsking(null);
  };

  async function askDelete(table: DataTable) {
    const turn = ++asked.current;
    setAsking(table.id);
    const resource = api.api.v1["data-tables"]({ id: table.id });
    // Without the answer the dialog names nobody, and the server still refuses a table in use.
    const found = await resource.references
      .get()
      .then(({ data }) => data?.references)
      .catch(() => undefined);
    if (turn !== asked.current) return;
    setAsking(null);
    const names = (list: { name: string }[] = []) =>
      list.map((a) => a.name).join(", ");
    const mentions = names(found?.mentions);
    // `shown`: the agents this dialog names, and the only ones its yes is about. One granted the table
    // since is refused by the server and shown in its turn.
    const ask = (shown: { id: string; name: string }[]) =>
      confirm.open({
        title: t("dataTables.deleteTitle", "Delete table"),
        message: [
          t(
            "dataTables.deleteMessage",
            'Delete "{{name}}" and its rows ({{rows}})? This cannot be undone.',
            { name: table.name, rows: nf.format(table.rowCount) },
          ),
          shown.length > 0 &&
            t(
              "dataTables.deleteInUse",
              "These agents look it up and will stop: {{agents}}.",
              { agents: names(shown) },
            ),
          mentions &&
            t(
              "dataTables.deleteMentioned",
              "Its tool is named in the instructions or settings of: {{agents}}. Review them afterwards.",
              { agents: mentions },
            ),
        ]
          .filter(Boolean)
          .join(" "),
        danger: true,
        confirmLabel: t("common.delete", "Delete"),
        onConfirm: async () => {
          const fallback = t(
            "dataTables.deleteError",
            "Could not delete the table.",
          );
          try {
            const { error: err } = await resource.delete(undefined, {
              query:
                shown.length > 0
                  ? { confirmInUse: shown.map((a) => a.id).join(",") }
                  : {},
            });
            if (err) throw err;
          } catch (e) {
            const refused = readRefusal(e);
            if (refused?.field === "confirmInUse" && refused.agents) {
              ask(refused.agents);
            }
            showToast(apiErrorMessage(e) ?? fallback, "error");
            throw e;
          }
          showToast(t("dataTables.deleted", "Table deleted."), "success");
          void load();
        },
      });
    ask(found?.agents ?? []);
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-text-muted text-sm">
          {t(
            "dataTables.subtitle",
            "Prices, delivery fees, stock: rows your agents look up exactly instead of guessing.",
          )}
        </p>
        <div className="flex shrink-0 gap-2">
          {csvFile.input}
          <Button variant="secondary" size="sm" onClick={csvFile.pick}>
            <Upload className="h-4 w-4" aria-hidden="true" />
            {t("dataTables.addFromCsv", "New from a CSV")}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              stopAsking();
              csvFile.forget();
              source.current = null;
              editModal.open({});
            }}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t("dataTables.add", "New table")}
          </Button>
        </div>
      </div>

      <DataBoundary
        loading={loading}
        error={error}
        isEmpty={items.length === 0}
        onRetry={load}
        empty={
          <EmptyState
            icon={Table2}
            title={t("dataTables.emptyTitle", "No tables yet")}
            description={t(
              "dataTables.emptyDesc",
              "Create a table with the columns you need, or start from a CSV that already has the rows. Up to {{tables}} tables of {{rows}} rows.",
              {
                tables: nf.format(DATA_TABLE_LIMITS.tablesPerTenant),
                rows: nf.format(DATA_TABLE_LIMITS.rows),
              },
            )}
          />
        }
      >
        <div className="flex flex-col gap-3">
          {items.map((table) => (
            <Card
              key={table.id}
              className="flex items-center justify-between gap-4"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to={`/resources/tables/${table.id}`}
                    className="text-text-primary hover:text-accent truncate font-medium"
                  >
                    {table.name}
                  </Link>
                  <TableBadges table={table} />
                </div>
                <p className="text-text-muted mt-0.5 text-xs">
                  {t(
                    "dataTables.shape",
                    "Rows: {{rows}} · Columns: {{columns}}",
                    {
                      rows: nf.format(table.rowCount),
                      columns: table.columns.map((c) => c.name).join(", "),
                    },
                  )}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => navigate(`/resources/tables/${table.id}`)}
                >
                  {t("dataTables.open", "Open")}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  loading={asking === table.id}
                  onClick={() => void askDelete(table)}
                  aria-label={t("dataTables.deleteNamed", "Delete {{name}}", {
                    name: table.name,
                  })}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </Card>
          ))}
        </div>
      </DataBoundary>

      <TableModal
        modal={editModal}
        onSaved={(table, mapping) => {
          if (source.current === null) {
            goTo(table.id);
            return;
          }
          created.current = table.id;
          importModal.open({ table, text: source.current, mapping });
        }}
      />
      <ImportCsvModal modal={importModal} />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

export function TableBadges({ table }: { table: DataTable }) {
  const { t } = useTranslation();
  return (
    <>
      {!table.enabled && (
        <Badge variant="warning">{t("dataTables.off", "Off")}</Badge>
      )}
      {table.sensitive && (
        <Badge variant="info">
          {t("dataTables.sensitiveBadge", "Sensitive")}
        </Badge>
      )}
    </>
  );
}
