// Static tool-name catalogs for the built-in sources, kept dependency-free so the config/HTTP
// layer (agent service, controllers) can validate tool-selection allowlists WITHOUT importing the
// tool builders, which pull in LangChain + the RAG/Chatwoot stacks. native.ts / rag.ts re-export
// these so existing importers keep their path.

export const NATIVE_TOOL_NAMES = [
  "handoff_to_human",
  "private_note",
  "set_custom_attribute",
  "set_labels",
  "set_conversation_priority",
  "resolve_conversation",
  "kanban_move_card",
  "update_kanban_task",
  "set_voice_preference",
  "update_contact",
  "react_to_message",
  "quote_message",
  "send_image",
  "open_case_in_inbox",
  "skip_reply",
  "calculator",
  "get_current_time",
] as const;
export type NativeToolName = (typeof NATIVE_TOOL_NAMES)[number];

// Natives that were renamed, old name to new one. A migration repairs existing rows, but nothing
// repairs a bundle exported earlier: read as an unknown native, the old name would be dropped and the
// capability lost from the restored agent. A removed name (`run_code`) is not listed, since dropping
// it is correct. Only the IMPORT boundary consults this; the API refuses the old name.
export const RENAMED_NATIVE_TOOLS: Readonly<Record<string, NativeToolName>> =
  Object.freeze({
    assign_label: "set_labels",
  });

// The new name for a legacy one, or the name itself when it was never renamed.
export function currentNativeToolName(name: string): string {
  return Object.hasOwn(RENAMED_NATIVE_TOOLS, name)
    ? (RENAMED_NATIVE_TOOLS[name] as string)
    : name;
}

// A name in the list above is RESERVED: the assembly drops any other tool that claims it
// (unique-names.ts), the HTTP tool writers refuse it, and an import renames a bundled tool that
// carries it. None of those reaches a row written BEFORE the name was native: the boot moves such
// rows to the first free `<name>_N`, with every setting naming them, for each name in this list
// (src/modules/tool-definitions/reserve-native-names.ts). Adding a name here is the whole change.
export function isNativeToolName(name: string): name is NativeToolName {
  return (NATIVE_TOOL_NAMES as readonly string[]).includes(name);
}

// The tools of each integration pack, by catalog type: the names its `toolSpecs` declare, kept here
// without the pack so a reader shared with the browser can tell a pack tool from an operator's. A
// test holds this equal to every registered pack. A pack's names are NOT reserved: an operator's
// tool can carry one, so a name alone never says which source built the tool.
const CALENDAR_TOOLS = [
  "calendar_list_events",
  "calendar_check_availability",
  "calendar_create_event",
  "calendar_update_event",
  "calendar_cancel_event",
  "calendar_confirm_appointment",
] as const;
export const TOOLPACK_TOOL_NAMES = {
  ASAAS: [
    "asaas_payment_link_create",
    "asaas_create_pix_charge",
    "asaas_payment_status",
  ],
  GOOGLE_CALENDAR: CALENDAR_TOOLS,
  GOOGLE_CALENDAR_MCP: CALENDAR_TOOLS,
  GOOGLE_DRIVE: ["drive_find_file", "drive_send_file"],
  GOOGLE_SHEETS: ["sheets_append_row", "sheets_find_rows", "sheets_update_row"],
  RESEND: ["resend_send_email", "resend_email_status"],
} as const satisfies Record<string, readonly string[]>;
export type ToolpackCatalogType = keyof typeof TOOLPACK_TOOL_NAMES;

// Whether that pack declares this tool name. Two packs can: both Google Calendar ones do.
export function packDeclaresTool(pack: unknown, name: string): boolean {
  return Object.entries(TOOLPACK_TOOL_NAMES).some(
    ([type, names]) =>
      type === pack && (names as readonly string[]).includes(name),
  );
}

// The first pack that declares this tool name, or null.
export function toolpackOfToolName(name: string): ToolpackCatalogType | null {
  for (const [type, names] of Object.entries(TOOLPACK_TOOL_NAMES))
    if ((names as readonly string[]).includes(name))
      return type as ToolpackCatalogType;
  return null;
}

// Native tools split into two families: `conversation` tools act on the current Chatwoot
// conversation (handoff/note/resolve/…) and need a live client + conversation id; `utility` tools
// are context-free (calculator, clock) and therefore safe to expose in the playground too.
export type NativeToolCategory = "conversation" | "utility";

