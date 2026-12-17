import type { TFunction } from "i18next";
import {
  ArrowRightLeft,
  BellOff,
  Calculator,
  CheckCircle2,
  Clock,
  Flag,
  FolderInput,
  Image as ImageIcon,
  LayoutGrid,
  type LucideIcon,
  MessageSquareQuote,
  Mic,
  Smile,
  SquarePen,
  StickyNote,
  Tag,
  Tags,
  UserRoundPen,
} from "lucide-react";

// Display metadata for the built-in native tools (icon + friendly label + one-line description),
// shared by the agent editor's tool cards and the Components catalog. The graph-side catalog
// (src/graph/tools/catalog.ts) stays dependency-free; this is the UI-only projection.

export const NATIVE_TOOL_ICONS: Record<string, LucideIcon> = {
  handoff_to_human: ArrowRightLeft,
  private_note: StickyNote,
  set_custom_attribute: Tag,
  set_labels: Tags,
  set_conversation_priority: Flag,
  resolve_conversation: CheckCircle2,
  kanban_move_card: LayoutGrid,
  update_kanban_task: SquarePen,
  set_voice_preference: Mic,
  update_contact: UserRoundPen,
  react_to_message: Smile,
  quote_message: MessageSquareQuote,
  send_image: ImageIcon,
  open_case_in_inbox: FolderInput,
  skip_reply: BellOff,
  calculator: Calculator,
  get_current_time: Clock,
};

export interface NativeToolMeta {
  label: string;
  description: string;
  icon: LucideIcon;
}

// Static t() calls (one per tool) so the i18n extractor + the no-dynamic-i18n-key lint are happy.
export function nativeToolMeta(name: string, t: TFunction): NativeToolMeta {
  const icon = NATIVE_TOOL_ICONS[name] ?? Tag;
  switch (name) {
    case "handoff_to_human":
      return {
        icon,
        label: t("nativeTools.handoff_to_human.label", "Hand off to human"),
        description: t(
          "nativeTools.handoff_to_human.desc",
          "Escalate the conversation to a human agent, optionally with a summary note.",
        ),
      };
    case "private_note":
      return {
        icon,
        label: t("nativeTools.private_note.label", "Private note"),
        description: t(
          "nativeTools.private_note.desc",
          "Post an internal note visible only to human agents, not the customer.",
        ),
      };
    case "set_custom_attribute":
      return {
        icon,
        label: t("nativeTools.set_custom_attribute.label", "Set attribute"),
        description: t(
          "nativeTools.set_custom_attribute.desc",
          "Set a conversation custom attribute (e.g. lead stage, qualification flag).",
        ),
      };
    case "set_labels":
      return {
        icon,
        label: t("nativeTools.set_labels.label", "Set labels"),
        description: t(
          "nativeTools.set_labels.desc",
          "Set which labels (tags) the conversation carries, adding and removing in one write (vip, urgent, lead…).",
        ),
      };
    case "set_conversation_priority":
      return {
        icon,
        label: t(
          "nativeTools.set_conversation_priority.label",
          "Set conversation priority",
        ),
        description: t(
          "nativeTools.set_conversation_priority.desc",
          "Mark the conversation urgent, high, medium or low (or clear it), so the team can sort and filter its queue by priority.",
        ),
      };
    case "resolve_conversation":
      return {
        icon,
        label: t("nativeTools.resolve_conversation.label", "Resolve"),
        description: t(
          "nativeTools.resolve_conversation.desc",
          "Mark the conversation as resolved when the request is fully handled.",
        ),
      };
    case "kanban_move_card":
      return {
        icon,
        label: t("nativeTools.kanban_move_card.label", "Move kanban card"),
        description: t(
          "nativeTools.kanban_move_card.desc",
          "Move a funnel card (task) to another board step.",
        ),
      };
    case "update_kanban_task":
      return {
        icon,
        label: t("nativeTools.update_kanban_task.label", "Update kanban card"),
        description: t(
          "nativeTools.update_kanban_task.desc",
          "Update a funnel card's title, description, priority or scheduled dates.",
        ),
      };
    case "set_voice_preference":
      return {
        icon,
        label: t("nativeTools.set_voice_preference.label", "Voice preference"),
        description: t(
          "nativeTools.set_voice_preference.desc",
          "Record whether the customer prefers audio or text replies.",
        ),
      };
    case "update_contact":
      return {
        icon,
        label: t("nativeTools.update_contact.label", "Update contact"),
        description: t(
          "nativeTools.update_contact.desc",
          "Save the contact details the customer gives (name, email, city…) on the Chatwoot contact, limited to the fields chosen in Data in context.",
        ),
      };
    case "react_to_message":
      return {
        icon,
        label: t("nativeTools.react_to_message.label", "React with emoji"),
        description: t(
          "nativeTools.react_to_message.desc",
          "React to the customer's last message with an emoji (WhatsApp reaction).",
        ),
      };
    case "quote_message":
      return {
        icon,
        label: t("nativeTools.quote_message.label", "Quote a message"),
        description: t(
          "nativeTools.quote_message.desc",
          "Reply quoting a message of the conversation (official WhatsApp API), e.g. to ask for the tap on a reminder's button.",
        ),
      };
    case "send_image":
      return {
        icon,
        label: t("nativeTools.send_image.label", "Send image"),
        description: t(
          "nativeTools.send_image.desc",
          "Deliver an image to the customer from its URL, limited to the hosts you allow.",
        ),
      };
    case "open_case_in_inbox":
      return {
        icon,
        label: t(
          "nativeTools.open_case_in_inbox.label",
          "Open case in another inbox",
        ),
        description: t(
          "nativeTools.open_case_in_inbox.desc",
          "Open the customer's case in the inbox your team works in, with notes linking both conversations.",
        ),
      };
    case "skip_reply":
      return {
        icon,
        label: t("nativeTools.skip_reply.label", "Skip reply"),
        description: t(
          "nativeTools.skip_reply.desc",
          "Decide not to reply when a message needs no answer (e.g. just 'ok' or an emoji). When nobody has answered the conversation yet, it goes to the team as open with a private note, and the agent stops answering there. On a follow-up, the agent can also pass the conversation to the team this way.",
        ),
      };
    case "calculator":
      return {
        icon,
        label: t("nativeTools.calculator.label", "Calculator"),
        description: t(
          "nativeTools.calculator.desc",
          "Evaluate arithmetic expressions exactly (+ - * / % ^ and parentheses).",
        ),
      };
    case "get_current_time":
      return {
        icon,
        label: t("nativeTools.get_current_time.label", "Current time"),
        description: t(
          "nativeTools.get_current_time.desc",
          "Get the current date and time in the agent's timezone.",
        ),
      };
    default:
      return { icon, label: name, description: "" };
  }
}
