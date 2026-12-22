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
type LeftEvent = Status["events"][number];
type RequestResult = NonNullable<
  Awaited<ReturnType<ReturnType<typeof approvalApi>["request"]["post"]>>["data"]
>["result"];
type Question = Extract<RequestResult, { status: "question" }>;
type Failed = Extract<RequestResult, { status: "failed" }>;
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
// t('vault.googleApproval.failed.checking', 'An earlier answer to Google got lost, and we are still checking whether it went through. Try again in two minutes.')
// t('vault.googleApproval.failed.unknown', 'Google did not answer, so we do not know whether it went through. Try again in a moment.')
// t('vault.googleApproval.failed.unproven', 'Google did not let the connected account read this event, so we cannot tell whether it is still there or was changed. Check it in Google Calendar.')
// t('vault.googleApproval.failed.changed', 'This event was changed in Google Calendar after it was created, so it is not deleted from here. If it is still a test, delete it there.')
// t('vault.googleApproval.failed.answer_refused', 'Google did not accept the answer. The request may have expired. Open a new one.')
// t('vault.googleApproval.failed.refused', 'Google refused the request. The connection test above shows whether something is wrong with the credential.')
const FAILED_KEYS: Record<Failed["reason"], string> = {
  admin_blocked: "vault.googleApproval.failed.admin_blocked",
  no_always: "vault.googleApproval.failed.no_always",
  expired: "vault.googleApproval.failed.expired",
  checking: "vault.googleApproval.failed.checking",
  unknown: "vault.googleApproval.failed.unknown",
  unproven: "vault.googleApproval.failed.unproven",
  changed: "vault.googleApproval.failed.changed",
  answer_refused: "vault.googleApproval.failed.answer_refused",
  refused: "vault.googleApproval.failed.refused",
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
  | { kind: "approve"; q: Question }
  // The second request, about the event the first one left.
  | { kind: "approveChange"; q: Question; eventId: string }
  | { kind: "remove"; q: Question; eventId: string };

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
  return tool.state === "approved" || tool.state === "unconfirmed";
}

// The tools with the same thing to say, together: approved in one go, they share state and dates.
function sameStates(tools: ToolStatus[]): [ToolStatus, ...ToolStatus[]][] {
  const day = (iso: string | null) =>
    iso ? new Date(iso).toLocaleDateString() : "";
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
            "Approved just now, not confirmed yet. Google may take a few seconds to apply it.",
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
  lead?: string;
  children: ReactNode;
}) {
  return (
    <fieldset
      className="border-border-hover bg-bg-secondary flex flex-col gap-3 rounded-md border p-3"
      aria-label={q.title}
    >
      {lead && <p className="text-text-secondary text-xs">{lead}</p>}
      <Markdown className="text-text-secondary">{q.message}</Markdown>
      <p className="text-text-primary text-sm font-medium">{q.title}</p>
      {children}
    </fieldset>
  );
}

