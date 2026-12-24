import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Download,
  FlaskConical,
  Pencil,
  Plus,
  Rows3,
  Search,
  SearchX,
  Settings2,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import {
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  Input,
  useModalController,
  useToast,
} from "@/client/components";
import { useBreadcrumbLabel } from "@/client/contexts/BreadcrumbContext";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";
import { saveCsv } from "../../dashboard/csv";
import { OccurrencePager } from "../OccurrencePager";
import { CellText } from "./CellText";
import { TableBadges } from "./DataTablesPanel";
import { ImportCsvModal, type ImportCsvPayload } from "./ImportCsvModal";
import { RowModal, type RowModalPayload } from "./RowModal";
import { TableModal, type TableModalPayload } from "./TableModal";
import { type TableReferences, TableUsage } from "./TableUsage";
import { TestLookupModal, type TestLookupPayload } from "./TestLookupModal";
import type { DataTable, RowPage, TableColumn } from "./types";

const PAGE_SIZE = 50;
const SEARCH_DELAY_MS = 300;
const READ_TRIES = 3;

interface View {
  table: DataTable;
  page: RowPage;
}

// One table: its rows, searched, sorted and paged by the server, and the way into its columns.
export function DataTablePage() {
  const { id = "" } = useParams();
  // The search, the page and the selection belong to one table.
  return <TableView key={id} id={id} />;
}

