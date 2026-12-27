import { ArrowLeftRight, CircleAlert } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { DocsLink } from "@/client/components/DocsLink";
import { GoogleApproval } from "@/client/components/GoogleApproval";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { DOCS_PATHS } from "@/client/lib/docs";
import {
  emailDomain,
  isPersonalGoogleDomain,
} from "@/client/lib/google-account";
import {
  type CalendarType,
  LEGACY_CALENDAR_TYPE,
  MCP_CALENDAR_TYPE,
} from "@/modules/integrations/google-calendar-paths";

// Turning a Google Calendar integration into the other one (src/modules/integrations/calendar-switch.ts):
// what goes, what the operator has to know first, and the confirmation.

const switchApi = (id: string) =>
  api.api.v1.integrations.instances({ id }).switch;
type Plan = NonNullable<
  Awaited<ReturnType<ReturnType<typeof switchApi>["get"]>>["data"]
>["plan"];

const targetOf = (toMcp: boolean): CalendarType =>
  toMcp ? MCP_CALENDAR_TYPE : LEGACY_CALENDAR_TYPE;

// Shown on an integration of the type that Google's requirement is about.
export function LegacyCalendarNotice() {
  const { t } = useTranslation();
  return (
    <p className="text-text-secondary text-xs">
      {t(
        "integrations.calendarSwitch.legacyNotice",
        "Google requires AI agents to use its MCP servers and starts enforcing it on February 1, 2027. Google's quota page describes a limit on the Standard quota.",
      )}
    </p>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="text-text-secondary flex items-start gap-2 text-sm">
      <CircleAlert
        className="text-warning mt-0.5 h-4 w-4 shrink-0"
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </div>
  );
}

// The write permission of one credential, on the spot: a credential that only a legacy integration
// uses does not show it on its own screen.
function CredentialPermission({ entryId }: { entryId: string }) {
  const [personal, setPersonal] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const { data } = await api.api.v1
        .vault({ id: entryId })
        .oauth.google.status.get();
      if (live) setPersonal(isPersonalGoogleDomain(emailDomain(data?.email)));
    })();
    return () => {
      live = false;
    };
  }, [entryId]);
  if (personal === null) return null;
  return <GoogleApproval entryId={entryId} personalAccount={personal} />;
}

