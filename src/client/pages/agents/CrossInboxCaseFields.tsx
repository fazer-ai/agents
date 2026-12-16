import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FormField,
  Input,
  NumberInput,
  Select,
  SwitchField,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { CARRY_ATTACHMENTS_RANGES } from "@/modules/agents/number-ranges";
import {
  CARRY_ATTACHMENTS_MAX_FILES,
  CARRY_FILE_TYPES,
  type CarryFileType,
  type CarryMode,
  readCarryAttachments,
} from "@/modules/cross-inbox-case/carry-attachments-settings";
import {
  CROSS_INBOX_CASE_ATTRIBUTE_KEY_RE,
  CROSS_INBOX_CASE_NOTE_TEMPLATE_MAX,
  CROSS_INBOX_CASE_OPENING_TEMPLATE_MAX,
  destinationIdentity,
  normalizeCaseLabels,
} from "@/modules/cross-inbox-case/settings";
import { type InboxLabelOption, LabelPicker } from "./LabelPicker";
import {
  type ConditionAttributes,
  ConditionalTemplateField,
} from "./PromptConditions";

// Mirrors agent.settings.crossInboxCase (modules/cross-inbox-case/settings). The inbox is kept
// with the instance it was picked from, because an inbox id only means something inside one Chatwoot
// account.
export interface CrossInboxCaseState {
  targetInboxId: string;
  targetInstanceId: string;
  originLabel: string;
  caseLabels: string[];
  caseAttributeKey: string;
  mergeContacts: boolean;
  resolveOrigin: boolean;
  subjectTemplate: string;
  openingTemplate: string;
  noteTemplate: string;
  // agent.settings.crossInboxCase.carryAttachments, as the reader normalizes it.
  carryMode: CarryMode;
  carryFileTypes: CarryFileType[];
  carryMaxFiles: number;
}

export function readCrossInboxCaseState(raw: unknown): CrossInboxCaseState {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const id = (v: unknown) => (typeof v === "number" ? String(v) : "");
  return {
    targetInboxId: id(o.targetInboxId),
    targetInstanceId: id(o.targetInstanceId),
    originLabel: typeof o.originLabel === "string" ? o.originLabel : "",
    caseLabels: normalizeCaseLabels(o.caseLabels),
    caseAttributeKey:
      typeof o.caseAttributeKey === "string" ? o.caseAttributeKey : "",
    mergeContacts: o.mergeContacts === true,
    resolveOrigin: o.resolveOrigin === true,
    subjectTemplate:
      typeof o.subjectTemplate === "string" ? o.subjectTemplate : "",
    openingTemplate:
      typeof o.openingTemplate === "string" ? o.openingTemplate : "",
    noteTemplate: typeof o.noteTemplate === "string" ? o.noteTemplate : "",
    ...carryState(o.carryAttachments),
  };
}

function carryState(
  raw: unknown,
): Pick<CrossInboxCaseState, "carryMode" | "carryFileTypes" | "carryMaxFiles"> {
  const c = readCarryAttachments(raw);
  return {
    carryMode: c.mode,
    carryFileTypes: c.fileTypes,
    carryMaxFiles: c.maxFiles,
  };
}

// A key the settings write refuses (the reader would replace it with the default). Shared by the
// field's inline error and the Tools save, which checks it before the grants PUT goes out.
export function invalidCaseAttributeKey(s: CrossInboxCaseState): boolean {
  const key = s.caseAttributeKey.trim();
  return key !== "" && !CROSS_INBOX_CASE_ATTRIBUTE_KEY_RE.test(key);
}

export function serializeCrossInboxCase(
  s: CrossInboxCaseState,
): Record<string, unknown> {
  return {
    targetInboxId: s.targetInboxId ? Number(s.targetInboxId) : null,
    targetInstanceId: s.targetInboxId
      ? Number(s.targetInstanceId) || null
      : null,
    originLabel: s.originLabel.trim() || null,
    caseLabels: normalizeCaseLabels(s.caseLabels),
    ...(s.caseAttributeKey.trim()
      ? { caseAttributeKey: s.caseAttributeKey.trim() }
      : {}),
    mergeContacts: s.mergeContacts,
    resolveOrigin: s.resolveOrigin,
    subjectTemplate: s.subjectTemplate.trim() || null,
    openingTemplate: s.openingTemplate.trim() || null,
    noteTemplate: s.noteTemplate.trim() || null,
    carryAttachments: readCarryAttachments({
      mode: s.carryMode,
      fileTypes: s.carryFileTypes,
      maxFiles: s.carryMaxFiles,
    }),
  };
}

