import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  HelpPopover,
  Modal,
  type ModalController,
  Switch,
  useOnModalOpen,
} from "@/client/components";

// Export flow modal (items 2/3/4): choose whether to bundle full component definitions, and — when
// there are unsaved edits — whether to save first or export the last-saved version. The page does the
// actual work via `onExport`; this component only collects the choices.
export function ExportAgentModal({
  modal,
  anyDirty,
  saving,
  onExport,
}: {
  modal: ModalController;
  anyDirty: boolean;
  // A save of the editor's is running: exporting now would read, or write, beside it.
  saving: boolean;
  onExport: (opts: {
    includeComponents: boolean;
    includeDocuments: boolean;
    includeTableRows: boolean;
    saveFirst: boolean;
  }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const switchId = useId();
  const documentsSwitchId = useId();
  const rowsSwitchId = useId();
  const [includeComponents, setIncludeComponents] = useState(true);
  // Off by default: bundling document text makes the file data-bearing (tenant content).
  const [includeDocuments, setIncludeDocuments] = useState(false);
  // Off by default, for the same reason.
  const [includeTableRows, setIncludeTableRows] = useState(false);
  const [busy, setBusy] = useState(false);

  useOnModalOpen(modal, () => {
    setIncludeComponents(true);
    setIncludeDocuments(false);
    setIncludeTableRows(false);
    setBusy(false);
  });

  const run = async (saveFirst: boolean) => {
    setBusy(true);
    try {
      await onExport({
        includeComponents,
        // Documents ride under components; never send docs without them.
        includeDocuments: includeComponents && includeDocuments,
        includeTableRows: includeComponents && includeTableRows,
        saveFirst,
      });
      modal.close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      modal={modal}
      size="md"
      title={t("editor.exportModalTitle", "Export agent")}
      busy={busy}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => modal.close()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          {anyDirty ? (
            <>
              <Button
                variant="secondary"
                onClick={() => run(false)}
                loading={busy}
                disabled={saving}
              >
                {t("editor.exportSaved", "Export saved version")}
              </Button>
              <Button
                onClick={() => run(true)}
                loading={busy}
                disabled={saving}
              >
                {t("editor.saveAndExport", "Save and export")}
              </Button>
            </>
          ) : (
            <Button onClick={() => run(false)} loading={busy} disabled={saving}>
              {t("editor.export", "Export")}
            </Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={switchId}
              data-clickable="true"
              className="text-text-primary text-sm font-medium"
            >
              {t("editor.exportIncludeComponents", "Include full components")}
            </label>
            <HelpPopover
              content={t(
                "editor.exportIncludeComponentsHelp",
                "This option controls whether the file contains copies of the components used by the agent.\n\nWhen on, it includes HTTP tools, MCP servers, integrations, the columns of the tables, and knowledge base settings. When off, it stores only their names.\n\nAPI keys are never included. Documents and the rows of the tables depend on the next options.",
              )}
              label={t(
                "editor.exportIncludeComponents",
                "Include full components",
              )}
            />
          </div>
          <Switch
            id={switchId}
            checked={includeComponents}
            onCheckedChange={(v) => {
              setIncludeComponents(v);
              if (!v) {
                setIncludeDocuments(false);
                setIncludeTableRows(false);
              }
            }}
          />
        </div>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={documentsSwitchId}
              data-clickable="true"
              className="text-text-primary text-sm font-medium"
            >
              {t(
                "editor.exportIncludeDocuments",
                "Include knowledge base documents",
              )}
            </label>
            <HelpPopover
              content={t(
                "editor.exportIncludeDocumentsHelp",
                "This option adds the full text of knowledge base documents to the file.\n\nThis lets the import make those documents searchable by the agent again.\n\nThe file will contain that information and must be treated as sensitive. This option is off by default and requires the components option.",
              )}
              label={t(
                "editor.exportIncludeDocuments",
                "Include knowledge base documents",
              )}
            />
          </div>
          <Switch
            id={documentsSwitchId}
            checked={includeDocuments}
            disabled={!includeComponents}
            onCheckedChange={setIncludeDocuments}
          />
        </div>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={rowsSwitchId}
              data-clickable="true"
              className="text-text-primary text-sm font-medium"
            >
              {t("editor.exportIncludeTableRows", "Include the rows of tables")}
            </label>
            <HelpPopover
              content={t(
                "editor.exportIncludeTableRowsHelp",
                "This option adds every row of the tables the agent looks up to the file, including the columns hidden from agents.\n\nWithout it, the import creates the tables empty.\n\nThe file will contain that information and must be treated as sensitive. This option is off by default and requires the components option.",
              )}
              label={t(
                "editor.exportIncludeTableRows",
                "Include the rows of tables",
              )}
            />
          </div>
          <Switch
            id={rowsSwitchId}
            checked={includeTableRows}
            disabled={!includeComponents}
            onCheckedChange={setIncludeTableRows}
          />
        </div>
        {anyDirty && (
          <p className="border-warning bg-warning-soft text-text-primary rounded-lg border px-3 py-2 text-xs">
            {t(
              "editor.exportUnsavedNote",
              "You have unsaved changes. Save first to export the current version, or export the last saved one.",
            )}
          </p>
        )}
      </div>
    </Modal>
  );
}
