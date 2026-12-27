import type { ConfigIssue } from "@/modules/agents/config-health";

// The sentence for one configuration warning, for the console and the server alike: which catalog
// entry an issue reads and what is interpolated into it. Translation is injected, since the console has
// a live i18next instance and the server resolves the same catalogs without one.

export interface ConfigIssueMessageDeps {
  // (key, English fallback, interpolation values) → the sentence. Matches i18next's `t`, so the
  // console passes its own `t` straight in.
  translate: (
    key: string,
    defaultValue: string,
    params?: Record<string, string | number>,
  ) => string;
  // The guardrail-health window this reading covers, and the vendor's own words on the last failed
  // check. Neither is a property of the issue: they come back with the health snapshot, and the
  // issue carries only the count and the timestamp.
  guardrailWindowHours?: number;
  guardrailLastError?: string;
  // How a timestamp is rendered for this reader. The console says "3 hours ago" in the operator's
  // language; a caller reading JSON wants the instant. Absent → the raw value.
  formatWhen?: (iso: string) => string;
  // The same for a calendar date. Absent → the ISO date.
  formatDate?: (iso: string) => string;
  // A monitoring agent answers no one, so what a broken chat model stops is its reading of the
  // conversations it observes, and the sentence says that instead of "cannot reply".
  watcher?: boolean;
}

function watcherModelMessage(
  issue: ConfigIssue,
  t: ConfigIssueMessageDeps["translate"],
): string | null {
  if (issue.key === "model" && issue.unresolved) {
    return t(
      "editor.configIssueWatcherModelUnresolved",
      "The model credential no longer exists, so this agent cannot analyze the conversations it observes. Pick another one.",
    );
  }
  if (issue.key === "model" && issue.wrongKind) {
    return t(
      "editor.configIssueWatcherModelWrongKind",
      "The model credential is a type that cannot be used as an API key, so this agent cannot analyze the conversations it observes. Pick a credential that holds a single key.",
    );
  }
  if (issue.key === "model" && issue.undecryptable) {
    return t(
      "editor.configIssueWatcherModelUndecryptable",
      "The model credential cannot be read with the current encryption key, so this agent cannot analyze the conversations it observes. Enter its secret again.",
    );
  }
  if (issue.pending || issue.undecryptable) return null;
  switch (issue.key) {
    case "model":
      return t(
        "editor.configIssueWatcherModel",
        "The model has no API key set, so this agent cannot analyze the conversations it observes.",
      );
    case "modelNotRunnable":
      return t(
        "editor.configIssueWatcherModelNotRunnable",
        "This model configuration cannot be built, so this agent cannot analyze the conversations it observes. Check the provider and the model.",
      );
    case "modelNoEndpoint":
      return t(
        "editor.configIssueWatcherModelNoEndpoint",
        "This model needs a base URL and has none, so it cannot be reached and this agent cannot analyze the conversations it observes.",
      );
    case "modelBadEndpoint":
      return t(
        "editor.configIssueWatcherModelBadEndpoint",
        "The model's base URL is not an http(s) address, so every request goes nowhere and this agent cannot analyze the conversations it observes.",
      );
    default:
      return null;
  }
}

