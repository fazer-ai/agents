import { AlertTriangle, Copy, Megaphone, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  EmptyState,
  FormField,
  Input,
  NumberInput,
  Select,
  Skeleton,
  Textarea,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { readRefusal } from "@/client/lib/fieldRefusal";
import { intRange } from "@/lib/number-range";
import {
  ANSWER_WINDOW_HOURS_MAX,
  PROACTIVE_DESCRIPTION_MAX,
  PROACTIVE_NAME_MAX,
} from "@/modules/proactive-messages/definition";
import {
  ProactiveOptionEditor,
  TapOutcomeBadge,
  useActionChoices,
} from "./ProactiveOptionEditor";
import {
  dispatchStatusVariant,
  emptyProactiveForm,
  examplePayload,
  formFromDefinition,
  formFromTemplate,
  type ProactiveForm,
  type ProactiveInboxView,
  type ProactiveTemplateDef,
  proactiveFormBody,
  proactiveFormReady,
  receptorUrlFor,
  templateKey,
  templateVariables,
  withoutTemplate,
} from "./proactiveMessagesForm";
import {
  type StaleNotice,
  StaleNoticeCard,
  staleNoticeOf,
} from "./StaleNotice";

const ANSWER_WINDOW_RANGE = intRange(1, ANSWER_WINDOW_HOURS_MAX);

type ListData = Awaited<
  ReturnType<(typeof api.api.v1)["proactive-messages"]["get"]>
>["data"];
type Definition = NonNullable<ListData>["proactiveMessages"][number];
type Dispatch = {
  id: string;
  eventId: string;
  status: string;
  reason: string | null;
  createdAt: string | Date;
  taps?: Array<{
    optionText: string;
    outcome: string;
    detail: string | null;
    createdAt: string | Date;
  }>;
};
type GenericIntegration = { id: string; name: string };

// The open form. `updatedAt` is the revision it was filled from, null on a new message. `session` is one
// filling of it: another one draws the form anew.
type Editing = {
  session: string;
  id: string | null;
  updatedAt: string | null;
  form: ProactiveForm;
  // The save was refused because the stored revision is another one.
  stale: boolean;
};

let sessions = 0;
function nextSession(): string {
  sessions += 1;
  return String(sessions);
}

function editingOf(d: Definition): Editing {
  return {
    session: nextSession(),
    id: d.id,
    updatedAt: new Date(d.updatedAt).toISOString(),
    form: formFromDefinition(d),
    stale: false,
  };
}

// Agent editor "Proactive messages" tab (docs/proactive-messages.md): the messages an external system
// fires by key through a GENERIC integration's receptor, each sent as an approved WhatsApp template.
// Self-contained and immediate, like Channels: each definition saves on its own.
export function ProactiveMessagesTab({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const [loading, setLoading] = useState(true);
  const [definitions, setDefinitions] = useState<Definition[]>([]);
  const [inboxes, setInboxes] = useState<ProactiveInboxView[]>([]);
  const [integrations, setIntegrations] = useState<GenericIntegration[]>([]);
  const [editing, setEditing] = useState<Editing | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const reading = useRef(0);
  const [reads, setReads] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // `quiet` keeps what is on screen, an open form included, while the list is read again.
  const load = useCallback(
    async (quiet = false) => {
      reading.current += 1;
      const read = reading.current;
      if (!quiet) setLoading(true);
      try {
        const [list, ibs, ints] = await Promise.all([
          api.api.v1["proactive-messages"].get({ query: { agentId } }),
          api.api.v1["proactive-messages"].inboxes.get({ query: { agentId } }),
          api.api.v1.integrations.instances.get(),
        ]);
        if (list.error) throw list.error;
        if (ibs.error) throw ibs.error;
        // A newer read, made after a later save, is on its way or already in.
        if (read !== reading.current) return;
        setDefinitions(list.data?.proactiveMessages ?? []);
        setReads((n) => n + 1);
        setInboxes((ibs.data?.inboxes ?? []) as ProactiveInboxView[]);
        setIntegrations(
          (ints.data?.instances ?? [])
            .filter((i) => i.catalogType === "GENERIC")
            .map((i) => ({ id: String(i.id), name: i.name })),
        );
      } catch (e) {
        showToast(
          apiErrorMessage(e) ||
            t("proactive.loadError", "Could not load the proactive messages."),
          "error",
        );
      } finally {
        setLoading(false);
      }
    },
    [agentId, showToast, t],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // On the list at once: reading it again asks Chatwoot for the templates, and may take long or fail.
  function putOnList(stored: Definition) {
    setDefinitions((all) =>
      all.some((d) => d.id === stored.id)
        ? all.map((d) => (d.id === stored.id ? stored : d))
        : [...all, stored],
    );
  }

  function update(next: (e: Editing) => Editing | null) {
    setEditing((e) => e && next(e));
  }

  async function save(overwrite = false) {
    if (!editing) return;
    const sent = editing;
    setSaving(true);
    setError(null);
    update((e) => ({ ...e, stale: false }));
    try {
      const body = proactiveFormBody(sent.form);
      const res = sent.id
        ? await api.api.v1["proactive-messages"]({ id: sent.id }).patch({
            ...body,
            ...(sent.updatedAt && !overwrite
              ? { expectedUpdatedAt: sent.updatedAt }
              : {}),
          })
        : await api.api.v1["proactive-messages"].post({ ...body, agentId });
      if (res.error) throw res.error;
      const saved = res.data.proactiveMessage;
      putOnList(saved);
      // What was typed while the save ran is not in it: the form stays open, now over what was saved.
      const typed = editingRef.current?.form !== sent.form;
      update((e) =>
        typed
          ? {
              ...e,
              id: saved.id,
              updatedAt: new Date(saved.updatedAt).toISOString(),
            }
          : null,
      );
      showToast(
        typed
          ? t(
              "proactive.savedTyping",
              "Saved as it was when you clicked. What you typed since is still open, not saved.",
            )
          : t("proactive.saved", "Proactive message saved."),
        "success",
      );
      void load(true);
    } catch (e) {
      if (readRefusal(e)?.field === "expectedUpdatedAt") {
        update((cur) => ({ ...cur, stale: true }));
        // The list too holds the revision just refused, and the next Edit is filled from it.
        void load(true);
      } else
        setError(
          apiErrorMessage(e) ||
            t("proactive.saveError", "Could not save the proactive message."),
        );
    } finally {
      setSaving(false);
    }
  }

  // Swaps the open form for the stored message, dropping what was typed.
  async function reload(id: string) {
    setSaving(true);
    setError(null);
    try {
      const res = await api.api.v1["proactive-messages"]({ id }).get();
      if (res.error) throw res.error;
      setEditing(editingOf(res.data.proactiveMessage));
      void load(true);
    } catch (e) {
      setError(
        apiErrorMessage(e) ||
          t("proactive.loadError", "Could not load the proactive messages."),
      );
    } finally {
      setSaving(false);
    }
  }

  function askDelete(d: Definition) {
    confirm.open({
      title: t("proactive.deleteTitle", "Delete proactive message"),
      message: t(
        "proactive.deleteBody",
        'Delete "{{name}}"? Your system gets "unknown_key" for "{{messageKey}}" from then on, and its dispatch history leaves this screen. Each past dispatch can still be asked about by its event_id.',
        { name: d.name, messageKey: d.key },
      ),
      confirmLabel: t("proactive.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const res = await api.api.v1["proactive-messages"]({
          id: d.id,
        }).delete();
        if (res.error) {
          showToast(
            apiErrorMessage(res.error) ||
              t("proactive.deleteError", "Could not delete it."),
            "error",
          );
          throw res.error;
        }
        await load();
      },
    });
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-3" role="status">
        <span className="sr-only">{t("common.loading", "Loading…")}</span>
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex max-w-2xl flex-col gap-1">
          <h2 className="text-text-primary text-base font-semibold">
            {t("proactive.title", "Proactive messages")}
          </h2>
          <p className="text-text-secondary text-sm">
            {t(
              "proactive.intro",
              "Messages your system fires by key and phone number, sent as an approved WhatsApp template. The agent reads a record of each send and handles the replies.",
            )}
          </p>
        </div>
        {!editing && (
          <Button
            size="sm"
            onClick={() => {
              setError(null);
              setEditing({
                session: nextSession(),
                id: null,
                updatedAt: null,
                form: emptyProactiveForm(inboxes),
                stale: false,
              });
            }}
          >
            <Plus className="size-4" />
            {t("proactive.add", "New proactive message")}
          </Button>
        )}
      </div>

      {editing && (
        <DefinitionForm
          key={editing.session}
          agentId={agentId}
          form={editing.form}
          inboxes={inboxes}
          isNew={editing.id === null}
          saving={saving}
          error={error}
          stale={staleNoticeOf(
            editing.stale && !saving,
            () => void save(true),
            {
              reload: () => {
                if (editing.id) void reload(editing.id);
              },
              clear: () => undefined,
              dismiss: () => update((e) => ({ ...e, stale: false })),
            },
          )}
          onChange={(form) => update((e) => ({ ...e, form }))}
          onCancel={() => setEditing(null)}
          onSave={() => void save()}
        />
      )}

      {definitions.length === 0 && !editing ? (
        <Card>
          <EmptyState
            icon={Megaphone}
            title={t("proactive.emptyTitle", "No proactive messages yet")}
            description={t(
              "proactive.emptyBody",
              "Register a reminder, a notice or a confirmation request your system can fire for a customer.",
            )}
          />
        </Card>
      ) : (
        definitions.map((d) => (
          <DefinitionCard
            // A list read again draws the cards anew, with their dispatches and address.
            key={`${d.id}:${reads}`}
            definition={d}
            integrations={integrations}
            busy={saving}
            onEdit={() => {
              setError(null);
              setEditing(editingOf(d));
            }}
            onDelete={() => askDelete(d)}
          />
        ))
      )}
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

function DefinitionForm({
  agentId,
  form,
  inboxes,
  isNew,
  saving,
  error,
  stale,
  onChange,
  onCancel,
  onSave,
}: {
  agentId: string;
  form: ProactiveForm;
  inboxes: ProactiveInboxView[];
  isNew: boolean;
  saving: boolean;
  error: string | null;
  stale: StaleNotice | null;
  onChange: (f: ProactiveForm) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const { t } = useTranslation();
  const inbox = inboxes.find((i) => i.id === form.inboxId) ?? null;
  const templates: ProactiveTemplateDef[] = inbox?.templates ?? [];
  const chosen =
    templates.find((tp) => templateKey(tp) === form.templateKey) ?? null;
  const variables = chosen ? templateVariables(chosen) : null;
  const choices = useActionChoices(agentId);

  return (
    <Card className="flex flex-col gap-4 p-4">
      <h3 className="text-text-primary text-sm font-semibold">
        {isNew
          ? t("proactive.newTitle", "New proactive message")
          : t("proactive.editTitle", "Edit proactive message")}
      </h3>
      <div className="grid gap-4 md:grid-cols-2">
        <FormField label={t("proactive.name", "Name")} required>
          <Input
            maxLength={PROACTIVE_NAME_MAX}
            value={form.name}
            onChange={(e) => onChange({ ...form, name: e.target.value })}
            placeholder={t("proactive.namePlaceholder", "Appointment reminder")}
          />
        </FormField>
        <FormField
          label={t("proactive.key", "Key")}
          required
          hint={t(
            "proactive.keyHint",
            "What your system sends as message. Unique in the workspace.",
          )}
        >
          <Input
            value={form.key}
            onChange={(e) => onChange({ ...form, key: e.target.value })}
            placeholder="appointment_reminder"
          />
        </FormField>
      </div>

      <FormField label={t("proactive.inbox", "Inbox")} required>
        <Select
          value={form.inboxId}
          onChange={(e) =>
            onChange({ ...withoutTemplate(form), inboxId: e.target.value })
          }
        >
          <option value="">
            {t("proactive.pickInbox", "Pick one of the agent's inboxes")}
          </option>
          {inboxes.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name ?? i.id}
            </option>
          ))}
        </Select>
      </FormField>
      {inbox && !inbox.supportsTemplates && (
        <p className="bg-warning-soft text-warning flex items-start gap-2 rounded-md p-3 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          {t(
            "proactive.inboxUnsupported",
            "This inbox cannot send an approved template. Only an official WhatsApp API inbox can, so every dispatch to this message is refused.",
          )}
        </p>
      )}
      {inbox?.supportsTemplates && !inbox.templatesRead && (
        <p className="bg-warning-soft text-warning rounded-md p-3 text-sm">
          {t(
            "proactive.templatesUnreadable",
            "The inbox's templates could not be read from Chatwoot right now. Try again in a moment.",
          )}
        </p>
      )}

      {inbox?.supportsTemplates && (
        <FormField
          label={t("proactive.template", "Approved template")}
          required
        >
          <Select
            value={form.templateKey}
            onChange={(e) => {
              const tp = templates.find(
                (x) => templateKey(x) === e.target.value,
              );
              onChange(tp ? formFromTemplate(form, tp) : withoutTemplate(form));
            }}
          >
            <option value="">
              {t("proactive.pickTemplate", "Pick a template")}
            </option>
            {templates.map((tp) => (
              <option key={templateKey(tp)} value={templateKey(tp)}>
                {tp.name} ({tp.language})
              </option>
            ))}
          </Select>
        </FormField>
      )}

      {chosen && variables && (
        <div className="flex flex-col gap-3">
          {chosen.body && (
            <p className="bg-bg-tertiary text-text-secondary rounded-md p-3 text-sm whitespace-pre-wrap">
              {chosen.body}
            </p>
          )}
          {(["header", "body"] as const).map((part) =>
            variables[part].map((name, i) => (
              <FormField
                key={`${part}-${name}`}
                label={t("proactive.variable", "Variable {{name}}", {
                  name: `{{${name}}}`,
                })}
                hint={t(
                  "proactive.variableHint",
                  "The field of the dispatch data that fills it.",
                )}
                required
              >
                <Input
                  value={
                    (part === "body" ? form.bodyFields : form.headerFields)[
                      i
                    ] ?? ""
                  }
                  onChange={(e) => {
                    const list = [
                      ...(part === "body"
                        ? form.bodyFields
                        : form.headerFields),
                    ];
                    list[i] = e.target.value;
                    onChange(
                      part === "body"
                        ? { ...form, bodyFields: list }
                        : { ...form, headerFields: list },
                    );
                  }}
                  placeholder={
                    (part === "body"
                      ? chosen.examples.body
                      : chosen.examples.header)[i]
                      ? `ex.: ${(part === "body" ? chosen.examples.body : chosen.examples.header)[i]}`
                      : undefined
                  }
                />
              </FormField>
            )),
          )}
          {chosen.buttons.map((b, i) =>
            b.type === "URL" && b.url?.includes("{{") ? (
              <FormField
                key={`button-${b.text}`}
                label={t("proactive.urlButton", "Link of button {{text}}", {
                  text: b.text,
                })}
                hint={t(
                  "proactive.urlButtonHint",
                  "The field that ends the button's address.",
                )}
                required
              >
                <Input
                  value={form.buttonFields[i] ?? ""}
                  onChange={(e) => {
                    const list = [...form.buttonFields];
                    list[i] = e.target.value;
                    onChange({ ...form, buttonFields: list });
                  }}
                />
              </FormField>
            ) : null,
          )}
          {form.options.length > 0 && (
            <FormField
              group
              label={t("proactive.options", "Options")}
              hint={t(
                "proactive.optionsHint",
                "One per button. Each is left to the agent or runs a fixed action. Typing the button's text instead of tapping it always reaches the agent.",
              )}
            >
              <ul className="flex flex-col gap-2">
                {form.options.map((o) => (
                  <ProactiveOptionEditor
                    key={o.index}
                    agentId={agentId}
                    option={o}
                    choices={choices}
                    onChange={(next) =>
                      onChange({
                        ...form,
                        options: form.options.map((x) =>
                          x.index === next.index ? next : x,
                        ),
                      })
                    }
                  />
                ))}
              </ul>
            </FormField>
          )}
        </div>
      )}

      <FormField
        label={t(
          "proactive.description",
          "What it is and how to act on replies",
        )}
        hint={t(
          "proactive.descriptionHint",
          "The agent reads this in the record of each send.",
        )}
      >
        <Textarea
          rows={3}
          maxLength={PROACTIVE_DESCRIPTION_MAX}
          value={form.description}
          onChange={(e) => onChange({ ...form, description: e.target.value })}
        />
      </FormField>
      <FormField
        label={t("proactive.answerWindow", "Answer window (hours)")}
        hint={t(
          "proactive.answerWindowHint",
          "How long a reply still counts as an answer to a send. Default 168 (7 days).",
        )}
      >
        <NumberInput
          range={ANSWER_WINDOW_RANGE}
          value={form.answerWindowHours}
          onChange={(e) =>
            onChange({ ...form, answerWindowHours: e.target.value })
          }
        />
      </FormField>

      {error && <p className="text-error text-sm">{error}</p>}
      <StaleNoticeCard
        notice={stale}
        message={t(
          "proactive.staleNotice",
          "This message was changed by someone else while you were editing it, and nothing was saved. Reload brings their version and drops what you typed. Save anyway puts yours in its place.",
        )}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          {t("proactive.cancel", "Cancel")}
        </Button>
        <Button
          size="sm"
          onClick={onSave}
          loading={saving}
          disabled={!proactiveFormReady(form, inbox)}
        >
          {t("proactive.save", "Save")}
        </Button>
      </div>
    </Card>
  );
}

