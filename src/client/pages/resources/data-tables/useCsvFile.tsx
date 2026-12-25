import { type ChangeEvent, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components";
import { DATA_TABLE_LIMITS } from "@/modules/data-tables/limits";

// Reading a CSV off the operator's disk. The server takes text, so the encoding is settled here:
// Excel saves "CSV" in Windows-1252, "CSV UTF-8" with a BOM and "Unicode text" in UTF-16.

export interface CsvFile {
  name: string;
  text: string;
}

export function decodeCsv(bytes: Uint8Array): string {
  const [a, b] = bytes;
  if (a === 0xff && b === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes);
  if (a === 0xfe && b === 0xff)
    return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function useCsvFile(onFile: (file: CsvFile) => void) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const ref = useRef<HTMLInputElement>(null);
  // The last file picked wins, and none does once the operator moved on to something else.
  const turn = useRef(0);

  async function read(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    const mine = ++turn.current;
    try {
      if (file.size > DATA_TABLE_LIMITS.csvBytes) {
        showToast(
          t(
            "dataTables.csvTooBig",
            "The file is too big. The limit is {{mb}} MB.",
            {
              mb: new Intl.NumberFormat(i18n.language).format(
                DATA_TABLE_LIMITS.csvBytes / 1024 / 1024,
              ),
            },
          ),
          "error",
        );
        return;
      }
      const bytes = await file.arrayBuffer();
      if (mine !== turn.current) return;
      const text = decodeCsv(new Uint8Array(bytes));
      if (text.trim() === "") {
        showToast(t("dataTables.csvEmpty", "The file is empty."), "error");
        return;
      }
      onFile({ name: file.name, text });
    } catch {
      if (mine !== turn.current) return;
      showToast(
        t("dataTables.csvUnreadable", "Could not open the file."),
        "error",
      );
    } finally {
      // The same file picked again, after a correction, has to count as a change.
      if (mine === turn.current) input.value = "";
    }
  }

  return {
    pick: () => ref.current?.click(),
    forget: () => {
      turn.current++;
    },
    input: (
      <input
        ref={ref}
        type="file"
        accept=".csv,.tsv,.txt,text/csv"
        className="hidden"
        onChange={(e) => void read(e)}
        aria-label={t("dataTables.csvFile", "CSV file")}
      />
    ),
  };
}
