import { Check, CircleAlert, ExternalLink, Info } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Markdown } from "@/client/components/Markdown";
import { Select } from "@/client/components/Select";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";

// Derived from the treaty response; never hand-mirrored (see docs/eden-treaty.md).
const approvalApi = (id: string) =>
  api.api.v1.vault({ id }).oauth.google.approval;
type Status = NonNullable<
  Awaited<ReturnType<ReturnType<typeof approvalApi>["get"]>>["data"]
>;
type ToolStatus = Status["tools"][number];
type RequestResult = NonNullable<
  Awaited<ReturnType<ReturnType<typeof approvalApi>["request"]["post"]>>["data"]
>["result"];
type Question = Extract<RequestResult, { status: "question" }>;
type Failed = Omit<Extract<RequestResult, { status: "failed" }>, "reason"> & {
  // "cut": this screen lost the server's own answer.
  reason: Extract<RequestResult, { status: "failed" }>["reason"] | "cut";
};
type TestEvent = Extract<RequestResult, { status: "not_asked" }>["event"];
type Calendars = NonNullable<
  Awaited<
    ReturnType<typeof api.api.v1.integrations.google.calendars.get>
  >["data"]
>["calendars"];

// Where a person sees and removes the permissions Google saved for them.
const GOOGLE_PERMISSIONS_URL = "https://studio.workspace.google.com/settings";

// t('vault.googleApproval.failed.admin_blocked', 'The administrator of this Google account blocks AI agents from this action, so nothing can be approved here. Only the administrator can change it.')
// t('vault.googleApproval.failed.no_always', 'Google did not offer a permanent permission for this account. The administrator may require a person to approve every action, and the agent cannot wait for that.')
// t('vault.googleApproval.failed.expired', 'This request is no longer valid. Nothing was approved with it. Open a new one.')
// t('vault.googleApproval.failed.unknown', 'Google did not answer, so we do not know whether it went through. Nothing was recorded. Open another request to try again.')
// t('vault.googleApproval.failed.changed', 'The test event was changed in Google Calendar, so we sent nothing and moving and cancelling was not approved. Open another request.')
// t('vault.googleApproval.failed.gone', 'Google did not find the test event, so we sent nothing and moving and cancelling was not approved. Open another request.')
// t('vault.googleApproval.failed.unproven', 'We could not check the test event in Google Calendar, so we sent nothing and moving and cancelling was not approved. Open another request.')
// t('vault.googleApproval.failed.answer_refused', 'Google did not accept the answer. The request may have expired. Open a new one.')
// t('vault.googleApproval.failed.refused', 'Google refused the request. The connection test above shows whether something is wrong with the credential.')
// t('vault.googleApproval.failed.cut', 'The connection was cut before the answer, so we do not know whether it went through. Write down the title of the event below, wait a minute and reload this page before you open another request.')
const FAILED_KEYS: Record<Failed["reason"], string> = {
  admin_blocked: "vault.googleApproval.failed.admin_blocked",
  no_always: "vault.googleApproval.failed.no_always",
  expired: "vault.googleApproval.failed.expired",
  unknown: "vault.googleApproval.failed.unknown",
  changed: "vault.googleApproval.failed.changed",
  gone: "vault.googleApproval.failed.gone",
  unproven: "vault.googleApproval.failed.unproven",
  answer_refused: "vault.googleApproval.failed.answer_refused",
  refused: "vault.googleApproval.failed.refused",
  cut: "vault.googleApproval.failed.cut",
};

// t('vault.googleApproval.tool.create_event', 'Booking')
// t('vault.googleApproval.tool.update_event', 'Moving and cancelling')
const TOOL_KEYS: Record<ToolStatus["tool"], string> = {
  create_event: "vault.googleApproval.tool.create_event",
  update_event: "vault.googleApproval.tool.update_event",
};

type Step =
  | { kind: "idle" }
  | { kind: "pick" }
  // `title`: of the event the answer creates.
  | { kind: "approve"; q: Question; title: string }
  // The second request, about the event the first one left.
  | { kind: "approveChange"; q: Question; ev: TestEvent };