export function configIssueMessage(
  issue: ConfigIssue,
  deps: ConfigIssueMessageDeps,
): string {
  const t = deps.translate;
  // Text already in the row, over its cap: whatever passes the cap is dropped by the reader, which
  // is invisible everywhere else. The message stops at that, without claiming the model receives
  // the rest — with the section switched off it receives none of it. When the field has no control
  // in the editor the message says so, instead of leaving the operator hunting for a tab.
  if (issue.key === "textCap") {
    const params = {
      field: issue.field ?? "",
      len: issue.length ?? 0,
      max: issue.max ?? 0,
    };
    return issue.tab
      ? t(
          "editor.configIssueTextCap",
          "{{field}} holds {{len}} characters and the limit is {{max}}: everything past that is ignored.",
          params,
        )
      : t(
          "editor.configIssueTextCapNoField",
          "{{field}} holds {{len}} characters and the limit is {{max}}: everything past that is ignored. This note has no field in the console, so it can only be shortened through the API.",
          params,
        );
  }
  if (issue.key === "knowledge") {
    return t(
      "editor.configIssueKnowledge",
      'Knowledge base "{{name}}" has documents that need indexing.',
      { name: issue.knowledgeBaseName ?? "" },
    );
  }
  // A guardrail that HAS its credential and still could not run. The count is the whole point: the
  // panel's other lines describe a state ("no key set"), this one describes what already happened,
  // and an operator has to be told that those turns were not judged (let through, or held under hold).
  if (issue.key === "guardrailsFailing") {
    const params = {
      failures: issue.failures ?? 0,
      hours: deps.guardrailWindowHours ?? 24,
      when: issue.lastFailureAt
        ? (deps.formatWhen?.(issue.lastFailureAt) ?? issue.lastFailureAt)
        : "-",
      error: deps.guardrailLastError ?? "",
    };
    // NOTE: The vendor's own words when they survived the write, since they name the setting. The
    // sentence claims only what a failure row proves: that one check judged nothing. What happened to
    // the message is `onFailure`'s, and the other check may still have screened it.
    return params.error
      ? t(
          "editor.configIssueGuardrailsFailingCause",
          "Guardrails are on, but {{failures}} of the Checks could not run in the last {{hours}} hours (the most recent {{when}}). A check that could not run judged nothing: the message went on unchecked, or was held if “When a check cannot run” is set to hold. The last one said: {{error}}",
          params,
        )
      : t(
          "editor.configIssueGuardrailsFailing",
          "Guardrails are on, but {{failures}} of the Checks could not run in the last {{hours}} hours (the most recent {{when}}). A check that could not run judged nothing: the message went on unchecked, or was held if “When a check cannot run” is set to hold. Check “Guardrails model”, “Base URL” and “API key”.",
          params,
        );
  }
  // Two out-of-hours messages on one inbox, or one announcing a closure the other serves through.
  // The inboxes are NAMED, not counted: half of every fix is on Chatwoot's screen, and "two of
  // your inboxes" does not tell anyone which two to open there.
  if (issue.key === "outOfHoursBoth" || issue.key === "outOfHoursChatwoot") {
    const inboxes = (issue.inboxNames ?? []).join(", ");
    return issue.key === "outOfHoursBoth"
      ? t(
          "editor.configIssueOutOfHoursBoth",
          "Chatwoot and this agent both send out-of-hours messages on {{inboxes}}, so the customer receives both. Their schedules are configured separately, and Chatwoot's has no dates; they also conflict on holidays.",
          { inboxes },
        )
      : t(
          "editor.configIssueOutOfHoursChatwoot",
          "Chatwoot sends an out-of-hours message on {{inboxes}}, but this agent follows only its own schedule. The customer can be told the business is closed and receive service moments later.",
          { inboxes },
        );
  }
  // Google refused the calls this integration made. Each cause has its own fix, outside this
  // console, so the sentence names the step; the credential's connection test confirms it.
  if (issue.key === "googleCredential") {
    const params = {
      integration: issue.integrationName ?? "",
      credential: issue.credentialName ?? "",
    };
    switch (issue.googleProblem) {
      case "service_disabled":
        return t(
          "editor.configIssueGoogle.serviceDisabled",
          "Google refuses the calendar calls of “{{integration}}”: the Calendar MCP API is off in the Google Cloud project of credential “{{credential}}”. Enable calendarmcp.googleapis.com in that project.",
          params,
        );
      case "admin_blocked":
        return t(
          "editor.configIssueGoogle.adminBlocked",
          "A Google Workspace admin policy blocks AI agents, so “{{integration}}” cannot use the calendar. Ask the Workspace admin to allow agents for this account.",
          params,
        );
      case "access_denied":
        return t(
          "editor.configIssueGoogle.accessDenied",
          "Google denies the calendar calls of “{{integration}}”. Reconnect credential “{{credential}}” granting calendar access, and check that the Google Calendar API is enabled in its Cloud project.",
          params,
        );
      case "agent_policy":
        return t(
          "editor.configIssueGoogle.agentPolicy",
          "The last calendar write through credential “{{credential}}” was held by Google for a person's approval, so the agent may not be able to book, move or cancel on “{{integration}}”. Google holds writes to a calendar shared with anyone. Open the credential and approve it under “Calendar permissions”, or use a calendar shared with no one. On a Google Workspace account, the admin's policy for AI agents also decides.",
          params,
        );
      case "approval_refused":
        return t(
          "editor.configIssueGoogle.approvalRefused",
          "Google held a calendar write on “{{integration}}” even though it had been approved on credential “{{credential}}”. The permission may have been removed in Google. Open the credential and approve it again.",
          params,
        );
      default:
        return t(
          "editor.configIssueGoogle.tokenRefused",
          "Google refuses credential “{{credential}}” on the calendar calls of “{{integration}}”. Mark its OAuth client as an AI-powered agent in Google Cloud and wait a few minutes, or reconnect the account. The credential's connection test says which.",
          params,
        );
    }
  }
  if (issue.key === "googleApproval") {
    const iso = issue.approvalExpiresAt ?? "";
    const params = {
      integration: issue.integrationName ?? "",
      credential: issue.credentialName ?? "",
      date: iso ? (deps.formatDate?.(iso) ?? iso.split("T")[0] ?? iso) : "",
    };
    return issue.googleProblem === "approval_expired"
      ? t(
          "editor.configIssueGoogleApproval.expired",
          "A calendar permission of credential “{{credential}}” has probably expired (estimated date: {{date}}), so Google may start refusing the agent on “{{integration}}”. Open the credential and approve it again.",
          params,
        )
      : t(
          "editor.configIssueGoogleApproval.expiring",
          "A calendar permission of credential “{{credential}}” expires around {{date}}. After that, Google may refuse the agent on “{{integration}}”. The credential shows how to renew it.",
          params,
        );
  }
  if (issue.key === "outOfHoursUnconfirmed") {
    return t(
      "editor.configIssueOutOfHoursUnconfirmed",
      "New: when a customer writes outside the business hours, this agent now opens the conversation for the team. Before, it only left a note. Keep it this way or pick another option.",
    );
  }
  if (issue.key === "decisionsRuleNotGranted") {
    return t(
      "editor.configIssueDecisionsRuleNotGranted",
      "This agent is not allowed to use {{tools}}, so the rules that run it do not run. Allow it on the Tools tab, or point those rules at another tool.",
      { tools: (issue.tools ?? []).join(", ") },
    );
  }
  if (deps.watcher) {
    const said = watcherModelMessage(issue, t);
    if (said !== null) return said;
  }
  // NOTE: Filled, and saved under an encryption key this server no longer holds: the fix is to enter
  // the same entry's secret again, which is what the issue's action opens.
  if (issue.undecryptable) {
    return t(
      `editor.configIssueUndecryptable.${issue.key}`,
      "This credential cannot be read with the current encryption key. Enter its secret again.",
      { name: issue.mcpConnectionName ?? "" },
    );
  }
  if (issue.pending) {
    return t(
      `editor.configIssuePending.${issue.key}`,
      "This credential is referenced but not filled in yet.",
    );
  }
  if (issue.unresolved) {
    return t(
      `editor.configIssueUnresolved.${issue.key}`,
      "This credential no longer exists. Pick another one.",
    );
  }
  // NOTE: The credential is there and filled, but its TYPE cannot serve this field: the fix is to pick
  // another entry, not to fill this one in.
  if (issue.wrongKind) {
    return t(
      `editor.configIssueWrongKind.${issue.key}`,
      "This credential's type cannot be used here. Pick one that holds a single API key.",
    );
  }
  return t(
    `editor.configIssue.${issue.key}`,
    "This feature is enabled but has no credential set.",
  );
}