function TableView({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [view, setView] = useState<View | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ columnId: string; down: boolean } | null>(
    null,
  );
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const tableModal = useModalController<TableModalPayload>();
  const rowModal = useModalController<RowModalPayload>();
  const importModal = useModalController<ImportCsvPayload>({
    onClose: () => void load(),
  });
  const testModal = useModalController<TestLookupPayload>();
  // Null until it loads, and when it cannot: the page is about the rows.
  const [references, setReferences] = useState<TableReferences | null>(null);
  const [exporting, setExporting] = useState(false);
  const confirm = useModalController<ConfirmPayload>();
  const nf = new Intl.NumberFormat(i18n.language);

  useBreadcrumbLabel(`/resources/tables/${id}`, view?.table.name ?? null);

  // The latest request wins: an answer to an earlier search must not paint over a later one.
  const asked = useRef(0);
  const load = useCallback(async () => {
    const turn = ++asked.current;
    let tries = READ_TRIES;
    setLoading(true);
    setError(false);
    try {
      const resource = api.api.v1["data-tables"]({ id });
      for (;;) {
        // The table first: the sort names a column, and only the table says what it is called now.
        const { data: found, error: tableError } = await resource.get();
        if (turn !== asked.current) return;
        if (tableError || !found) {
          setError(true);
          return;
        }
        const by = found.table.columns.find((c) => c.id === sort?.columnId);
        const { data: page, error: rowsError } = await resource.rows.get({
          query: {
            limit: String(PAGE_SIZE),
            offset: String(offset),
            ...(search ? { search } : {}),
            ...(by ? { orderBy: by.name } : {}),
            ...(by && sort?.down ? { descending: "true" } : {}),
          },
        });
        if (turn !== asked.current) return;
        if (rowsError || !page) {
          setError(true);
          return;
        }
        // The rows name their cells by column, so they are read again with a table that moved in between.
        if (page.revision !== found.table.revision) {
          if (--tries > 0) continue;
          setError(true);
          return;
        }
        if (page.rows.length === 0 && page.matched > 0) {
          // The page emptied under the reader (its last rows were deleted): the last one that has any.
          setOffset(Math.floor((page.matched - 1) / PAGE_SIZE) * PAGE_SIZE);
          return;
        }
        setView({ table: found.table, page });
        setSelected(new Set());
        return;
      }
    } catch {
      if (turn === asked.current) setError(true);
    } finally {
      if (turn === asked.current) setLoading(false);
    }
  }, [id, offset, search, sort]);

  useEffect(() => {
    let left = false;
    void api.api.v1["data-tables"]({ id })
      .references.get()
      .then(({ data }) => {
        if (!left && data) setReferences(data.references);
      })
      .catch(() => {});
    return () => {
      left = true;
    };
  }, [id]);

  useEffect(() => {
    void load();
    return () => {
      asked.current++;
    };
  }, [load]);

  useEffect(() => {
    if (typed.trim() === search) return;
    const timer = setTimeout(() => {
      setSearch(typed.trim());
      setOffset(0);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed, search]);

  function sortBy(column: TableColumn) {
    setOffset(0);
    setSort((now) =>
      now?.columnId !== column.id
        ? { columnId: column.id, down: false }
        : now.down
          ? null
          : { columnId: column.id, down: true },
    );
  }

  function toggle(rowId: string, on: boolean) {
    setSelected((now) => {
      const next = new Set(now);
      if (on) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  }

  function askDelete(ids: string[]) {
    confirm.open({
      title: t("dataTables.deleteRowsTitle", "Delete rows"),
      message: t(
        "dataTables.deleteRowsMessage",
        "Rows to delete: {{rows}}. This cannot be undone. What an agent already read in a conversation stays in that conversation.",
        { rows: nf.format(ids.length) },
      ),
      danger: true,
      confirmLabel: t("common.delete", "Delete"),
      onConfirm: async () => {
        try {
          const { error: err } = await api.api.v1["data-tables"]({
            id,
          }).rows.delete.post({ ids });
          if (err) throw err;
        } catch (e) {
          showToast(
            apiErrorMessage(e) ??
              t("dataTables.deleteRowsError", "Could not delete the rows."),
            "error",
          );
          void load();
          throw e;
        }
        showToast(t("dataTables.rowsDeleted", "Rows deleted."), "success");
        void load();
      },
    });
  }

  async function exportCsv() {
    setExporting(true);
    try {
      // Written the way a spreadsheet of the reader's language opens it.
      const comma = new Intl.NumberFormat(i18n.language).format(1.5) === "1,5";
      const { data, error: err } = await api.api.v1["data-tables"]({
        id,
      }).export.get({
        query: comma
          ? { delimiter: ";", decimal: "," }
          : { delimiter: ",", decimal: "." },
      });
      if (err || !data) throw err;
      saveCsv(data.fileName, data.csv);
    } catch (e) {
      showToast(
        apiErrorMessage(e) ??
          t("dataTables.exportError", "Could not export the table."),
        "error",
      );
    } finally {
      setExporting(false);
    }
  }

  const table = view?.table;
  const page = view?.page;
  const allSelected =
    !!page && page.rows.length > 0 && selected.size === page.rows.length;

  return (
    <div className="flex flex-col gap-4">
      <Link
        to="/resources/tables"
        className="text-text-muted hover:text-text-primary inline-flex items-center gap-1 self-start text-sm"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        {t("dataTables.back", "All tables")}
      </Link>
      <DataBoundary
        loading={loading && !view}
        error={error}
        isEmpty={false}
        onRetry={load}
      >
        {table && page && (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-text-primary text-lg font-semibold">
                    {table.name}
                  </h2>
                  <TableBadges table={table} />
                </div>
                {table.description && (
                  <p className="text-text-muted mt-0.5 text-sm">
                    {table.description}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  onClick={() => importModal.open({ table })}
                >
                  <Upload aria-hidden="true" />
                  {t("dataTables.importCsv", "Import CSV")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => void exportCsv()}
                  loading={exporting}
                >
                  <Download aria-hidden="true" />
                  {t("dataTables.exportCsv", "Export CSV")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => testModal.open({ table })}
                >
                  <FlaskConical aria-hidden="true" />
                  {t("dataTables.test", "Test a lookup")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => tableModal.open({ table })}
                >
                  <Settings2 aria-hidden="true" />
                  {t("dataTables.edit", "Edit table")}
                </Button>
                <Button onClick={() => rowModal.open({ table })}>
                  <Plus aria-hidden="true" />
                  {t("dataTables.addRow", "Add row")}
                </Button>
              </div>
            </div>

            {references && <TableUsage references={references} />}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative w-full max-w-sm">
                <Search
                  className="text-text-muted pointer-events-none absolute top-1/2 left-2.5 z-10 h-3.5 w-3.5 -translate-y-1/2"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder={t("dataTables.search", "Search the rows")}
                  aria-label={t("dataTables.search", "Search the rows")}
                  className="pl-8"
                />
              </div>
              {selected.size > 0 && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => askDelete([...selected])}
                >
                  <Trash2 aria-hidden="true" />
                  {t(
                    "dataTables.deleteSelected",
                    "Delete selected ({{rows}})",
                    {
                      rows: nf.format(selected.size),
                    },
                  )}
                </Button>
              )}
            </div>

            {page.matched === 0 ? (
              page.total === 0 ? (
                <EmptyState
                  icon={Rows3}
                  title={t("dataTables.noRowsTitle", "No rows yet")}
                  description={t(
                    "dataTables.noRowsDesc",
                    "Add the first row, or import them from a CSV.",
                  )}
                />
              ) : (
                <EmptyState
                  icon={SearchX}
                  title={t("dataTables.noMatchTitle", "No row matches")}
                  description={t(
                    "dataTables.noMatchDesc",
                    "No cell contains “{{text}}”.",
                    { text: search },
                  )}
                />
              )
            ) : (
              <div
                className="border-border overflow-x-auto rounded-lg border"
                aria-busy={loading}
              >
                <table className="w-full text-sm">
                  <thead className="border-border border-b">
                    <tr>
                      <th className="w-8 px-3 py-2">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={(e) =>
                            setSelected(
                              new Set(
                                e.target.checked
                                  ? page.rows.map((r) => r.id)
                                  : [],
                              ),
                            )
                          }
                          aria-label={t(
                            "dataTables.selectPage",
                            "Select every row on this page",
                          )}
                        />
                      </th>
                      {table.columns.map((column) => (
                        <ColumnHeader
                          key={column.id}
                          column={column}
                          sorted={
                            sort?.columnId !== column.id
                              ? null
                              : sort.down
                                ? "descending"
                                : "ascending"
                          }
                          onSort={() => sortBy(column)}
                        />
                      ))}
                      <th className="px-3 py-2">
                        <span className="sr-only">
                          {t("dataTables.rowActions", "Actions")}
                        </span>
                      </th>
                    </tr>
                  </thead>
                  <tbody
                    className={cn("transition-opacity", {
                      "opacity-60": loading,
                    })}
                  >
                    {page.rows.map((row, i) => {
                      const position = nf.format(offset + i + 1);
                      return (
                        <tr
                          key={row.id}
                          className="border-border hover:bg-bg-hover border-b last:border-b-0"
                        >
                          <td className="px-3 py-1.5">
                            <input
                              type="checkbox"
                              checked={selected.has(row.id)}
                              onChange={(e) => toggle(row.id, e.target.checked)}
                              aria-label={t(
                                "dataTables.selectRow",
                                "Select row {{row}}",
                                { row: position },
                              )}
                            />
                          </td>
                          {table.columns.map((column) => (
                            <td
                              key={column.id}
                              className={cn(
                                "text-text-secondary max-w-xs truncate px-3 py-1.5",
                                {
                                  "text-right tabular-nums":
                                    column.type === "number",
                                },
                              )}
                            >
                              <CellText
                                column={column}
                                value={row.values[column.name]}
                              />
                            </td>
                          ))}
                          <td className="px-3 py-1.5">
                            <div className="flex justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => rowModal.open({ table, row })}
                                aria-label={t(
                                  "dataTables.editRow",
                                  "Edit row {{row}}",
                                  { row: position },
                                )}
                              >
                                <Pencil aria-hidden="true" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => askDelete([row.id])}
                                aria-label={t(
                                  "dataTables.deleteRow",
                                  "Delete row {{row}}",
                                  { row: position },
                                )}
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <OccurrencePager
              first={offset + 1}
              shown={page.rows.length}
              total={page.matched}
              hasNext={offset + page.rows.length < page.matched}
              onPrevious={
                offset > 0
                  ? () => setOffset(Math.max(0, offset - PAGE_SIZE))
                  : null
              }
              onNext={() => setOffset(offset + PAGE_SIZE)}
              label={t("dataTables.pages", "Pages of rows")}
            />
          </>
        )}
      </DataBoundary>

      {/* A write refused may be about a table that moved: read again, a form reopened starts from it. */}
      <TableModal
        modal={tableModal}
        onSaved={() => void load()}
        onRefused={() => void load()}
      />
      <TestLookupModal modal={testModal} />
      <ImportCsvModal modal={importModal} />
      <RowModal
        modal={rowModal}
        onSaved={() => void load()}
        onRefused={() => void load()}
      />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

function ColumnHeader({
  column,
  sorted,
  onSort,
}: {
  column: TableColumn;
  sorted: "ascending" | "descending" | null;
  onSort: () => void;
}) {
  const Arrow = sorted === "descending" ? ArrowDown : ArrowUp;
  return (
    <th
      aria-sort={sorted ?? "none"}
      className={cn("px-3 py-2 text-left text-xs font-medium", {
        "text-right": column.type === "number",
      })}
    >
      <button
        type="button"
        onClick={onSort}
        className="text-text-muted hover:text-text-primary inline-flex items-center gap-1 whitespace-nowrap"
      >
        {column.name}
        {sorted && <Arrow className="h-3 w-3" aria-hidden="true" />}
      </button>
    </th>
  );
}
