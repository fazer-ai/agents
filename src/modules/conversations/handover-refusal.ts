import {
  type AppError,
  ConflictError,
  type ErrorTranslationKey,
  NotFoundError,
} from "@/lib/errors";
import type { HandoverRefusal } from "./handover";

// WHY A PERSON'S HANDOVER IS REFUSED, in words. The screen, REST and MCP read the same sentence.

export type PersonRefusal =
  | HandoverRefusal
  // Nobody answers this inbox, so there is nothing to hand over from or to give back to.
  | "no-inbox-agent"
  // Its bot is not on the inbox, so nothing of a conversation there would reach an agent.
  | "inbox-not-attached"
  | "another-bot"
  // Nobody said it was closed when the agent was chosen.
  | "closed";

export const HANDOVER_REFUSALS: Record<
  PersonRefusal,
  [string, ErrorTranslationKey]
> = {
  "not-the-responder": [
    "Another agent took this conversation while it was being handed over. Try again.",
    "errors.handoverNotTheResponder",
  ],
  "not-held-by-us": [
    "This conversation changed while it was being handed over. Try again.",
    "errors.handoverNotHeld",
  ],
  "same-agent": [
    "This agent already has the conversation.",
    "errors.handoverSameAgent",
  ],
  "no-such-agent": ["This agent does not exist.", "errors.handoverNoAgent"],
  "voice-agent": [
    "This agent answers calls, not messages.",
    "errors.handoverVoiceAgent",
  ],
  off: ["This agent is switched off.", "errors.handoverAgentOff"],
  "only-watches": [
    "This agent only observes. It does not answer.",
    "errors.handoverAgentObserves",
  ],
  "no-bot": [
    "This agent has no bot on this Chatwoot account yet. Connect it to one of its inboxes once to create it.",
    "errors.handoverAgentNoBot",
  ],
  "bot-unreadable": [
    "The token of the Chatwoot bot of this agent cannot be read. Check the encryption key of the server.",
    "errors.handoverAgentBotUnreadable",
  ],
  "not-checked": [
    "Could not check whether this agent can take the conversation. The log of the server says why.",
    "errors.handoverAgentNotChecked",
  ],
  "cannot-run": [
    "This agent cannot run. Check its model credential.",
    "errors.handoverAgentCannotRun",
  ],
  "only-redirects": [
    "This agent only sends the customers of this inbox to the web chat.",
    "errors.handoverAgentRedirects",
  ],
  "test-mode": [
    "This agent is in test mode and was not activated in this conversation with /teste.",
    "errors.handoverAgentTestSilent",
  ],
  "outside-schedule": [
    "This agent is outside its schedule.",
    "errors.handoverAgentOutOfHours",
  ],
  "no-inbox-agent": [
    "No agent is bound to the inbox of this conversation, so it cannot be handed to one.",
    "errors.handoverNoInboxAgent",
  ],
  "inbox-not-attached": [
    "The responder of this inbox is not attached in Chatwoot; reconnect the inbox.",
    "errors.returnAgentNotAttached",
  ],
  "another-bot": [
    "The bot of another system has this conversation.",
    "errors.handoverAnotherBot",
  ],
  closed: [
    "This conversation was closed. To hand it over all the same, choose again from the updated list.",
    "errors.handoverClosed",
  ],
  "in-progress": [
    "This conversation is already being handed to an agent.",
    "errors.handoverInProgress",
  ],
};

export function refusalError(reason: PersonRefusal): AppError {
  const [message, key] = HANDOVER_REFUSALS[reason];
  return reason === "no-such-agent"
    ? new NotFoundError(message, key)
    : new ConflictError(message, key);
}
