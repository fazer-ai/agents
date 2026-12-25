import { useTranslation } from "react-i18next";
import type { TableColumn } from "./types";

// A cell as its reader's language writes it.
export function CellText({
  column,
  value,
}: {
  column: TableColumn;
  value: string | number | boolean | null | undefined;
}) {
  const { t, i18n } = useTranslation();
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") {
    return value ? t("common.yes", "Yes") : t("common.no", "No");
  }
  if (typeof value === "number") {
    return new Intl.NumberFormat(i18n.language, {
      maximumFractionDigits: 20,
    }).format(value);
  }
  if (column.type === "date") {
    return new Intl.DateTimeFormat(i18n.language, {
      dateStyle: "short",
      timeZone: "UTC",
    }).format(new Date(`${value}T00:00:00Z`));
  }
  return value;
}
