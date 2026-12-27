import type { TFunction } from "i18next";

// Who a message on screen is from. Chatwoot files one sent under the platform's mark under the owner
// of the token that posted it, so that name is shown as the account used, never as who wrote it. Null
// when nobody is named, and the caller says who by the message's direction.
export function messageSenderLabel(
  t: TFunction,
  m: { senderName: string | null; platformSent: boolean },
): string | null {
  if (!m.platformSent) return m.senderName;
  return m.senderName
    ? t(
        "conversation.automaticMessageThrough",
        "Automatic message, through {{name}}'s account",
        { name: m.senderName },
      )
    : t("conversation.automaticMessage", "Automatic message");
}
