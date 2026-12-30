import { HANDOFF_TOOL_NAME, OPEN_CASE_TOOL_NAME } from "./catalog";
import { customerLine } from "./customer-line";

// Where the model's text in a tool's argument goes:
//   `transfer`: the customer reads it when the conversation is handed to a person with it;
//   `customer`: the customer reads it by another channel (a case opened in another inbox, a
//     caption, an email, a charge);
//     A message a tool puts in THIS conversation is also kept on the call's result once it went out
//     (`sayInCall`, `currentCallId` in call-scope.ts), or another agent would not know it was said;
//   `internal`: nobody outside the team reads it (an id, a note, a label, a search).
export type ArgAudience = "transfer" | "customer" | "internal";

// Every argument of every tool the product builds. The turn review's rules read the `transfer`
// one before the call runs, and in this version not the `customer` ones, listed so the
// inventory is whole (docs/turn-review.md, "What the rules read"). A tool or an argument
// missing here fails `tests/graph/customer-text-registry.test.ts`.
export const TOOL_ARG_AUDIENCE: Record<string, Record<string, ArgAudience>> = {
  [HANDOFF_TOOL_NAME]: {
    reason: "internal",
    assignTo: "internal",
    customerMessage: "transfer",
  },
  [OPEN_CASE_TOOL_NAME]: {
    reason: "internal",
    email: "internal",
    labels: "internal",
    // Rendered into the case's subject, which an email destination sends as the mail's subject.
    summary: "customer",
    // Sent to the customer in the destination inbox when the case opens.
    customer_message: "customer",
    // Sent here when the case could not open and the conversation goes to a person.
    handoff_message: "customer",
  },
  send_image: { url: "internal", caption: "customer" },
  private_note: { content: "internal" },
  set_custom_attribute: {
    key: "internal",
    value: "internal",
    scope: "internal",
    clear: "internal",
  },
  set_labels: { add: "internal", remove: "internal", scope: "internal" },
  set_conversation_priority: { priority: "internal" },
  resolve_conversation: {},
  kanban_move_card: { basis: "internal", targetStep: "internal" },
  update_kanban_task: {
    title: "internal",
    description: "internal",
    priority: "internal",
    dueDate: "internal",
    startDate: "internal",
  },
  set_voice_preference: { preference: "internal" },
  // Posted on the customer's own message.
  react_to_message: { emoji: "customer" },
  // Finds the message to quote; the customer sees the quote, never these words.
  quote_message: { text: "internal", occurrence: "internal" },
  skip_reply: { reason: "internal", detail: "internal" },
  calculator: { expression: "internal" },
  get_current_time: { roundToMinutes: "internal" },
  update_contact: {
    name: "internal",
    email: "internal",
    company_name: "internal",
    city: "internal",
    country: "internal",
    description: "internal",
  },
  search_knowledge: {
    query: "internal",
    limit: "internal",
    knowledge_base: "internal",
  },
  // A suggestion for the base, which a person on the team reads and approves or not.
  suggest_kb_entry: {
    content: "internal",
    knowledge_base: "internal",
    title: "internal",
    rationale: "internal",
  },
  // Asaas: the name and the description are printed on the charge the customer pays.
  asaas_payment_link_create: {
    value: "internal",
    description: "customer",
    name: "customer",
  },
  asaas_create_pix_charge: {
    value: "internal",
    customerName: "internal",
    cpfCnpj: "internal",
    mobilePhone: "internal",
    description: "customer",
    dueDate: "internal",
  },
  asaas_payment_status: { paymentId: "internal", paymentLinkId: "internal" },
  // Google Calendar: the customer is invited to the event, and reads its title and details.
  calendar_list_events: {
    calendarId: "internal",
    timeMin: "internal",
    timeMax: "internal",
    maxResults: "internal",
  },
  calendar_check_availability: {
    calendarId: "internal",
    timeMin: "internal",
    timeMax: "internal",
    slotDurationMinutes: "internal",
  },
  calendar_create_event: {
    calendarId: "internal",
    attendeeEmail: "internal",
    summary: "customer",
    start: "internal",
    end: "internal",
    description: "customer",
  },
  calendar_update_event: {
    calendarId: "internal",
    eventId: "internal",
    summary: "customer",
    start: "internal",
    end: "internal",
    description: "customer",
  },
  calendar_cancel_event: { calendarId: "internal", eventId: "internal" },
  calendar_confirm_appointment: {
    calendarId: "internal",
    eventId: "internal",
  },
  drive_find_file: { query: "internal", maxResults: "internal" },
  drive_send_file: { fileId: "internal", caption: "customer" },
  sheets_append_row: { values: "internal" },
  sheets_find_rows: {
    column: "internal",
    value: "internal",
    match: "internal",
    limit: "internal",
    offset: "internal",
  },
  sheets_update_row: {
    column: "internal",
    value: "internal",
    row: "internal",
    values: "internal",
  },
  resend_send_email: { to: "internal", subject: "customer", html: "customer" },
  resend_email_status: { emailId: "internal" },
};

export interface CustomerText {
  field: string;
  text: string;
}

// What a call would have the customer read in the argument the rules read (`transfer`), as the
// handler delivers it: `customerLine` trims it and reads a placeholder such as "N/A" as nothing.
export function customerTextOf(call: {
  name: string;
  args: unknown;
}): CustomerText[] {
  const args =
    call.args && typeof call.args === "object"
      ? (call.args as Record<string, unknown>)
      : {};
  const out: CustomerText[] = [];
  for (const [field, who] of Object.entries(
    TOOL_ARG_AUDIENCE[call.name] ?? {},
  )) {
    if (who !== "transfer") continue;
    const said = args[field];
    const text = typeof said === "string" ? customerLine(said) : "";
    if (text) out.push({ field, text });
  }
  return out;
}

// Whether the rules read an argument of the tool.
export function readByRules(name: string): boolean {
  return Object.values(TOOL_ARG_AUDIENCE[name] ?? {}).includes("transfer");
}

// The argument that carries the line the customer reads when a tool hands the conversation to a
// person, per tool that can: what makes such a call a silent one when it is empty. Wider than
// what the rules read, on purpose: a case that falls back to a transfer with no line ends the
// turn in silence as surely as a handoff does.
export const TRANSFER_LINE_ARG: Record<string, string | undefined> = {
  [HANDOFF_TOOL_NAME]: "customerMessage",
  [OPEN_CASE_TOOL_NAME]: "handoff_message",
};

// The argument of an HTTP tool with an acknowledgement that the customer reads before it runs.
// The same name as `WAIT_MESSAGE_ARG` in http.ts, which the registry test holds equal.
export const HOLDING_MESSAGE_ARG = "__wait_message";

// A tool the operator defines has no row above, since its name and its arguments are the
// operator's. Its family says who reads them: every value of a document is printed on the PDF
// the customer receives, and of an HTTP request only the holding message leaves the team.
export const DYNAMIC_ARG_AUDIENCE = {
  document: (): ArgAudience => "customer",
  http: (arg: string): ArgAudience =>
    arg === HOLDING_MESSAGE_ARG ? "customer" : "internal",
} satisfies Record<string, (arg: string) => ArgAudience>;