export const NATIVE_TOOL_CATEGORY: Record<NativeToolName, NativeToolCategory> =
  {
    handoff_to_human: "conversation",
    private_note: "conversation",
    set_custom_attribute: "conversation",
    set_labels: "conversation",
    set_conversation_priority: "conversation",
    resolve_conversation: "conversation",
    kanban_move_card: "conversation",
    update_kanban_task: "conversation",
    set_voice_preference: "conversation",
    update_contact: "conversation",
    react_to_message: "conversation",
    quote_message: "conversation",
    send_image: "conversation",
    open_case_in_inbox: "conversation",
    skip_reply: "conversation",
    calculator: "utility",
    get_current_time: "utility",
  };

// Natives granted by their own configuration rather than by the allowlist: update_contact exists
// when the agent marks a contact field writable (agent.settings.contactFields). A grant toggle for
// it would be a control that changes nothing, so the grant catalog leaves it out.
export const CONFIG_GRANTED_NATIVE_TOOL_NAMES: readonly NativeToolName[] = [
  "update_contact",
];

export const GRANTABLE_NATIVE_TOOL_NAMES = NATIVE_TOOL_NAMES.filter(
  (n) => !CONFIG_GRANTED_NATIVE_TOOL_NAMES.includes(n),
);

export const UTILITY_NATIVE_TOOL_NAMES = NATIVE_TOOL_NAMES.filter(
  (n) => NATIVE_TOOL_CATEGORY[n] === "utility",
);

// Conversation-scoped native tools. The playground exposes these but SIMULATES them (no real
// Chatwoot call / fleet event), so the agent's decision to call them is testable.
export const CONVERSATION_NATIVE_TOOL_NAMES = NATIVE_TOOL_NAMES.filter(
  (n) => NATIVE_TOOL_CATEGORY[n] === "conversation",
);

// What `set_conversation_priority` takes: Chatwoot's conversation priorities, and `none`, which
// clears it. Also the entries of `settings.setConversationPriority.allowed`.
export const CONVERSATION_PRIORITY_VALUES = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const;
export type ConversationPriorityValue =
  (typeof CONVERSATION_PRIORITY_VALUES)[number];
// What that tool reports per call: the priority asked for and whether the allowed list let it through.
export type PriorityCallReporter = (call: {
  priority: ConversationPriorityValue;
  outcome: "set" | "refused";
}) => void;

// What handoff_to_human reports when the operator's closed list of destinations decided where a call
// went: the destination the model named (null when it named none), and where the conversation went.
// `fallback` is the list's default; `routing` is Chatwoot's own, when the list has no default.
export type HandoffDestinationReporter = (call: {
  asked: string | null;
  outcome: "chosen" | "fallback" | "routing";
  destination: { kind: "agent" | "team"; id: number; name: string } | null;
}) => void;

// The tool that opens the customer's case in another inbox.
export const OPEN_CASE_TOOL_NAME = "open_case_in_inbox";
// The sentence that tool's result carries when it handed the conversation to people instead (its
// failure fallback, or the output check's policy), read by the hand-back rule (graph/handback.ts)
// the way `HANDOFF_DONE_PREFIX` is read off `handoff_to_human`.
export const OPEN_CASE_HANDED_MARK =
  "This conversation was handed to the human team";

// Built by configuration rather than granted (`tts.textChoice`), so not in the native catalog; named
// here, in a module with no imports, so the console can ask about it without loading the tool.
export const REPLY_AS_TEXT_TOOL = "reply_as_text";

export const RAG_TOOL_NAMES = ["search_knowledge", "suggest_kb_entry"] as const;
export type RagToolName = (typeof RAG_TOOL_NAMES)[number];

// The immediate close's own result, shared so a reader asking "did this turn close the
// conversation" matches the same literal the tool writes.
export const RESOLVE_DONE = "Conversation resolved.";

// What a successful `handoff_to_human` leaves in the thread, named once because two places compare
// against it. The AI message carrying the call is checkpointed before the tool runs, so only this
// TOOL RESULT separates a transfer that happened from one that threw or was refused by a
// precondition. The hand-back decision (../handback.ts) matches this prefix.
export const HANDOFF_DONE_PREFIX = "Handed off to a human";

// The tool that produces it. A result is only that tool's result if the tool node says so, and the
// NAME is a native's identity: not renameable, not namespaced, and reserved by the assembly even when
// unbuilt (../tools/unique-names.ts). Without the name, any external tool returning text that opens
// with the prefix above would announce a hand-back that never happened.
export const HANDOFF_TOOL_NAME = "handoff_to_human";
