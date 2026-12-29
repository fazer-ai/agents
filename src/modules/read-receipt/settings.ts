// When the agent marks the customer's WhatsApp messages as read, from `agent.settings.readReceipt`.
// `on_read`: as the turn starts reading them, whether or not it ends up answering.
// `on_typing`: right before the first thing the customer sees of the reply, so a silent turn marks none.
// `never`: no turn marks anything. See docs/graph.md, "The read receipt".
export const READ_RECEIPT_MODES = ["on_read", "on_typing", "never"] as const;
export type ReadReceiptMode = (typeof READ_RECEIPT_MODES)[number];

export interface ReadReceiptConfig {
  mode: ReadReceiptMode;
}

export const READ_RECEIPT_DEFAULTS: ReadReceiptConfig = { mode: "on_read" };

export function readReadReceiptConfig(settings: unknown): ReadReceiptConfig {
  const block =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).readReceipt
      : undefined;
  const mode =
    block && typeof block === "object"
      ? (block as Record<string, unknown>).mode
      : undefined;
  return (READ_RECEIPT_MODES as readonly unknown[]).includes(mode)
    ? { mode: mode as ReadReceiptMode }
    : { ...READ_RECEIPT_DEFAULTS };
}
