import { Pencil, Play, Plus, Send, Trash2, Webhook } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  PageContainer,
  Switch,
  Tooltip,
  useModalController,
  useToast,
} from "@/client/components";
import { AlertChannelsSection } from "@/client/components/alerts/AlertChannelsSection";
import {
  type WebhookModalPayload,
  type WebhookSubscription,
  WebhookSubscriptionModal,
} from "@/client/components/webhooks/WebhookSubscriptionModal";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { formatDate, formatDateTime } from "@/client/lib/utils";
import {
  summarizeSubscription,
  type WebhookEventGroup,
} from "@/client/lib/webhookEventGroups";
import {
  webhookEventLabel,
  webhookFamilyLabel,
} from "@/client/lib/webhookEvents";

// Outbound webhook subscriptions console (TENANT_ADMIN). Lists targets, creates/edits via a modal,
// toggles enabled inline, and deletes with a confirm. The secret value never appears here — only
// the vault reference name. The event catalog is fetched once for the modal.

// WHAT THIS SUBSCRIPTION DOES, never what its column holds: a ref whose vault entry is gone must not
// read "Signed with" like a live credential. Three of the four states need the vault, so the server
// answers in `signingState` and this reads it. The ref is named only when it resolves, the one case
// with a credential to go look at.
function signingLabel(
  sub: { signingState: string; secretRef: string | null },
  t: {
    (k: string, d: string): string;
    (k: string, d: string, o: Record<string, unknown>): string;
  },
): string {
  switch (sub.signingState) {
    case "signed":
      return t("webhooks.signedWith", "Signed with: {{ref}}", {
        ref: sub.secretRef,
      });
    case "unreadable":
      return t(
        "webhooks.signedUnavailable",
        "Signing secret set, but its credential is not in the vault: deliveries go unsigned",
      );
    case "missing":
      return t(
        "webhooks.signedDeleted",
        "Signing credential was deleted: deliveries go unsigned",
      );
    case "pending":
      return t(
        "webhooks.signedPending",
        "Signing credential has no value yet: deliveries go unsigned",
      );
    default:
      return t("webhooks.unsigned", "Unsigned");
  }
}

// What a subscription receives, one badge per family it touches ("Documents 2 of 3", "Conversations,
// all"), with the event names in the badge's tooltip. A stored name the catalog no longer lists keeps
// its own badge, so nothing the subscription holds goes unseen.
function SubscriptionEvents({
  events,
  groups,
}: {
  events: readonly string[];
  groups: readonly WebhookEventGroup[];
}) {
  const { t } = useTranslation();
  const summary = summarizeSubscription(events, groups);
  return (
    <div className="flex flex-wrap gap-1">
      {summary.groups.map(({ group, selection }) => {
        const family = webhookFamilyLabel(group.family, t);
        const names = selection.wildcard
          ? (group.wildcard ?? "")
          : group.events.filter((e) => events.includes(e)).join(", ");
        return (
          <Badge key={group.family ?? "system"} variant="secondary">
            <Tooltip content={names}>
              <span>
                {selection.wildcard
                  ? t("webhooks.summaryAll", "{{family}} (all)", { family })
                  : selection.covered === selection.total &&
                      group.wildcard === null
                    ? family
                    : t(
                        "webhooks.summaryCount",
                        "{{family}} {{covered}} of {{total}}",
                        {
                          family,
                          covered: selection.covered,
                          total: selection.total,
                        },
                      )}
              </span>
            </Tooltip>
          </Badge>
        );
      })}
      {summary.unknown.map((ev) => (
        <Badge key={ev} variant="secondary">
          <Tooltip content={ev}>
            <span>{webhookEventLabel(ev, t)}</span>
          </Tooltip>
        </Badge>
      ))}
    </div>
  );
}

