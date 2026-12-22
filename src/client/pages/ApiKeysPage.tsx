import { KeyRound, Plus, Trash2 } from "lucide-react";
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
  Tooltip,
  useModalController,
  useToast,
} from "@/client/components";
import {
  type ApiKeyScope,
  CreateApiKeyModal,
} from "@/client/components/api-keys/CreateApiKeyModal";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { formatDate } from "@/client/lib/utils";

// Derived from the treaty response; never hand-mirrored (see docs/eden-treaty.md).
type ApiKeysData = Awaited<
  ReturnType<(typeof api.api.v1)["api-keys"]["get"]>
>["data"];
type ApiKey = NonNullable<ApiKeysData>["apiKeys"][number];

// API keys console. The per-tenant list (TENANT_ADMIN): keys fenced to the selected tenant. Below
// it, for a SUPER_ADMIN only, the FLEET list: keys with no home tenant and SUPER_ADMIN authority, the
// principal the operator's own session is. Each list creates via a modal (the plaintext token is
// revealed once) and revokes with a confirm. The same key authenticates the REST v1 API and the MCP
// transport. The hash/plaintext never appear here, only the display prefix. A key with `stepUpAt`
// null (minted without a password confirmation) still answers the destructive routes with its
// creator's password; the list marks it, since rotating it is the only way to a key that answers by
// itself, and nothing else on the page would say which one that is.
export function ApiKeysPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "SUPER_ADMIN";

  return (
    <PageContainer className="space-y-10">
      <ApiKeySection
        scope="tenant"
        title={t("apiKeys.title", "API keys")}
        subtitle={t(
          "apiKeys.subtitle",
          "Bearer keys for external clients of the REST API and the MCP server. Send as Authorization: Bearer <key>.",
        )}
        emptyTitle={t("apiKeys.emptyTitle", "No API keys yet")}
        emptyDescription={t(
          "apiKeys.emptyDescription",
          "Create a key to let an external client call the REST API or the MCP server.",
        )}
      />
      {isSuperAdmin && (
        <ApiKeySection
          scope="fleet"
          title={t("apiKeys.fleetTitle", "Fleet keys")}
          subtitle={t(
            "apiKeys.fleetSubtitle",
            "Super admin authority with no home tenant, for automation that operates the whole fleet: the key selects a tenant per request with X-Tenant-Id (REST) or the tenant argument (MCP), like your own session. Only a SUPER_ADMIN sees this list.",
          )}
          emptyTitle={t("apiKeys.fleetEmptyTitle", "No fleet keys")}
          emptyDescription={t(
            "apiKeys.fleetEmptyDescription",
            "Create one to let server-side automation create tenants and operate across them without a browser session.",
          )}
        />
      )}
    </PageContainer>
  );
}

// One scope: its list, its create modal and its revoke. The two scopes read and write different
// routes (`/api-keys` under the selected tenant, `/api-keys/fleet` with none), and nothing else
// differs, so the routes are the only thing the scope decides here.
function ApiKeySection({
  scope,
  title,
  subtitle,
  emptyTitle,
  emptyDescription,
}: {
  scope: ApiKeyScope;
  title: string;
  subtitle: string;
  emptyTitle: string;
  emptyDescription: string;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const fleet = scope === "fleet";
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const createModal = useModalController();
  const confirm = useModalController<ConfirmPayload>();

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const { data, error: err } = fleet
        ? await api.api.v1["api-keys"].fleet.get()
        : await api.api.v1["api-keys"].get();
      if (err || !data) {
        setError(true);
        return;
      }
      setKeys(data.apiKeys);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [fleet]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const requestRevoke = (key: ApiKey) => {
    confirm.open({
      title: t("apiKeys.revokeTitle", "Revoke API key"),
      message: t(
        "apiKeys.revokeMessage",
        "Any client using this key will stop working immediately. This cannot be undone.",
      ),
      confirmLabel: t("apiKeys.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        const { error: err } = fleet
          ? await api.api.v1["api-keys"].fleet({ id: key.id }).delete()
          : await api.api.v1["api-keys"]({ id: key.id }).delete();
        if (err) {
          showToast(
            apiErrorMessage(err) ||
              t("apiKeys.revokeFailed", "Could not revoke the key"),
            "error",
          );
          throw new Error("revoke failed");
        }
        showToast(t("apiKeys.revoked", "API key revoked"), "success");
        void fetchAll();
      },
    });
  };

  const heading = fleet ? "h2" : "h1";
  const Heading = heading;

  return (
    <section
      className="space-y-6"
      aria-labelledby={`api-keys-${scope}-title`}
      data-testid={`api-keys-${scope}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Heading
            id={`api-keys-${scope}-title`}
            className="text-text-primary text-2xl font-bold"
          >
            {title}
          </Heading>
          <p className="text-text-secondary mt-1 text-sm">{subtitle}</p>
        </div>
        <Button onClick={() => createModal.open()}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {fleet
            ? t("apiKeys.createFleet", "Create fleet key")
            : t("apiKeys.create", "Create key")}
        </Button>
      </header>

      <CreateApiKeyModal
        modal={createModal}
        scope={scope}
        onCreated={() => void fetchAll()}
      />
      <ConfirmDialog modal={confirm} />

      <DataBoundary
        loading={loading}
        error={error}
        isEmpty={keys.length === 0}
        onRetry={() => void fetchAll()}
        empty={
          <EmptyState
            icon={KeyRound}
            title={emptyTitle}
            description={emptyDescription}
          />
        }
      >
        <div className="flex flex-col gap-3">
          {keys.map((key) => (
            <Card
              key={key.id}
              className="flex flex-wrap items-center justify-between gap-4"
            >
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-text-primary truncate text-sm font-medium">
                    {key.displayName}
                  </span>
                  {key.revokedAt && (
                    <Badge variant="secondary">
                      {t("apiKeys.revokedBadge", "Revoked")}
                    </Badge>
                  )}
                  {!key.stepUpAt && !key.revokedAt && (
                    <Tooltip
                      content={t(
                        "apiKeys.legacyStepUpTitle",
                        "Minted before keys were confirmed with a password, so the destructive routes still ask for this key's creator's password. Create a new key and revoke this one to get a key that answers by itself.",
                      )}
                    >
                      {/* A button, so the keyboard reaches the guidance too; it does nothing else. */}
                      <button type="button" className="inline-flex rounded">
                        <Badge variant="warning">
                          {t(
                            "apiKeys.legacyStepUpBadge",
                            "Asks the creator's password",
                          )}
                        </Badge>
                      </button>
                    </Tooltip>
                  )}
                </div>
                <code className="bg-bg-tertiary text-text-secondary w-fit rounded px-1.5 py-0.5 font-mono text-xs">
                  {`${key.keyPrefix}…`}
                </code>
                <span className="text-text-muted text-xs">
                  {key.lastUsedAt
                    ? t("apiKeys.lastUsed", "Last used {{date}}", {
                        date: formatDate(key.lastUsedAt, i18n.language),
                      })
                    : t("apiKeys.neverUsed", "Never used")}
                  {" · "}
                  {t("apiKeys.createdAt", "Created {{date}}", {
                    date: formatDate(key.createdAt, i18n.language),
                  })}
                </span>
              </div>
              {!key.revokedAt && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => requestRevoke(key)}
                  aria-label={t("apiKeys.revokeAria", "Revoke API key")}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  {t("apiKeys.revoke", "Revoke")}
                </Button>
              )}
            </Card>
          ))}
        </div>
      </DataBoundary>
    </section>
  );
}