type InboxesData = Awaited<
  ReturnType<typeof api.api.v1.chatwoot.inboxes.get>
>["data"];
type Inbox = NonNullable<InboxesData>["inboxes"][number];

// Only an email inbox has a subject. Before the inbox list loads (undefined) a saved template stays
// visible, so it is never edited away unseen.
export function showsSubjectField(
  channelType: string | null | undefined,
  template: string,
): boolean {
  return channelType === undefined
    ? template.trim() !== ""
    : destinationIdentity(channelType) === "email";
}

// A new destination that is not email, or none, drops the subject template, which only an email inbox uses:
// kept, it would still ask the model for a summary nobody reads.
export function withDestination(
  value: CrossInboxCaseState,
  targetInboxId: string,
  targetInstanceId: string,
  channelType: string | null | undefined,
): CrossInboxCaseState {
  const next = { ...value, targetInboxId, targetInstanceId };
  // An inbox the list does not know (undefined) keeps the template, since its channel is unknown.
  const keep =
    targetInboxId !== "" &&
    (channelType === undefined || destinationIdentity(channelType) === "email");
  return keep ? next : { ...next, subjectTemplate: "" };
}

function fileTypeLabel(
  t: (key: string, fallback: string) => string,
  type: CarryFileType,
): string {
  switch (type) {
    case "image":
      return t("editor.crossInboxCase.carryImage", "Images");
    case "file":
      return t("editor.crossInboxCase.carryFile", "Documents");
    case "audio":
      return t("editor.crossInboxCase.carryAudio", "Audio");
    case "video":
      return t("editor.crossInboxCase.carryVideo", "Video");
  }
}

const optionValue = (instanceId: string, inboxId: string | number) =>
  `${instanceId}:${inboxId}`;

