import { useTranslation } from "react-i18next";
import { tokenFailureMessage } from "@/client/components/CredentialTokenState";
import { readRefusal } from "@/client/lib/fieldRefusal";
import { formatDateTime } from "@/client/lib/utils";

export type CredentialTestState =
  // `expiresAt`: the end of the token a credential that obtains its own just got.
  | { kind: "ok"; expiresAt?: string }
  | {
      kind: "fail";
      code: string;
      status?: number;
      oauthError?: string;
      // The server's own sentence, with the code "refused".
      message?: string;
    }
  | null;

// The state of what POST /v1/vault[/:id]/test answered. An answer that is not a verdict reads as the
// service being out of reach, unless the server refused the values themselves (a 400): then nothing
// was asked of the service, and the write would refuse them too.
export function credentialTestState(
  answer: unknown,
  error: unknown,
): NonNullable<CredentialTestState> {
  const r = answer as
    | {
        testable?: boolean;
        ok?: boolean;
        code?: string;
        status?: number;
        expiresAt?: string;
        oauthError?: string;
      }
    | null
    | undefined;
  const refused =
    (error as { status?: number } | null)?.status === 400
      ? readRefusal(error)
      : null;
  if (refused)
    return { kind: "fail", code: "refused", message: refused.message };
  if (error || !r || r.testable === false)
    return { kind: "fail", code: "unreachable" };
  return r.ok
    ? { kind: "ok", expiresAt: r.expiresAt }
    : {
        kind: "fail",
        code: r.code ?? "unreachable",
        status: r.status,
        oauthError: r.oauthError,
      };
}

// Renders the localized outcome of a credential connectivity test (POST /v1/vault[/:name]/test).
// Kept as a single component so the literal t() calls (which the i18n extractor + lint require) live
// in one place — shared by CredentialForm and CredentialPicker.
export function CredentialTestResult({
  result,
}: {
  result: CredentialTestState;
}) {
  const { t, i18n } = useTranslation();
  if (!result) return null;
  if (result.kind === "ok") {
    return (
      <span className="text-success text-sm">
        {result.expiresAt
          ? t("vault.token.testOk", "Token obtained, valid until {{date}}.", {
              date: formatDateTime(result.expiresAt, i18n.language),
            })
          : t("vault.testOk", "Connection OK.")}
      </span>
    );
  }
  const { code, status } = result;
  let message: string;
  switch (code) {
    case "unauthorized":
    case "forbidden":
      message = t(
        "vault.testFail.unauthorized",
        "The service rejected the credential.",
      );
      break;
    case "http_error":
      message = t(
        "vault.testFail.httpError",
        "The service responded with an error (HTTP {{status}}).",
        { status: status ?? 0 },
      );
      break;
    case "timeout":
      message = t("vault.testFail.timeout", "The test timed out.");
      break;
    case "blocked_url":
      message = t(
        "vault.testFail.blockedUrl",
        "Blocked URL (internal addresses are not allowed).",
      );
      break;
    case "surrounding_whitespace":
      message = t(
        "vault.testFail.surroundingWhitespace",
        "The value begins or ends with a space or line break. Remove it before testing.",
      );
      break;
    case "missing_base_url":
      message = t(
        "vault.testFail.missingBaseUrl",
        "Enter the base URL to test.",
      );
      break;
    case "missing_secret":
      message = t(
        "vault.testFail.missingSecret",
        "Fill in the credential to test it.",
      );
      break;
    default:
      message =
        result.message ??
        tokenFailureMessage(t, code, status, result.oauthError) ??
        t("vault.testFail.unreachable", "Could not reach the service.");
  }
  return <span className="text-error text-sm">{message}</span>;
}