function DefinitionCard({
  definition: d,
  integrations,
  busy,
  onEdit,
  onDelete,
}: {
  definition: Definition;
  integrations: GenericIntegration[];
  // A save or a reload is running: its form is the one on screen until it ends.
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [dispatches, setDispatches] = useState<Dispatch[] | null>(null);
  const [integrationId, setIntegrationId] = useState(integrations[0]?.id ?? "");
  const [fetchedUrl, setFetchedUrl] = useState<{
    integrationId: string;
    url: string | null;
  } | null>(null);
  const receptorUrl = receptorUrlFor(fetchedUrl, integrationId);
  const urlPending =
    integrationId !== "" && fetchedUrl?.integrationId !== integrationId;

  useEffect(() => {
    let live = true;
    void api.api.v1["proactive-messages"]({ id: d.id })
      .dispatches.get({ query: { limit: 10 } })
      .then((res) => {
        if (live) setDispatches((res.data?.dispatches ?? []) as Dispatch[]);
      });
    return () => {
      live = false;
    };
  }, [d.id]);

  useEffect(() => {
    if (!integrationId) return;
    let live = true;
    void api.api.v1.integrations
      .instances({ id: integrationId })
      .get()
      .then((res) => {
        if (live)
          setFetchedUrl({
            integrationId,
            url: res.data?.integration.inboundUrl ?? null,
          });
      });
    return () => {
      live = false;
    };
  }, [integrationId]);

  const payload = useMemo(
    () => (d.template ? examplePayload(d.key, d.template) : null),
    [d.key, d.template],
  );

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-text-primary font-medium">{d.name}</span>
            <code className="bg-bg-tertiary text-text-secondary rounded px-1.5 py-0.5 text-xs">
              {d.key}
            </code>
            {!d.inboxSupportsTemplates && (
              <Badge variant="warning">
                {t("proactive.cannotSend", "Inbox cannot send templates")}
              </Badge>
            )}
          </div>
          {d.template && (
            <span className="text-text-muted text-xs">
              {d.template.name} ({d.template.language})
            </span>
          )}
        </div>
        <div className="flex gap-1">
          <Button
            variant="secondary"
            size="sm"
            onClick={onEdit}
            disabled={busy}
          >
            {t("proactive.edit", "Edit")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onDelete}
            disabled={busy}
            aria-label={t("proactive.delete", "Delete")}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      </div>

      {payload && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-text-secondary text-xs font-medium">
              {t("proactive.example", "How your system fires it")}
            </span>
            <div className="flex items-center gap-2">
              {integrations.length > 1 && (
                <Select
                  value={integrationId}
                  onChange={(e) => setIntegrationId(e.target.value)}
                  wrapperClassName="w-48"
                  aria-label={t("proactive.integration", "Integration")}
                >
                  {integrations.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                    </option>
                  ))}
                </Select>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={urlPending}
                onClick={() => {
                  void navigator.clipboard?.writeText(
                    [
                      receptorUrl ? `POST ${receptorUrl}` : null,
                      JSON.stringify(payload, null, 2),
                    ]
                      .filter(Boolean)
                      .join("\n\n"),
                  );
                  showToast(t("proactive.copied", "Copied."), "success");
                }}
              >
                <Copy className="size-4" />
                {t("proactive.copy", "Copy")}
              </Button>
            </div>
          </div>
          {urlPending ? (
            <div role="status">
              <span className="sr-only">{t("common.loading", "Loading…")}</span>
              <Skeleton className="h-4 w-full" />
            </div>
          ) : receptorUrl ? (
            <code className="text-text-secondary text-xs break-all">
              {`POST ${receptorUrl}`}
            </code>
          ) : (
            <p className="text-text-muted text-xs">
              {integrations.length === 0
                ? t(
                    "proactive.noIntegration",
                    "Create a Generic integration under Integrations to get the address your system posts to. Its signature authenticates every call.",
                  )
                : t(
                    "proactive.noUrl",
                    "This integration has no readable address. Rotate its token under Integrations.",
                  )}
            </p>
          )}
          <pre className="bg-bg-tertiary text-text-primary overflow-x-auto rounded-md p-3 text-xs">
            {JSON.stringify(payload, null, 2)}
          </pre>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <span className="text-text-secondary text-xs font-medium">
          {t("proactive.recent", "Recent dispatches")}
        </span>
        {dispatches === null ? (
          <Skeleton className="h-8 w-full" />
        ) : dispatches.length === 0 ? (
          <span className="text-text-muted text-xs">
            {t("proactive.noDispatches", "Nothing fired yet.")}
          </span>
        ) : (
          <ul className="flex flex-col gap-1">
            {dispatches.map((x) => (
              <li
                key={x.id}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                <Badge variant={dispatchStatusVariant(x.status)}>
                  {x.status}
                </Badge>
                <code className="text-text-secondary">{x.eventId}</code>
                <span className="text-text-muted">
                  {new Date(x.createdAt).toLocaleString(i18n.language)}
                </span>
                {x.reason && <span className="text-error">{x.reason}</span>}
                {(x.taps ?? []).map((tap) => (
                  <span
                    key={`${tap.optionText}:${String(tap.createdAt)}`}
                    className="text-text-secondary flex basis-full flex-wrap items-center gap-1.5 pl-2"
                  >
                    {t("proactive.tapOn", 'Tapped "{{option}}"', {
                      option: tap.optionText,
                    })}
                    <TapOutcomeBadge outcome={tap.outcome} />
                    {tap.outcome === "failed" && tap.detail && (
                      <span className="text-error">{tap.detail}</span>
                    )}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
