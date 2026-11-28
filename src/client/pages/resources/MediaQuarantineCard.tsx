import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  Skeleton,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";

type Quarantine = NonNullable<
  Awaited<ReturnType<(typeof api.api.v1)["media-quarantines"]["get"]>>["data"]
>["quarantines"][number];

// The contacts whose media no longer goes to vision after a child-safety signal
// (docs/media-quarantine.md). There is no switch to turn the guard off: the only action is releasing
// a contact the team judged a false suspicion, which goes on the audit trail.
export function MediaQuarantineCard() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [rows, setRows] = useState<Quarantine[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [releasing, setReleasing] = useState<string | null>(null);
  const confirm = useModalController<ConfirmPayload>();

  const load = useCallback(async () => {
    setFailed(false);
    const { data, error } = await api.api.v1["media-quarantines"].get({
      query: {},
    });
    if (error || !data) {
      setFailed(true);
      return;
    }
    setRows(data.quarantines);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const when = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, {
      dateStyle: "short",
      timeStyle: "short",
    });

  const signalLabel = (signal: string) =>
    signal === "provider_refusal"
      ? t("mediaQuarantine.signal.providerRefusal", "Provider refused the file")
      : signal === "provider_safety_block"
        ? t(
            "mediaQuarantine.signal.providerSafetyBlock",
            "Provider's safety filter blocked the file",
          )
        : t("mediaQuarantine.signal.modelSentinel", "Model flagged the file");

  async function release(id: string) {
    setReleasing(id);
    try {
      const { data, error } = await api.api.v1["media-quarantines"]({
        id,
      }).release.post();
      if (error || !data) throw error ?? new Error("no data");
      setRows((prev) => (prev ?? []).filter((r) => r.id !== id));
      showToast(t("mediaQuarantine.released", "Contact released."), "success");
    } catch (e) {
      showToast(
        apiErrorMessage(e) ||
          t("mediaQuarantine.releaseError", "Could not release the contact."),
        "error",
      );
    } finally {
      setReleasing(null);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div>
        <h2 className="text-text-primary font-medium">
          {t("mediaQuarantine.title", "Media quarantine")}
        </h2>
        <p className="text-text-muted mt-0.5 text-sm">
          {t(
            "mediaQuarantine.desc",
            "Contacts whose files are no longer sent to image reading, after a read raised a child-safety suspicion. Their conversation went to the team with a private note. A suspicion is not a confirmed detection: release a contact only after the team has checked, without opening the file.",
          )}
        </p>
      </div>
      {rows === null ? (
        failed ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-text-muted text-sm">
              {t(
                "mediaQuarantine.loadError",
                "Could not read the media quarantine.",
              )}
            </span>
            <Button size="sm" variant="secondary" onClick={load}>
              {t("common.retry", "Retry")}
            </Button>
          </div>
        ) : (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            <Skeleton className="h-5 w-full" />
          </div>
        )
      ) : rows.length === 0 ? (
        <p className="text-text-muted text-sm">
          {t("mediaQuarantine.empty", "No contact is in quarantine.")}
        </p>
      ) : (
        <ul className="divide-border flex flex-col divide-y">
          {rows.map((r) => (
            <li
              key={r.id}
              data-testid="media-quarantine-row"
              className="flex flex-wrap items-center justify-between gap-3 py-2"
            >
              <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                <span className="text-text-primary font-medium">
                  {r.contactName ??
                    (r.chatwootContactId !== null
                      ? t("mediaQuarantine.contactId", "Contact #{{id}}", {
                          id: r.chatwootContactId,
                        })
                      : t(
                          "mediaQuarantine.noContact",
                          "Conversation without a contact",
                        ))}
                </span>
                <span className="text-text-muted">
                  {when(r.createdAt)} · {signalLabel(r.signal)}
                  {" · "}
                  {r.conversationId !== null ? (
                    <Link
                      className="text-accent hover:underline"
                      to={`/conversations/${r.conversationId}`}
                    >
                      {t(
                        "mediaQuarantine.conversation",
                        "Conversation #{{id}}",
                        {
                          id: r.chatwootConversationId,
                        },
                      )}
                    </Link>
                  ) : (
                    t("mediaQuarantine.conversation", "Conversation #{{id}}", {
                      id: r.chatwootConversationId,
                    })
                  )}
                </span>
              </div>
              <Button
                size="sm"
                variant="secondary"
                loading={releasing === r.id}
                disabled={releasing !== null}
                onClick={() =>
                  confirm.open({
                    title: t(
                      "mediaQuarantine.confirmTitle",
                      "Release this contact?",
                    ),
                    message: t(
                      "mediaQuarantine.confirmMessage",
                      "Their next files go to image reading again. Release only when the team concluded the suspicion does not hold.",
                    ),
                    confirmLabel: t("mediaQuarantine.release", "Release"),
                    danger: true,
                    onConfirm: () => release(r.id),
                  })
                }
              >
                {t("mediaQuarantine.release", "Release")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog modal={confirm} />
    </Card>
  );
}
