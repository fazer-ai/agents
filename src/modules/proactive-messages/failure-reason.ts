import { channelErrorCode } from "@/modules/chatwoot/error-code";

// The reason of a dispatch as it leaves the platform, in the webhook event, in the answers to the
// external system, and on the row once the content retention clears it: this module's own codes as they
// are, and the channel's sentence reduced to its error code, since it can quote the customer's number.
// The sentence itself stays on the dispatch for the console, masked (`maskPhones`). A reason already
// reduced comes back as it is.
export function publicFailureReason(reason: string): string {
  if (/^([a-z_]+|channel_error:\d{1,7})$/.test(reason)) return reason;
  if (reason.startsWith("missing_field: ")) return reason;
  if (reason.startsWith("template_unusable")) return "template_unusable";
  const sentence = reason.startsWith("channel_error: ")
    ? reason.slice("channel_error: ".length)
    : reason;
  const code = channelErrorCode(sentence);
  return code === null ? "channel_error" : `channel_error:${code}`;
}
