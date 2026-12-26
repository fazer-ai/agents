import { AlertTriangle, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ComboBox,
  type ComboItem,
  type ComboTextValue,
  FormField,
  LinkifiedText,
  Skeleton,
  useHoldSave,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn, formatDateTime } from "@/client/lib/utils";
import { clipText } from "@/lib/text";

// The Google Sheets integration's settings: which spreadsheet and which tab the agent's tools work on.
// The spreadsheet comes from the account's list, searched by name (needs a Drive read scope), or from a
// URL or id pasted in the same search box; the tabs are read from the spreadsheet with the columns of each header row, so the operator sees what
// the agent will fill. Stored as `spreadsheetId` + `sheetId` (the tab's numeric id, stable across
// renames), with the names kept beside them only for display.

type Spreadsheet = { id: string; name: string; modifiedTime: string | null };
type Tab = { sheetId: number; title: string; columns: string[] | null };

export type SheetsLoaders = {
  // An empty search lists the most recently modified ones.
  spreadsheets: (
    credentialRef: string,
    search: string,
  ) => Promise<Spreadsheet[]>;
  tabs: (
    credentialRef: string,
    spreadsheetId: string,
  ) => Promise<{ title: string; tabs: Tab[] }>;
};

// The route's cap on the search text.
const SEARCH_MAX = 200;

const apiLoaders: SheetsLoaders = {
  async spreadsheets(credentialRef, search) {
    const { data, error } =
      await api.api.v1.integrations.google.spreadsheets.get({
        query: {
          credentialRef,
          search: search ? clipText(search, SEARCH_MAX) : undefined,
        },
      });
    if (error || !data) throw error ?? new Error("no data");
    return data.spreadsheets;
  },
  async tabs(credentialRef, spreadsheetId) {
    const { data, error } = await api.api.v1.integrations.google[
      "spreadsheet-tabs"
    ].get({ query: { credentialRef, spreadsheetId } });
    if (error || !data) throw error ?? new Error("no data");
    return { title: data.title, tabs: data.tabs };
  },
};

// The id out of a pasted spreadsheet URL, or the text itself when it has an id's shape: long, with
// digits and both cases, which few names typed to search have.
export function spreadsheetIdFrom(input: string): string | null {
  const s = input.trim();
  const fromUrl = /\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)/.exec(
    s,
  )?.[1];
  if (fromUrl) return /^[A-Za-z0-9_-]{10,200}$/.test(fromUrl) ? fromUrl : null;
  return /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z0-9_-]{30,200}$/.test(s)
    ? s
    : null;
}

// The spreadsheet's page, on the chosen tab when there is one.
export function spreadsheetUrl(id: string, sheetId: number | null): string {
  const page = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`;
  return sheetId === null ? page : `${page}#gid=${sheetId}`;
}

function RadioRow({
  selected,
  onClick,
  title,
  detail,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  detail?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors",
        {
          "border-accent bg-accent-soft": selected,
          "border-border hover:bg-bg-hover": !selected,
        },
      )}
    >
      <span
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
          { "border-accent": selected, "border-border": !selected },
        )}
      >
        {selected && <span className="bg-accent-solid h-2 w-2 rounded-full" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate text-sm font-medium">
          {title}
        </span>
        {detail && (
          <span className="text-text-muted block truncate text-xs">
            {detail}
          </span>
        )}
      </span>
    </button>
  );
}

