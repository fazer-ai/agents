import {
  Check,
  ChevronDown,
  Code2,
  FileText,
  Loader2,
  type LucideIcon,
  Pencil,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  Table2,
  Webhook,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Dropdown,
  FormField,
  Input,
  Select,
  SelectableCard,
  SwitchField,
  Textarea,
  ToolArgPills,
  useModalController,
  useToast,
} from "@/client/components";
import { ServiceLogo } from "@/client/components/icons/ServiceLogo";
import {
  type DiscoveredMcpTool,
  McpServerInstructions,
  McpToolArgs,
} from "@/client/components/mcp/DiscoveredMcpTools";
import {
  ChatwootTargetsWarning,
  useChatwootTargets,
} from "@/client/hooks/useChatwootTargets";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { nativeToolMeta } from "@/client/lib/nativeTools";
import {
  toolpackToolMeta,
  withToolpackArgNotes,
} from "@/client/lib/toolpackTools";
import { cn } from "@/client/lib/utils";
import { CodeToolEditModal } from "@/client/pages/resources/CodeToolEditModal";
import {
  TableModal,
  type TableModalPayload,
} from "@/client/pages/resources/data-tables/TableModal";
import {
  DocumentStarterModal,
  type Starter,
  starterLocaleOf,
} from "@/client/pages/resources/documents/DocumentStarterModal";
import {
  type DocumentTemplate,
  DocumentTemplateModal,
  type TemplateModalPayload,
} from "@/client/pages/resources/documents/DocumentTemplateModal";
import { IntegrationEditModal } from "@/client/pages/resources/IntegrationEditModal";
import { McpEditModal } from "@/client/pages/resources/McpEditModal";
import { ToolEditModal } from "@/client/pages/resources/ToolEditModal";
import { TOOL_INSTRUCTIONS_MAX } from "@/modules/agents/text-caps";
import { DECISION_ACTION_TOOLS } from "@/modules/decisions/config";
import { FieldSize, SourceTokens, ToolTokens } from "./CallFloor";
import {
  ConversationPriorityFields,
  type ConversationPriorityState,
} from "./ConversationPriorityFields";
import {
  CrossInboxCaseFields,
  type CrossInboxCaseState,
} from "./CrossInboxCaseFields";
import { nativeToolAnchor } from "./editorTabs";
import { HandoffDestinationsFields } from "./HandoffDestinationsFields";
import type { ConditionAttributes } from "./PromptConditions";
import {
  ResolveConversationFields,
  type ResolveConversationState,
} from "./ResolveConversationFields";
import {
  SendImageFields,
  type SendImageState,
  sendImageHasNoHost,
} from "./SendImageFields";
import type {
  GrantState,
  HandoffUiState,
  ToolCatalog,
  ToolRefusals,
} from "./types";
import {
  hasWritableAttributes,
  WritableAttributesFields,
  type WritableAttributesState,
} from "./WritableAttributesFields";

// Service-logo adapters so a toolpack integration shows its brand mark in the SelectableCard's
// `icon` slot (which expects a LucideIcon). Module-level → stable identity (no remount per render).
const AsaasLogo = ((p: { className?: string }) => (
  <ServiceLogo service="asaas" className={p.className} />
)) as unknown as LucideIcon;
const CalendarLogo = ((p: { className?: string }) => (
  <ServiceLogo service="google_calendar" className={p.className} />
)) as unknown as LucideIcon;
const DriveLogo = ((p: { className?: string }) => (
  <ServiceLogo service="google_drive" className={p.className} />
)) as unknown as LucideIcon;
const SheetsLogo = ((p: { className?: string }) => (
  <ServiceLogo service="google_sheets" className={p.className} />
)) as unknown as LucideIcon;
const GoogleLogo = ((p: { className?: string }) => (
  <ServiceLogo service="google" className={p.className} />
)) as unknown as LucideIcon;
function integrationIcon(catalogType: string): LucideIcon {
  switch (catalogType) {
    case "ASAAS":
      return AsaasLogo;
    case "GOOGLE_CALENDAR":
    case "GOOGLE_CALENDAR_MCP":
      return CalendarLogo;
    case "GOOGLE_DRIVE":
      return DriveLogo;
    case "GOOGLE_SHEETS":
      return SheetsLogo;
    default:
      return catalogType.startsWith("GOOGLE_") ? GoogleLogo : Puzzle;
  }
}

// Native tools that carry per-tool config. When granted, their settings render as a configurable card
// (toggle + inline config) outside the simple-toggle grid: handoff (target + summary + transfer
// guidance) and kanban (funnel guidance). Both also accept operator-authored instructions appended to
// the tool's model-facing description.
const HANDOFF_TOOL = "handoff_to_human";
const KANBAN_TOOL = "kanban_move_card";
// set_custom_attribute + set_labels both act on conversation/contact/task (scope) and accept
// operator-authored "when to use" guidance, so they render as configurable cards too. Their guidance
// lives in the flat agent.settings.toolGuidance map (handoff/kanban use their own grouped config).
const ATTR_TOOL = "set_custom_attribute";
const LABEL_TOOL = "set_labels";
// update_kanban_task (edit the linked card's title/description/priority/dates) also takes optional
// operator guidance, so it renders as a configurable card next to kanban_move_card.
const UPDATE_KANBAN_TOOL = "update_kanban_task";
// open_case_in_inbox needs a destination inbox before it is offered at all.
const OPEN_CASE_TOOL = "open_case_in_inbox";
// send_image refuses every call until at least one host is allowed.
const SEND_IMAGE_TOOL = "send_image";
// resolve_conversation can write the operator's labels on close.
const RESOLVE_TOOL = "resolve_conversation";
// set_conversation_priority takes a note and a list of the priorities it may set.
const PRIORITY_TOOL = "set_conversation_priority";

// Past this many tables the choice between them starts to go wrong.
const MANY_TABLES = 5;

interface Props {
  // The agent being edited: scopes the handoff target picker to the accounts it serves.
  agentId: string;
  // The attributes this agent selects in Data in context: a condition in a case text that reads
  // another is refused on save, so the editor marks it first.
  conditionAttributes?: ConditionAttributes;
  // WHETHER THIS AGENT ONLY WATCHES. A monitoring turn builds its Chatwoot client MUTED, and the
  // assembly drops every tool that puts something in front of the customer (the natives flagged
  // `deliversToCustomer`, the document tools, a toolpack's delivery tools), so offering those grants
  // would be a control that cannot fire. Grants already saved are left ALONE, so flipping the mode
  // back returns the agent as it was.
  observing?: boolean;
  // A voice agent: no Documents block, a document is a file sent to the contact.
  voice?: boolean;
  // An agent on questions and rules: its rules fire fixed actions and no model reads a tool's
  // description, so the fields written for that reader are not drawn. What a tool enforces on its
  // own (grants, transfer destination, label lists, preconditions) stays.
  decides?: boolean;
  catalog: ToolCatalog;
  grants: GrantState[];
  onChange: (grants: GrantState[]) => void;
  // Refetch the agent's tool catalog (after creating/editing a resource in-place via the modals
  // below) so a freshly-created tool/server/integration appears without leaving the editor.
  onCatalogChange: () => void | Promise<void>;
  // Config of the handoff_to_human tool. Tool-coupled, so it lives here (Tools tab), not in Behavior.
  // Persisted by the Tools tab's save alongside the grant set.
  transferWithSummary: boolean;
  setTransferWithSummary: (v: boolean) => void;
  handoff: HandoffUiState;
  setHandoff: React.Dispatch<React.SetStateAction<HandoffUiState>>;
  // Operator-authored funnel guidance for the kanban_move_card tool (when/why to move a card between
  // steps), appended to its model-facing description. Persisted in agent.settings.kanban.instructions.
  kanbanInstructions: string;
  setKanbanInstructions: (v: string) => void;
  kanbanRequireBasis: boolean;
  setKanbanRequireBasis: (v: boolean) => void;
  // Operator-authored guidance for set_custom_attribute + set_labels (when to use each scope/label/
  // attribute), appended to their model-facing descriptions. Persisted in agent.settings.toolGuidance.
  customAttributeInstructions: string;
  // Config of open_case_in_inbox (agent.settings.crossInboxCase). Persisted by the Tools tab's save,
  // like the handoff: with no destination inbox the tool is not offered, so the inbox belongs next
  // to the switch that grants it.
  crossInboxCase: CrossInboxCaseState;
  setCrossInboxCase: (v: CrossInboxCaseState) => void;
  // Hosts send_image may fetch from (agent.settings.sendImage). Persisted by the Tools tab's save:
  // with an empty list the tool is offered and refuses every call, so the list belongs on its card.
  sendImage: SendImageState;
  setSendImage: (v: SendImageState) => void;
  // The labels resolve_conversation writes before it closes (agent.settings.resolveConversation).
  resolveConversation: ResolveConversationState;
  setResolveConversation: (v: ResolveConversationState) => void;
  // set_conversation_priority's note and allowed priorities (toolGuidance, setConversationPriority).
  conversationPriority: ConversationPriorityState;
  setConversationPriority: (v: ConversationPriorityState) => void;
  // The refused note this editor draws, if the standing refusal is about one -- see ToolRefusals.
  refusals: ToolRefusals;
  setCustomAttributeInstructions: (v: string) => void;
  labelInstructions: string;
  setLabelInstructions: (v: string) => void;
  // Labels set_labels may neither add nor remove, comma-separated. Persisted as an array in
  // agent.settings.setLabels.protected; see readProtectedLabels for why the guard exists.
  protectedLabels: string;
  setProtectedLabels: (v: string) => void;
  // The labels set_labels may ADD, comma-separated, and what a title outside them meets.
  // Persisted in agent.settings.setLabels.allowed / .outsideAllowed; see readAllowedLabels.
  allowedLabels: string;
  setAllowedLabels: (v: string) => void;
  outsideAllowedLabels: "refuse" | "accept";
  setOutsideAllowedLabels: (v: "refuse" | "accept") => void;
  // Which labels set_labels may REMOVE. Persisted in agent.settings.setLabels.removal; see
  // readLabelRemoval.
  labelRemoval: "any" | "allowed";
  setLabelRemoval: (v: "any" | "allowed") => void;
  // The attributes set_custom_attribute may write (agent.settings.setCustomAttribute.allowed).
  writableAttributes: WritableAttributesState;
  setWritableAttributes: (v: WritableAttributesState) => void;
  // Operator-authored guidance for update_kanban_task (when/how to edit the card's fields), appended to
  // its model-facing description. Persisted in agent.settings.toolGuidance.update_kanban_task.
  updateKanbanTaskInstructions: string;
  setUpdateKanbanTaskInstructions: (v: string) => void;
  // Discovered MCP tools + each server's `instructions` + per-connection collapse state. Lifted to
  // AgentEditorPage so switching agent tabs (which unmounts this editor) does not lose the discovery.
  mcpTools: Record<string, DiscoveredMcpTool[]>;
  setMcpTools: React.Dispatch<
    React.SetStateAction<Record<string, DiscoveredMcpTool[]>>
  >;
  mcpInstructions: Record<string, string | null>;
  setMcpInstructions: React.Dispatch<
    React.SetStateAction<Record<string, string | null>>
  >;
  mcpCollapsed: Record<string, boolean>;
  setMcpCollapsed: React.Dispatch<
    React.SetStateAction<Record<string, boolean>>
  >;
  integrationCollapsed: Record<string, boolean>;
  setIntegrationCollapsed: React.Dispatch<
    React.SetStateAction<Record<string, boolean>>
  >;
}

