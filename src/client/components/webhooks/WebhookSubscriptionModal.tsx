import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { CredentialPicker } from "@/client/components/CredentialPicker";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import {
  Modal,
  ModalCancelButton,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Switch } from "@/client/components/Switch";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { isValidHttpUrl } from "@/client/lib/validation";
import type { WebhookEventGroup } from "@/client/lib/webhookEventGroups";
import { WebhookEventPicker } from "./WebhookEventPicker";
import {
  type HeaderRow,
  headersBody,
  rowsFromHeaders,
  WebhookHeadersEditor,
} from "./WebhookHeadersEditor";

// Create/edit modal for an outbound webhook subscription. `events` is chosen per family by
// `WebhookEventPicker`, over the groups the page fetches once from GET /v1/webhooks/events. `secretRef` is the NAME of a
// vault entry (never a raw secret), chosen via the shared CredentialPicker.

type SubscriptionsResponse = Awaited<
  ReturnType<typeof api.api.v1.webhooks.subscriptions.get>
>["data"];
export type WebhookSubscription =
  NonNullable<SubscriptionsResponse>["subscriptions"][number];

const labelCls = "mb-1 block font-medium text-sm text-text-primary";

export interface WebhookModalPayload {
  // Present when editing; absent when creating.
  subscription?: WebhookSubscription;
}

// The keys of the body this modal writes: the route refuses by them (`refused body.url`) and
// `requireVaultRef` names `secretRef`.
const WEBHOOK_FIELDS = ["url", "events", "secretRef", "headers"] as const;