export function SheetsConfigEditor({
  credentialRef,
  cfg,
  setCfg,
  loaders = apiLoaders,
}: {
  credentialRef: string;
  cfg: Record<string, unknown>;
  setCfg: (patch: Record<string, unknown>) => void;
  loaders?: SheetsLoaders;
}) {
  const { t, i18n } = useTranslation();
  const spreadsheetId =
    typeof cfg.spreadsheetId === "string" ? cfg.spreadsheetId.trim() : "";
  const spreadsheetName =
    typeof cfg.spreadsheetName === "string" ? cfg.spreadsheetName.trim() : "";
  const sheetId = typeof cfg.sheetId === "number" ? cfg.sheetId : null;
  const sheetTitle = typeof cfg.sheetTitle === "string" ? cfg.sheetTitle : "";
  // The server refuses an instance without both, so the modal's Save waits for them.
  const unpicked = !spreadsheetId || sheetId === null;
  useHoldSave(unpicked);

  const [tabs, setTabs] = useState<Tab[] | null>(null);
  const [tabsLoading, setTabsLoading] = useState(false);
  const [tabsError, setTabsError] = useState<string | null>(null);
  // The latest tab request wins: a slower answer for a spreadsheet no longer picked is dropped.
  const tabsSeq = useRef(0);

  async function loadTabs(id: string) {
    const seq = ++tabsSeq.current;
    setTabs(null);
    setTabsError(null);
    if (!credentialRef || !id) return;
    setTabsLoading(true);
    try {
      const out = await loaders.tabs(credentialRef, id);
      if (seq !== tabsSeq.current) return;
      setTabs(out.tabs);
      if (out.title && out.title !== spreadsheetName)
        setCfg({ spreadsheetName: out.title });
    } catch (err) {
      if (seq !== tabsSeq.current) return;
      setTabsError(
        apiErrorMessage(err) ??
          t(
            "integrations.sheets.tabsError",
            "Could not read the spreadsheet's tabs. Check that the credential has the Google Sheets scope and can open this spreadsheet.",
          ),
      );
    } finally {
      if (seq === tabsSeq.current) setTabsLoading(false);
    }
  }

  async function searchSpreadsheets(term: string): Promise<ComboItem[]> {
    const found = await loaders.spreadsheets(credentialRef, term);
    return found.map((s) => ({
      id: s.id,
      label: s.name,
      hint: s.modifiedTime
        ? t("integrations.sheets.modified", "Modified {{date}}", {
            date: formatDateTime(s.modifiedTime, i18n.language),
          })
        : "",
    }));
  }

  function readPasted(text: string): ComboTextValue | null {
    const id = spreadsheetIdFrom(text);
    if (id)
      return {
        id,
        // A long file name with digits and underscores reads the same as a bare id.
        maybeName: id === text,
        label: t("integrations.sheets.usePasted", "Use the pasted spreadsheet"),
      };
    return /^https?:\/\//i.test(text)
      ? {
          error: t(
            "integrations.sheets.pasteInvalid",
            "That is not a spreadsheet URL or id.",
          ),
        }
      : null;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloads only when the credential or the spreadsheet changes, not on every config keystroke
  useEffect(() => {
    void loadTabs(spreadsheetId);
    // An answer that lands after the spreadsheet changed or the editor closed writes nothing: the
    // modal keeps its form state across integrations, so a late title would land on the next one.
    return () => {
      tabsSeq.current++;
    };
  }, [credentialRef, spreadsheetId]);

  function pickSpreadsheet(id: string, name: string) {
    if (id === spreadsheetId) {
      // Picked again from the list: it can bring the name a saved or pasted id did not have.
      if (name && name !== spreadsheetName) setCfg({ spreadsheetName: name });
      return;
    }
    setCfg({
      spreadsheetId: id,
      spreadsheetName: name,
      sheetId: null,
      sheetTitle: "",
    });
  }

  const savedTabGone =
    tabs !== null &&
    sheetId !== null &&
    !tabs.some((x) => x.sheetId === sheetId);

  if (!credentialRef) {
    return (
      <p className="text-text-muted text-xs">
        {t(
          "integrations.sheets.needsCredential",
          "Choose the Google credential above to pick the spreadsheet.",
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <FormField
        label={t("integrations.sheets.spreadsheet", "Spreadsheet")}
        group
        action={
          spreadsheetId && (
            <a
              href={spreadsheetUrl(spreadsheetId, sheetId)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent inline-flex shrink-0 items-center gap-1 text-xs underline-offset-2 hover:underline"
            >
              {t("integrations.sheets.open", "Open spreadsheet")}
              <span className="sr-only">
                {` ${spreadsheetName || spreadsheetId} ${t("common.opensInNewTab", "(opens in a new tab)")}`}
              </span>
              <ExternalLink
                className="h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
              />
            </a>
          )
        }
      >
        <ComboBox
          value={spreadsheetId}
          // Without a name (saved by the API, or its tabs cannot be read) the id stays beside it.
          selected={
            spreadsheetId
              ? spreadsheetName
                ? { id: spreadsheetId, label: spreadsheetName, hint: "" }
                : {
                    id: spreadsheetId,
                    label: t(
                      "integrations.sheets.chosenUnnamed",
                      "Selected spreadsheet",
                    ),
                  }
              : undefined
          }
          onChange={(id, item) => pickSpreadsheet(id, item?.label ?? "")}
          searchItems={searchSpreadsheets}
          loaderKey={credentialRef}
          readText={readPasted}
          allowCustom={false}
          placeholder={t("integrations.sheets.choose", "Choose a spreadsheet")}
          searchPlaceholder={t(
            "integrations.sheets.search",
            "Search by name, or paste a URL or id",
          )}
          emptyLabel={t(
            "integrations.sheets.listEmpty",
            "No spreadsheets found in this account. Paste the URL of one shared with it.",
          )}
          noMatchLabel={t(
            "integrations.sheets.noMatch",
            "No spreadsheet with this name. If you have its URL, paste it here.",
          )}
          errorLabel={(err) => (
            <LinkifiedText
              text={
                apiErrorMessage(err) ??
                t(
                  "integrations.sheets.listError",
                  "Could not list the account's spreadsheets. Paste the spreadsheet's URL instead.",
                )
              }
            />
          )}
        />
      </FormField>

      <FormField label={t("integrations.sheets.tab", "Tab")} group>
        <p className="text-text-muted mb-1.5 text-xs">
          {t(
            "integrations.sheets.tabHint",
            "Row 1 of the tab names the columns; the agent reads and writes by those names.",
          )}
        </p>
        {!spreadsheetId ? (
          <p className="text-text-muted text-xs">
            {t(
              "integrations.sheets.pickSpreadsheetFirst",
              "Choose the spreadsheet first.",
            )}
          </p>
        ) : tabsLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : tabsError ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-error text-xs">
              <LinkifiedText text={tabsError} />
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => loadTabs(spreadsheetId)}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {t("common.reload", "Reload")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {savedTabGone && (
              <p className="text-error text-xs">
                {t(
                  "integrations.sheets.tabGone",
                  'The saved tab "{{title}}" is no longer in this spreadsheet. Choose a tab.',
                  { title: sheetTitle || String(sheetId) },
                )}
              </p>
            )}
            {(tabs ?? []).map((tab) => (
              <RadioRow
                key={tab.sheetId}
                selected={tab.sheetId === sheetId}
                onClick={() =>
                  setCfg({ sheetId: tab.sheetId, sheetTitle: tab.title })
                }
                title={tab.title}
                detail={
                  tab.columns === null
                    ? undefined
                    : tab.columns.length
                      ? t("integrations.sheets.columns", "Columns: {{list}}", {
                          list: tab.columns.join(", "),
                        })
                      : t(
                          "integrations.sheets.noHeader",
                          "No header row: row 1 must name the columns",
                        )
                }
              />
            ))}
          </div>
        )}
      </FormField>

      {unpicked && (
        <p className="text-text-muted text-xs" data-testid="sheets-unpicked">
          {t(
            "integrations.sheets.pickToSave",
            "Choose the spreadsheet and the tab to save.",
          )}
        </p>
      )}

      <div className="border-warning bg-warning-soft text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
        <AlertTriangle
          className="text-warning mt-0.5 h-4 w-4 shrink-0"
          aria-hidden="true"
        />
        <span>
          {t(
            "integrations.sheets.readsWholeTab",
            "With the find tool granted, the agent can read every row of this tab, and what it reads can reach the customer. Keep data a customer must not see in another tab. Values the agent writes are stored as plain text, never as formulas.",
          )}
        </span>
      </div>
    </div>
  );
}