export function WebhooksPage() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [subscriptions, setSubscriptions] = useState<WebhookSubscription[]>([]);
  const [groups, setGroups] = useState<readonly WebhookEventGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const modal = useModalController<WebhookModalPayload>();
  const confirm = useModalController<ConfirmPayload>();

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const [subs, evs] = await Promise.all([
        api.api.v1.webhooks.subscriptions.get(),
        api.api.v1.webhooks.events.get(),
      ]);
      if (subs.error || evs.error) {
        setError(true);
        return;
      }
      setSubscriptions(subs.data?.subscriptions ?? []);
      setGroups(evs.data?.families ?? []);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const toggleEnabled = async (sub: WebhookSubscription) => {
    const next = !sub.enabled;
    // Optimistic flip; revert + toast on failure.
    setSubscriptions((prev) =>
      prev.map((s) => (s.id === sub.id ? { ...s, enabled: next } : s)),
    );
    const { error: err } = await api.api.v1.webhooks
      .subscriptions({ id: sub.id })
      .patch({ enabled: next });
    if (err) {
      setSubscriptions((prev) =>
        prev.map((s) => (s.id === sub.id ? { ...s, enabled: sub.enabled } : s)),
      );
      showToast(
        apiErrorMessage(err) ||
          t("webhooks.saveFailed", "Could not save the subscription"),
        "error",
      );
    }
  };

  const runTest = async (sub: WebhookSubscription) => {
    setTestingId(sub.id);
    try {
      const { data, error: err } = await api.api.v1.webhooks
        .subscriptions({ id: sub.id })
        .test.post();
      const result = data?.result;
      if (err || !result) {
        showToast(
          apiErrorMessage(err) ||
            t("webhooks.testFailed", "Test delivery failed"),
          "error",
        );
        return;
      }
      if (result.ok) {
        // NOTE: Delivered, but possibly unsigned: the probe delivers without a signature, as the worker
        // does, so the warning is the only thing telling the operator a green result was not signed.
        if (result.warning) {
          showToast(
            t(
              "webhooks.testDeliveredUnsigned",
              "Delivered ({{status}}), but UNSIGNED: the configured signing secret did not resolve",
              { status: result.status ?? 200 },
            ),
            "warning",
          );
          return;
        }
        showToast(
          t("webhooks.testDelivered", "Test delivered ({{status}})", {
            status: result.status ?? 200,
          }),
          "success",
        );
      } else {
        // A 200 carrying the TARGET's rejection, not a refusal of ours: `err` is null by the guard
        // above, and `result.error` is the reason the endpoint gave. Reading `err` here would be the
        // sweep's own idiom applied where it can only ever answer null.
        showToast(
          t("webhooks.testFailedReason", "Test failed: {{reason}}", {
            reason: result.error ?? String(result.status ?? "unknown"),
          }),
          "error",
        );
      }
    } catch {
      showToast(t("webhooks.testFailed", "Test delivery failed"), "error");
    } finally {
      setTestingId(null);
    }
  };

  const resume = async (sub: WebhookSubscription) => {
    setResumingId(sub.id);
    try {
      const { error: err } = await api.api.v1.webhooks
        .subscriptions({ id: sub.id })
        .resume.post();
      if (err) {
        showToast(
          apiErrorMessage(err) ||
            t("webhooks.resumeFailed", "Could not resume the deliveries"),
          "error",
        );
        return;
      }
      setSubscriptions((prev) =>
        prev.map((s) => (s.id === sub.id ? { ...s, pausedUntil: null } : s)),
      );
      showToast(t("webhooks.resumed", "Deliveries resumed"), "success");
    } catch {
      showToast(
        t("webhooks.resumeFailed", "Could not resume the deliveries"),
        "error",
      );
    } finally {
      setResumingId(null);
    }
  };

  const requestDelete = (sub: WebhookSubscription) => {
    confirm.open({
      title: t("webhooks.deleteTitle", "Delete subscription"),
      message: t(
        "webhooks.deleteMessage",
        "This endpoint will stop receiving events. This cannot be undone.",
      ),
      confirmLabel: t("common.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const { error: err } = await api.api.v1.webhooks
          .subscriptions({ id: sub.id })
          .delete();
        if (err) {
          showToast(
            apiErrorMessage(err) ||
              t("webhooks.deleteFailed", "Could not delete the subscription"),
            "error",
          );
          // A deletion that stopped partway left it disabled.
          void fetchAll();
          throw new Error("delete failed");
        }
        showToast(t("webhooks.deleted", "Subscription deleted"), "success");
        void fetchAll();
      },
    });
  };

  return (
    <PageContainer className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-text-primary text-2xl font-bold">
            {t("webhooks.title", "Webhooks")}
          </h1>
          <p className="text-text-secondary mt-1 text-sm">
            {t(
              "webhooks.subtitle",
              "Send signed events to your own endpoints when things happen in this workspace.",
            )}
          </p>
        </div>
        <Button onClick={() => modal.open({})}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t("webhooks.create", "New subscription")}
        </Button>
      </header>

      <WebhookSubscriptionModal
        modal={modal}
        groups={groups}
        onSaved={() => {
          showToast(t("webhooks.saved", "Subscription saved"), "success");
          void fetchAll();
        }}
      />
      <ConfirmDialog modal={confirm} />

      <DataBoundary
        loading={loading}
        error={error}
        isEmpty={subscriptions.length === 0}
        onRetry={() => void fetchAll()}
        empty={
          <EmptyState
            icon={Webhook}
            title={t("webhooks.emptyTitle", "No webhooks yet")}
            description={t(
              "webhooks.emptyDescription",
              "Create a subscription to forward events to an external endpoint.",
            )}
          />
        }
      >
        <div className="flex flex-col gap-3">
          {subscriptions.map((sub) => (
            <Card
              key={sub.id}
              className="flex flex-col justify-between gap-4 md:flex-row md:items-center"
            >
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-text-primary truncate text-sm font-medium">
                    {sub.url}
                  </span>
                  {!sub.enabled && (
                    <Badge variant="secondary">
                      {t("webhooks.disabled", "Disabled")}
                    </Badge>
                  )}
                  {sub.pausedUntil && (
                    <Badge variant="warning">
                      {t("webhooks.paused", "Paused")}
                    </Badge>
                  )}
                </div>
                {sub.pausedUntil && (
                  <p className="text-text-secondary text-xs">
                    {t(
                      "webhooks.pausedHint",
                      "The endpoint keeps refusing the credential (401 or 403). Events wait in the queue until {{time}}, or until you fix it or resume.",
                      { time: formatDateTime(sub.pausedUntil, i18n.language) },
                    )}
                  </p>
                )}
                <SubscriptionEvents events={sub.events} groups={groups} />
                <span className="text-text-muted text-xs">
                  {signingLabel(sub, t)}
                  {" · "}
                  {t("webhooks.createdAt", "Created {{date}}", {
                    date: formatDate(sub.createdAt, i18n.language),
                  })}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Switch
                  checked={sub.enabled}
                  onCheckedChange={() => void toggleEnabled(sub)}
                  aria-label={t("webhooks.enabled", "Enabled")}
                />
                {sub.pausedUntil && (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={resumingId === sub.id}
                    disabled={resumingId === sub.id}
                    onClick={() => void resume(sub)}
                  >
                    <Play className="h-4 w-4" aria-hidden="true" />
                    {t("webhooks.resume", "Resume")}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  loading={testingId === sub.id}
                  disabled={testingId === sub.id}
                  onClick={() => void runTest(sub)}
                >
                  <Send className="h-4 w-4" aria-hidden="true" />
                  {t("webhooks.test", "Test")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => modal.open({ subscription: sub })}
                >
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                  {t("common.edit", "Edit")}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => requestDelete(sub)}
                  aria-label={t("webhooks.deleteAria", "Delete subscription")}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </Card>
          ))}
        </div>
      </DataBoundary>

      <AlertChannelsSection />
    </PageContainer>
  );
}
