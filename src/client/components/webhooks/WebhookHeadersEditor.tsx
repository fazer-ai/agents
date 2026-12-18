import { Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { CredentialPicker } from "@/client/components/CredentialPicker";
import { Input } from "@/client/components/Input";
import { SegmentedControl } from "@/client/components/SegmentedControl";

// The extra request headers of an outbound subscription, one row per header. A row is either a
// literal value, shown back to the account's admins, or a credential picked from the vault, whose
// value the server reads at send time and never returns.

export type HeaderMode = "value" | "secret";

export interface HeaderRow {
  name: string;
  mode: HeaderMode;
  value: string;
  secretRef: string;
}

export interface WebhookHeaderRead {
  name: string;
  value: string | null;
  secretRef: string | null;
}

export function rowsFromHeaders(
  headers: readonly WebhookHeaderRead[] | undefined,
): HeaderRow[] {
  return (headers ?? []).map((h) =>
    h.value === null
      ? {
          name: h.name,
          mode: "secret",
          value: "",
          secretRef: h.secretRef ?? "",
        }
      : { name: h.name, mode: "value", value: h.value, secretRef: "" },
  );
}

// The rows in the API's vocabulary. A row with no name is an unfinished line and is not sent.
export function headersBody(
  rows: readonly HeaderRow[],
): { name: string; value?: string; secretRef?: string }[] {
  return rows
    .filter((r) => r.name.trim() !== "")
    .map((r) =>
      r.mode === "secret"
        ? { name: r.name.trim(), secretRef: r.secretRef }
        : { name: r.name.trim(), value: r.value },
    );
}

export function WebhookHeadersEditor({
  rows,
  onChange,
  disabled,
}: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const setRow = (i: number, patch: Partial<HeaderRow>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while typed.
          key={i}
          className="border-border flex flex-col gap-2 rounded-lg border p-2"
          data-testid="webhook-header-row"
        >
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                aria-label={t("webhooks.headerName", "Header name")}
                value={r.name}
                onChange={(e) => setRow(i, { name: e.target.value })}
                disabled={disabled}
                placeholder="CF-Access-Client-Id"
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={t("webhooks.removeHeader", "Remove header")}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
          <div className="whitespace-nowrap">
            <SegmentedControl<HeaderMode>
              aria-label={t("webhooks.headerKind", "Header value kind")}
              value={r.mode}
              onChange={(mode) => setRow(i, { mode })}
              disabled={disabled}
              options={[
                {
                  value: "value",
                  label: t("webhooks.headerModeValue", "Value"),
                },
                {
                  value: "secret",
                  label: t("webhooks.headerModeSecret", "Vault secret"),
                },
              ]}
            />
          </div>
          {r.mode === "value" ? (
            <Input
              aria-label={t("webhooks.headerValue", "Header value")}
              value={r.value}
              onChange={(e) => setRow(i, { value: e.target.value })}
              disabled={disabled}
            />
          ) : (
            <CredentialPicker
              value={r.secretRef}
              onChange={(v) => setRow(i, { secretRef: v })}
              allowNone={false}
              disabled={disabled}
              ariaLabel={t(
                "webhooks.headerSecret",
                "Credential for this header",
              )}
            />
          )}
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || rows.length >= 20}
          onClick={() =>
            onChange([
              ...rows,
              { name: "", mode: "value", value: "", secretRef: "" },
            ])
          }
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t("webhooks.addHeader", "Add header")}
        </Button>
      </div>
    </div>
  );
}