// A person's approval of the agent's bookings, on a connected google_oauth credential. Google asks,
// the person answers: this block opens the question, sends back the button they clicked and never
// answers by itself. Its test event stays listed until it is gone.
export function GoogleApproval({
  entryId,
  personalAccount,
}: {
  entryId: string;
  // The connected account is a personal Google account for sure, so no administrator's policy applies.
  personalAccount: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [calendars, setCalendars] = useState<Calendars>([]);
  const [calendarId, setCalendarId] = useState("");
  const [failure, setFailure] = useState<Failed | null>(null);
  const [notAsked, setNotAsked] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const language = i18n.language.toLowerCase().startsWith("pt")
    ? ("pt-BR" as const)
    : ("en" as const);

  // A refresh that fails keeps what is on screen: the open question and the events left behind.
  const load = useCallback(async () => {
    const { data } = await approvalApi(entryId)
      .get()
      .catch(() => ({ data: null }));
    if (data) setStatus(data);
    setLoadFailed(!data);
  }, [entryId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(what: string, act: () => Promise<void>) {
    setBusy(what);
    try {
      await act();
    } catch (err) {
      showToast(
        apiErrorMessage(err) ||
          t("vault.googleApproval.error", "It could not be done. Try again."),
        "error",
      );
    } finally {
      setBusy(null);
      void load();
    }
  }

  const start = () =>
    run("start", async () => {
      setFailure(null);
      setNotAsked(false);
      const { data, error } =
        await api.api.v1.integrations.google.calendars.get({
          query: { credentialRef: `vault:${entryId}` },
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
    });

  // The second question, about moving and cancelling, asked on the test event. Whatever comes of it,
  // the event still has to go.
  async function askChange(eventId: string, askedToBook: boolean) {
    const { data, error } = await approvalApi(entryId)
      .events({ eventId })
      .changes.post({ language });
    if (error) throw error;
    const r = data?.result;
    if (r?.status === "question") {
      setStep({ kind: "approveChange", q: r, eventId });
      return;
    }
    if (r?.status === "removed") {
      setStep({ kind: "idle" });
      toastRemoved();
      return;
    }
    if (r?.status === "failed") setFailure(r);
    if (r?.status === "recovered") toastRecovered();
    if (r?.status === "not_asked" && !askedToBook) setNotAsked(true);
    await askRemoval(eventId);
  }

  // Asks Google to delete the event. Only asks: the person still answers the question that comes back.
  async function askRemoval(eventId: string) {
    const { data, error } = await approvalApi(entryId)
      .events({ eventId })
      .removal.post({ language });
    if (error) throw error;
    const r = data?.result;
    if (r?.status === "question") {
      setStep({ kind: "remove", q: r, eventId });
      return;
    }
    setStep({ kind: "idle" });
    if (r?.status === "failed") setFailure(r);
    if (r?.status === "removed") toastRemoved();
  }

  const toastRemoved = () =>
    showToast(
      t("vault.googleApproval.removed", "The test event is gone."),
      "success",
    );

  const toastRecovered = () =>
    showToast(
      t(
        "vault.googleApproval.recovered",
        "An earlier “Always allow” had reached Google. It is on record now.",
      ),
      "success",
    );

  const openQuestion = () =>
    run("open", async () => {
      setFailure(null);
      const { data, error } = await approvalApi(entryId).request.post({
        connection: status?.connection ?? "",
        calendarId,
        language,
      });
      if (error) throw error;
      const r = data?.result;
      if (r?.status === "question") setStep({ kind: "approve", q: r });
      else if (r?.status === "failed") {
        setFailure(r);
        setStep({ kind: "idle" });
      } else if (r?.status === "not_asked") {
        setStep({ kind: "idle" });
        if (r.eventId) await askChange(r.eventId, false);
        else setNotAsked(true);
      } else if (r?.status === "recovered") {
        setStep({ kind: "idle" });
        toastRecovered();
        await askChange(r.eventId, true);
      }
    });

  // `changing`: the test event of the second question.
  const answer = (
    q: Question,
    choice: "always" | "deny",
    changing: string | null,
  ) =>
    run(choice, async () => {
      const { data, error } = await approvalApi(entryId).answer.post({
        envelope: q.envelope,
        choice,
      });
      setStep({ kind: "idle" });
      if (error) throw error;
      const r = data?.result;
      if (r?.status === "failed") setFailure(r);
      if (r?.status === "denied") {
        showToast(
          changing
            ? t(
                "vault.googleApproval.changeDenied",
                "Moving and cancelling was not approved.",
              )
            : t("vault.googleApproval.denied", "Nothing was approved."),
          "info",
        );
        if (r.eventId) await askRemoval(r.eventId);
      }
      if (r?.status === "approved") {
        showToast(
          t(
            "vault.googleApproval.approved",
            "Approved. Google may take a few seconds to apply it.",
          ),
          "success",
        );
        if (changing) await askRemoval(changing);
        else if (r.eventId) await askChange(r.eventId, true);
      }
    });

  const remove = (ev: { q: Question; eventId: string }) =>
    run("remove", async () => {
      const { data, error } = await approvalApi(entryId)
        .events({ eventId: ev.eventId })
        .removal.answer.post({ envelope: ev.q.envelope });
      setStep({ kind: "idle" });
      if (error) throw error;
      if (data?.result.status === "failed") setFailure(data.result);
      if (data?.result.status === "removed") toastRemoved();
    });

  const dismiss = (ev: LeftEvent) =>
    run(`dismiss-${ev.id}`, async () => {
      const { error } = await approvalApi(entryId)
        .events({ eventId: ev.id })
        .dismiss.post();
      if (error) throw error;
      if (step.kind === "remove" && step.eventId === ev.id)
        setStep({ kind: "idle" });
    });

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
  const changing = step.kind === "approveChange" ? step.eventId : null;
  const listed = status.events.filter(
    (e) => !("eventId" in step && step.eventId === e.id),
  );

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
        {sameStates(status.tools).map(([tool, ...same]) => (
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
        {notAsked && (
          <Notice tone="info">
            {t(
              "vault.googleApproval.notAsked",
              "Google did not ask for approval: either this calendar does not need one, or a permission already saved there is still valid. No new date was recorded.",
            )}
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
              "Pick the calendar the agent uses. The next step books a test event on it (yesterday, marked as cancelled, no guests), right away if Google does not ask for approval. The last step deletes it.",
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
              onClick={() => void answer(step.q, "deny", changing)}
            >
              {t("vault.googleApproval.deny", "Don't allow")}
            </Button>
            <Button
              size="sm"
              loading={busy === "always"}
              disabled={busy !== null}
              onClick={() => void answer(step.q, "always", changing)}
            >
              {t("vault.googleApproval.always", "Always allow")}
            </Button>
          </div>
        </QuestionCard>
      )}

      {step.kind === "remove" && (
        <QuestionCard q={step.q}>
          <p className="text-text-secondary text-xs">
            {t(
              "vault.googleApproval.lastStep",
              "Last step: delete the test event. This answer covers only this event.",
            )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => setStep({ kind: "idle" })}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={busy === "remove"}
              disabled={busy !== null}
              onClick={() => void remove(step)}
            >
              {t("vault.googleApproval.delete", "Delete")}
            </Button>
          </div>
        </QuestionCard>
      )}

      {listed.map((ev) => (
        <Notice key={ev.id} tone="warn">
          <span>
            {ev.created
              ? t(
                  "vault.googleApproval.left",
                  "The test event “{{title}}” is still in Google Calendar.",
                  { title: ev.title },
                )
              : t(
                  "vault.googleApproval.leftUnknown",
                  "Google did not confirm whether it created the test event “{{title}}”.",
                  { title: ev.title },
                )}{" "}
            {!ev.reachable &&
              t(
                "vault.googleApproval.leftElsewhere",
                "It is in the account {{account}}. Connect that account to delete it from here.",
                { account: ev.account ?? "?" },
              )}
          </span>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              loading={busy === `ask-${ev.id}`}
              disabled={!ev.reachable || busy !== null}
              onClick={() =>
                void run(`ask-${ev.id}`, async () => {
                  setFailure(null);
                  await askRemoval(ev.id);
                })
              }
            >
              {ev.created
                ? t("vault.googleApproval.deleteEvent", "Delete test event")
                : t("vault.googleApproval.checkEvent", "Check")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              loading={busy === `dismiss-${ev.id}`}
              disabled={busy !== null}
              onClick={() => void dismiss(ev)}
            >
              {t(
                "vault.googleApproval.dismiss",
                "I already deleted it in Google",
              )}
            </Button>
          </div>
        </Notice>
      ))}
    </div>
  );
}
