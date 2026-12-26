import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { Select } from "@/client/components/Select";
import type { VaultEntry } from "@/client/lib/vaultCache";

// The readable settings of a credential that obtains its own token (docs/integrations.md,
// "Credentials that obtain their own token"): where to ask, what to ask for and how the token is
// written on the request. The client ID and secret are the credential's value, not part of this.

export type StoredTokenSettings = NonNullable<VaultEntry["oauth"]>;

// The most extra parameters one credential holds (the server's MAX_TOKEN_PARAMS).
const MAX_PARAMS = 20;

interface ParamRow {
  id: string;
  name: string;
  value: string;
}

let rowSeq = 0;
const paramRow = (name = "", value = ""): ParamRow => ({
  id: `tkp-${++rowSeq}`,
  name,
  value,
});

const defaultPrefix = (header: string): string => {
  const name = header.trim().toLowerCase();
  return name === "" || name === "authorization" ? "Bearer" : "";
};

export function useTokenSettings(
  initial: StoredTokenSettings | null | undefined,
  initialHeader: string,
) {
  const [tokenUrl, setTokenUrl] = useState(initial?.tokenUrl ?? "");
  const [scope, setScope] = useState(initial?.scope ?? "");
  const [params, setParams] = useState<ParamRow[]>(() =>
    Object.entries(initial?.params ?? {}).map(([n, v]) => paramRow(n, v)),
  );
  const [clientAuth, setClientAuth] = useState<"body" | "basic">(
    initial?.clientAuth ?? "body",
  );
  // null until the operator types one: the prefix then follows the header.
  const [prefix, setPrefix] = useState<string | null>(
    initial?.tokenPrefix ?? null,
  );
  const [header, setHeader] = useState(initialHeader);

  const filled = params.filter((r) => r.name.trim() !== "" || r.value !== "");
  const names = filled.map((r) => r.name.trim());
  const body = {
    tokenUrl: tokenUrl.trim(),
    scope: scope.trim() || null,
    params: Object.fromEntries(filled.map((r) => [r.name.trim(), r.value])),
    clientAuth,
    tokenPrefix: prefix === null ? null : prefix.trim(),
  };
  const before = {
    tokenUrl: initial?.tokenUrl ?? "",
    scope: initial?.scope ?? null,
    params: initial?.params ?? {},
    clientAuth: initial?.clientAuth ?? "body",
    tokenPrefix: initial?.tokenPrefix ?? null,
  };
  return {
    tokenUrl,
    setTokenUrl,
    scope,
    setScope,
    params,
    setParams,
    clientAuth,
    setClientAuth,
    prefix: prefix ?? defaultPrefix(header),
    setPrefix,
    header,
    setHeader,
    body,
    // The names the server refuses these inputs by.
    snapshot: {
      "oauth.tokenUrl": body.tokenUrl,
      "oauth.scope": body.scope,
      "oauth.params": JSON.stringify(body.params),
      "oauth.clientAuth": body.clientAuth,
      "oauth.tokenPrefix": body.tokenPrefix,
    },
    paramsValid:
      names.every((n) => n !== "") && new Set(names).size === names.length,
    changed: JSON.stringify(body) !== JSON.stringify(before),
    headerChanged: header.trim() !== initialHeader,
    customized:
      header.trim() !== "" ||
      prefix !== null ||
      clientAuth !== "body" ||
      params.length > 0,
  };
}

export type TokenSettingsState = ReturnType<typeof useTokenSettings>;
export const TOKEN_SETTING_FIELDS = [
  "oauth.tokenUrl",
  "oauth.scope",
  "oauth.params",
  "oauth.clientAuth",
  "oauth.tokenPrefix",
  "paramName",
];

export function TokenUrlField({
  settings,
  onEdit,
  error,
}: {
  settings: TokenSettingsState;
  onEdit: () => void;
  error?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <FormField
      label={t("vault.token.url", "Token URL")}
      required
      description={t(
        "vault.token.urlHint",
        "The https address where the client ID and client secret are exchanged for a token.",
      )}
      error={error}
    >
      <Input
        value={settings.tokenUrl}
        onChange={(e) => {
          settings.setTokenUrl(e.target.value);
          onEdit();
        }}
        placeholder="https://auth.example.com/oauth/token"
      />
    </FormField>
  );
}

