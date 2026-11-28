import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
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
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [releasedOne, setReleasedOne] = useState(0);
  const confirm = useModalController<ConfirmPayload>();

  const load = useCallback(async () => {
    setFailed(false);
    // A request that throws (a body cut while it is read) shows the retry, like an HTTP error.
    try {
      const { data, error } = await api.api.v1["media-quarantines"].get({
        query: {},
      });
      if (error || !data) {
        setFailed(true);
        return;
      }
      setRows(data.quarantines);
      setNextBefore(data.nextBefore);
    } catch {
      setFailed(true);
    }
  }, []);

  // Older episodes, a page at a time: none is out of reach however many are in force.
  async function loadMore() {
    if (!nextBefore) return;
    setLoadingMore(true);
    try {
      const { data, error } = await api.api.v1["media-quarantines"].get({
        query: { before: nextBefore },
      });
      if (error || !data) throw error ?? new Error("no data");
      setRows((prev) => {
        const seen = new Set((prev ?? []).map((r) => r.id));
        return [
          ...(prev ?? []),
          ...data.quarantines.filter((r) => !seen.has(r.id)),
        ];
      });
      setNextBefore(data.nextBefore);
    } catch (e) {
      showToast(
        apiErrorMessage(e) ||
          t(
            "mediaQuarantine.loadError",
            "Could not read the media quarantine.",
          ),
        "error",
      );
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    void load();
  }, [load]);

  // The last loaded row released while older ones exist: bring them in, from the state as it is
  // now (a page that arrived during the release is kept).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per release, on purpose.
  useEffect(() => {
    if (releasedOne > 0 && rows !== null && rows.length === 0 && nextBefore)
      void loadMore();
  }, [releasedOne]);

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
      setReleasedOne((n) => n + 1);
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
            "Contacts whose files are no longer sent to image reading or transcription, after a read raised a child-safety suspicion. Each one triggers a handoff to the team with a private note and a critical alert, and a step Chatwoot refuses is retried. A suspicion is not a confirmed detection: release a contact only after the team has checked, without opening the file.",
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
      ) : rows.length === 0 && nextBefore === null ? (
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
                  {t("mediaQuarantine.reference", "Quarantine #{{id}}", {
                    id: r.id,
                  })}
                  {" · "}
                  {when(r.createdAt)} · {signalLabel(r.signal)}
                  {" · "}
                  {/* Text, not a link: the conversation page shows the file, and nobody should
                      be one click from seeing it (docs/media-quarantine.md). */}
                  {t("mediaQuarantine.conversation", "Conversation #{{id}}", {
                    id: r.chatwootConversationId,
                  })}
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
                      "Quarantine #{{id}}: their next files go to image reading again. Release only when the team concluded the suspicion does not hold.",
                      { id: r.id },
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
      {rows !== null && nextBefore !== null && (
        <div>
          <Button
            size="sm"
            variant="secondary"
            loading={loadingMore}
            onClick={() => void loadMore()}
          >
            {t("mediaQuarantine.loadMore", "Show older")}
          </Button>
        </div>
      )}
      <ConfirmDialog modal={confirm} />
    </Card>
  );
}