export function CrossInboxCaseFields({
  agentId,
  value,
  onChange,
  conditionAttributes,
}: {
  agentId: string;
  value: CrossInboxCaseState;
  onChange: (next: CrossInboxCaseState) => void;
  // What the save judges the texts' conditions against (Data in context). Omitted: any attribute.
  conditionAttributes?: ConditionAttributes;
}) {
  const { t } = useTranslation();
  const conditionScope = useMemo(
    () => ({ attributes: conditionAttributes }),
    [conditionAttributes],
  );
  const [inboxes, setInboxes] = useState<Inbox[]>([]);
  const [labels, setLabels] = useState<InboxLabelOption[]>([]);
  const [multiAccount, setMultiAccount] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLabels([]);
    setMultiAccount(false);
    void (async () => {
      try {
        const { data } = await api.api.v1.chatwoot.labels({ agentId }).get();
        if (!cancelled && data) {
          setLabels(data.labels);
          setMultiAccount(data.accountCount > 1);
        }
      } catch {
        // NOTE: best-effort, the picker still takes a typed label
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await api.api.v1.chatwoot.inboxes.get();
        if (!cancelled && data) setInboxes([...data.inboxes]);
      } catch {
        // NOTE: best-effort, the picker falls back to the saved value alone
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Only inboxes that can START a conversation: Instagram, Facebook, Telegram and Line only answer.
  const eligible = inboxes.filter(
    (ib) => destinationIdentity(ib.channelType) !== null,
  );
  const selected = value.targetInboxId
    ? optionValue(value.targetInstanceId, value.targetInboxId)
    : "";
  const savedMissing =
    selected !== "" &&
    !eligible.some(
      (ib) =>
        optionValue(ib.chatwootInstanceId, ib.chatwootInboxId) === selected,
    );
  const selectedInbox = eligible.find(
    (ib) => optionValue(ib.chatwootInstanceId, ib.chatwootInboxId) === selected,
  );
  const showSubject = showsSubjectField(
    selectedInbox ? selectedInbox.channelType : undefined,
    value.subjectTemplate,
  );
  const label = (ib: Inbox) => {
    const type = ib.channelType ? ib.channelType.replace("Channel::", "") : "";
    return type
      ? `${ib.name} · ${type} #${ib.chatwootInboxId}`
      : `${ib.name} #${ib.chatwootInboxId}`;
  };

  return (
    <>
      <FormField
        label={t("editor.crossInboxCase.inbox", "Destination inbox")}
        description={t(
          "editor.crossInboxCase.inboxHint",
          "The inbox where the case is opened, in the queue of the team.",
        )}
      >
        <Select
          value={selected}
          onChange={(e) => {
            const [instanceId = "", inboxId = ""] = e.target.value.split(":");
            const picked = eligible.find(
              (ib) =>
                optionValue(ib.chatwootInstanceId, ib.chatwootInboxId) ===
                e.target.value,
            );
            onChange(
              withDestination(value, inboxId, instanceId, picked?.channelType),
            );
          }}
        >
          <option value="">
            {t("editor.crossInboxCase.inboxNone", "No inbox (tool off)")}
          </option>
          {eligible.map((ib) => (
            <option
              key={ib.id}
              value={optionValue(ib.chatwootInstanceId, ib.chatwootInboxId)}
            >
              {label(ib)}
            </option>
          ))}
          {savedMissing && (
            <option value={selected}>
              {t("editor.crossInboxCase.inboxSaved", "Saved inbox #{{id}}", {
                id: value.targetInboxId,
              })}
            </option>
          )}
        </Select>
      </FormField>
      {showSubject && (
        <FormField
          label={t("editor.crossInboxCase.subject", "Email subject")}
          description={t(
            "editor.crossInboxCase.subjectHint",
            "Subject of the case's emails. Takes the prompt's variables, such as nome_contato, and resumo, a line the agent writes. Empty uses Chatwoot's default.",
          )}
        >
          <ConditionalTemplateField
            value={value.subjectTemplate}
            onChange={(v) => onChange({ ...value, subjectTemplate: v })}
            scope={conditionScope}
            maxLength={500}
            placeholder="Solicitação de {{nome_contato}}: {{resumo}}"
          />
        </FormField>
      )}
      <FormField
        label={t("editor.crossInboxCase.opening", "Opening message")}
        description={t(
          "editor.crossInboxCase.openingHint",
          "First message the customer gets in the case. Takes the prompt's variables, numero_caso and mensagem, the agent's part (without it, the text is fixed). Not signed. Empty: the agent writes it.",
        )}
      >
        <ConditionalTemplateField
          value={value.openingTemplate}
          onChange={(v) => onChange({ ...value, openingTemplate: v })}
          scope={conditionScope}
          multiline
          rows={5}
          maxLength={CROSS_INBOX_CASE_OPENING_TEMPLATE_MAX}
          placeholder={
            "Olá, {{primeiro_nome}}!\n\nSua solicitação nº {{numero_caso}} foi recebida.\n\n{{mensagem}}"
          }
        />
      </FormField>
      <FormField
        label={t("editor.crossInboxCase.note", "Note on the case")}
        description={t(
          "editor.crossInboxCase.noteHint",
          "The team's private note on the case, in markdown. Takes assunto, motivo, link_origem and the prompt's variables. Empty: the subject as title, a link to the origin and the reason.",
        )}
      >
        <ConditionalTemplateField
          value={value.noteTemplate}
          onChange={(v) => onChange({ ...value, noteTemplate: v })}
          scope={conditionScope}
          multiline
          rows={4}
          maxLength={CROSS_INBOX_CASE_NOTE_TEMPLATE_MAX}
          placeholder={
            "### {{assunto}}\n[Conversa de origem]({{link_origem}})\n\n{{motivo}}"
          }
        />
      </FormField>
      <FormField
        label={t("editor.crossInboxCase.carry", "Customer files on the case")}
        description={t(
          "editor.crossInboxCase.carryHint",
          "Copies the files the customer sent into the case, as one private note after the case note, so the team does not have to ask again. This copies identity documents and receipts into the other inbox.",
        )}
      >
        <Select
          value={value.carryMode}
          aria-label={t(
            "editor.crossInboxCase.carry",
            "Customer files on the case",
          )}
          onChange={(e) =>
            onChange({ ...value, carryMode: e.target.value as CarryMode })
          }
        >
          <option value="off">
            {t("editor.crossInboxCase.carryOff", "Do not copy")}
          </option>
          <option value="attendance">
            {t(
              "editor.crossInboxCase.carryAttendance",
              "Files of the current attendance",
            )}
          </option>
          <option value="conversation">
            {t(
              "editor.crossInboxCase.carryConversation",
              "Every file of the conversation",
            )}
          </option>
        </Select>
      </FormField>
      {value.carryMode !== "off" && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {CARRY_FILE_TYPES.map((type) => (
              <label
                key={type}
                className="text-text-secondary flex items-center gap-1.5 text-xs"
              >
                <input
                  type="checkbox"
                  checked={value.carryFileTypes.includes(type)}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...value.carryFileTypes, type]
                      : value.carryFileTypes.filter((x) => x !== type);
                    // NOTE: the last type cannot be unticked: an empty list reads as the default
                    if (next.length > 0)
                      onChange({ ...value, carryFileTypes: next });
                  }}
                />
                {fileTypeLabel(t, type)}
              </label>
            ))}
          </div>
          <FormField
            label={t("editor.crossInboxCase.carryMax", "Most files per case")}
            description={t(
              "editor.crossInboxCase.carryMaxHint",
              "The newest ones win; the note says how many were left out. From 1 to {{max}}.",
              { max: CARRY_ATTACHMENTS_MAX_FILES },
            )}
          >
            <NumberInput
              range={CARRY_ATTACHMENTS_RANGES.maxFiles}
              value={String(value.carryMaxFiles)}
              onChange={(e) =>
                onChange({
                  ...value,
                  carryMaxFiles: Number(e.target.value) || 1,
                })
              }
            />
          </FormField>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <SwitchField
          checked={value.resolveOrigin}
          onCheckedChange={(v) => onChange({ ...value, resolveOrigin: v })}
          label={t(
            "editor.crossInboxCase.resolveOrigin",
            "Close the origin conversation once the case is open",
          )}
        />
        <p className="text-text-muted text-xs">
          {t(
            "editor.crossInboxCase.resolveOriginHint",
            "Closed after the reply that tells the customer where the case went, and kept open if they write again first. Never on a failed opening.",
          )}
        </p>
      </div>
      <FormField
        label={t("editor.crossInboxCase.originLabel", "Label on the origin")}
        description={t(
          "editor.crossInboxCase.originLabelHint",
          "Written on the conversation the case came from, once the case is open. Leave empty for none.",
        )}
      >
        <Input
          value={value.originLabel}
          onChange={(e) => onChange({ ...value, originLabel: e.target.value })}
          placeholder="caso-aberto"
        />
      </FormField>
      <FormField
        label={t("editor.crossInboxCase.caseLabels", "Labels on the case")}
        group
        description={t(
          "editor.crossInboxCase.caseLabelsHint",
          "Put on every case this tool opens, besides the ones the agent picks, so the case reaches the team's folders. A label the account does not have is left off and reported.",
        )}
      >
        <LabelPicker
          values={value.caseLabels}
          onChange={(v) => onChange({ ...value, caseLabels: v })}
          labels={labels}
          multiAccount={multiAccount}
          ariaLabel={t(
            "editor.crossInboxCase.caseLabels",
            "Labels on the case",
          )}
        />
      </FormField>
      <FormField
        label={t("editor.crossInboxCase.attributeKey", "Case number attribute")}
        description={t(
          "editor.crossInboxCase.attributeKeyHint",
          "The origin conversation's attribute that receives the case's conversation number. Default: case_conversation_id.",
        )}
        error={
          invalidCaseAttributeKey(value)
            ? t(
                "editor.crossInboxCase.attributeKeyInvalid",
                "Use lowercase letters, digits and _, starting with a letter.",
              )
            : null
        }
      >
        <Input
          value={value.caseAttributeKey}
          onChange={(e) =>
            onChange({ ...value, caseAttributeKey: e.target.value })
          }
          placeholder="case_conversation_id"
        />
      </FormField>
      <div className="flex flex-col gap-1.5">
        <SwitchField
          checked={value.mergeContacts}
          onCheckedChange={(v) => onChange({ ...value, mergeContacts: v })}
          label={t(
            "editor.crossInboxCase.merge",
            "Merge contacts when the email belongs to another one",
          )}
        />
        <p className="text-text-muted text-xs">
          {t(
            "editor.crossInboxCase.mergeHint",
            "Off: the case opens on the contact that already has the email. On: the two become one contact, irreversibly, and the other contact's data reaches this agent.",
          )}
        </p>
      </div>
    </>
  );
}
