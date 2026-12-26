import { Check, CircleAlert, Minus, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { DocsLink } from "@/client/components/DocsLink";
import { FormField } from "@/client/components/FormField";
import { Select } from "@/client/components/Select";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { DOCS_PATHS, GOOGLE_DOCS_ANCHORS } from "@/client/lib/docs";
import { cn } from "@/client/lib/utils";

// Derived from the treaty response; never hand-mirrored (see docs/eden-treaty.md).
type TestReport = NonNullable<
  Awaited<
    ReturnType<
      ReturnType<typeof api.api.v1.vault>["oauth"]["google"]["test"]["post"]
    >
  >["data"]
>;
type UsageResp = NonNullable<
  Awaited<
    ReturnType<
      ReturnType<typeof api.api.v1.vault>["oauth"]["google"]["usage"]["get"]
    >
  >["data"]
>;
type TestCheck = TestReport["checks"][number];

// t('vault.googleTest.check.token', 'Google account token')
// t('vault.googleTest.check.calendar', 'Reading calendars through Google\'s MCP server')
// t('vault.googleTest.check.write', 'Creating and cancelling an event')
// t('vault.googleTest.check.invite', 'Inviting a guest from outside the organization')
// t('vault.googleTest.step.reconnect', 'Google no longer accepts this account\'s token. Sign in with Google again on this credential.')
// t('vault.googleTest.step.agent_flag', 'The token is valid, but Google\'s MCP server refuses it: the OAuth client is not marked for an AI agent. In Google Cloud, open Google Auth Platform, Clients, this client, check "Use this client for an AI-powered agent" and save. It takes a few minutes to apply; test again afterwards.')
// t('vault.googleTest.step.enable_service', 'The Calendar MCP API is off in the Google Cloud project of this OAuth client. Enable calendarmcp.googleapis.com (and the Google Calendar API) in that project, then test again.')
// t('vault.googleTest.step.admin_policy', 'A Google Workspace admin policy blocks AI agents for this account. The Workspace admin has to allow them.')
// t('vault.googleTest.step.grant_calendar', 'Google denies calendar access to this token. Sign in again checking Google Calendar, and check that the Google Calendar API is enabled in the project.')
// t('vault.googleTest.step.write_policy', 'Google holds writes to this calendar for a person\'s approval, so the agent cannot book, move or cancel on it. A person can approve it under “Calendar permissions” below, or you can use a calendar shared with no one. On a Google Workspace account, the administrator\'s policy for AI agents also decides.')
// t('vault.googleTest.step.invite_policy', 'Google holds invites to outside guests for a person\'s approval. The agent books without inviting the customer and tells them so. An approval under “Calendar permissions” below covers invites too, but Google only opens that request on a calendar shared with someone. On a Google Workspace account, the administrator\'s policy for AI agents also decides.')
// t('vault.googleTest.step.retry', 'Google did not answer. Try again in a moment.')
const CHECK_KEYS: Record<TestCheck["check"], string> = {
  token: "vault.googleTest.check.token",
  calendar: "vault.googleTest.check.calendar",
  write: "vault.googleTest.check.write",
  invite: "vault.googleTest.check.invite",
};

// The section of the Google docs page that fixes a result, or null when there is nothing for the
// operator to do. What Google holds for approval, a person approves on this same credential
// (GoogleApproval), and a Workspace policy decides too, which a personal account does not have. Only a
// Gmail address tells a personal account: any other can be either, and that section leads on to the
// personal account's.
function fixAnchor(
  step: NonNullable<TestCheck["step"]>,
  personalAccount: boolean,
): string | null {
  switch (step) {
    case "enable_service":
      return GOOGLE_DOCS_ANCHORS.enableApis;
    case "agent_flag":
      return GOOGLE_DOCS_ANCHORS.aiAgentClient;
    case "write_policy":
    case "invite_policy":
      return personalAccount
        ? GOOGLE_DOCS_ANCHORS.personalAccount
        : GOOGLE_DOCS_ANCHORS.workspacePolicy;
    case "admin_policy":
      return GOOGLE_DOCS_ANCHORS.workspacePolicy;
    case "reconnect":
    case "grant_calendar":
      return GOOGLE_DOCS_ANCHORS.reconnect;
    case "retry":
      return null;
  }
}

function CheckIcon({ check }: { check: TestCheck }) {
  if (check.status === "ok")
    return (
      <Check className="text-success h-4 w-4 shrink-0" aria-hidden="true" />
    );
  if (check.status === "skipped")
    return (
      <Minus className="text-text-muted h-4 w-4 shrink-0" aria-hidden="true" />
    );
  if (check.check === "invite")
    return (
      <CircleAlert
        className="text-warning h-4 w-4 shrink-0"
        aria-hidden="true"
      />
    );
  return <X className="text-error h-4 w-4 shrink-0" aria-hidden="true" />;
}

// The connection test and the call counter of a connected google_oauth credential.
export function GoogleConnectionTest({
  entryId,
  personalAccount,
  onRefused,
}: {
  entryId: string;
  // The connected account is a personal Google account for sure (its address is on a Google domain).
  personalAccount: boolean;
  // The test ended at the credential itself.
  onRefused?: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [report, setReport] = useState<TestReport | null>(null);
  const [running, setRunning] = useState(false);
  const [calendarId, setCalendarId] = useState("");
  // The calendar the report's write and invite checks were run on, and its name as the operator
  // picked it. Google's approval policy can differ between a private and a shared calendar, so those
  // two results speak only for it.
  const [testedOn, setTestedOn] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [usage, setUsage] = useState<UsageResp | null>(null);

  const loadUsage = useCallback(async () => {
    try {
      const { data } = await api.api.v1
        .vault({ id: entryId })
        .oauth.google.usage.get();
      setUsage(data ?? null);
    } catch {
      setUsage(null);
    }
  }, [entryId]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  async function runTest(withCalendar: boolean) {
    setRunning(true);
    try {
      const { data, error } = await api.api.v1
        .vault({ id: entryId })
        .oauth.google.test.post(
          withCalendar && calendarId ? { calendarId } : {},
        );
      if (error || !data) {
        showToast(
          apiErrorMessage(error) ||
            t("vault.googleTest.failed", "The test could not run."),
          "error",
        );
        return;
      }
      // The name from the list the operator picked from: a refreshed list may no longer hold it.
      const picked =
        withCalendar && calendarId
          ? {
              id: calendarId,
              name:
                (report?.calendars ?? data.calendars).find(
                  (c) => c.id === calendarId,
                )?.summary ?? calendarId,
            }
          : null;
      setReport(data);
      if (data.checks.some((c) => c.step === "reconnect")) onRefused?.();
      setTestedOn(picked);
      // A refreshed list can drop the selected calendar: the select would show the first option
      // while a write test went to the one that is gone.
      if (!data.calendars.some((c) => c.id === calendarId))
        setCalendarId(data.calendars[0]?.id ?? "");
    } finally {
      setRunning(false);
      void loadUsage();
    }
  }

  const calls = usage?.days.reduce((n, d) => n + d.calls, 0) ?? 0;
  const failures = usage?.days.reduce((n, d) => n + d.failures, 0) ?? 0;
  const readOk = report?.checks.some(
    (c) => c.check === "calendar" && c.status === "ok",
  );
  const calendarSpecific = (c: TestCheck) =>
    (c.check === "write" || c.check === "invite") && c.status !== "skipped";
  // A failure stays whatever is selected now: it can name an event the test left behind, which the
  // operator has to delete on THAT calendar, and the label says which one.
  const shown =
    report?.checks.filter(
      (c) =>
        !calendarSpecific(c) ||
        testedOn?.id === calendarId ||
        c.status === "failed",
    ) ?? [];
  const testedName = testedOn?.name;

  return (
    <div className="border-border flex flex-col gap-3 border-t pt-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-text-primary text-sm font-medium">
          {t("vault.googleTest.title", "Connection test")}
        </p>
        <Button
          size="sm"
          variant="secondary"
          loading={running}
          onClick={() => void runTest(false)}
        >
          {t("vault.googleTest.run", "Test connection")}
        </Button>
      </div>

      {report && (
        <ul className="flex flex-col gap-2" aria-live="polite">
          {shown.map((c) => {
            const anchor = c.step ? fixAnchor(c.step, personalAccount) : null;
            return (
              <li key={c.check} className="flex flex-col gap-0.5">
                <span className="flex items-center gap-2 text-sm">
                  <CheckIcon check={c} />
                  <span
                    className={cn("text-text-secondary", {
                      "text-text-muted": c.status === "skipped",
                    })}
                  >
                    {/* biome-ignore lint/plugin/no-dynamic-i18n-key: check keys registered via magic comments above */}
                    {t(CHECK_KEYS[c.check], c.check)}
                    {calendarSpecific(c) && testedName
                      ? t("vault.googleTest.onCalendar", " (on {{calendar}})", {
                          calendar: testedName,
                        })
                      : ""}
                  </span>
                </span>
                {c.step && (
                  <span className="text-text-secondary pl-6 text-xs">
                    {/* biome-ignore lint/plugin/no-dynamic-i18n-key: step keys registered via magic comments above */}
                    {t(`vault.googleTest.step.${c.step}`, c.step)}
                  </span>
                )}
                {anchor && (
                  <DocsLink
                    path={`${DOCS_PATHS.agentsGoogle}${anchor}`}
                    className="self-start pl-6"
                  >
                    {/* A personal account has no policy to change: its section explains the hold. */}
                    {anchor === GOOGLE_DOCS_ANCHORS.personalAccount
                      ? t("vault.googleTest.learnMore", "Learn more")
                      : t("vault.googleTest.howToFix", "See how to fix it")}
                  </DocsLink>
                )}
                {c.status === "failed" && c.detail && (
                  <span className="text-text-muted pl-6 font-mono text-xs break-all">
                    {c.detail}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {readOk && report && report.calendars.length > 0 && (
        <div className="flex flex-col gap-2">
          <FormField
            label={t("vault.googleTest.calendar", "Test writing on")}
            description={t(
              "vault.googleTest.calendarHint",
              "Creates a past event on this calendar and cancels it the way the agent does. Then tries again with a guest at example.com, without sending any email.",
            )}
          >
            <Select
              value={calendarId}
              onChange={(e) => setCalendarId(e.target.value)}
            >
              {report.calendars.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.summary}
                </option>
              ))}
            </Select>
          </FormField>
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="secondary"
              loading={running}
              disabled={!calendarId}
              onClick={() => void runTest(true)}
            >
              {t("vault.googleTest.runWrite", "Test writing")}
            </Button>
          </div>
        </div>
      )}

      {usage && (
        <p className="text-text-muted text-xs">
          {t(
            "vault.googleTest.usage",
            "Calls to Google's MCP servers in the last 7 days: {{calls}} ({{failures}} failed). Google's daily quota counts the failed ones too.",
            { calls, failures },
          )}
        </p>
      )}
    </div>
  );
}