export function TokenRequestFields({
  settings,
  onEdit,
  refusalAt,
}: {
  settings: TokenSettingsState;
  onEdit: () => void;
  refusalAt: (field: string, value: unknown) => string | null | undefined;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(settings.customized);
  const s = settings.snapshot;
  const at = (field: keyof typeof s) => refusalAt(field, s[field]);
  const headerError = refusalAt(
    "paramName",
    settings.header.trim() || undefined,
  );
  const paramsError = !settings.paramsValid
    ? t(
        "vault.token.paramsInvalid",
        "Every parameter needs a name, and no name can repeat.",
      )
    : at("oauth.params");
  // A refusal has to be seen, whatever the section was left at.
  const shown =
    open ||
    !!headerError ||
    !!paramsError ||
    !!at("oauth.clientAuth") ||
    !!at("oauth.tokenPrefix");
  const setRow = (id: string, patch: Partial<ParamRow>) => {
    settings.setParams((rows) =>
      rows.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    );
    onEdit();
  };
  return (
    <>
      <FormField
        label={t("vault.token.scope", "Scope")}
        description={t(
          "vault.token.scopeHint",
          "Only when the API asks for one. Separate several with a space.",
        )}
        error={at("oauth.scope")}
      >
        <Input
          value={settings.scope}
          onChange={(e) => {
            settings.setScope(e.target.value);
            onEdit();
          }}
        />
      </FormField>

      <button
        type="button"
        aria-expanded={shown}
        className="text-text-secondary hover:text-text-primary flex items-center gap-1 self-start text-sm"
        onClick={() => setOpen(!shown)}
      >
        {shown ? (
          <ChevronDown className="h-4 w-4" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        )}
        {t("vault.token.more", "More options")}
      </button>

      {shown && (
        <div className="border-border flex flex-col gap-4 rounded-lg border p-3">
          <FormField
            label={t("vault.token.clientAuth", "How the client is sent")}
            error={at("oauth.clientAuth")}
          >
            <Select
              value={settings.clientAuth}
              onChange={(e) => {
                settings.setClientAuth(
                  e.target.value === "basic" ? "basic" : "body",
                );
                onEdit();
              }}
            >
              <option value="body">
                {t("vault.token.clientAuthBody", "In the request body")}
              </option>
              <option value="basic">
                {t(
                  "vault.token.clientAuthBasic",
                  "In the Authorization header (HTTP Basic)",
                )}
              </option>
            </Select>
          </FormField>

          <FormField
            label={t("vault.token.params", "Extra parameters")}
            group
            description={t(
              "vault.token.paramsHint",
              "Sent with the token request, such as audience. Anyone who opens the vault can read them, so never put a secret here.",
            )}
            error={paramsError}
          >
            <div className="flex flex-col gap-2">
              {settings.params.map((row) => (
                <div key={row.id} className="flex items-center gap-2">
                  <Input
                    value={row.name}
                    placeholder="audience"
                    aria-label={t("vault.token.paramName", "Parameter")}
                    onChange={(e) => setRow(row.id, { name: e.target.value })}
                  />
                  <Input
                    value={row.value}
                    aria-label={t("vault.token.paramValue", "Parameter value")}
                    onChange={(e) => setRow(row.id, { value: e.target.value })}
                  />
                  <Button
                    variant="ghost"
                    aria-label={t(
                      "vault.token.paramRemove",
                      "Remove parameter",
                    )}
                    onClick={() => {
                      settings.setParams((rows) =>
                        rows.filter((r) => r.id !== row.id),
                      );
                      onEdit();
                    }}
                  >
                    ×
                  </Button>
                </div>
              ))}
              {settings.params.length < MAX_PARAMS && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="self-start"
                  onClick={() =>
                    settings.setParams((rows) => [...rows, paramRow()])
                  }
                >
                  {t("vault.token.paramAdd", "Add parameter")}
                </Button>
              )}
            </div>
          </FormField>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              label={t("vault.token.header", "Token header")}
              description={t(
                "vault.token.headerHint",
                "Header the token goes in when the API is called.",
              )}
              error={headerError}
            >
              <Input
                value={settings.header}
                onChange={(e) => settings.setHeader(e.target.value)}
                placeholder="Authorization"
              />
            </FormField>
            <FormField
              label={t("vault.token.prefix", "Text before the token")}
              description={t(
                "vault.token.prefixHint",
                "Leave blank to send the token alone.",
              )}
              error={at("oauth.tokenPrefix")}
            >
              <Input
                value={settings.prefix}
                onChange={(e) => settings.setPrefix(e.target.value)}
              />
            </FormField>
          </div>
        </div>
      )}
    </>
  );
}