function Section({
  id,
  icon: Icon,
  title,
  description,
  action,
  children,
}: {
  // Anchor id + icon: lets the Tools-tab SectionNav scroll to and highlight this block.
  id?: string;
  icon?: LucideIcon;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="border-border bg-bg-secondary flex scroll-mt-4 flex-col gap-3 rounded-lg border p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          {Icon && (
            <span className="bg-bg-tertiary text-accent mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg">
              <Icon className="h-4 w-4" aria-hidden="true" />
            </span>
          )}
          <div className="min-w-0">
            <h3 className="text-text-primary text-sm font-medium">{title}</h3>
            {description && (
              <p className="text-text-muted mt-0.5 text-xs">{description}</p>
            )}
          </div>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

// Same shell as Section, but the whole header is a disclosure toggle that collapses the body. Used by
// the native-tools block (which lives last): it renders EXPANDED by default (the built-ins should
// be visible at a glance), but stays collapsible, with a `badge` slot that shows how many
// native tools are active (and a config dot) even while collapsed.
function CollapsibleSection({
  id,
  icon: Icon,
  title,
  description,
  badge,
  defaultCollapsed,
  children,
}: {
  id?: string;
  icon?: LucideIcon;
  title: string;
  description?: string;
  badge?: React.ReactNode;
  defaultCollapsed?: boolean;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed ?? false);
  return (
    <section
      id={id}
      className="border-border bg-bg-secondary flex scroll-mt-4 flex-col gap-3 rounded-lg border p-4"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        className="flex items-start gap-2.5 text-left"
      >
        {Icon && (
          <span className="bg-bg-tertiary text-accent mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h3 className="text-text-primary flex flex-wrap items-center gap-2 text-sm font-medium">
            {title}
            {badge}
          </h3>
          {description && (
            <p className="text-text-muted mt-0.5 text-xs">{description}</p>
          )}
        </div>
        <ChevronDown
          className={cn(
            "text-text-muted mt-0.5 h-4 w-4 shrink-0 transition-transform",
            { "rotate-180": !collapsed },
          )}
          aria-hidden="true"
        />
      </button>
      {!collapsed && children}
    </section>
  );
}

// In-page "create a new one" button: opens the resource's create/edit modal embedded in the agent
// editor (no new tab, no navigation), so the operator's unsaved editor state survives.
function CreateButton({
  label,
  onClick,
  busy,
}: {
  label: string;
  onClick: () => void;
  // Set while opening costs a round trip (the document flow fetches its starters first).
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="text-accent flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:underline"
    >
      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
      {label}
    </button>
  );
}

// SelectableCard (a <button>) can't nest an edit button, so the pencil is an absolutely-positioned
// sibling overlay sitting just left of the card's check indicator. stopPropagation keeps a pencil
// click from toggling the grant selection. The card's content column is padded by the pencil's width
// so the title and badge end before it instead of running underneath.
function EditableCard({
  onEdit,
  editLabel,
  busy,
  children,
}: {
  onEdit: () => void;
  editLabel: string;
  // Set while opening costs a round trip (the document modal has to fetch the full template). The
  // button is disabled rather than merely spinning: a second click starts a second fetch, and the
  // one that lands last decides which modal the operator gets.
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="relative [&_[data-selectable-content]]:pr-7">
      {children}
      {/* Vertically center the pencil on the card's selection check (mt-0.5 h-5): top-3.5 + an
          h-5 button put both centers at the same y. */}
      <button
        type="button"
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation();
          onEdit();
        }}
        aria-label={editLabel}
        className="text-text-muted hover:text-text-primary absolute top-3.5 right-9 flex h-5 w-5 items-center justify-center rounded disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

// A native tool that carries its own settings: a SelectableCard-style toggle header with the config
// rendered INSIDE the same border when the tool is granted. The config is COLLAPSIBLE (a disclosure
// separate from the enable toggle): collapsed by default so several configurable tools don't stack
// into a wall, auto-expanded on a fresh enable (so the operator finds the config), and flagged with a
// dot when it holds non-default content (`configured`). Reusable for any configurable native tool.
function ConfigurableToolCard({
  selected,
  onToggle,
  title,
  description,
  icon: Icon,
  badge,
  meta,
  configured,
  warning,
  children,
  id,
}: {
  // An anchor a link can land on (scrolled to, its toggle focused).
  id?: string;
  selected: boolean;
  onToggle: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: LucideIcon;
  badge?: React.ReactNode;
  // The tokens this tool adds to every call (SelectableCard's slot of the same name).
  meta?: React.ReactNode;
  // True when the config holds non-default content: shows a dot on the collapsed header so the
  // operator knows there is hidden config worth opening.
  configured?: boolean;
  // What keeps the granted tool from working, drawn under the header whether or not the config is
  // expanded: a tool loaded already granted starts collapsed, which would hide a warning inside it.
  warning?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const hasConfig = selected && !!children;
  // Enabling the tool reveals its config once (discoverability); a pre-enabled tool loaded from the
  // server stays collapsed (compactness). Disabling is a no-op here (the config stops rendering).
  const handleToggle = () => {
    if (!selected) setExpanded(true);
    onToggle();
  };
  return (
    <div
      id={id}
      data-focus-control={id ? "" : undefined}
      className={cn(
        "scroll-mt-4 overflow-hidden rounded-lg border transition-colors",
        selected ? "border-accent" : "border-border",
      )}
    >
      <div
        className={cn(
          "flex items-stretch transition-colors",
          selected ? "bg-accent-soft" : "bg-bg-secondary",
        )}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: a styled selection card needs a button with the checkbox role, not a bare <input>. */}
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          onClick={handleToggle}
          className={cn(
            "group flex flex-1 items-start gap-3 p-3 text-left transition-colors",
            !selected && "hover:bg-bg-hover",
          )}
        >
          {Icon && (
            <span
              className={cn(
                "mt-0.5 shrink-0",
                selected ? "text-accent" : "text-text-muted",
              )}
            >
              <Icon className="h-5 w-5" aria-hidden="true" />
            </span>
          )}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex items-center gap-2">
              <span className="text-text-primary truncate text-sm font-medium">
                {title}
              </span>
              {badge}
              {meta}
              {configured && !expanded && (
                <span
                  className="bg-accent-solid h-1.5 w-1.5 shrink-0 rounded-full"
                  aria-hidden="true"
                />
              )}
            </span>
            {description && (
              <span className="text-text-muted text-xs">{description}</span>
            )}
          </span>
          <span
            className={cn(
              "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors",
              selected
                ? "border-accent-solid bg-accent-solid text-accent-foreground"
                : "border-border group-hover:border-text-muted text-transparent",
            )}
            aria-hidden="true"
          >
            <Check className="h-3.5 w-3.5" />
          </span>
        </button>
        {hasConfig && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t("editor.tools.hideConfig", "Hide settings")
                : t("editor.tools.showConfig", "Settings")
            }
            className="text-text-muted hover:text-text-primary flex shrink-0 items-center self-start p-3 transition-colors"
          >
            <ChevronDown
              className={cn(
                "h-4 w-4 transition-transform",
                expanded && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
      {selected && warning && (
        <p className="border-border text-warning border-t px-3 py-2 text-xs">
          {warning}
        </p>
      )}
      {hasConfig && expanded && (
        <div className="border-border bg-bg-secondary flex flex-col gap-4 border-t p-3">
          {children}
        </div>
      )}
    </div>
  );
}

// WHAT A PACK OFFERS *THIS* AGENT. A watcher's turn is assembled with a muted client, and
// `buildToolpackTools` drops every tool whose spec declares `deliversToCustomer`. Both places this
// editor decides a pack's tool set (the auto-grant on integration create, and the list the operator
// toggles) go through this one function: filtering only one of them persists a grant nobody saw,
// inert while the agent is muted and live the moment the mode is flipped back.
export function offeredPackTools<T extends { deliversToCustomer?: boolean }>(
  tools: T[],
  observing: boolean | undefined,
): T[] {
  return observing ? tools.filter((t) => !t.deliversToCustomer) : tools;
}

// Controlled editor for NATIVE / HTTP / MCP / INTEGRATION grants. RAG lives in
// the Knowledge tab; this component preserves any RAG grant untouched.
export function ToolGrantsEditor({
  agentId,
  conditionAttributes,
  observing,
  voice,
  decides,
  catalog,
  grants,
  onChange,
  onCatalogChange,
  transferWithSummary,
  setTransferWithSummary,
  handoff,
  setHandoff,
  kanbanInstructions,
  setKanbanInstructions,
  kanbanRequireBasis,
  setKanbanRequireBasis,
  customAttributeInstructions,
  crossInboxCase,
  setCrossInboxCase,
  sendImage,
  setSendImage,
  resolveConversation,
  setResolveConversation,
  conversationPriority,
  setConversationPriority,
  refusals,
  setCustomAttributeInstructions,
  labelInstructions,
  setLabelInstructions,
  protectedLabels,
  setProtectedLabels,
  allowedLabels,
  setAllowedLabels,
  outsideAllowedLabels,
  setOutsideAllowedLabels,
  labelRemoval,
  setLabelRemoval,
  writableAttributes,
  setWritableAttributes,
  updateKanbanTaskInstructions,
  setUpdateKanbanTaskInstructions,
  mcpTools,
  setMcpTools,
  mcpInstructions,
  setMcpInstructions,
  mcpCollapsed,
  setMcpCollapsed,
  integrationCollapsed,
  setIntegrationCollapsed,
}: Props) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  // Create/edit a resource without leaving the agent editor. On save the catalog refetches; a
  // newly-created one is auto-granted to this agent (still needs the Tools-tab save to persist).
  const toolModal = useModalController<{ id?: string }>();
  const codeToolModal = useModalController<{ id?: string }>();
  const mcpModal = useModalController<{ id?: string }>();
  const integrationModal = useModalController<{ id?: string }>();
  const tableModal = useModalController<TableModalPayload>();
  const [openingTable, setOpeningTable] = useState<string | null>(null);
  const tableSession = useRef(0);
  const grantedTables = grants.filter((g) => g.source === "DATA_TABLE").length;
  // Documents are the one grant whose target has a PICTURE, and the row alone (name, tool name, one
  // line of description) does not answer the question the operator is actually asking here: what
  // does this print? The same modal Components uses, so the preview and the wording are editable
  // from where the decision is being made.
  const documentModal = useModalController<TemplateModalPayload>();
  const [openingDocument, setOpeningDocument] = useState<string | null>(null);
  // The starter list is asked for when the operator opens the create flow, in the console's
  // language, the way Components → Documents asks for it on load.
  const starterModal = useModalController();
  const [starters, setStarters] = useState<Starter[]>([]);
  // The language the list on hand was loaded in. The picker only shows a list in the console's
  // current one, so cards from a superseded language are never on screen to be picked.
  const [startersLocale, setStartersLocale] = useState<string | null>(null);
  const [startersError, setStartersError] = useState(false);
  const [loadingStarters, setLoadingStarters] = useState(false);
  // The language last ASKED for (not the one on screen: a request can be in flight), and which request
  // is the current one. A list in another language also carries another currency, so a stale one
  // creates a wrong template.
  const startersAsked = useRef<string | null>(null);
  const startersSession = useRef(0);
  const starterLocale = starterLocaleOf(i18n.language);
  // A just-created integration is auto-granted with ALL its tools (matching the manual toggle), but
  // its tool list only arrives once the catalog refetches: defer the grant until the instance shows
  // up in the refreshed catalog (the effect below applies it then).
  const [pendingIntegrationId, setPendingIntegrationId] = useState<
    string | null
  >(null);
  const kindLabel = (kind: string | null | undefined) => {
    switch (kind) {
      case "NATIVE":
        return t("integrations.kind.NATIVE", "Native");
      case "MCP":
        return t("integrations.kind.MCP", "MCP");
      case "TOOLPACK":
        return t("integrations.kind.TOOLPACK", "Tools");
      default:
        return kind ?? "";
    }
  };
  const [discovering, setDiscovering] = useState<string | null>(null);

  const rag = grants.filter((g) => g.source === "RAG");
  const emit = (nonRag: GrantState[]) => onChange([...rag, ...nonRag]);
  const nonRag = grants.filter((g) => g.source !== "RAG");
  // The grants as they stand NOW, for the auto-grants below. They are called from a dialog's
  // callback, which holds the closure of the render that opened it: a save that answers after the
  // operator changed another grant would otherwise emit the older list and revert that change.
  const grantsRef = useRef(grants);
  grantsRef.current = grants;
  // Adds one grant to the CURRENT list, dropping nothing the operator did in the meantime.
  const addGrant = (grant: GrantState) =>
    onChange([...grantsRef.current, grant]);
  const hasGrant = (match: (g: GrantState) => boolean) =>
    grantsRef.current.some(match);

  const nativeGrant = grants.find((g) => g.source === "NATIVE");
  const allNativeNames = catalog.native.map((n) => n.name);
  const allNativeSet = new Set(allNativeNames);
  // No explicit NATIVE row ⇒ all native tools (the permissive default for new/legacy agents). The
  // first toggle persists an explicit allowlist (which may even become empty = no native tools).
  //
  // Intersected with the catalog's names on the way in, so a stored allowlist carrying a native that
  // no longer exists (e.g. `run_code`) does not have that stale name re-sent on the next save: the
  // toggle rebuilds the set from this one.
  const selectedNative = nativeGrant
    ? new Set(
        (nativeGrant.enabledTools ?? []).filter((n) => allNativeSet.has(n)),
      )
    : new Set(allNativeNames);
  const handoffEnabled = selectedNative.has(HANDOFF_TOOL);
  // handoff_to_human + kanban_move_card carry their own settings; rendered as configurable cards
  // (toggle + inline config) outside the simple-toggle grid below.
  const handoffEntry = catalog.native.find((n) => n.name === HANDOFF_TOOL);
  const kanbanEnabled = selectedNative.has(KANBAN_TOOL);
  // On questions and rules only what a rule can fire is drawn (`DECISION_ACTION_TOOLS`); the other
  // natives belong to an agent that answers. Their saved grants are left as they are.
  const offeredToRules = (name: string): boolean =>
    !decides || (DECISION_ACTION_TOOLS as readonly string[]).includes(name);
  const kanbanEntry = offeredToRules(KANBAN_TOOL)
    ? catalog.native.find((n) => n.name === KANBAN_TOOL)
    : undefined;
  const attrEnabled = selectedNative.has(ATTR_TOOL);
  const attrEntry = catalog.native.find((n) => n.name === ATTR_TOOL);
  const labelEnabled = selectedNative.has(LABEL_TOOL);
  const labelEntry = catalog.native.find((n) => n.name === LABEL_TOOL);
  const updateKanbanEnabled = selectedNative.has(UPDATE_KANBAN_TOOL);
  const updateKanbanEntry = offeredToRules(UPDATE_KANBAN_TOOL)
    ? catalog.native.find((n) => n.name === UPDATE_KANBAN_TOOL)
    : undefined;
  const openCaseEnabled = selectedNative.has(OPEN_CASE_TOOL);
  const openCaseEntry = offeredToRules(OPEN_CASE_TOOL)
    ? catalog.native.find((n) => n.name === OPEN_CASE_TOOL)
    : undefined;
  const sendImageEnabled = selectedNative.has(SEND_IMAGE_TOOL);
  const sendImageEntry = offeredToRules(SEND_IMAGE_TOOL)
    ? catalog.native.find((n) => n.name === SEND_IMAGE_TOOL)
    : undefined;
  const sendImageNoHost = sendImageHasNoHost(sendImage);
  const resolveEnabled = selectedNative.has(RESOLVE_TOOL);
  const resolveEntry = offeredToRules(RESOLVE_TOOL)
    ? catalog.native.find((n) => n.name === RESOLVE_TOOL)
    : undefined;
  const priorityEnabled = selectedNative.has(PRIORITY_TOOL);
  const priorityEntry = offeredToRules(PRIORITY_TOOL)
    ? catalog.native.find((n) => n.name === PRIORITY_TOOL)
    : undefined;
  const priorityConfigured =
    (!decides && conversationPriority.instructions.trim() !== "") ||
    conversationPriority.allowed.length > 0;

  // True when any ENABLED configurable native tool holds non-default config: surfaces a dot on the
  // collapsed section header so the operator knows hidden settings are in play. Mirrors each card's
  // own `configured` signal.
  const nativeConfigured =
    (handoffEnabled &&
      (handoff.mode !== "route" ||
        handoff.instructions.trim() !== "" ||
        !transferWithSummary)) ||
    (kanbanEnabled &&
      (kanbanInstructions.trim() !== "" || kanbanRequireBasis)) ||
    (attrEnabled && customAttributeInstructions.trim() !== "") ||
    (labelEnabled &&
      (labelInstructions.trim() !== "" ||
        protectedLabels.trim() !== "" ||
        allowedLabels.trim() !== "" ||
        labelRemoval === "allowed")) ||
    (updateKanbanEnabled && updateKanbanTaskInstructions.trim() !== "") ||
    (openCaseEnabled && crossInboxCase.targetInboxId !== "") ||
    (sendImageEnabled && !sendImageNoHost) ||
    (resolveEnabled && resolveConversation.assignLabels.length > 0) ||
    (priorityEnabled && priorityConfigured);

  // Agents/teams + the accounts the agent serves, for the "pinned" handoff target picker. Scoped to
  // the agent (by its bound inboxes): a pinned target is account-scoped, so it is only offered when the
  // agent serves exactly ONE account. Fetched once the handoff tool is enabled (degrades to empty).
  const handoffData = useChatwootTargets(agentId, handoffEnabled);
  // PICKING a pinned target needs exactly one account (0 ⇒ no inbox bound, ≥2 ⇒ the listing comes
  // back empty, because agent and team ids are account-scoped). `pinnedHint` explains why it is
  // disabled; `pinnedInstanceId` is stored with the target.
  const handoffAccounts = handoffData?.accounts ?? [];
  const pinnedOfferable = !!handoffData && handoffAccounts.length === 1;
  const pinnedInstanceId =
    pinnedOfferable && handoffAccounts[0]
      ? Number(handoffAccounts[0].instanceId)
      : null;
  // KEEPING one is a different question, and the answer is the account recorded next to the target,
  // which is what the runtime reads (`prepare.ts`: a pinned target falls back to agent_choice only in
  // the accounts it does not belong to). Counting accounts is the fallback for a target stored with
  // no account recorded.
  const storedPinnedAccount = handoffAccounts.find(
    (a) => Number(a.instanceId) === handoff.targetInstanceId,
  );
  const pinnedStoredUsable =
    handoff.targetInstanceId != null
      ? !!storedPinnedAccount
      : handoffAccounts.length === 1;
  // A pinned target that stands even though this editor cannot offer the list: shown read-only.
  const pinnedKept =
    handoff.mode === "pinned" && pinnedStoredUsable && !!storedPinnedAccount;
  // A saved agent the listing no longer offers, someone who is not a member of this agent's inboxes:
  // the runtime still assigns the pin as configured, to someone who does not see the conversations,
  // so the picker names the saved id as unavailable and asks for a replacement. Only when Chatwoot returned the list: a saved target from
  // a list it did not return is kept as saved, unjudged.
  const pinnedItems = [
    ...(handoffData?.agents ?? []).map((a) => ({
      value: `agent:${a.id}`,
      label: a.name,
      description: t("editor.handoffAgents", "Agents"),
    })),
    ...(handoffData?.teams ?? []).map((tm) => ({
      value: `team:${tm.id}`,
      label: tm.name,
      description: t("editor.handoffTeams", "Teams"),
    })),
  ];
  const handoffUnreadable = handoffData?.unreadable ?? [];
  const handoffFailed = !!handoffData?.failed;
  // CHOOSING a new pin needs something to choose: a connected account whose inboxes have no member
  // and which has no team offers nothing, and a pin saved from an empty list has no target at all.
  // A pin already saved is kept regardless (see the mode's `disabled` below).
  const pinnedSelectable = pinnedOfferable && pinnedItems.length > 0;
  const pinnedSavedUnlisted =
    handoff.mode === "pinned" &&
    pinnedOfferable &&
    !!handoff.target &&
    !pinnedItems.some((i) => i.value === handoff.target);
  const pinnedUnverified =
    pinnedSavedUnlisted &&
    handoffUnreadable.includes(
      handoff.target.startsWith("agent:") ? "members" : "teams",
    );
  const pinnedUnavailable =
    pinnedSavedUnlisted &&
    !pinnedUnverified &&
    handoff.target.startsWith("agent:");
  // A pinned agent who is a member of some of this agent's inboxes but not all: transfers from the
  // others still go to them, without them seeing those conversations, so the inboxes are named.
  const pinnedGaps =
    handoff.mode === "pinned" &&
    pinnedOfferable &&
    handoff.target.startsWith("agent:")
      ? (handoffData?.pinGaps[handoff.target.slice("agent:".length)] ?? [])
      : [];
  const pinnedHint = !handoffData
    ? t("common.loading", "Loading…")
    : handoffFailed
      ? t(
          "editor.handoffTargetsLoadFailed",
          "Could not load the agents and teams from Chatwoot. Reload the page to try again.",
        )
      : handoffAccounts.length === 0
        ? t(
            "editor.handoffPinnedNoInbox",
            "Attach this agent to at least one inbox in the Channels tab first, to answer or to observe it.",
          )
        : handoffAccounts.length > 1
          ? decides
            ? t(
                "editor.handoffPinnedMultiAccountDecisions",
                "This agent serves inboxes in different Chatwoot accounts; use Chatwoot routing.",
              )
            : t(
                "editor.handoffPinnedMultiAccount",
                "This agent serves inboxes in different Chatwoot accounts; use “Let the AI choose”.",
              )
          : !pinnedSelectable
            ? handoffUnreadable.length > 0
              ? // NOTE: the incomplete-list warning, shown in every mode, already says why.
                undefined
              : t(
                  "editor.handoffPinnedNoTargets",
                  "No member of this agent's inboxes and no team to choose from in Chatwoot. Add members to the inbox or create a team in Chatwoot first.",
                )
            : undefined;
  // NOTE: auto-switch a "pinned" target to "agent_choice" once the fetched data shows it can no
  // longer be used ANYWHERE (its account is not among the agent's, or it has no account recorded and
  // the agent serves several), and mark the Tools section unsaved. No loop: after it, mode !== "pinned".
  // A target the runtime WOULD still use is left alone: switching on account count alone would drop
  // a valid target (and light the unsaved dot) when a second account's inbox is bound. Only judged
  // once accounts came back: zero means no inbox bound or a failed read, not evidence.
  useEffect(() => {
    if (
      handoffData &&
      handoffAccounts.length > 0 &&
      !pinnedStoredUsable &&
      handoff.mode === "pinned"
    ) {
      // Questions and rules have no model to choose: Chatwoot routing is their fallback.
      setHandoff((h) => ({
        ...h,
        mode: decides ? "route" : "agent_choice",
        target: "",
        targetInstanceId: null,
      }));
    }
  }, [
    handoffData,
    handoffAccounts.length,
    pinnedStoredUsable,
    handoff.mode,
    setHandoff,
    decides,
  ]);

  // Apply the deferred auto-grant for a just-created integration once it appears in the refreshed
  // catalog (so we can enable its full tool set, like the manual toggle does).
  // NOTE: depends on `grants`/`onChange` (stable setState) rather than the per-render `emit`/`nonRag`
  // helpers, so it doesn't churn on every render.
  useEffect(() => {
    if (!pendingIntegrationId) return;
    const inst = catalog.integrationInstances.find(
      (i) => i.id === pendingIntegrationId,
    );
    if (!inst) return;
    setPendingIntegrationId(null);
    if (
      grants.some(
        (g) =>
          g.source === "INTEGRATION" && g.integrationInstanceId === inst.id,
      )
    )
      return;
    onChange([
      ...grants,
      {
        source: "INTEGRATION",
        integrationInstanceId: inst.id,
        // NOTE: the same predicate the list below uses. Filtering only the rendering would grant a
        // watcher a delivery tool it never saw, inert while muted and live once the mode flips back.
        enabledTools: offeredPackTools(inst.tools, observing).map(
          (tool) => tool.name,
        ),
      },
    ]);
  }, [pendingIntegrationId, catalog, grants, onChange, observing]);

  function toggleNative(name: string) {
    const next = new Set(selectedNative);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    const others = nonRag.filter((g) => g.source !== "NATIVE");
    emit([...others, { source: "NATIVE", enabledTools: [...next] }]);
  }

  function toggleHttp(id: string) {
    const exists = nonRag.some(
      (g) => g.source === "HTTP" && g.toolDefinitionId === id,
    );
    emit(
      exists
        ? nonRag.filter(
            (g) => !(g.source === "HTTP" && g.toolDefinitionId === id),
          )
        : [...nonRag, { source: "HTTP", toolDefinitionId: id }],
    );
  }

  // Idempotent grant-on (used to auto-select a just-created tool, vs the toggle above).
  function selectHttp(id: string) {
    if (hasGrant((g) => g.source === "HTTP" && g.toolDefinitionId === id))
      return;
    addGrant({ source: "HTTP", toolDefinitionId: id });
  }

  // The grant goes on BEFORE the refetch is awaited, and the order is the point: `selectHttp` reads
  // the `nonRag` of the render that created this callback, so anything the operator changed while
  // the catalog was in flight would be overwritten by that older list. Nothing here needs the
  // refreshed catalog (the id is in hand), unlike the integration above, whose grant carries the
  // instance's tool names and therefore waits for it.
  async function onToolSaved(
    saved: { id: string; name: string },
    isNew: boolean,
  ) {
    if (isNew) selectHttp(saved.id);
    await onCatalogChange();
  }

  function toggleCode(id: string) {
    const exists = nonRag.some(
      (g) => g.source === "CODE" && g.codeToolDefinitionId === id,
    );
    emit(
      exists
        ? nonRag.filter(
            (g) => !(g.source === "CODE" && g.codeToolDefinitionId === id),
          )
        : [...nonRag, { source: "CODE", codeToolDefinitionId: id }],
    );
  }

  // Idempotent grant-on (used to auto-select a just-created code tool, vs the toggle above).
  function selectCode(id: string) {
    if (hasGrant((g) => g.source === "CODE" && g.codeToolDefinitionId === id))
      return;
    addGrant({ source: "CODE", codeToolDefinitionId: id });
  }

  async function onCodeToolSaved(
    saved: { id: string; name: string },
    isNew: boolean,
  ) {
    // NOTE: granted first, then refreshed; the reason is on `onToolSaved` above.
    if (isNew) selectCode(saved.id);
    await onCatalogChange();
  }

  // Idempotent grant-on for a just-created MCP server (empty tool subset; the operator then discovers
  // + picks tools, same as toggling one on).
  function selectMcp(id: string) {
    if (hasGrant((g) => g.source === "MCP" && g.mcpServerConnectionId === id))
      return;
    addGrant({ source: "MCP", mcpServerConnectionId: id, enabledTools: [] });
  }

  async function onMcpSaved(
    saved: { id: string; name: string },
    isNew: boolean,
  ) {
    // NOTE: granted first, then refreshed; the reason is on `onToolSaved` above.
    if (isNew) selectMcp(saved.id);
    await onCatalogChange();
  }

  async function onIntegrationSaved(
    saved: { id: string; name: string },
    isNew: boolean,
  ) {
    await onCatalogChange();
    if (isNew) setPendingIntegrationId(saved.id);
  }

  // The catalog row is a projection (name, tool name, description); the modal edits the whole
  // template, so it has to be fetched. A session token because the fetch is slow enough for an
  // operator to click a second template before the first answers, and an unconditional open then
  // shows template A's blocks under B's name: the same hazard the Components panel's reference
  // lookup carries (docs/modals.md).
  const documentSession = useRef(0);

  async function openDocument(id: string) {
    const session = ++documentSession.current;
    setOpeningDocument(id);
    try {
      const { data, error: err } = await api.api.v1["document-templates"]({
        id,
      }).get();
      if (session !== documentSession.current) return;
      if (err || !data) {
        showToast(
          apiErrorMessage(err) ||
            t(
              "editor.tools.documentOpenError",
              "Could not open this template.",
            ),
          "error",
        );
        return;
      }
      documentModal.open({ template: data.template });
    } catch {
      // NOTE: a `fetch` that throws comes back through Eden as `{ error }`, so an offline click hits
      // the branch above. This catches anything else that throws before the open, so the `finally`
      // still clears the spinner.
      if (session === documentSession.current) {
        showToast(
          t("editor.tools.documentOpenError", "Could not open this template."),
          "error",
        );
      }
    } finally {
      if (session === documentSession.current) setOpeningDocument(null);
    }
  }

  function toggleMcp(id: string) {
    const exists = nonRag.some(
      (g) => g.source === "MCP" && g.mcpServerConnectionId === id,
    );
    emit(
      exists
        ? nonRag.filter(
            (g) => !(g.source === "MCP" && g.mcpServerConnectionId === id),
          )
        : [
            ...nonRag,
            { source: "MCP", mcpServerConnectionId: id, enabledTools: [] },
          ],
    );
  }

  function setMcpEnabledTools(id: string, tools: string[]) {
    emit(
      nonRag.map((g) =>
        g.source === "MCP" && g.mcpServerConnectionId === id
          ? { ...g, enabledTools: tools }
          : g,
      ),
    );
  }

  async function discoverMcp(id: string) {
    setDiscovering(id);
    try {
      const { data, error } = await api.api.v1["mcp-connections"]({
        id,
      }).discover.post();
      if (error || !data) {
        showToast(
          apiErrorMessage(error) ||
            t("mcp.discoverError", "Could not reach the server."),
          "error",
        );
        return;
      }
      setMcpTools((prev) => ({ ...prev, [id]: data.tools }));
      setMcpInstructions((prev) => ({
        ...prev,
        [id]: data.instructions ?? null,
      }));
      if (data.tools.length === 0) {
        showToast(
          t("mcp.noTools", "No tools advertised by this server."),
          "info",
        );
        return;
      }
      // Default to all tools enabled, but only when the operator hasn't curated a subset yet
      // (empty allowlist) so a re-discover never clobbers an existing selection.
      const grant = nonRag.find(
        (g) => g.source === "MCP" && g.mcpServerConnectionId === id,
      );
      if (grant && (grant.enabledTools?.length ?? 0) === 0) {
        setMcpEnabledTools(
          id,
          data.tools.map((tool) => tool.name),
        );
      }
    } catch {
      showToast(t("mcp.discoverError", "Could not reach the server."), "error");
    } finally {
      setDiscovering(null);
    }
  }

  // A template grant exposes exactly one tool, so there is nothing to narrow: the card is the whole
  // switch, unlike the MCP and integration cards below it.
  function toggleDocument(id: string) {
    const exists = nonRag.some(
      (g) => g.source === "DOCUMENT" && g.documentTemplateId === id,
    );
    emit(
      exists
        ? nonRag.filter(
            (g) => !(g.source === "DOCUMENT" && g.documentTemplateId === id),
          )
        : [...nonRag, { source: "DOCUMENT", documentTemplateId: id }],
    );
  }

  // Idempotent grant-on (used to auto-select a just-created template, vs the toggle above).
  function selectDocument(id: string) {
    if (hasGrant((g) => g.source === "DOCUMENT" && g.documentTemplateId === id))
      return;
    addGrant({ source: "DOCUMENT", documentTemplateId: id });
  }

  function toggleTable(id: string) {
    const on = (g: GrantState) =>
      g.source === "DATA_TABLE" && g.dataTableId === id;
    emit(
      nonRag.some(on)
        ? nonRag.filter((g) => !on(g))
        : [...nonRag, { source: "DATA_TABLE", dataTableId: id }],
    );
  }

  async function openTable(id: string) {
    // The last click wins: a slower answer to an earlier one opens nothing.
    const session = ++tableSession.current;
    setOpeningTable(id);
    try {
      const { data, error: err } = await api.api.v1["data-tables"]({
        id,
      }).get();
      if (session !== tableSession.current) return;
      if (err || !data) throw err;
      tableModal.open({ table: data.table });
    } catch (e) {
      if (session !== tableSession.current) return;
      showToast(
        apiErrorMessage(e) ||
          t("editor.tools.tableOpenError", "Could not open this table."),
        "error",
      );
    } finally {
      if (session === tableSession.current) setOpeningTable(null);
    }
  }

  const loadStarters = useCallback(async (locale: string) => {
    const session = ++startersSession.current;
    startersAsked.current = locale;
    setLoadingStarters(true);
    try {
      const { data, error: err } = await api.api.v1[
        "document-templates"
      ].starters.get({ query: { locale } });
      if (session !== startersSession.current) return;
      setStarters(data ? [...data.starters] : []);
      setStartersLocale(locale);
      setStartersError(!!err);
    } catch {
      if (session !== startersSession.current) return;
      setStarters([]);
      setStartersLocale(locale);
      setStartersError(true);
    } finally {
      if (session === startersSession.current) setLoadingStarters(false);
    }
  }, []);

  async function openDocumentCreate() {
    // One session for both ways into the editor, so the last click wins. Creating drops an
    // existing template still being fetched, and opening one while the starters load drops this.
    const session = ++documentSession.current;
    setOpeningDocument(null);
    await loadStarters(starterLocale);
    if (session !== documentSession.current) return;
    starterModal.open();
  }

  // The operator switched language with the picker open: the list on screen is the other language's.
  useEffect(() => {
    if (starterModal.isOpen && startersAsked.current !== starterLocale)
      void loadStarters(starterLocale);
  }, [starterModal.isOpen, starterLocale, loadStarters]);

  // Granted first, then refreshed (the reason is on `onToolSaved`), and opened in its editor
  // on the body the POST answered: a template is created in order to be edited.
  function onDocumentCreated(template: DocumentTemplate) {
    selectDocument(template.id);
    documentModal.open({ template });
    void onCatalogChange();
  }

  function toggleIntegration(id: string, allTools: string[]) {
    const exists = nonRag.some(
      (g) => g.source === "INTEGRATION" && g.integrationInstanceId === id,
    );
    emit(
      exists
        ? nonRag.filter(
            (g) =>
              !(g.source === "INTEGRATION" && g.integrationInstanceId === id),
          )
        : [
            ...nonRag,
            {
              source: "INTEGRATION",
              integrationInstanceId: id,
              enabledTools: allTools,
            },
          ],
    );
  }

  function toggleIntegrationTool(id: string, tool: string) {
    emit(
      nonRag.map((g) => {
        if (g.source !== "INTEGRATION" || g.integrationInstanceId !== id)
          return g;
        const current = new Set(g.enabledTools ?? []);
        if (current.has(tool)) current.delete(tool);
        else current.add(tool);
        return { ...g, enabledTools: [...current] };
      }),
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* A rule runs these too (docs/decisions.md, "Custom tools"), so questions and rules draw them. */}
      <Section
        id="tools-http"
        icon={Webhook}
        title={t("editor.tools.http", "HTTP tools")}
        description={t(
          "editor.tools.httpDesc",
          "Declarative tools you defined.",
        )}
        action={
          <CreateButton
            label={t("editor.tools.createNew", "New")}
            onClick={() => toolModal.open({})}
          />
        }
      >
        {catalog.toolDefinitions.length === 0 ? (
          <p className="text-text-muted text-xs">
            {t(
              "editor.tools.noHttp",
              "No HTTP tools yet. Create some in Components.",
            )}
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {catalog.toolDefinitions.map((td) => (
              <EditableCard
                key={td.id}
                editLabel={t("common.edit", "Edit")}
                onEdit={() => toolModal.open({ id: td.id })}
              >
                <SelectableCard
                  selected={nonRag.some(
                    (g) => g.source === "HTTP" && g.toolDefinitionId === td.id,
                  )}
                  onToggle={() => toggleHttp(td.id)}
                  icon={Webhook}
                  title={td.label}
                  meta={<ToolTokens tool={{ name: td.name, kind: "http" }} />}
                  badge={
                    !td.enabled ? (
                      <Badge variant="secondary">
                        {t("common.disabled", "Disabled")}
                      </Badge>
                    ) : undefined
                  }
                />
              </EditableCard>
            ))}
          </div>
        )}
      </Section>

      <Section
        id="tools-code"
        icon={Code2}
        title={t("editor.tools.code", "Code tools")}
        description={t(
          "editor.tools.codeDesc",
          "Small functions you wrote, called with typed arguments.",
        )}
        action={
          <CreateButton
            label={t("editor.tools.createNew", "New")}
            onClick={() => codeToolModal.open({})}
          />
        }
      >
        {catalog.codeTools.length === 0 ? (
          <p className="text-text-muted text-xs">
            {t(
              "editor.tools.noCode",
              "No code tools yet. Create some in Components.",
            )}
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {catalog.codeTools.map((ct) => (
              <EditableCard
                key={ct.id}
                editLabel={t("common.edit", "Edit")}
                onEdit={() => codeToolModal.open({ id: ct.id })}
              >
                <SelectableCard
                  selected={nonRag.some(
                    (g) =>
                      g.source === "CODE" && g.codeToolDefinitionId === ct.id,
                  )}
                  onToggle={() => toggleCode(ct.id)}
                  icon={Code2}
                  title={ct.label}
                  meta={<ToolTokens tool={{ name: ct.name, kind: "code" }} />}
                  badge={
                    !ct.enabled ? (
                      <Badge variant="secondary">
                        {t("common.disabled", "Disabled")}
                      </Badge>
                    ) : undefined
                  }
                />
              </EditableCard>
            ))}
          </div>
        )}
      </Section>

      <Section
        id="tools-mcp"
        icon={Plug}
        title={t("editor.tools.mcp", "MCP servers")}
        description={t(
          "editor.tools.mcpDesc",
          "Expose a chosen subset of an MCP server's tools.",
        )}
        action={
          <CreateButton
            label={t("editor.tools.createNew", "New")}
            onClick={() => mcpModal.open({})}
          />
        }
      >
        {catalog.mcpConnections.length === 0 ? (
          <p className="text-text-muted text-xs">
            {t("editor.tools.noMcp", "No MCP servers connected yet.")}
          </p>
        ) : (
          catalog.mcpConnections.map((m) => {
            const grant = nonRag.find(
              (g) => g.source === "MCP" && g.mcpServerConnectionId === m.id,
            );
            const tools = mcpTools[m.id];
            const hasTools = !!tools && tools.length > 0;
            const collapsed = mcpCollapsed[m.id] ?? true;
            return (
              <div key={m.id} className="flex flex-col gap-2">
                <EditableCard
                  editLabel={t("common.edit", "Edit")}
                  onEdit={() => mcpModal.open({ id: m.id })}
                >
                  <SelectableCard
                    selected={!!grant}
                    onToggle={() => toggleMcp(m.id)}
                    icon={Plug}
                    title={m.name}
                    meta={<SourceTokens source={{ mcp: String(m.id) }} />}
                    badge={
                      !m.enabled ? (
                        <Badge variant="secondary">
                          {t("common.disabled", "Disabled")}
                        </Badge>
                      ) : undefined
                    }
                  />
                </EditableCard>
                {grant && (
                  <div className="border-border ml-6 flex flex-col gap-2 border-l pl-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={discovering === m.id}
                        onClick={() => discoverMcp(m.id)}
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("editor.tools.discover", "Discover tools")}
                      </Button>
                      {hasTools ? (
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          onClick={() =>
                            setMcpCollapsed((prev) => ({
                              ...prev,
                              [m.id]: !collapsed,
                            }))
                          }
                          className="hover:bg-bg-hover flex flex-1 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors"
                        >
                          <ChevronDown
                            className={cn(
                              "text-text-muted h-4 w-4 shrink-0 transition-transform",
                              { "rotate-180": !collapsed },
                            )}
                            aria-hidden="true"
                          />
                          <span className="text-text-secondary text-xs font-medium">
                            {collapsed
                              ? t("editor.tools.mcpExpandList", "Show tools")
                              : t("editor.tools.mcpCollapseList", "Hide tools")}
                          </span>
                          <span className="text-text-muted text-xs">
                            {t(
                              "editor.tools.mcpSelected",
                              "{{count}} selected",
                              {
                                count: grant.enabledTools?.length ?? 0,
                              },
                            )}
                          </span>
                        </button>
                      ) : (
                        <span className="text-text-muted text-xs">
                          {t("editor.tools.mcpSelected", "{{count}} selected", {
                            count: grant.enabledTools?.length ?? 0,
                          })}
                        </span>
                      )}
                      {hasTools && (
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            className="text-accent text-xs hover:underline disabled:no-underline disabled:opacity-50"
                            disabled={
                              (grant.enabledTools?.length ?? 0) === tools.length
                            }
                            onClick={() =>
                              setMcpEnabledTools(
                                m.id,
                                tools.map((tool) => tool.name),
                              )
                            }
                          >
                            {t("editor.tools.selectAll", "Select all")}
                          </button>
                          <button
                            type="button"
                            className="text-accent text-xs hover:underline disabled:no-underline disabled:opacity-50"
                            disabled={(grant.enabledTools?.length ?? 0) === 0}
                            onClick={() => setMcpEnabledTools(m.id, [])}
                          >
                            {t("editor.tools.clear", "Clear")}
                          </button>
                        </div>
                      )}
                    </div>
                    <McpServerInstructions
                      instructions={mcpInstructions[m.id]}
                    />
                    {hasTools && !collapsed && (
                      <div className="flex flex-col gap-2">
                        {tools.map((tool) => (
                          <SelectableCard
                            key={tool.name}
                            selected={(grant.enabledTools ?? []).includes(
                              tool.name,
                            )}
                            onToggle={() => {
                              const cur = new Set(grant.enabledTools ?? []);
                              if (cur.has(tool.name)) cur.delete(tool.name);
                              else cur.add(tool.name);
                              setMcpEnabledTools(m.id, [...cur]);
                            }}
                            title={
                              <span className="font-mono text-xs">
                                {tool.name}
                              </span>
                            }
                            meta={
                              <ToolTokens
                                tool={{
                                  mcp: { connectionId: m.id, tool: tool.name },
                                }}
                              />
                            }
                            description={
                              <span className="flex flex-col gap-1.5">
                                {tool.description && (
                                  <span>{tool.description}</span>
                                )}
                                <McpToolArgs args={tool.args} />
                              </span>
                            }
                          />
                        ))}
                      </div>
                    )}
                    {(grant.enabledTools?.length ?? 0) === 0 && (
                      <p className="text-warning text-xs">
                        {t(
                          "editor.tools.mcpNoTools",
                          "Select at least one tool, or this server does nothing.",
                        )}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </Section>

      {/* An integration's toolpack is not something a rule runs. */}
      {!decides && (
        <Section
          id="tools-integrations"
          icon={Puzzle}
          title={t("editor.tools.integrations", "Integrations")}
          description={t(
            "editor.tools.integrationsDesc",
            "Toolpacks from activated catalog integrations.",
          )}
          action={
            <CreateButton
              label={t("editor.tools.createNew", "New")}
              onClick={() => integrationModal.open({})}
            />
          }
        >
          {catalog.integrationInstances.length === 0 ? (
            <p className="text-text-muted text-xs">
              {t(
                "editor.tools.noIntegrations",
                "No integrations activated yet.",
              )}
            </p>
          ) : (
            catalog.integrationInstances.map((inst) => {
              const grant = nonRag.find(
                (g) =>
                  g.source === "INTEGRATION" &&
                  g.integrationInstanceId === inst.id,
              );
              // What this agent can actually be offered from the pack. A watcher does not get the
              // delivery tools, so granting the integration must not enable one either.
              const offered = offeredPackTools(inst.tools, observing);
              const allTools = offered.map((tool) => tool.name);
              const collapsed = integrationCollapsed[inst.id] ?? true;
              return (
                <div key={inst.id} className="flex flex-col gap-2">
                  <EditableCard
                    editLabel={t("common.edit", "Edit")}
                    onEdit={() => integrationModal.open({ id: inst.id })}
                  >
                    <SelectableCard
                      selected={!!grant}
                      onToggle={() => toggleIntegration(inst.id, allTools)}
                      icon={integrationIcon(inst.catalogType)}
                      title={inst.name}
                      meta={
                        <SourceTokens
                          source={{ integration: String(inst.id) }}
                        />
                      }
                      badge={
                        <Badge variant="info">
                          {kindLabel(inst.kind ?? inst.catalogType)}
                        </Badge>
                      }
                    />
                  </EditableCard>
                  {grant && offered.length > 0 && (
                    <div className="border-border ml-6 flex flex-col gap-2 border-l pl-3">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() =>
                          setIntegrationCollapsed((prev) => ({
                            ...prev,
                            [inst.id]: !collapsed,
                          }))
                        }
                        className="hover:bg-bg-hover flex items-center gap-2 rounded-md px-2 py-1 text-left transition-colors"
                      >
                        <ChevronDown
                          className={cn(
                            "text-text-muted h-4 w-4 shrink-0 transition-transform",
                            { "rotate-180": !collapsed },
                          )}
                          aria-hidden="true"
                        />
                        <span className="text-text-secondary text-xs font-medium">
                          {collapsed
                            ? t(
                                "editor.tools.integrationExpandList",
                                "Show tools",
                              )
                            : t(
                                "editor.tools.integrationCollapseList",
                                "Hide tools",
                              )}
                        </span>
                        <span className="text-text-muted text-xs">
                          {t("editor.tools.mcpSelected", "{{count}} selected", {
                            count: grant.enabledTools?.length ?? 0,
                          })}
                        </span>
                      </button>
                      {!collapsed &&
                        offered.map((tool) => {
                          const meta = toolpackToolMeta(tool.name, t);
                          return (
                            <SelectableCard
                              key={tool.name}
                              selected={(grant.enabledTools ?? []).includes(
                                tool.name,
                              )}
                              onToggle={() =>
                                toggleIntegrationTool(inst.id, tool.name)
                              }
                              icon={meta.icon}
                              title={meta.label}
                              meta={
                                <ToolTokens
                                  tool={{
                                    integration: {
                                      instanceId: inst.id,
                                      tool: tool.name,
                                    },
                                  }}
                                />
                              }
                              description={
                                <span className="flex flex-col gap-1.5">
                                  {meta.description && (
                                    <span>{meta.description}</span>
                                  )}
                                  {tool.args.length > 0 && (
                                    <ToolArgPills
                                      args={withToolpackArgNotes(
                                        tool.name,
                                        tool.args,
                                        t,
                                      )}
                                    />
                                  )}
                                </span>
                              }
                            />
                          );
                        })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </Section>
      )}

      {!decides && (
        <Section
          id="tools-tables"
          icon={Table2}
          title={t("editor.tools.tables", "Tables")}
          description={t(
            "editor.tools.tablesDesc",
            "Tables this agent looks up to answer with the exact value. What it reads can be said to the customer.",
          )}
          action={
            <CreateButton
              label={t("editor.tools.createNew", "New")}
              onClick={() => {
                // An edit still being fetched must not open over the new table.
                tableSession.current++;
                setOpeningTable(null);
                tableModal.open({});
              }}
            />
          }
        >
          {grantedTables > MANY_TABLES && (
            <p className="border-warning bg-warning-soft text-text-primary rounded-lg border px-3 py-2 text-xs">
              {t(
                "editor.tools.manyTables",
                "{{n}} tables are on. Each one adds to every call, and with many of them the agent can look in the wrong one. Keep only the ones it needs.",
                { n: grantedTables },
              )}
            </p>
          )}
          {catalog.dataTables.length === 0 ? (
            <p className="text-text-muted text-xs">
              {t(
                "editor.tools.noTables",
                "No tables yet. Create one with New, or from a CSV in Components.",
              )}
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {catalog.dataTables.map((table) => (
                <EditableCard
                  key={table.id}
                  editLabel={t("common.edit", "Edit")}
                  onEdit={() => void openTable(table.id)}
                  busy={openingTable === table.id}
                >
                  <SelectableCard
                    selected={nonRag.some(
                      (g) =>
                        g.source === "DATA_TABLE" && g.dataTableId === table.id,
                    )}
                    onToggle={() => toggleTable(table.id)}
                    icon={Table2}
                    title={table.name}
                    meta={
                      <ToolTokens
                        tool={{ name: table.toolName, kind: "table" }}
                      />
                    }
                    badge={
                      <Badge
                        variant={table.rowCount === 0 ? "warning" : "secondary"}
                      >
                        {table.rowCount === 0
                          ? t("editor.tools.tableEmpty", "No rows")
                          : t("editor.tools.tableRows", "Rows: {{rows}}", {
                              rows: table.rowCount.toLocaleString(
                                i18n.language,
                              ),
                            })}
                      </Badge>
                    }
                    description={
                      table.available
                        ? (table.description ?? undefined)
                        : table.enabled
                          ? t(
                              "editor.tools.tableHidden",
                              "Every column is hidden from agents, so the agent will not see this table.",
                            )
                          : t(
                              "editor.tools.tableDisabled",
                              "Off: the agent will not see this table.",
                            )
                    }
                  />
                </EditableCard>
              ))}
            </div>
          )}
        </Section>
      )}

      {/* A DOCUMENT IS AN ATTACHMENT TO THE CUSTOMER, so the muted assembly does not build one: the
          tools this section grants would exist in the console and never in the turn. */}
      {!observing && !voice && !decides && (
        <Section
          id="tools-documents"
          icon={FileText}
          title={t("editor.tools.documents", "Documents")}
          description={t(
            "editor.tools.documentsDesc",
            "Templates this agent may issue and attach to a reply. Each one becomes a tool of its own.",
          )}
          action={
            <CreateButton
              label={t("editor.tools.createNew", "New")}
              busy={loadingStarters}
              onClick={() => void openDocumentCreate()}
            />
          }
        >
          {catalog.documentTemplates.length === 0 ? (
            <p className="text-text-muted text-xs">
              {t(
                "editor.tools.noDocuments",
                "No document templates yet. Create the first one with New.",
              )}
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {catalog.documentTemplates.map((tpl) => (
                <EditableCard
                  key={tpl.id}
                  editLabel={t(
                    "editor.tools.documentPreview",
                    "Preview and edit this template",
                  )}
                  onEdit={() => void openDocument(tpl.id)}
                  busy={openingDocument === tpl.id}
                >
                  <SelectableCard
                    selected={nonRag.some(
                      (g) =>
                        g.source === "DOCUMENT" &&
                        g.documentTemplateId === tpl.id,
                    )}
                    onToggle={() => toggleDocument(tpl.id)}
                    icon={FileText}
                    title={tpl.name}
                    meta={<ToolTokens tool={{ templateId: String(tpl.id) }} />}
                    badge={
                      <Badge variant="secondary" className="break-all">
                        {tpl.toolName}
                      </Badge>
                    }
                    // NOTE: AVAILABLE, not merely enabled. Assembly skips a template for two
                    // reasons with different remedies (a switch on this template, or content this
                    // build cannot read, edited from the client that wrote it), so each gets its own
                    // message; otherwise a granted tool silently never appears.
                    description={
                      tpl.available
                        ? (tpl.description ?? undefined)
                        : tpl.enabled
                          ? t(
                              "editor.tools.documentUnreadable",
                              "Written by a newer version, so the agent will not see this tool until it is edited from there.",
                            )
                          : t(
                              "editor.tools.documentDisabled",
                              "Disabled: the agent will not see this tool.",
                            )
                    }
                  />
                </EditableCard>
              ))}
            </div>
          )}
        </Section>
      )}

      <CollapsibleSection
        id="tools-native"
        icon={Wrench}
        title={t("editor.tools.native", "Native tools")}
        description={t(
          "editor.tools.nativeDesc",
          "Built-in actions the agent can take. Selected tools are available to the agent.",
        )}
        badge={
          <span className="text-text-muted flex items-center gap-1.5 text-xs font-normal">
            {t("editor.tools.nativeActiveCount", "{{count}} active", {
              count: [...selectedNative].filter(offeredToRules).length,
            })}
            {nativeConfigured && (
              <span
                className="bg-accent-solid h-1.5 w-1.5 rounded-full"
                aria-hidden="true"
              />
            )}
          </span>
        }
      >
        {observing && !decides && (
          <p className="text-text-muted text-xs">
            {t(
              "editor.tools.observingDelivery",
              "This agent only observes, so the tools that deliver something to the customer (reactions, images, documents) are not listed: its turn is built with a muted client and would refuse them.",
            )}
          </p>
        )}
        {/* One column on questions and rules, where the cards below it are full width too: a
            single card in a two-column grid would sit at half their width. */}
        <div className={decides ? "grid gap-2" : "grid gap-2 sm:grid-cols-2"}>
          {catalog.native
            .filter((n) => !(observing && n.deliversToCustomer))
            .filter((n) => offeredToRules(n.name))
            .filter(
              (n) =>
                n.name !== HANDOFF_TOOL &&
                n.name !== KANBAN_TOOL &&
                n.name !== ATTR_TOOL &&
                n.name !== LABEL_TOOL &&
                n.name !== UPDATE_KANBAN_TOOL &&
                n.name !== OPEN_CASE_TOOL &&
                n.name !== SEND_IMAGE_TOOL &&
                n.name !== RESOLVE_TOOL &&
                n.name !== PRIORITY_TOOL,
            )
            .map((n) => {
              const meta = nativeToolMeta(n.name, t);
              return (
                <SelectableCard
                  key={n.name}
                  id={nativeToolAnchor(n.name)}
                  selected={selectedNative.has(n.name)}
                  onToggle={() => toggleNative(n.name)}
                  icon={meta.icon}
                  title={meta.label}
                  meta={<ToolTokens tool={{ name: n.name, kind: "native" }} />}
                  description={meta.description}
                />
              );
            })}
        </div>
        {handoffEntry && (
          <ConfigurableToolCard
            selected={handoffEnabled}
            id={nativeToolAnchor(HANDOFF_TOOL)}
            onToggle={() => toggleNative(HANDOFF_TOOL)}
            icon={nativeToolMeta(HANDOFF_TOOL, t).icon}
            title={nativeToolMeta(HANDOFF_TOOL, t).label}
            meta={<ToolTokens tool={{ name: HANDOFF_TOOL, kind: "native" }} />}
            description={
              decides
                ? t(
                    "editor.handoffDescDecisions",
                    "Escalate the conversation to a human agent.",
                  )
                : nativeToolMeta(HANDOFF_TOOL, t).description
            }
            configured={
              handoff.mode !== "route" ||
              (!decides &&
                (handoff.instructions.trim() !== "" || !transferWithSummary))
            }
            warning={
              decides && handoff.mode === "agent_choice" ? (
                <p className="text-warning text-xs" role="alert">
                  {t(
                    "editor.handoffAgentChoiceDecisions",
                    "This handoff is set to let the AI choose, and questions and rules have no model to choose: pick Chatwoot routing or a specific agent or team.",
                  )}
                </p>
              ) : undefined
            }
          >
            {/* The summary is written by a model: questions and rules have none. */}
            {!decides && (
              <SwitchField
                checked={transferWithSummary}
                onCheckedChange={setTransferWithSummary}
                label={t(
                  "editor.transferWithSummary",
                  "Post a private summary before handing off to a human",
                )}
              />
            )}
            <FormField
              label={t("editor.handoffTarget", "Who receives the handoff")}
              group
            >
              <Dropdown
                value={handoff.mode}
                ariaLabel={t(
                  "editor.handoffTarget",
                  "Who receives the handoff",
                )}
                onChange={(value) => {
                  // NOTE: picking the mode already in force must WRITE nothing. `Dropdown` fires
                  // onChange for the current value too, and re-picking `pinned` would rewrite
                  // `targetInstanceId` to `pinnedInstanceId` (null wherever the picker cannot offer
                  // targets), which fails the keep-target check and erases the setting.
                  if (value === handoff.mode) return;
                  setHandoff({
                    ...handoff,
                    mode: value,
                    target: value === "pinned" ? handoff.target : "",
                    // NOTE: no fallback to the recorded account, BECAUSE of the guard above: reaching
                    // here with `pinned` means the mode was something else, and the item is then
                    // selectable only with exactly one account, where `pinnedInstanceId` is filled.
                    // A `?? handoff.targetInstanceId` would be dead code no test can pin.
                    targetInstanceId:
                      value === "pinned" ? pinnedInstanceId : null,
                  });
                }}
                items={[
                  {
                    value: "route",
                    label: t(
                      "editor.handoffRoute",
                      "Chatwoot routing (default)",
                    ),
                  },
                  {
                    value: "pinned",
                    label: t(
                      "editor.handoffPinned",
                      "A specific agent or team",
                    ),
                    // Never disable the mode the config is ALREADY in and the runtime still honors:
                    // a disabled current value reads as "this is broken, fix it" about a setting
                    // that works.
                    disabled: handoff.mode !== "pinned" && !pinnedSelectable,
                    disabledHint: pinnedHint,
                  },
                  // Not offered where no model chooses. A stored one stays visible, disabled, so the
                  // select names it while the warning above says what to pick instead.
                  ...(decides && handoff.mode !== "agent_choice"
                    ? []
                    : [
                        {
                          value: "agent_choice",
                          label: t(
                            "editor.handoffAgentChoice",
                            "Let the AI choose",
                          ),
                          disabled: decides,
                        },
                      ]),
                ]}
              />
            </FormField>
            {!!handoffData?.inboxesWithoutMembers.length && (
              <p className="text-warning text-xs" role="status">
                {t(
                  "editor.handoffInboxWithoutMembers",
                  "These inboxes have no members in Chatwoot: {{inboxes}}. Until you add members to the inbox in Chatwoot, no agent is offered for their conversations, and a handoff to a team sets the team without assigning anyone in it.",
                  {
                    inboxes: handoffData.inboxesWithoutMembers
                      .map((i) => i.name)
                      .join(", "),
                  },
                )}
              </p>
            )}
            {/* One incomplete-list warning for every mode: a member list Chatwoot did not return
                means the inboxes named above may not be all, whatever the mode. */}
            <ChatwootTargetsWarning
              data={handoffData}
              needs={["members", "teams"]}
            />
            {handoffData &&
              !handoffFailed &&
              !pinnedSelectable &&
              !pinnedKept &&
              pinnedHint && (
                <p className="text-text-muted text-xs">{pinnedHint}</p>
              )}
            {pinnedKept && !pinnedOfferable && (
              <p className="text-text-muted text-xs">
                {t(
                  "editor.handoffPinnedKept",
                  "This agent serves inboxes in more than one Chatwoot account, so targets cannot be listed here. The saved target belongs to {{account}} and is used only in that account; elsewhere the AI picks.",
                  {
                    account:
                      storedPinnedAccount?.accountName ??
                      `#${storedPinnedAccount?.accountId}`,
                  },
                )}
              </p>
            )}
            {handoff.mode === "pinned" && pinnedOfferable && (
              <FormField
                label={t("editor.handoffPick", "Agent or team")}
                group
                description={t(
                  "editor.handoffPickHint",
                  "The members of this agent's inboxes and the account's teams, loaded from Chatwoot.",
                )}
              >
                <Dropdown
                  value={handoff.target || null}
                  ariaLabel={t("editor.handoffPick", "Agent or team")}
                  placeholder={t("editor.handoffNone", "Select…")}
                  onChange={(value) =>
                    setHandoff({
                      ...handoff,
                      target: value,
                      targetInstanceId: pinnedInstanceId,
                    })
                  }
                  items={[
                    ...pinnedItems,
                    ...(pinnedUnavailable || pinnedUnverified
                      ? [
                          {
                            value: handoff.target,
                            label: pinnedUnverified
                              ? t(
                                  "editor.handoffSavedTarget",
                                  "Saved (#{{id}})",
                                  {
                                    id: handoff.target.split(":")[1] ?? "",
                                  },
                                )
                              : t(
                                  "editor.handoffUnavailableTarget",
                                  "Unavailable (#{{id}})",
                                  { id: handoff.target.split(":")[1] ?? "" },
                                ),
                            disabled: true,
                          },
                        ]
                      : []),
                  ]}
                />
                {pinnedUnavailable && (
                  <span className="text-warning text-xs" role="status">
                    {t(
                      "editor.handoffUnavailableTargetHint",
                      "The saved agent is not a member of this agent's inboxes in Chatwoot, or left the account. Transfers still try to assign them. Choose another agent or team.",
                    )}
                  </span>
                )}
                {pinnedGaps.length > 0 && (
                  <span className="text-warning text-xs" role="status">
                    {t(
                      "editor.handoffPinnedNotInInboxes",
                      "This agent is not a member of these inboxes in Chatwoot: {{inboxes}}. Transfers from their conversations still try to assign them.",
                      { inboxes: pinnedGaps.join(", ") },
                    )}
                  </span>
                )}
                {/* No "no targets" line: a connected account with no member in any inbox is named by
                    the warning above, and a list Chatwoot did not return by the incomplete-list one. */}
              </FormField>
            )}
            {handoff.mode === "agent_choice" && !decides && (
              <p className="text-text-muted text-xs">
                {handoff.destinations.length > 0
                  ? t(
                      "editor.handoffAgentChoiceListHint",
                      "The AI picks one of the destinations selected below when handing off. Optionally steer it from the instructions (e.g. send billing questions to Finance).",
                    )
                  : t(
                      "editor.handoffAgentChoiceHint",
                      "The AI sees the members of the conversation's inbox and your Chatwoot teams, and picks one when handing off. Optionally steer it from the instructions (e.g. send billing questions to Finance).",
                    )}
              </p>
            )}
            {handoff.mode === "agent_choice" &&
              !decides &&
              handoffData &&
              !handoffFailed &&
              (pinnedOfferable || handoff.destinations.length > 0) && (
                <HandoffDestinationsFields
                  handoff={handoff}
                  setHandoff={setHandoff}
                  teams={handoffData.teams}
                  agents={handoffData.agents}
                  instanceId={pinnedInstanceId}
                />
              )}
            {!decides && (
              <FormField
                label={t("editor.handoffInstructions", "Transfer instructions")}
                error={refusals.handoffInstructions}
                group
                description={t(
                  "editor.handoffInstructionsHint",
                  "Optional. Centralizes the transfer logic (when and to whom to escalate). Appended to the handoff tool description the AI reads.",
                )}
              >
                <Textarea
                  value={handoff.instructions}
                  onChange={(e) =>
                    setHandoff({ ...handoff, instructions: e.target.value })
                  }
                  rows={3}
                  maxLength={TOOL_INSTRUCTIONS_MAX}
                  placeholder={t(
                    "editor.handoffInstructionsPlaceholder",
                    "e.g. Only escalate after two failed attempts. Send billing issues to the Finance team.",
                  )}
                />
                <FieldSize
                  max={TOOL_INSTRUCTIONS_MAX}
                  text={handoff.instructions}
                  sentWith="toolDescription"
                />
              </FormField>
            )}
          </ConfigurableToolCard>
        )}
        {kanbanEntry && (
          <ConfigurableToolCard
            selected={kanbanEnabled}
            id={nativeToolAnchor(KANBAN_TOOL)}
            onToggle={() => toggleNative(KANBAN_TOOL)}
            icon={nativeToolMeta(KANBAN_TOOL, t).icon}
            title={nativeToolMeta(KANBAN_TOOL, t).label}
            meta={<ToolTokens tool={{ name: KANBAN_TOOL, kind: "native" }} />}
            description={nativeToolMeta(KANBAN_TOOL, t).description}
            configured={
              !decides &&
              (kanbanInstructions.trim() !== "" || kanbanRequireBasis)
            }
          >
            {!decides && (
              <FormField
                label={t("editor.kanbanInstructions", "Funnel guidance")}
                error={refusals.kanbanInstructions}
                group
                description={t(
                  "editor.kanbanInstructionsHint",
                  "Optional: describe your funnel and rules for moving the card; the AI already receives its steps and card data.",
                )}
              >
                <Textarea
                  value={kanbanInstructions}
                  onChange={(e) => setKanbanInstructions(e.target.value)}
                  rows={3}
                  maxLength={TOOL_INSTRUCTIONS_MAX}
                  placeholder={t(
                    "editor.kanbanInstructionsPlaceholder",
                    'e.g. Move to "Proposal sent" only after pricing was shared. Never skip steps.',
                  )}
                />
                <FieldSize
                  max={TOOL_INSTRUCTIONS_MAX}
                  text={kanbanInstructions}
                  sentWith="toolDescription"
                />
              </FormField>
            )}
            {/* Asked of a model: questions and rules have none, and no rule moves the card. */}
            {!decides && (
              <SwitchField
                checked={kanbanRequireBasis}
                onCheckedChange={setKanbanRequireBasis}
                label={t(
                  "editor.kanbanRequireBasis",
                  "Check what the customer said before moving the card",
                )}
                help={t(
                  "editor.kanbanRequireBasisHelp",
                  "Before moving the card, the AI must pick from a list what the conversation says about the target step. If it marks that the customer is only asking or that the step hasn't happened yet, the card stays put and the AI is told which step it's in.\n\nTurn this on if your agent uses gpt-6-luna and customers often ask about status, deadlines, cancellations or what might happen. In tests, this helped keep the AI from moving the card and telling the customer they'd canceled when they'd only asked about a fee.\n\nWith other models, leave this off by default, as they rarely moved cards by mistake in tests and one stopped recording quoted prices on the card. With it on, even after “go ahead and confirm,” the AI may say it can't confirm the booking and hand off to a human.",
                )}
              />
            )}
          </ConfigurableToolCard>
        )}
        {updateKanbanEntry && (
          <ConfigurableToolCard
            selected={updateKanbanEnabled}
            id={nativeToolAnchor(UPDATE_KANBAN_TOOL)}
            onToggle={() => toggleNative(UPDATE_KANBAN_TOOL)}
            icon={nativeToolMeta(UPDATE_KANBAN_TOOL, t).icon}
            title={nativeToolMeta(UPDATE_KANBAN_TOOL, t).label}
            meta={
              <ToolTokens tool={{ name: UPDATE_KANBAN_TOOL, kind: "native" }} />
            }
            description={nativeToolMeta(UPDATE_KANBAN_TOOL, t).description}
            configured={!decides && updateKanbanTaskInstructions.trim() !== ""}
          >
            {!decides && (
              <FormField
                label={t("editor.updateKanbanInstructions", "Usage guidance")}
                error={refusals.updateKanbanInstructions}
                group
                description={t(
                  "editor.updateKanbanInstructionsHint",
                  "Optional. Say when and how the agent should change the card's title, description, priority, or dates.",
                )}
              >
                <Textarea
                  value={updateKanbanTaskInstructions}
                  onChange={(e) =>
                    setUpdateKanbanTaskInstructions(e.target.value)
                  }
                  rows={3}
                  maxLength={TOOL_INSTRUCTIONS_MAX}
                  placeholder={t(
                    "editor.updateKanbanInstructionsPlaceholder",
                    "e.g. When the customer confirms a meeting, set the due date; keep the title as the customer's full name.",
                  )}
                />
                <FieldSize
                  max={TOOL_INSTRUCTIONS_MAX}
                  text={updateKanbanTaskInstructions}
                  sentWith="toolDescription"
                />
              </FormField>
            )}
          </ConfigurableToolCard>
        )}
        {openCaseEntry && !(observing && openCaseEntry.deliversToCustomer) && (
          <ConfigurableToolCard
            selected={openCaseEnabled}
            id={nativeToolAnchor(OPEN_CASE_TOOL)}
            onToggle={() => toggleNative(OPEN_CASE_TOOL)}
            icon={nativeToolMeta(OPEN_CASE_TOOL, t).icon}
            title={nativeToolMeta(OPEN_CASE_TOOL, t).label}
            meta={
              <ToolTokens tool={{ name: OPEN_CASE_TOOL, kind: "native" }} />
            }
            description={nativeToolMeta(OPEN_CASE_TOOL, t).description}
            configured={crossInboxCase.targetInboxId !== ""}
            warning={
              crossInboxCase.targetInboxId === ""
                ? t(
                    "editor.crossInboxCase.noInbox",
                    "Pick a destination inbox: until then the agent is not offered this tool.",
                  )
                : undefined
            }
          >
            <CrossInboxCaseFields
              agentId={agentId}
              conditionAttributes={conditionAttributes}
              value={crossInboxCase}
              onChange={setCrossInboxCase}
            />
          </ConfigurableToolCard>
        )}
        {sendImageEntry &&
          !(observing && sendImageEntry.deliversToCustomer) && (
            <ConfigurableToolCard
              selected={sendImageEnabled}
              id={nativeToolAnchor(SEND_IMAGE_TOOL)}
              onToggle={() => toggleNative(SEND_IMAGE_TOOL)}
              icon={nativeToolMeta(SEND_IMAGE_TOOL, t).icon}
              title={nativeToolMeta(SEND_IMAGE_TOOL, t).label}
              meta={
                <ToolTokens tool={{ name: SEND_IMAGE_TOOL, kind: "native" }} />
              }
              description={nativeToolMeta(SEND_IMAGE_TOOL, t).description}
              configured={!sendImageNoHost}
              warning={
                sendImageNoHost
                  ? t(
                      "editor.sendImageNoHost",
                      "No host is allowed yet, so every call is refused. Add at least one host.",
                    )
                  : undefined
              }
            >
              <SendImageFields
                sendImage={sendImage}
                setSendImage={setSendImage}
              />
            </ConfigurableToolCard>
          )}
        {resolveEntry && (
          <ConfigurableToolCard
            selected={resolveEnabled}
            id={nativeToolAnchor(RESOLVE_TOOL)}
            onToggle={() => toggleNative(RESOLVE_TOOL)}
            icon={nativeToolMeta(RESOLVE_TOOL, t).icon}
            title={nativeToolMeta(RESOLVE_TOOL, t).label}
            meta={<ToolTokens tool={{ name: RESOLVE_TOOL, kind: "native" }} />}
            description={nativeToolMeta(RESOLVE_TOOL, t).description}
            configured={resolveConversation.assignLabels.length > 0}
          >
            <ResolveConversationFields
              agentId={agentId}
              value={resolveConversation}
              onChange={setResolveConversation}
            />
          </ConfigurableToolCard>
        )}
        {priorityEntry && (
          <ConfigurableToolCard
            selected={priorityEnabled}
            id={nativeToolAnchor(PRIORITY_TOOL)}
            onToggle={() => toggleNative(PRIORITY_TOOL)}
            icon={nativeToolMeta(PRIORITY_TOOL, t).icon}
            title={nativeToolMeta(PRIORITY_TOOL, t).label}
            meta={<ToolTokens tool={{ name: PRIORITY_TOOL, kind: "native" }} />}
            description={nativeToolMeta(PRIORITY_TOOL, t).description}
            configured={priorityConfigured}
          >
            <ConversationPriorityFields
              conversationPriority={conversationPriority}
              setConversationPriority={setConversationPriority}
              showInstructions={!decides}
              instructionsError={refusals.priorityInstructions}
            />
          </ConfigurableToolCard>
        )}
        {attrEntry && (
          <ConfigurableToolCard
            selected={attrEnabled}
            id={nativeToolAnchor(ATTR_TOOL)}
            onToggle={() => toggleNative(ATTR_TOOL)}
            icon={nativeToolMeta(ATTR_TOOL, t).icon}
            title={nativeToolMeta(ATTR_TOOL, t).label}
            meta={<ToolTokens tool={{ name: ATTR_TOOL, kind: "native" }} />}
            description={nativeToolMeta(ATTR_TOOL, t).description}
            configured={
              (!decides && customAttributeInstructions.trim() !== "") ||
              hasWritableAttributes(writableAttributes)
            }
          >
            {!decides && (
              <FormField
                label={t("editor.attrInstructions", "Usage guidance")}
                error={refusals.attributeInstructions}
                group
                description={t(
                  "editor.attrInstructionsHint",
                  "Optional. Say which conversation, contact, or kanban card attribute the agent should set, and when.",
                )}
              >
                <Textarea
                  value={customAttributeInstructions}
                  onChange={(e) =>
                    setCustomAttributeInstructions(e.target.value)
                  }
                  rows={3}
                  maxLength={TOOL_INSTRUCTIONS_MAX}
                  placeholder={t(
                    "editor.attrInstructionsPlaceholder",
                    'e.g. Save the qualified budget on the contact as "orcamento"; set "lead_stage" on the card.',
                  )}
                />
                <FieldSize
                  max={TOOL_INSTRUCTIONS_MAX}
                  text={customAttributeInstructions}
                  sentWith="toolDescription"
                />
              </FormField>
            )}
            <WritableAttributesFields
              agentId={agentId}
              value={writableAttributes}
              onChange={setWritableAttributes}
            />
          </ConfigurableToolCard>
        )}
        {labelEntry && (
          <ConfigurableToolCard
            selected={labelEnabled}
            id={nativeToolAnchor(LABEL_TOOL)}
            onToggle={() => toggleNative(LABEL_TOOL)}
            icon={nativeToolMeta(LABEL_TOOL, t).icon}
            title={nativeToolMeta(LABEL_TOOL, t).label}
            meta={<ToolTokens tool={{ name: LABEL_TOOL, kind: "native" }} />}
            description={nativeToolMeta(LABEL_TOOL, t).description}
            configured={
              (!decides && labelInstructions.trim() !== "") ||
              protectedLabels.trim() !== "" ||
              allowedLabels.trim() !== "" ||
              labelRemoval === "allowed"
            }
          >
            {!decides && (
              <FormField
                label={t("editor.labelInstructions", "Usage guidance")}
                error={refusals.labelInstructions}
                group
                description={t(
                  "editor.labelInstructionsHint",
                  "Optional. Which labels the conversation, the contact or the card should carry, and when. The AI sees the ones standing now; write your rules here, including which of them are mutually exclusive.",
                )}
              >
                <Textarea
                  value={labelInstructions}
                  onChange={(e) => setLabelInstructions(e.target.value)}
                  rows={3}
                  maxLength={TOOL_INSTRUCTIONS_MAX}
                  placeholder={t(
                    "editor.labelInstructionsPlaceholder",
                    'e.g. The conversation carries exactly one of "category-a", "category-b" or "other": to swap it, name the old one in remove and the new one in add, in the same call. Do not name a label you are not changing.',
                  )}
                />
                <FieldSize
                  max={TOOL_INSTRUCTIONS_MAX}
                  text={labelInstructions}
                  sentWith="toolDescription"
                />
              </FormField>
            )}
            <FormField
              label={t("editor.protectedLabels", "Labels off limits")}
              description={t(
                "editor.protectedLabelsHint",
                "Optional, comma-separated. Labels this agent may neither add nor remove: the ones another system owns. It still sees them and is told it cannot move them.",
              )}
            >
              <Input
                value={protectedLabels}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setProtectedLabels(e.target.value)
                }
                placeholder={t(
                  "editor.protectedLabelsPlaceholder",
                  "e.g. agente-off, testando-agente",
                )}
              />
            </FormField>
            <FormField
              label={t("editor.allowedLabels", "Labels it may add")}
              description={t(
                "editor.allowedLabelsHint",
                "Optional, comma-separated. The only labels this agent may add. Empty: any label, and one the account does not have is created.",
              )}
            >
              <Input
                value={allowedLabels}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setAllowedLabels(e.target.value)
                }
                placeholder={t(
                  "editor.allowedLabelsPlaceholder",
                  "e.g. category-a, category-b, other",
                )}
              />
            </FormField>
            {allowedLabels.trim() !== "" && (
              <FormField
                label={t(
                  "editor.outsideAllowedLabels",
                  "A label outside the list",
                )}
              >
                <Select
                  value={outsideAllowedLabels}
                  onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                    setOutsideAllowedLabels(
                      e.target.value === "accept" ? "accept" : "refuse",
                    )
                  }
                >
                  <option value="refuse">
                    {t(
                      "editor.outsideAllowedLabelsRefuse",
                      "Is refused and not written",
                    )}
                  </option>
                  <option value="accept">
                    {t(
                      "editor.outsideAllowedLabelsAccept",
                      "Is written, and counted in the logs",
                    )}
                  </option>
                </Select>
              </FormField>
            )}
            <FormField
              label={t("editor.labelRemoval", "Labels it may remove")}
              description={t(
                "editor.labelRemovalHint",
                "Only the labels it may add: removing any other is refused and counted in the logs, so another system's labels stay without being listed as off limits. With none listed, it removes none.",
              )}
            >
              <Select
                value={labelRemoval}
                onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
                  setLabelRemoval(
                    e.target.value === "allowed" ? "allowed" : "any",
                  )
                }
              >
                <option value="any">
                  {t(
                    "editor.labelRemovalAny",
                    "Any label, except the ones off limits",
                  )}
                </option>
                <option value="allowed">
                  {t(
                    "editor.labelRemovalAllowed",
                    "Only the labels it may add",
                  )}
                </option>
              </Select>
            </FormField>
          </ConfigurableToolCard>
        )}
        {!decides && (
          <p className="text-text-muted text-xs">
            {t(
              "editor.tools.nativeContextNote",
              "The conversation and contact are provided automatically. The AI only decides to use a tool and fills its specific arguments.",
            )}
          </p>
        )}
        {!decides && selectedNative.size === 0 && (
          <p className="text-text-muted text-xs">
            {t(
              "editor.tools.noNativeSelected",
              "No native tools selected. The agent can only chat.",
            )}
          </p>
        )}
      </CollapsibleSection>

      <ToolEditModal modal={toolModal} sharedNotice onSaved={onToolSaved} />
      <CodeToolEditModal
        modal={codeToolModal}
        sharedNotice
        onSaved={onCodeToolSaved}
      />
      <McpEditModal modal={mcpModal} sharedNotice onSaved={onMcpSaved} />
      <IntegrationEditModal
        modal={integrationModal}
        sharedNotice
        onSaved={onIntegrationSaved}
      />
      <TableModal
        modal={tableModal}
        onSaved={(table) => {
          // NOTE: granted first, then refreshed; the reason is on `onToolSaved` above.
          if (
            !tableModal.payload?.table &&
            !hasGrant(
              (g) => g.source === "DATA_TABLE" && g.dataTableId === table.id,
            )
          ) {
            addGrant({ source: "DATA_TABLE", dataTableId: table.id });
          }
          void onCatalogChange();
        }}
      />
      {/* A save here changes the tool the agent sees (its name, its wording, whether it is
          available at all), so the catalog has to be refetched, exactly like the other three. */}
      <DocumentTemplateModal
        modal={documentModal}
        onSaved={() => void onCatalogChange()}
      />
      <DocumentStarterModal
        modal={starterModal}
        starters={startersLocale === starterLocale ? starters : []}
        startersError={startersError}
        onCreated={onDocumentCreated}
      />
    </div>
  );
}
