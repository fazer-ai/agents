import type { TFunction } from "i18next";
import { AlertTriangle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  CodeEditor,
  FormField,
  HelpPopover,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  Skeleton,
  Switch,
  scopeKeyLabel,
  Textarea,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { useProactiveInUse } from "@/client/hooks/useProactiveInUse";
import { api } from "@/client/lib/api";
import { SANDBOX_CODE_MAX_CHARS } from "@/graph/tools/code-sandbox-limits";
import { normalizeToolName } from "@/graph/tools/toolName";
import {
  type CodeSyntaxWarning,
  checkCodeToolSyntax,
} from "@/lib/code-tool-syntax";
import {
  type AiFieldRow,
  AiFieldsPanel,
  aiFieldsFromSchema,
  schemaFromAiFields,
  testFieldsFrom,
} from "./AiFieldsPanel";
import {
  CodeToolTestModal,
  type CodeToolTestTarget,
} from "./CodeToolTestModal";

// Create/edit an operator-authored code tool: a JavaScript function body the agent calls with typed
// arguments, the sibling of ToolEditModal for the kind whose "wiring" is code. The model only ever
// supplies arguments; the operator owns the label, description, input schema and body. The
// identifier is derived from the label by `normalizeToolName`, like an HTTP tool's, so it is shown
// live and never typed. Invalid code is SAVED with a WARNING (lib/code-tool-syntax.ts) and fails at
// call time, so the warning never disables Save and a half-typed body can always be saved.

// The row this modal edits comes from the GET-BY-ID, not from the list: the list does not carry the
// body (it is up to 20k characters per row and nothing browsing a list reads it), and the body is
// exactly what this form is for. Derived from the treaty either way; never hand-mirrored
// (docs/eden-treaty.md).
type CodeToolData = Awaited<
  ReturnType<ReturnType<(typeof api.api.v1)["code-tools"]>["get"]>
>["data"];
export type CodeTool = NonNullable<CodeToolData>["tool"];

// The list's row, which is the same thing without the body: what a merged Tools list renders.
type CodeToolsData = Awaited<
  ReturnType<(typeof api.api.v1)["code-tools"]["get"]>
>["data"];
export type CodeToolListed = NonNullable<CodeToolsData>["tools"][number];

// A starter body that shows the contract at a glance; the operator replaces it. Empty would do (Save
// gates on non-empty code), but the shape is the thing a first-time author most needs to see. Its
// comments are the first text an author reads, so they are TRANSLATED; the code around them is not.
export function starterCode(t: TFunction): string {
  // One line: the key that opens the completion list, the one thing the editor cannot reveal.
  // What `input` and `context` hold is in that list, in the `?` beside the field, and in the
  // completions' descriptions, not in a body the author is about to delete.
  const hint = t(
    "codeTools.starterHint",
    "{{hotkey}} lists the variables available here.",
    { hotkey: scopeKeyLabel() },
  );
  return `// ${hint}\nreturn { ok: true };\n`;
}

function emptyForm(t: TFunction) {
  return {
    label: "",
    description: "",
    aiFields: [] as AiFieldRow[],
    code: starterCode(t),
    silenceTruncationAlert: false,
    sensitive: false,
  };
}

type CodeToolForm = ReturnType<typeof emptyForm>;

// The stored tool into the form the modal edits. Pure over its argument (tested).
export function formFromCodeTool(tool: CodeTool): CodeToolForm {
  return {
    label: tool.label,
    description: tool.description,
    aiFields: aiFieldsFromSchema(
      (tool.inputSchema ?? {}) as Record<string, unknown>,
    ),
    code: tool.code,
    silenceTruncationAlert: tool.silenceTruncationAlert,
    sensitive: tool.sensitive,
  };
}

// The body this modal writes, from the form it renders. ONE function, because a refusal is matched
// against it too: `capture` compares what was SENT with what the inputs hold NOW, and two spellings
// of "the payload" would disagree about a field nobody edited. The identifier is always derived from
// the label (single source of truth), exactly as an HTTP tool's name is.
export function payloadOfCodeTool(form: CodeToolForm) {
  return {
    name: normalizeToolName(form.label.trim()),
    label: form.label.trim(),
    description: form.description.trim(),
    inputSchema: schemaFromAiFields(form.aiFields),
    code: form.code,
    silenceTruncationAlert: form.silenceTruncationAlert,
    sensitive: form.sensitive,
    // No `enabled` here, and its absence is the point. Which agents may call the tool is decided by
    // the GRANT, on the agent, which is the whole control the console offers for the HTTP tool this
    // kind is the sibling of (`payloadOf` in ToolEditModal sends no `enabled` either). Sending the
    // value this form READ would be worse than not offering the switch: a save that never touched
    // the field would revert an `enabled: false` written over MCP while the modal sat open. The
    // column stays and everything that reads it stays with it — the assembly skips a disabled row,
    // a bundle carries the flag, the list badges it, MCP writes it. What it does not get is a door
    // in this modal that its sibling does not have.
  };
}

// The server's own names for what this modal renders, which are the keys of the body above. `name`
// is derived from the label rather than typed, so a refusal about it is marked on the label — the
// input the operator can actually change.
const CODE_TOOL_FIELDS = [
  "name",
  "label",
  "description",
  "inputSchema",
  "code",
] as const;

function warningTextsOf(warnings: CodeSyntaxWarning[], t: TFunction): string[] {
  return warnings.map((w) => warningTextOf(w, t));
}

// One static warning of the body, in words. Read twice — under the code field while typing, and in the toast the
// save answers with — and written once, because the two have to say the same thing.
function warningTextOf(warning: CodeSyntaxWarning, t: TFunction): string {
  if (warning.kind === "proactiveRead") {
    return t(
      "codeTools.proactiveReadWarning",
      "Line {{line}}: name the field, as in context.proactive.order_id. The code only receives the fields it names.",
      { line: warning.line },
    );
  }
  return warning.kind === "syntax"
    ? t(
        "codeTools.syntaxWarning",
        "Line {{line}}, column {{column}}: {{message}}",
        {
          line: warning.line,
          column: warning.column,
          message: warning.message,
        },
      )
    : t(
        "codeTools.noReturnWarning",
        "The code never returns a value; the agent would receive undefined.",
      );
}

export function CodeToolEditModal({
  modal,
  onSaved,
  sharedNotice,
}: {
  modal: ModalController<{ id?: string }>;
  onSaved?: (saved: { id: string; name: string }, isNew: boolean) => void;
  sharedNotice?: boolean;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [form, setForm] = useState(() => emptyForm(t));
  const silenceClipId = useId();
  const sensitiveId = useId();
  // The CURRENT form, readable from inside a request that started before it: the operator can type
  // during the save, and a refusal about a value they have already replaced belongs in the banner
  // rather than under a box that no longer holds it.
  const formRef = useRef(form);
  formRef.current = form;
  const [saving, setSaving] = useState(false);
  const [loadingForm, setLoadingForm] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // The static syntax warnings for the body: computed on a debounce while the operator types, and
  // replaced by the server's own on save. The two are the SAME check (lib/code-tool-syntax.ts), so
  // they cannot disagree; the warning is advisory and never disables Save.
  const [syntaxWarnings, setSyntaxWarnings] = useState<CodeSyntaxWarning[]>([]);
  const baselineRef = useRef<string | null>(null);
  // Identity of the current opening, so an answer from the previous one can be recognized and
  // dropped (see the open handler).
  const sessionRef = useRef<object | null>(null);
  const testModal = useModalController<CodeToolTestTarget>();
  const proactiveInUse = useProactiveInUse(modal);

  const editId = modal.payload?.id;

  const refusal = useFieldRefusal(modal.isOpen ? [...CODE_TOOL_FIELDS] : []);
  // What the inputs hold right now, in the server's vocabulary. The marks are keyed by VALUE, so
  // this has to be the same function the save sends.
  const current = payloadOfCodeTool(form);

  useOnModalOpen(modal, () => {
    // The component outlives the dialog, so a mark from the last session is still held here.
    refusal.clear();
    setFormError(null);
    setLoadError(false);
    setSyntaxWarnings([]);
    // NOTE: A save from a previous opening may still be out, and its `finally` is fenced to that opening,
    // so it can no longer clear the flag this one reads.
    setSaving(false);
    const payloadId = modal.payload?.id;
    // This opening, told apart from the next one. The GET below outlives the dialog it was started
    // for: close it while the request is out, reopen on another tool (or on create), and the old
    // answer would fill THIS form and clear its loading state — and Save would then patch the new
    // id with the old tool's contents.
    const session = {};
    sessionRef.current = session;
    const mine = () => sessionRef.current === session;
    if (payloadId) {
      baselineRef.current = null;
      setLoadingForm(true);
      void (async () => {
        try {
          const { data, error } = await api.api.v1["code-tools"]({
            id: payloadId,
          }).get();
          if (!mine()) return;
          if (error || !data) {
            setLoadError(true);
            return;
          }
          const initial = formFromCodeTool(data.tool);
          setForm(initial);
          baselineRef.current = JSON.stringify(initial);
          // Checked HERE and not only by the effect below: the effect is keyed on the body's text,
          // and reopening the same tool installs the same text after this handler cleared the
          // warnings — so it would not rerun, and a body that does not parse would look clean until
          // the operator typed into it.
          void checkCodeToolSyntax(initial.code).then((w) => {
            if (mine()) setSyntaxWarnings(w);
          });
        } catch {
          if (mine()) setLoadError(true);
        } finally {
          if (mine()) setLoadingForm(false);
        }
      })();
    } else {
      // NOTE: Reset here too: the session token drops the previous opening's answer, so that answer can
      // no longer clear this flag. Every state this handler sets belongs to THIS opening.
      setLoadingForm(false);
      const initial = emptyForm(t);
      setForm(initial);
      baselineRef.current = JSON.stringify(initial);
    }
    // The test dialog belongs to the tool session that opened it, so closing the editor takes it with
    // it (docs/modals.md, "parent close invalidates nested state"). Dropping the session token is
    // the same rule for the load in flight: whatever it answers belongs to a dialog that is gone.
    return () => {
      sessionRef.current = null;
      testModal.close();
    };
  });

  // The static check on a debounce: the parse is cheap but re-running it on every keystroke of a
  // 300-line body is not, and the offer only has to be right once the operator pauses. Same module
  // the server runs on save, so the warning the operator sees while typing is the one that will be
  // stored.
  useEffect(() => {
    // Only while the dialog is OPEN. This component stays mounted on the Tools page and the agent
    // editor, and the empty form starts with the starter body — so without this, merely visiting
    // either page downloads the parser chunk and parses a body nobody is editing.
    if (!modal.isOpen) return;
    const code = form.code;
    if (!code.trim()) {
      setSyntaxWarnings([]);
      return;
    }
    let cancelled = false;
    const id = setTimeout(() => {
      void checkCodeToolSyntax(code).then((w) => {
        if (!cancelled) setSyntaxWarnings(w);
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [form.code, modal.isOpen]);

  async function save() {
    // The opening this save belongs to. Dismissal is blocked while the request is out (`busy` on the
    // Modal below), so this is defence in depth rather than the only guard. Every
    // continuation reached after the await still checks it, `finally` included: `setSaving(false)`
    // belonging to a previous opening would leave the reopened form disabled with nothing running,
    // for as long as the first request takes to answer (docs/modals.md).
    const session = sessionRef.current;
    setFormError(null);
    const payload = payloadOfCodeTool(form);
    setSaving(true);
    const fallback = t("codeTools.saveError", "Could not save.");
    const held = (e: unknown) =>
      refusal.capture(e, fallback, payload, payloadOfCodeTool(formRef.current));
    try {
      const { data, error: err } = editId
        ? await api.api.v1["code-tools"]({ id: editId }).patch(payload)
        : await api.api.v1["code-tools"].post(payload);
      if (err || !data) {
        if (sessionRef.current === session) setFormError(held(err));
        return;
      }
      // NOTE: Dismissed and reopened while this was out: the row was written, and it is the CALLER's list
      // that has to hear about it, not the dialog now on screen.
      if (sessionRef.current !== session) {
        onSaved?.({ id: data.tool.id, name: data.tool.name }, !editId);
        return;
      }
      refusal.clear();
      // The server's own warnings replace the client's — the same check, so this only makes the
      // agreement explicit.
      setSyntaxWarnings(data.warnings);
      // ...but the dialog closes on the next line and the next opening clears that state, so a
      // warning the operator never saw (they saved before the 300 ms debounce drew it) would be
      // lost behind a plain "saved". It is the one thing they need to know about this save: the
      // body was stored as written and will fail when the agent calls it. So it goes in the toast.
      const saveWarning = warningTextsOf(data.warnings, t).join(" ");
      if (saveWarning) {
        showToast(
          t("codeTools.savedWithWarning", "Code tool saved. {{warning}}", {
            warning: saveWarning,
          }),
          "warning",
        );
      } else {
        showToast(t("codeTools.saved", "Code tool saved."), "success");
      }
      modal.close();
      onSaved?.({ id: data.tool.id, name: data.tool.name }, !editId);
    } catch (e) {
      // Same rule as the branch above: a transport failure of a save whose dialog is gone has
      // nowhere to land, and would mark the form the operator has open now.
      if (sessionRef.current === session) setFormError(held(e));
    } finally {
      if (sessionRef.current === session) setSaving(false);
    }
  }

  function openTest() {
    const payload = payloadOfCodeTool(form);
    testModal.open({
      definition: {
        name: payload.name,
        inputSchema: payload.inputSchema,
        code: payload.code,
      },
      aiFields: testFieldsFrom(payload.inputSchema),
    });
  }

  // Unique field names are a real gate (the schema keys collapse otherwise); everything else that is
  // wrong with the body is a WARNING, saved either way. So Save is off only when a required field is
  // blank or two AI fields share a name.
  const trimmedNames = form.aiFields.map((f) => f.name.trim()).filter(Boolean);
  const duplicateNames = new Set(trimmedNames).size !== trimmedNames.length;
  const valid =
    !loadingForm &&
    !loadError &&
    !!form.label.trim() &&
    !!form.description.trim() &&
    !!form.code.trim() &&
    !duplicateNames;

  const isDirty =
    baselineRef.current !== null &&
    JSON.stringify(form) !== baselineRef.current;

  // The static warnings the body produces: a parse error with its line and column, or a body that never
  // returns and a read of the message's data that names no field. Rendered as a SIBLING under the code field, never inside its FormField,
  // whose description shares a slot with its error (docs/ui.md).
  const warningTexts = warningTextsOf(syntaxWarnings, t);

  return (
    <>
      <Modal
        modal={modal}
        size="lg"
        unsavedChanges={isDirty}
        // NO WAY OUT WHILE THE SAVE IS IN FLIGHT, the rule the test modal beside this one follows
        // and for a reason of the same shape (docs/modals.md): dismissing mid-request and reopening
        // offers a second Save for a write that is already on its way, and the operator reads the
        // second one's `codeToolNameTaken` as a name conflict with someone else's tool.
        busy={saving}
        title={
          editId
            ? t("codeTools.editTitle", "Edit code tool")
            : t("codeTools.addTitle", "New code tool")
        }
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-error text-xs">{formError}</span>
            <div className="flex gap-2">
              <ModalCancelButton disabled={saving} />
              <Button onClick={save} loading={saving} disabled={!valid}>
                {t("common.save", "Save")}
              </Button>
            </div>
          </div>
        }
      >
        {loadingForm ? (
          <div className="flex flex-col gap-3" role="status">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : loadError ? (
          <p className="text-error text-sm">
            {t("codeTools.loadError", "Could not load this code tool.")}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {sharedNotice && editId && (
              <div className="border-warning bg-warning-soft text-text-primary flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                <AlertTriangle
                  className="text-warning mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {t(
                    "codeTools.sharedNotice",
                    "This is a shared code tool. Changes affect every agent that uses it.",
                  )}
                </span>
              </div>
            )}
            <FormField
              label={t("codeTools.name", "Display name")}
              required
              description={t(
                "codeTools.nameHint",
                "How the tool is shown in the console. Spaces and accents are allowed; the identifier the AI calls is derived from it automatically.",
              )}
              error={
                refusal.at("label", current.label) ??
                refusal.at("name", current.name)
              }
            >
              <Input
                value={form.label}
                onChange={(e) =>
                  setForm((f) => ({ ...f, label: e.target.value }))
                }
                placeholder={t("codeTools.namePlaceholder", "Look up CPF")}
              />
              {form.label.trim() && (
                <p className="text-text-muted mt-1 flex flex-wrap items-center gap-1 text-xs">
                  <span>{t("codeTools.identifierPreview", "Identifier:")}</span>
                  <code className="bg-bg-tertiary rounded px-1 py-0.5 font-mono">
                    {normalizeToolName(form.label)}
                  </code>
                </p>
              )}
            </FormField>

            <FormField
              label={t("codeTools.description", "Description")}
              required
              description={t(
                "codeTools.descriptionHint",
                "What the tool answers and when to call it. The agent reads this to decide, so it is required.",
              )}
              error={refusal.at("description", current.description)}
            >
              <Textarea
                value={form.description}
                onChange={(e) =>
                  setForm((f) => ({ ...f, description: e.target.value }))
                }
                rows={2}
                maxLength={2000}
                placeholder={t(
                  "codeTools.descriptionPlaceholder",
                  "e.g. Check whether a CPF is valid before quoting.",
                )}
              />
            </FormField>

            <FormField
              error={refusal.at("inputSchema", current.inputSchema)}
              label={t("codeTools.inputs", "Arguments")}
              group
              description={t(
                "codeTools.inputsHint",
                "The arguments the agent fills in. The body reads them as `input.<name>`.",
              )}
            >
              <AiFieldsPanel
                value={form.aiFields}
                onChange={(aiFields) => setForm((f) => ({ ...f, aiFields }))}
              />
              {duplicateNames && (
                <p className="text-error text-xs">
                  {t(
                    "codeTools.duplicateNames",
                    "Two arguments share a name. Give each one a distinct name.",
                  )}
                </p>
              )}
            </FormField>

            <FormField
              label={
                // `inline-flex`, not `flex`: FormField appends the required `*` as a SIBLING of
                // this node, and a block-level label pushes it onto its own line.
                <span className="inline-flex items-center gap-1.5 align-middle">
                  {t("codeTools.code", "Code")}
                  <HelpPopover
                    label={t("codeTools.code", "Code")}
                    content={t(
                      "codeTools.codeHelp",
                      "The body of a JavaScript function the agent calls. `input` holds the arguments you declared above; `context` the conversation's values. Type `input.` or `context.`, or press {{hotkey}}, to list what is available with each type and whether it can be absent. Answer with `return`.\n\nWhatever you return is rendered as JSON for the agent, and console.log output comes back with it. TIMEZONE, NOW_LOCAL and Date run in the agent's zone.\n\nThere is no network, no imports and no async: a returned promise is an error. A run gets 1000 ms and 32 MB; a throw or a limit is a failure, a returned value is a result. Invalid code is still saved and fails when the agent calls it.",
                      { hotkey: scopeKeyLabel() },
                    )}
                  />
                </span>
              }
              group
              required
              error={refusal.at("code", current.code)}
            >
              <CodeEditor
                value={form.code}
                onChange={(code) => setForm((f) => ({ ...f, code }))}
                // NOTE: the names as they stand in the panel above, so `input.` completes to an
                // argument the operator renamed a second ago, not the one that was last saved.
                argumentNames={trimmedNames}
                offersProactive={
                  proactiveInUse || /\bproactive\b/.test(form.code)
                }
                maxLength={SANDBOX_CODE_MAX_CHARS}
                placeholder={starterCode(t)}
                aria-label={t("codeTools.code", "Code")}
              />
            </FormField>
            {warningTexts.map((text) => (
              <p key={text} className="text-warning -mt-2 text-xs">
                {text}
              </p>
            ))}

            <div className="-mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <Button
                variant="secondary"
                size="sm"
                disabled={!form.code.trim() || duplicateNames}
                onClick={openTest}
              >
                {t("codeTools.testOpen", "Test")}
              </Button>
              <span className="text-text-secondary text-xs">
                {t(
                  "codeTools.testOpenHint",
                  "Runs it once with arguments you supply, and shows what the agent would receive.",
                )}
              </span>
            </div>

            <div className="border-border flex items-center justify-between gap-3 rounded-md border p-3">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor={silenceClipId}
                  data-clickable="true"
                  className="text-text-primary text-sm"
                >
                  {t(
                    "codeTools.silenceTruncationAlert",
                    "Don't alert when the result is cut",
                  )}
                </label>
                <HelpPopover
                  content={t(
                    "codeTools.silenceTruncationAlertHelp",
                    "Turn this on when the cut is expected, like a list that always returns more than the agent reads.\n\nThe cut is still recorded in the logs, as information, and no longer reaches the alert channels.\n\nAn error thrown by the code, or a limit, still alerts.",
                  )}
                  label={t(
                    "codeTools.silenceTruncationAlert",
                    "Don't alert when the result is cut",
                  )}
                />
              </div>
              <Switch
                id={silenceClipId}
                checked={form.silenceTruncationAlert}
                onCheckedChange={(v) =>
                  setForm((f) => ({ ...f, silenceTruncationAlert: v }))
                }
              />
            </div>
            <div className="border-border flex items-center justify-between gap-3 rounded-md border p-3">
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor={sensitiveId}
                  data-clickable="true"
                  className="text-text-primary text-sm"
                >
                  {t(
                    "codeTools.sensitive",
                    "Sensitive data: don't record arguments or result",
                  )}
                </label>
                <HelpPopover
                  content={t(
                    "codeTools.sensitiveHelp",
                    "Turn this on when the tool sends or receives personal data that must not be stored, like a customer's full name and date of birth.\n\nThe logs keep the call (name, status, duration and size) without its arguments or result, even with tool values logging on. In Langfuse, the call and the replies that read its result are sent redacted, even with content sending on.\n\nThe agent still receives the result as usual.",
                  )}
                  label={t(
                    "codeTools.sensitive",
                    "Sensitive data: don't record arguments or result",
                  )}
                />
              </div>
              <Switch
                id={sensitiveId}
                checked={form.sensitive}
                onCheckedChange={(v) =>
                  setForm((f) => ({ ...f, sensitive: v }))
                }
              />
            </div>
          </div>
        )}
      </Modal>
      <CodeToolTestModal modal={testModal} />
    </>
  );
}