export function CalendarSwitchModal({
  modal,
  onSwitched,
}: {
  modal: ModalController<{ id: string; toMcp: boolean }>;
  onSwitched: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = modal.payload?.id;
  const toMcp = modal.payload?.toMcp ?? false;
  const to = targetOf(toMcp);

  // The modal stays mounted: a review still on its way belongs to what was open when it was asked.
  const asked = useRef(0);

  const review = useCallback(
    async (target: string, type: CalendarType) => {
      asked.current += 1;
      const mine = asked.current;
      setPlan(null);
      setRefused(null);
      const { data, error } = await switchApi(target).get({
        query: { to: type },
      });
      if (mine !== asked.current) return;
      if (data) setPlan(data.plan);
      else
        setRefused(
          apiErrorMessage(error) ||
            t(
              "integrations.calendarSwitch.loadError",
              "Could not review the switch.",
            ),
        );
    },
    [t],
  );

  useOnModalOpen(modal, () => {
    if (modal.payload)
      void review(modal.payload.id, targetOf(modal.payload.toMcp));
  });

  async function apply() {
    if (!id || !plan) return;
    setBusy(true);
    try {
      const { error } = await switchApi(id).post({
        to,
        confirmed: plan.missingApproval.length > 0,
      });
      if (error) {
        setPlan(null);
        setRefused(
          apiErrorMessage(error) ||
            t("integrations.calendarSwitch.error", "Could not switch."),
        );
        return;
      }
      showToast(
        t("integrations.calendarSwitch.done", "Integration switched."),
        "success",
      );
      modal.close();
      onSwitched();
    } finally {
      setBusy(false);
    }
  }

  const credentials = new Set(
    plan?.missingApproval.flatMap((i) => i.credentialId ?? []),
  );
  const names = (list: { name: string }[]) =>
    list.map((i) => i.name).join(", ");

  return (
    <Modal
      modal={modal}
      size="md"
      busy={busy}
      title={
        toMcp
          ? t(
              "integrations.calendarSwitch.toNew",
              "Switch to the new integration",
            )
          : t(
              "integrations.calendarSwitch.toLegacy",
              "Go back to the legacy integration",
            )
      }
      footer={
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => modal.close()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          {refused ? (
            <Button onClick={() => id && void review(id, to)}>
              {t("common.retry", "Retry")}
            </Button>
          ) : (
            <Button onClick={apply} loading={busy} disabled={!plan}>
              {plan?.missingApproval.length
                ? t(
                    "integrations.calendarSwitch.confirmAnyway",
                    "Switch anyway",
                  )
                : t("integrations.calendarSwitch.confirm", "Switch")}
            </Button>
          )}
        </div>
      }
    >
      {refused ? (
        <div className="flex flex-col gap-2">
          <Warning>
            <p>{refused}</p>
          </Warning>
          {toMcp && (
            <DocsLink path={DOCS_PATHS.agentsGoogle} className="self-start">
              {t(
                "vault.googleOAuth.setupDocs",
                "How to set up the Google connection",
              )}
            </DocsLink>
          )}
        </div>
      ) : !plan ? (
        <div className="flex flex-col gap-3" role="status">
          <span className="text-text-muted text-sm">
            {toMcp
              ? t(
                  "integrations.calendarSwitch.testing",
                  "Testing the connection with Google…",
                )
              : t("common.loading", "Loading…")}
          </span>
          <Skeleton className="h-9 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-text-secondary text-sm">
            {t(
              "integrations.calendarSwitch.keeps",
              "The settings, the tools given to each agent and the appointments already booked stay. You can switch back at any time.",
            )}
          </p>
          {plan.agents.length > 0 && (
            <p className="text-text-secondary text-sm">
              {t(
                "integrations.calendarSwitch.agents",
                "Agents that use it: {{names}}.",
                { names: names(plan.agents) },
              )}
            </p>
          )}
          {plan.integrations.length > 1 && (
            <Warning>
              <p>
                {t(
                  "integrations.calendarSwitch.together",
                  "These integrations switch together, because an agent uses more than one of them: {{names}}.",
                  { names: names(plan.integrations) },
                )}
              </p>
            </Warning>
          )}
          {plan.unreadableCalendars.length > 0 && (
            <Warning>
              <p>
                {t(
                  "integrations.calendarSwitch.unreadable",
                  "The new integration cannot read these calendars, and the agent will not see what is on them: {{names}}. Share them with full event details, or remove them from the settings.",
                  {
                    names: plan.unreadableCalendars
                      .map((c) => c.label)
                      .join(", "),
                  },
                )}
              </p>
            </Warning>
          )}
          {plan.bookingsWithoutCustomer === null ? (
            <Warning>
              <p>
                {t(
                  "integrations.calendarSwitch.bookingsUnknown",
                  "We could not check whether the new integration finds every upcoming appointment for its customer. One it does not find keeps its time.",
                )}
              </p>
            </Warning>
          ) : (
            plan.bookingsWithoutCustomer > 0 && (
              <Warning>
                <p>
                  {t(
                    "integrations.calendarSwitch.bookings",
                    "Upcoming appointments the new integration will not find for the customer: {{total}}. They keep their time.",
                    { total: plan.bookingsWithoutCustomer },
                  )}
                </p>
              </Warning>
            )
          )}
          {!toMcp && (
            <p className="text-text-secondary text-sm">
              {t(
                "integrations.calendarSwitch.movedByTeam",
                "If the team moved an appointment that went through the new integration to another calendar in Google, the agent may not reschedule, confirm or cancel it after the switch. The team takes care of it.",
              )}
            </p>
          )}
          {plan.cancelledStillBlocking > 0 && (
            <Warning>
              <p>
                {t(
                  "integrations.calendarSwitch.cancelledBlocking",
                  "Upcoming appointments that the agent cancelled on a calendar that also blocks time on the others: {{total}}. With the legacy integration, their times stay closed on those calendars. To free them, delete these events in Google Calendar.",
                  { total: plan.cancelledStillBlocking },
                )}
              </p>
            </Warning>
          )}
          {plan.missingApproval.length > 0 && (
            <>
              <Warning>
                <p>
                  {t(
                    "integrations.calendarSwitch.missingApproval",
                    "Google may hold what the agent books, because the write permission was not given for: {{names}}. Give it below, or switch anyway.",
                    { names: names(plan.missingApproval) },
                  )}
                </p>
              </Warning>
              {[...credentials].map((c) => (
                <CredentialPermission key={c} entryId={c} />
              ))}
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

// What an existing Google Calendar integration says about its type, with the way to the other one.
export function CalendarSwitchBar({
  legacy,
  dirty,
  onSwitch,
}: {
  legacy: boolean;
  // The switch works on what is saved, and would drop what is not.
  dirty: boolean;
  onSwitch: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="border-border bg-bg-secondary flex flex-col items-start gap-2 rounded-lg border px-3 py-2.5">
      {legacy && <LegacyCalendarNotice />}
      <Button variant="secondary" size="sm" onClick={onSwitch} disabled={dirty}>
        <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
        {legacy
          ? t(
              "integrations.calendarSwitch.toNew",
              "Switch to the new integration",
            )
          : t(
              "integrations.calendarSwitch.toLegacy",
              "Go back to the legacy integration",
            )}
      </Button>
      {dirty && (
        <p className="text-text-muted text-xs">
          {t(
            "integrations.calendarSwitch.saveFirst",
            "Save or discard your changes before switching.",
          )}
        </p>
      )}
    </div>
  );
}
