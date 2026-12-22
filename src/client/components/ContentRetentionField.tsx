import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FormField } from "@/client/components/FormField";
import { NumberInput } from "@/client/components/NumberInput";
import { SwitchField } from "@/client/components/SwitchField";
import {
  CONTENT_RETENTION_DAYS_RANGE,
  CONTENT_RETENTION_DAYS_SUGGESTED,
} from "@/lib/content-retention";

// The field's text: null is off, and a string is what is typed, so an emptied box is not off.
export type ContentRetentionValue = string | null;

export const contentRetentionField = (
  days: number | null | undefined,
): ContentRetentionValue => (days == null ? null : String(days));

export const contentRetentionDays = (
  value: ContentRetentionValue,
): number | null => (value === null ? null : Number(value));

// For how many days the content of events is kept, off by default. `hint` and `help` say what it
// clears and what it does not, which differs between what is received and what is sent.
export function ContentRetentionField({
  value,
  onChange,
  hint,
  help,
  error,
  disabled,
}: {
  value: ContentRetentionValue;
  onChange: (value: ContentRetentionValue) => void;
  hint: ReactNode;
  help: string;
  error?: string | null;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="border-border flex flex-col gap-3 rounded-lg border p-3">
      <SwitchField
        checked={value !== null}
        onCheckedChange={(on) =>
          onChange(on ? String(CONTENT_RETENTION_DAYS_SUGGESTED) : null)
        }
        disabled={disabled}
        label={t("contentRetention.label", "Clear the content of old events")}
        help={help}
      />
      {value !== null && (
        <FormField
          label={t("contentRetention.days", "Keep for (days)")}
          error={error ?? undefined}
        >
          <NumberInput
            range={CONTENT_RETENTION_DAYS_RANGE}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            disabled={disabled}
          />
        </FormField>
      )}
      <p className="text-text-muted text-xs">{hint}</p>
    </div>
  );
}