function titleOf(step: Extract<Step, { q: Question }>): string | null {
  return step.kind === "approve" ? step.title : null;
}

function Notice({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "info";
  children: ReactNode;
}) {
  const Icon = tone === "ok" ? Check : tone === "warn" ? CircleAlert : Info;
  return (
    <div className="flex items-start gap-2 text-sm">
      <Icon
        className={
          tone === "ok"
            ? "text-success mt-0.5 h-4 w-4 shrink-0"
            : tone === "warn"
              ? "text-warning mt-0.5 h-4 w-4 shrink-0"
              : "text-text-muted mt-0.5 h-4 w-4 shrink-0"
        }
        aria-hidden="true"
      />
      <div className="text-text-secondary flex min-w-0 flex-col gap-1">
        {children}
      </div>
    </div>
  );
}

function GooglePermissionsLink() {
  const { t } = useTranslation();
  return (
    <a
      href={GOOGLE_PERMISSIONS_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent inline-flex items-center gap-1 self-start text-xs hover:underline"
    >
      {t("vault.googleApproval.openPermissions", "Open Google's permissions")}
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
  );
}

function isUnapproved(tool: ToolStatus): boolean {
  return tool.state === "none" || tool.state === "held";
}

function isStanding(tool: ToolStatus): boolean {
  return ["approved", "unconfirmed", "expiring", "outlasted"].includes(
    tool.state,
  );
}

// Whether a call that failed may still have run on the server. A refusal comes with the server's own
// message, and only its generic 500 does not say how far it got.
function wasCut(err: unknown): boolean {
  return (
    !apiErrorMessage(err) ||
    (err as { status?: unknown } | null)?.status === 500
  );
}

// The tools with the same thing to say, together: approved in one go, they share state and dates.
function sameStates(
  tools: ToolStatus[],
  language: string,
): [ToolStatus, ...ToolStatus[]][] {
  const day = (iso: string | null) =>
    iso ? new Date(iso).toLocaleDateString(language) : "";
  const out = new Map<string, [ToolStatus, ...ToolStatus[]]>();
  for (const s of tools) {
    const key = [s.state, day(s.approvedAt), day(s.refusedAt)].join("|");
    const group = out.get(key);
    if (group) group.push(s);
    else out.set(key, [s]);
  }
  return [...out.values()];
}

function ToolState({
  tool,
  personalAccount,
}: {
  tool: ToolStatus;
  personalAccount: boolean;
}) {
  const { t, i18n } = useTranslation();
  const day = (iso: string | null) =>
    iso ? new Date(iso).toLocaleDateString(i18n.language) : "";
  const approved = day(tool.approvedAt);
  const expires = day(tool.expiresAt);
  switch (tool.state) {
    case "none":
      return (
        <Notice tone="info">
          {t(
            "vault.googleApproval.state.none",
            "No approval on record. It is only needed if Google is refusing the agent.",
          )}
        </Notice>
      );
    case "held":
      return (
        <Notice tone="warn">
          {personalAccount
            ? t(
                "vault.googleApproval.state.heldPersonal",
                "Google refused the agent on {{refused}}. Approve to let it through.",
                { refused: day(tool.refusedAt) },
              )
            : t(
                "vault.googleApproval.state.held",
                "Google refused the agent on {{refused}}. A person can approve it here, but on a Google Workspace account the administrator's policy also decides.",
                { refused: day(tool.refusedAt) },
              )}
        </Notice>
      );
    case "approved":
      return (
        <Notice tone="ok">
          {t(
            "vault.googleApproval.state.approved",
            "Approved on {{approved}}. Expires around {{expires}}.",
            { approved, expires },
          )}
        </Notice>
      );
    case "unconfirmed":
      return (
        <Notice tone="info">
          {t(
            "vault.googleApproval.state.unconfirmed",
            "Approved on {{approved}}, not confirmed yet: Google refused the agent right after the click, before the permission applied. The agent's next change settles it.",
            { approved },
          )}
        </Notice>
      );
    case "outlasted":
      return (
        <Notice tone="ok">
          {t(
            "vault.googleApproval.state.outlasted",
            "Approved on {{approved}}. The estimated end ({{expires}}) has passed and Google still accepts what the agent does.",
            { approved, expires },
          )}
        </Notice>
      );
    case "expiring":
      return (
        <Notice tone="warn">
          <span>
            {t(
              "vault.googleApproval.state.expiring",
              "The permission expires around {{expires}}. While it is valid, Google does not ask again, so to renew it now remove the permission in Google and approve again here. Or wait until it expires and approve again.",
              { expires },
            )}
          </span>
          <GooglePermissionsLink />
        </Notice>
      );
    case "expired":
      return (
        <Notice tone="warn">
          {t(
            "vault.googleApproval.state.expired",
            "The permission has probably expired (estimated date: {{expires}}). Approve again.",
            { expires },
          )}
        </Notice>
      );
    case "refused":
      return (
        <Notice tone="warn">
          {t(
            "vault.googleApproval.state.refused",
            "Google refused the agent on {{refused}}, after the approval of {{approved}}. The permission may have been removed in Google. Approve again.",
            { refused: day(tool.refusedAt), approved },
          )}
        </Notice>
      );
  }
}

// Google's question, in Google's words, with only the answers that matter here.
function QuestionCard({
  q,
  lead,
  children,
}: {
  q: Question;
  lead: string;
  children: ReactNode;
}) {
  return (
    <fieldset
      className="border-border-hover bg-bg-secondary flex flex-col gap-3 rounded-md border p-3"
      aria-label={q.title}
    >
      <p className="text-text-secondary text-xs">{lead}</p>
      <Markdown className="text-text-secondary">{q.message}</Markdown>
      <p className="text-text-primary text-sm font-medium">{q.title}</p>
      {children}
    </fieldset>
  );
}

// A person's approval of the agent's bookings, on a connected google_oauth credential. Google asks,
// the person answers: this block opens the question, sends back the button they clicked and never
// answers by itself. Its test events stay in Google for the person to delete, with a link to each.
export function GoogleApproval({
  entryId,
  personalAccount,
  onRefused,
}: {
  entryId: string;
  // The connected account is a personal Google account for sure, so no administrator's policy applies.
  personalAccount: boolean;
  // A call failed, and Google refusing the credential itself is one of the reasons.
  onRefused?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [calendars, setCalendars] = useState<Calendars>([]);
  const [calendarId, setCalendarId] = useState("");
  const [failure, setFailure] = useState<Failed | null>(null);
  const [notAsked, setNotAsked] = useState<ToolStatus["tool"][]>([]);
  // The test events this screen left in the calendar. Closed, the audit still has their links.
  const [left, setLeft] = useState<(TestEvent & { key: number })[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const language = i18n.language.toLowerCase().startsWith("pt")
    ? ("pt-BR" as const)
    : ("en" as const);

  // A refresh that fails keeps what is on screen, the open question included.
  const load = useCallback(async () => {
    const { data } = await approvalApi(entryId)
      .get({ query: { language } })
      .catch(() => ({ data: null }));
    if (data) setStatus(data);
    setLoadFailed(!data);
  }, [entryId, language]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(what: string, act: () => Promise<void>, reload = true) {
    setBusy(what);
    try {
      await act();
    } catch (err) {
      showToast(
        apiErrorMessage(err) ||
          t("vault.googleApproval.error", "It could not be done. Try again."),
        "error",
      );
      onRefused?.();
    } finally {
      setBusy(null);
      if (reload) void load();
    }
  }

  const start = () =>
    run(
      "start",
      async () => {
        setFailure(null);
        setNotAsked([]);
        const { data, error } =
          await api.api.v1.integrations.google.calendars.get({
            query: {
              credentialRef: `vault:${entryId}`,
              catalogType: "GOOGLE_CALENDAR_MCP",
            },
          });
        if (error) throw error;
        const list = data?.calendars ?? [];
        setCalendars(list);
        setCalendarId(
          list.find((c) => c.id === calendarId)?.id ??
            list.find((c) => c.primary)?.id ??
            list[0]?.id ??
            "",
        );
        setStep({ kind: "pick" });
        // The title on screen is the one the request sends, so it stays put.
      },
      false,
    );

  const keep = (ev: TestEvent) =>
    setLeft((all) => [...all, { ...ev, key: (all.at(-1)?.key ?? 0) + 1 }]);

  // The second request failed. An event Google does not find is not there to open or delete.
  function changeFailed(r: Failed, ev: TestEvent) {
    setFailure(r);
    if (r.reason === "gone")
      setLeft((all) => all.filter((e) => e.handle !== ev.handle));
  }

  // The answer of the server never came, and it may have reached Google. `title` is the event's, when
  // the call was the one that creates it.
  function lost(err: unknown, title: string | null) {
    if (!wasCut(err)) throw err;
    setStep({ kind: "idle" });
    setFailure({ status: "failed", reason: "cut" });
    if (title)
      keep({
        title,
        link: null,
        account: status?.account ?? null,
        handle: null,
      });
  }

  // The second question, about moving and cancelling, asked by moving the test event.
  async function askChange(ev: TestEvent) {
    if (!ev.handle) return;
    const { data, error } = await approvalApi(entryId)
      .changes.post({ event: ev.handle, language })
      .catch((error: unknown) => ({ data: null, error }));
    if (error) return lost(error, null);
    const r = data?.result;
    if (r?.status === "question") setStep({ kind: "approveChange", q: r, ev });
    if (r?.status === "failed") changeFailed(r, ev);
    // With moving on record and only booking to approve, not asking about it is what we expect.
    if (r?.status === "not_asked" && !movingOnly)
      setNotAsked((tools) => [...tools, "update_event"]);
  }

  const openQuestion = () =>
    run("open", async () => {
      setFailure(null);
      const title = status?.eventTitle ?? "";
      const { data, error } = await approvalApi(entryId)
        .request.post({
          connection: status?.connection ?? "",
          calendarId,
          language,
        })
        .catch((error: unknown) => ({ data: null, error }));
      if (error) return lost(error, title);
      const r = data?.result;
      if (r?.status === "question") {
        setStep({ kind: "approve", q: r, title });
        return;
      }
      setStep({ kind: "idle" });
      if (r?.status === "failed") {
        setFailure(r);
        if (r.event) keep(r.event);
      }
      if (r?.status === "not_asked") {
        keep(r.event);
        // With booking on record and only the rest missing, not asking about it is what we expect.
        if (!bookingOnly) setNotAsked(["create_event"]);
        await askChange(r.event);
      }
    });

  const answer = (
    from: Extract<Step, { q: Question }>,
    choice: "always" | "deny",
  ) =>
    run(choice, async () => {
      const { q } = from;
      const changing = from.kind === "approveChange";
      const { data, error } = await approvalApi(entryId)
        .answer.post({ envelope: q.envelope, choice })
        .catch((error: unknown) => ({ data: null, error }));
      setStep({ kind: "idle" });
      if (error && choice === "always") return lost(error, titleOf(from));
      if (error) throw error;
      const r = data?.result;
      if (r?.status === "failed") {
        if (changing) changeFailed(r, from.ev);
        else setFailure(r);
        if (r.event) keep(r.event);
      }
      if (r?.status === "denied")
        showToast(
          changing
            ? t(
                "vault.googleApproval.changeDenied",
                "Moving and cancelling was not approved.",
              )
            : t("vault.googleApproval.denied", "Nothing was approved."),
          "info",
        );
      if (r?.status === "approved") {
        showToast(
          t(
            "vault.googleApproval.approved",
            "Approved. Google may take a few seconds to apply it.",
          ),
          "success",
        );
        if (!changing && r.event) {
          keep(r.event);
          await askChange(r.event);
        }
      }
    });

  const [booking, moving] = status?.tools ?? [];
  const bookingOnly =
    !!booking && !!moving && isStanding(booking) && !isStanding(moving);
  const movingOnly =
    !!booking && !!moving && isStanding(moving) && !isStanding(booking);

  if (!status)
    return loadFailed ? (
      <div className="border-border flex items-center justify-between gap-3 border-t pt-3">
        <p className="text-text-secondary text-sm">
          {t(
            "vault.googleApproval.loadFailed",
            "Could not load the calendar permissions.",
          )}
        </p>
        <Button size="sm" variant="secondary" onClick={() => void load()}>
          {t("common.retry", "Retry")}
        </Button>
      </div>
    ) : null;
  // While a permission stands, Google does not ask again and a request only books the test event. It
  // stays within reach for who removed the permission in Google, which no answer tells us.
  const standing = status.tools.every(isStanding);
  return (
    <div className="border-border flex flex-col gap-3 border-t pt-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-text-primary text-sm font-medium">
          {t("vault.googleApproval.title", "Calendar permissions")}
        </p>
        {step.kind === "idle" && !standing && (
          <Button
            size="sm"
            variant="secondary"
            loading={busy === "start"}
            disabled={busy !== null}
            onClick={() => void start()}
          >
            {status.tools.every(isUnapproved)
              ? t("vault.googleApproval.start", "Approve bookings")
              : status.tools.some(
                    (tool) => !isUnapproved(tool) && !isStanding(tool),
                  )
                ? t("vault.googleApproval.startAgain", "Approve again")
                : t(
                    "vault.googleApproval.startMissing",
                    "Approve what is missing",
                  )}
          </Button>
        )}
      </div>
      <p className="text-text-muted text-xs">
        {t(
          "vault.googleApproval.intro",
          "On a calendar shared with someone, Google may refuse what the agent does (book, move or cancel) until a person approves it. On a Google Workspace account, the administrator's policy for AI agents also decides.",
        )}
      </p>

      <div className="flex flex-col gap-2" aria-live="polite">
        {loadFailed && (
          <Notice tone="warn">
            <span>
              {t(
                "vault.googleApproval.stale",
                "This may be out of date: the last refresh failed.",
              )}
            </span>
            <Button
              size="sm"
              variant="secondary"
              className="self-start"
              onClick={() => void load()}
            >
              {t("common.retry", "Retry")}
            </Button>
          </Notice>
        )}
        {sameStates(status.tools, i18n.language).map(([tool, ...same]) => (
          <div key={tool.tool} className="flex flex-col gap-1">
            <p className="text-text-primary text-xs font-medium">
              {[tool, ...same]
                // biome-ignore lint/plugin/no-dynamic-i18n-key: tool keys registered via magic comments above
                .map((s) => t(TOOL_KEYS[s.tool], s.tool))
                .join(" · ")}
            </p>
            <ToolState tool={tool} personalAccount={personalAccount} />
          </div>
        ))}
        {step.kind === "idle" && standing && (
          <button
            type="button"
            className="text-text-muted hover:text-text-primary self-start text-xs underline underline-offset-2 disabled:opacity-50"
            disabled={busy !== null}
            onClick={() => void start()}
          >
            {t(
              "vault.googleApproval.startRemoved",
              "I removed the permission in Google, approve again",
            )}
          </button>
        )}
        {notAsked.length > 0 && (
          <Notice tone="info">
            <span>
              {t(
                "vault.googleApproval.notAsked",
                "Google did not ask for approval on this calendar ({{tools}}), so no approval was recorded.",
                {
                  tools: notAsked
                    // biome-ignore lint/plugin/no-dynamic-i18n-key: tool keys registered via magic comments above
                    .map((tool) => t(TOOL_KEYS[tool], tool))
                    .join(" · "),
                },
              )}
            </span>
            <span>
              {t(
                "vault.googleApproval.notAskedSaved",
                "If Google already has a permission saved for this account, remove it there and approve again to have its date here.",
              )}
            </span>
            <GooglePermissionsLink />
          </Notice>
        )}
        {failure && (
          <Notice tone="warn">
            <span>
              {/* biome-ignore lint/plugin/no-dynamic-i18n-key: failure keys registered via magic comments above */}
              {t(FAILED_KEYS[failure.reason], failure.reason)}
            </span>
            {failure.detail && failure.reason !== "no_always" && (
              <span className="text-text-muted font-mono text-xs break-words">
                {failure.detail}
              </span>
            )}
          </Notice>
        )}
      </div>

      {step.kind === "pick" && (
        <div className="flex flex-col gap-2">
          {status.account && (
            <p className="text-text-secondary text-xs">
              {t(
                "vault.googleApproval.forAccount",
                "Google account: {{account}}",
                {
                  account: status.account,
                },
              )}
            </p>
          )}
          <FormField
            label={t("vault.googleApproval.calendar", "Calendar")}
            description={t(
              "vault.googleApproval.calendarHint",
              "Pick the calendar the agent uses. The next step books a test event on it (yesterday, marked as cancelled, no guests), right away if Google does not ask for approval. It stays there for you to delete.",
            )}
          >
            <Select
              value={calendarId}
              onChange={(e) => setCalendarId(e.target.value)}
            >
              {calendars.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.summary}
                </option>
              ))}
            </Select>
          </FormField>
          <p className="text-text-secondary text-xs">
            {t(
              "vault.googleApproval.eventTitle",
              "Title of the test event: “{{title}}”",
              { title: status.eventTitle },
            )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setStep({ kind: "idle" })}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              size="sm"
              loading={busy === "open"}
              disabled={!calendarId || busy !== null}
              onClick={() => void openQuestion()}
            >
              {t("vault.googleApproval.open", "Open Google's request")}
            </Button>
          </div>
        </div>
      )}

      {(step.kind === "approve" || step.kind === "approveChange") && (
        <QuestionCard
          q={step.q}
          lead={
            step.kind === "approve"
              ? t("vault.googleApproval.requestBook", "First request: booking")
              : t(
                  "vault.googleApproval.requestChange",
                  "Second request: moving and cancelling. To ask for it, the test event is moved by 15 minutes.",
                )
          }
        >
          <p className="text-text-secondary text-xs">
            {step.kind === "approve"
              ? t(
                  "vault.googleApproval.reach",
                  "“Always allow” covers the whole booking tool: the agent can book on any calendar of {{account}} and invite any guest without Google asking again. It expires after 90 days. Google's “allow once” is not shown because it would only cover this test event.",
                  { account: step.q.account ?? "?" },
                )
              : t(
                  "vault.googleApproval.reachChange",
                  "“Always allow” covers every event, not only this one: the agent can move, cancel and change events on any calendar of {{account}} without Google asking again. It expires after 90 days. Google's narrower options are not shown because they would only cover this test event.",
                  { account: step.q.account ?? "?" },
                )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              loading={busy === "deny"}
              disabled={busy !== null}
              onClick={() => void answer(step, "deny")}
            >
              {t("vault.googleApproval.deny", "Don't allow")}
            </Button>
            <Button
              size="sm"
              loading={busy === "always"}
              disabled={busy !== null}
              onClick={() => void answer(step, "always")}
            >
              {t("vault.googleApproval.always", "Always allow")}
            </Button>
          </div>
        </QuestionCard>
      )}

      {step.kind !== "approveChange" &&
        left.map((ev) => (
          <Notice key={ev.key} tone="info">
            <span>
              {ev.link
                ? t(
                    "vault.googleApproval.left",
                    "The test event “{{title}}” stayed in the calendar, marked as cancelled and taking no time. Delete it in Google when you want.",
                    { title: ev.title },
                  )
                : t(
                    "vault.googleApproval.leftUnknown",
                    "The test event “{{title}}” may have been created. Look for that title in Google Calendar, on the day before the request, and delete it.",
                    { title: ev.title },
                  )}
            </span>
            {ev.account && (
              <span className="text-text-muted text-xs">
                {t(
                  "vault.googleApproval.leftAccount",
                  "Open it signed in to Google as {{account}}.",
                  { account: ev.account },
                )}
              </span>
            )}
            {ev.link && (
              <a
                href={ev.link}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent inline-flex items-center gap-1 self-start text-xs hover:underline"
              >
                {t("vault.googleApproval.openEvent", "Open the test event")}
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            )}
          </Notice>
        ))}
    </div>
  );
}
