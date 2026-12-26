import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn, formatDateTime } from "@/client/lib/utils";
import type { VaultEntry } from "@/client/lib/vaultCache";

// Why the token endpoint gave no token, by the codes of `TokenFailCode`. Null for any other code.
export function tokenFailureMessage(
  t: TFunction,
  code: string,
  status?: number | null,
  oauthError?: string | null,
): string | null {
  switch (code) {
    case "token_rejected":
      return oauthError
        ? t(
            "vault.token.failRejectedCode",
            "The token endpoint refused the request: {{error}} (HTTP {{status}}).",
            { error: oauthError, status: status ?? 0 },
          )
        : t(
            "vault.token.failRejected",
            "The token endpoint refused the request (HTTP {{status}}).",
            { status: status ?? 0 },
          );
    case "token_invalid_response":
      return t(
        "vault.token.failInvalidResponse",
        "The token endpoint answered without a usable token. Check the token URL.",
      );
    case "token_unreachable":
      return t(
        "vault.token.failUnreachable",
        "Could not reach the token endpoint. Check the token URL.",
      );
    case "token_timeout":
      return t(
        "vault.token.failTimeout",
        "The token endpoint did not answer in time.",
      );
    case "token_blocked_url":
      return t(
        "vault.token.failBlockedUrl",
        "The token URL is not allowed (internal addresses are blocked).",
      );
    default:
      return null;
  }
}

// Where the token a credential obtained stands. Never the token.
export function CredentialTokenState({
  token,
  className,
}: {
  token: NonNullable<VaultEntry["token"]>;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const until = formatDateTime(token.expiresAt, i18n.language);
  const alive =
    !!token.expiresAt && new Date(token.expiresAt).getTime() > Date.now();
  const { lastError } = token;
  let text: string;
  if (lastError) {
    const reason =
      tokenFailureMessage(
        t,
        lastError.code,
        lastError.status,
        lastError.oauthError,
      ) ?? lastError.code;
    text = alive
      ? t(
          "vault.token.stateFailedAlive",
          "The last renewal failed. {{reason}} The current token is valid until {{date}}.",
          { reason, date: until },
        )
      : t(
          "vault.token.stateFailed",
          "No valid token: the last attempt failed. {{reason}}",
          { reason },
        );
  } else if (token.state === "valid") {
    text = t("vault.token.stateValid", "Token valid until {{date}}.", {
      date: until,
    });
  } else if (token.state === "expired") {
    text = t(
      "vault.token.stateExpired",
      "Token expired on {{date}}. The next use renews it.",
      { date: until },
    );
  } else {
    text = t(
      "vault.token.stateNone",
      "No token yet. The first use obtains one.",
    );
  }
  return (
    <p
      className={cn(
        "text-xs",
        lastError ? "text-error" : "text-text-muted",
        className,
      )}
      data-testid="token-state"
    >
      {text}
      {token.obtainedAt &&
        ` ${t("vault.token.obtainedAt", "Last obtained on {{date}}.", {
          date: formatDateTime(token.obtainedAt, i18n.language),
        })}`}
    </p>
  );
}