export function WebhookSubscriptionModal({
  modal,
  groups,
  onSaved,
}: {
  modal: ModalController<WebhookModalPayload>;
  groups: readonly WebhookEventGroup[];
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const refusal = useFieldRefusal(modal.isOpen ? WEBHOOK_FIELDS : []);
  const enabledId = useId();
  const editing = modal.payload?.subscription;
  const [url, setUrl] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [secretRef, setSecretRef] = useState("");
  // See the same pair in `AlertChannelsSection`: an untouched picker is OMITTED from the write, so a
  // signing secret survives a save that meant to change the url. It has to be tracked as an
  // INTERACTION and not as a value comparison, because a subscription whose stored ref names no vault
  // entry opens with an empty picker (`readableVaultRef` hides it) and choosing "None" moves nothing.
  const [secretTouched, setSecretTouched] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Remounts the picker on every opening, so its open groups follow the subscription being edited.
  const [openCount, setOpenCount] = useState(0);

  useOnModalOpen(modal, () => {
    // The component outlives the dialog, so a mark from the last session is still held here.
    refusal.clear();
    const sub = modal.payload?.subscription;
    setUrl(sub?.url ?? "");
    setSelected(new Set(sub?.events ?? []));
    setSecretRef(sub?.secretRef ?? "");
    setSecretTouched(false);
    setEnabled(sub?.enabled ?? true);
    setHeaderRows(rowsFromHeaders(sub?.headers));
    setError("");
    setOpenCount((n) => n + 1);
  });

  // What the inputs hold right now, in the server's vocabulary, and what the write sends. One
  // expression, because a refusal is matched against the value that was SENT.
  // Sent only when the operator touched the picker; see `secretTouched`. On a create there is nothing
  // to leave alone, so the key always goes.
  const secretRefChanged = editing ? secretTouched : true;
  const sentSecretRef = secretRef.trim() || null;
  // The whole list replaces the stored one, so an edit sends it only when it moved: a save that meant
  // to change the url leaves the headers as they are.
  const sentHeaders = headersBody(headerRows);
  const headersChanged = editing
    ? JSON.stringify(sentHeaders) !==
      JSON.stringify(headersBody(rowsFromHeaders(editing.headers)))
    : true;
  const current = {
    url,
    events: [...selected],
    enabled,
    ...(secretRefChanged ? { secretRef: sentSecretRef } : {}),
    ...(headersChanged ? { headers: sentHeaders } : {}),
  };
  // Configured, and not showable — the picker would otherwise read as "None" for a subscription that
  // is signing every delivery.
  const secretUnshowable = !!editing?.hasSecret && !secretRef && !secretTouched;
  const currentRef = useRef(current);
  currentRef.current = current;

  const handleSubmit = async () => {
    setError("");
    setLoading(true);
    const body = { ...current };
    const held = (e: unknown) =>
      refusal.capture(
        e,
        t("webhooks.saveFailed", "Could not save the subscription"),
        body,
        currentRef.current,
      ) ?? "";
    try {
      const apiError = editing
        ? (
            await api.api.v1.webhooks
              .subscriptions({ id: editing.id })
              .patch(body)
          ).error
        : (
            await api.api.v1.webhooks.subscriptions.post({
              url,
              events: [...selected],
              secretRef: sentSecretRef,
              headers: sentHeaders,
              enabled,
            })
          ).error;
      if (apiError) {
        setError(held(apiError));
        return;
      }
      refusal.clear();
      onSaved();
      modal.close();
    } catch (e) {
      setError(held(e));
    } finally {
      setLoading(false);
    }
  };

  const urlInvalid = !isValidHttpUrl(url);
  // A secret row with a name and no credential has nothing to send.
  const headerIncomplete = headerRows.some(
    (r) => r.name.trim() !== "" && r.mode === "secret" && !r.secretRef,
  );
  const canSubmit =
    url.trim().length > 0 &&
    !urlInvalid &&
    selected.size > 0 &&
    !headerIncomplete;

  // Dirty = any editable field diverges from its baseline (loaded subscription when editing,
  // empty/defaults when creating). `error`/`loading` are ephemeral and excluded.
  const baseUrl = editing?.url ?? "";
  const baseEvents = new Set<string>(editing?.events ?? []);
  const baseSecretRef = editing?.secretRef ?? "";
  // Touched-but-equal still counts as dirty: on an unshowable secret the operator's "None" is a real
  // change that the values cannot show.
  const baseEnabled = editing?.enabled ?? true;
  const eventsEqual =
    selected.size === baseEvents.size &&
    [...selected].every((ev) => baseEvents.has(ev));
  const isDirty =
    url !== baseUrl ||
    !eventsEqual ||
    (secretTouched && secretRef !== baseSecretRef) ||
    (secretTouched && !!editing?.hasSecret && !secretRef) ||
    enabled !== baseEnabled ||
    (editing ? headersChanged : sentHeaders.length > 0);

  return (
    <Modal
      modal={modal}
      size="md"
      unsavedChanges={isDirty}
      title={
        editing
          ? t("webhooks.editTitle", "Edit subscription")
          : t("webhooks.createTitle", "New subscription")
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!loading && canSubmit) void handleSubmit();
        }}
      >
        {error && (
          <div className="border-error bg-error-soft text-error rounded-lg border px-4 py-2 text-sm">
            {error}
          </div>
        )}

        <div>
          <label htmlFor="wh-url" className={labelCls}>
            {t("webhooks.url", "Endpoint URL")}
          </label>
          <Input
            id="wh-url"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
            disabled={loading}
            placeholder="https://example.com/hooks/agents"
            helperText={t(
              "webhooks.urlHint",
              "Must be a public HTTPS URL. Private and metadata addresses are blocked.",
            )}
          />
          {urlInvalid && url.trim() ? (
            <p className="text-error mt-1 text-xs">
              {t("common.invalidUrl", "Must be a valid http(s) URL.")}
            </p>
          ) : (
            refusal.at("url", current.url) && (
              <p className="text-error mt-1 text-xs">
                {refusal.at("url", current.url)}
              </p>
            )
          )}
        </div>

        <fieldset>
          <legend className={labelCls}>{t("webhooks.events", "Events")}</legend>
          {refusal.at("events", current.events) && (
            <p className="text-error mb-1 text-xs">
              {refusal.at("events", current.events)}
            </p>
          )}
          <WebhookEventPicker
            key={openCount}
            groups={groups}
            selected={selected}
            onChange={setSelected}
            disabled={loading}
          />
        </fieldset>

        <FormField
          label={t("webhooks.secretRef", "Signing secret (optional)")}
          group
          description={
            secretUnshowable
              ? t(
                  "webhooks.secretRefOpaque",
                  "A signing secret is set but does not point at a credential in the vault, so deliveries go unsigned and it cannot be shown. Pick a credential to sign again, or clear it.",
                )
              : t(
                  "webhooks.secretRefHint",
                  "Signs each delivery (HMAC) so your endpoint can verify it. Leave blank for unsigned.",
                )
          }
          error={refusal.at("secretRef", current.secretRef)}
        >
          <CredentialPicker
            value={secretRef}
            onChange={(v) => {
              setSecretTouched(true);
              setSecretRef(v);
            }}
            disabled={loading}
            ariaLabel={t("webhooks.secretRef", "Signing secret (optional)")}
          />
        </FormField>

        <FormField
          label={t("webhooks.headers", "Extra headers (optional)")}
          group
          description={t(
            "webhooks.headersHint",
            "Sent on every delivery, retry and test. Use a vault secret for a token or a password: its value is never shown again. A literal value is visible to the account's admins.",
          )}
          error={refusal.at("headers", current.headers)}
        >
          <WebhookHeadersEditor
            rows={headerRows}
            onChange={setHeaderRows}
            disabled={loading}
          />
        </FormField>

        <div className="border-border flex items-center justify-between rounded-lg border px-3 py-2">
          <label
            htmlFor={enabledId}
            data-clickable={loading ? undefined : "true"}
            className="text-text-primary text-sm font-medium"
          >
            {t("webhooks.enabled", "Enabled")}
          </label>
          <Switch
            id={enabledId}
            checked={enabled}
            onCheckedChange={setEnabled}
            disabled={loading}
          />
        </div>

        <div className="flex justify-end gap-2">
          <ModalCancelButton disabled={loading} />
          <Button
            type="submit"
            loading={loading}
            disabled={loading || !canSubmit}
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
