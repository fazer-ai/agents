import { clipText } from "@/lib/text";
import { TEMPLATE_MESSAGE_MAX } from "@/modules/agents/text-caps";
import { formatNextOpen } from "@/modules/business-hours/announce";
import {
  localDateKey,
  nextOpenAt,
  type Schedule,
} from "@/modules/business-hours/hours";
import type { ProactiveSendMode } from "@/modules/service-window/service";

// The customer-facing side of the availability gate. The gate silences the agent outside its schedule
// and tells the OPERATOR with a private note; `awayMessage` is operator-authored copy sent to the
// CUSTOMER as the persona bot from the same branch: no model call, no tokens. Switched off by default
// (silence), and an operator who pauses it keeps the text they wrote.

export interface AvailabilityConfig {
  // The operator's on/off for the message. It exists so pausing does not mean DISCARDING the copy,
  // and because the two sibling blocks whose job is also to send fixed, no-AI text carry the same
  // switch next to their text (`serviceWindow.enabled` beside its template, `channelRedirect.enabled`
  // beside its redirect/closing copy) — a third block spelling "off" as "the textarea is empty"
  // would be the odd one out on the same screen.
  enabled: boolean;
  // What the customer receives while the agent is outside its schedule. Empty = send nothing.
  awayMessage: string;
  // What happens to a message received outside the schedule.
  outOfHoursAction: OutOfHoursAction;
  // The action was written by the upgrade that introduced the choice, and nobody has confirmed or
  // changed it since: the configuration warnings say so until somebody does. ./choice.ts owns when it
  // is cleared.
  outOfHoursUnconfirmed: boolean;
}

// `answer_at_opening`: the agent answers when the schedule opens (./resume.ts). `open_for_team`: the
// conversation leaves the bot's queue for the team's as the message arrives. `note_only`: the
// operator's note and nothing else.
export const OUT_OF_HOURS_ACTIONS = [
  "answer_at_opening",
  "open_for_team",
  "note_only",
] as const;
export type OutOfHoursAction = (typeof OUT_OF_HOURS_ACTIONS)[number];
// The choice as the editor holds it.
export interface OutOfHoursChoice {
  action: OutOfHoursAction;
  unconfirmed: boolean;
}

// The away message is off by default, so the gate stays silent to the customer until somebody turns
// it on. The action is absent only on an agent that had no schedule when the choice was introduced, or
// on an imported bundle that does not say: both answer at the opening.
export const AVAILABILITY_DEFAULTS: AvailabilityConfig = {
  enabled: false,
  awayMessage: "",
  outOfHoursAction: "answer_at_opening",
  outOfHoursUnconfirmed: false,
};

// A value that is present and unknown (a hand-edited row) reads as `open_for_team`: a person sees the
// conversation, and the agent promises nothing nobody chose.
function readOutOfHoursAction(raw: unknown): OutOfHoursAction {
  if (raw === undefined || raw === null)
    return AVAILABILITY_DEFAULTS.outOfHoursAction;
  return OUT_OF_HOURS_ACTIONS.find((a) => a === raw) ?? "open_for_team";
}

// The placeholder is the opt-in for interpolating the next opening: an operator who wants it writes it,
// which is why there is no companion boolean. The two spellings also pick the language of the rendered
// value — copy written in Portuguese asks for it in Portuguese — so the feature needs no locale setting
// of its own, and mixed-language output is impossible.
const NEXT_OPEN_PLACEHOLDERS: ReadonlyArray<{ token: string; locale: string }> =
  [
    { token: "{proximo_atendimento}", locale: "pt-BR" },
    { token: "{next_open}", locale: "en-US" },
  ];

export function readAvailabilityConfig(settings: unknown): AvailabilityConfig {
  const bag =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).availability
      : undefined;
  if (!bag || typeof bag !== "object") return { ...AVAILABILITY_DEFAULTS };
  const raw = (bag as Record<string, unknown>).awayMessage;
  // Strict boolean: anything else (absent, "true", 1) reads as off, so a malformed write can only
  // ever silence the message, never start sending one nobody switched on.
  // Clamped like every other operator free-text field: the write boundary refuses copy that is too
  // long, and this is the defense for a row that got one anyway (import, hand-edit, older write).
  return {
    enabled: (bag as Record<string, unknown>).enabled === true,
    awayMessage:
      typeof raw === "string" ? clipText(raw.trim(), TEMPLATE_MESSAGE_MAX) : "",
    outOfHoursAction: readOutOfHoursAction(
      (bag as Record<string, unknown>).outOfHoursAction,
    ),
    outOfHoursUnconfirmed:
      (bag as Record<string, unknown>).outOfHoursUnconfirmed === true,
  };
}

export type AwayRender =
  | { send: false; reason: "disabled" | "not_configured" | "no_next_open" }
  | { send: true; text: string };

// The text the customer receives, or why they receive nothing.
//
// `no_next_open` is the case worth naming: the copy promises a return time ("we are back {next_open}")
// and the schedule never opens inside nextOpenAt's horizon, so there is no honest value to put there.
// Dropping the placeholder would leave the operator's sentence mutilated ("we are back ."), and filling
// it with anything else would be the product inventing a commitment nobody made. Copy that makes no
// promise is unaffected — it goes out as written.
export function renderAwayMessage(params: {
  enabled: boolean;
  copy: string;
  schedule: Schedule;
  now: Date;
}): AwayRender {
  if (!params.enabled) return { send: false, reason: "disabled" };
  const copy = params.copy.trim();
  if (!copy) return { send: false, reason: "not_configured" };

  const used = NEXT_OPEN_PLACEHOLDERS.filter((p) => copy.includes(p.token));
  if (used.length === 0) return { send: true, text: copy };

  const next = nextOpenAt(params.schedule, params.now);
  if (next === null) return { send: false, reason: "no_next_open" };

  let text = copy;
  for (const { token, locale } of used) {
    text = text.replaceAll(
      token,
      formatNextOpen(next, params.now, params.schedule.timezone, locale),
    );
  }
  return { send: true, text };
}

// What the operator's private note promises about a message the closed schedule silenced.
export type OutOfHoursFate =
  | "answered-at-opening"
  | "template-at-opening"
  | "window-closed-at-opening"
  | "not-answered"
  | "not-armed"
  | "opened-for-team"
  | "not-served"
  | "draft-at-opening"
  | "not-opened"
  | "test-mode"
  | "never-opens"
  | "agent-disabled";

// What the opening can still send, by what WhatsApp's 24-hour window allows at that instant.
export const FATE_BY_SEND_MODE: Record<ProactiveSendMode, OutOfHoursFate> = {
  freeform: "answered-at-opening",
  template: "template-at-opening",
  note: "window-closed-at-opening",
};

// Whether the schedule's own rule has the message from here on: something is armed for the opening, or
// the operator chose that nobody is called. The others are failures, a schedule with no way out, or an
// agent that is off, and there the pass over a held conversation (../conversations/held-job.ts) still
// sees that somebody answers.
export const FATE_SETTLES_MESSAGE: Record<OutOfHoursFate, boolean> = {
  "answered-at-opening": true,
  "template-at-opening": true,
  "window-closed-at-opening": true,
  "draft-at-opening": true,
  "not-answered": true,
  "not-served": true,
  "test-mode": true,
  "opened-for-team": false,
  "not-armed": false,
  "not-opened": false,
  "never-opens": false,
  "agent-disabled": false,
};

// Each note is a private message on Chatwoot, which renders Markdown: what happened comes first, and
// each thing the team can do is a paragraph of its own.
const NOTE_START = "🌙 **Mensagem fora do horário.**";
// The agent answers a conversation that is pending with no person assigned, so both paths lead there:
// the console's button, and the same two changes made by hand in Chatwoot.
export const HOW_TO_GIVE_BACK =
  '**Devolver ao agente:** clique em "Devolver para a IA" no painel dos agentes ou, no Chatwoot, remova a pessoa atribuída e marque como pendente. Ele só responde mensagens novas, dentro do horário.';

export function outOfHoursNote(fate: OutOfHoursFate): string {
  switch (fate) {
    case "answered-at-opening":
      return `${NOTE_START} O agente vai responder quando o horário abrir, se ninguém da equipe responder antes.`;
    case "template-at-opening":
      return `${NOTE_START} Quando o horário abrir, o agente vai enviar o template aprovado, porque a janela de 24 horas do WhatsApp já terá fechado.\n\nSe alguém da equipe responder antes, ele não envia nada.`;
    case "window-closed-at-opening":
      return `${NOTE_START} O agente não vai poder responder: quando o horário abrir, a janela de 24 horas do WhatsApp já terá fechado, e não há template configurado.\n\nNa abertura, a conversa vai para a equipe. Para o cliente ter resposta antes disso, alguém da equipe precisa responder.`;
    case "not-answered":
      return `${NOTE_START} O agente não vai responder esta mensagem, só as que chegarem com o horário aberto.\n\n**Mudar esta regra:** escolha "Responder na abertura" em Disponibilidade, nas configurações do agente.`;
    case "not-armed":
      return `${NOTE_START} O agente não respondeu, e uma falha interna impediu de agendar a resposta para a abertura.\n\nEsta mensagem pode ficar sem resposta: alguém da equipe precisa conferir.`;
    case "opened-for-team":
      return `${NOTE_START} O agente não respondeu e abriu a conversa para a equipe.\n\n${HOW_TO_GIVE_BACK}\n\n**Mudar esta regra:** abra Disponibilidade, nas configurações do agente.`;
    case "not-served":
      return `${NOTE_START} O agente não respondeu nem abriu a conversa para a equipe.\n\nEste contato não está autorizado para ele, e a transferência de contatos recusados está desligada, em "Quem este agente atende".`;
    case "draft-at-opening":
      return `${NOTE_START} O agente está em modo de teste e não abre a conversa para a equipe.\n\nQuando o horário abrir, a janela de 24 horas do WhatsApp já terá fechado e não há template configurado, então a resposta dele vai ficar aqui como nota privada.`;
    case "not-opened":
      return `${NOTE_START} O agente não respondeu, e uma falha impediu de abrir a conversa para a equipe.\n\nEla continua pendente: alguém da equipe precisa abrir e responder.`;
    case "test-mode":
      return `${NOTE_START} O agente não respondeu. Ele está em modo de teste, então não abre a conversa para a equipe.`;
    case "never-opens":
      return `${NOTE_START} O agente não respondeu, e o horário configurado não tem próxima abertura.`;
    case "agent-disabled":
      return `${NOTE_START} O agente não respondeu e está desativado, então também não responde quando o horário abrir.`;
  }
}

// Does the operator's note go out again? Once per closed period, and again inside it only when what
// will happen to the message changed. Two instants are in one closed period when the schedule opens
// next at the same moment for both; a schedule that never opens again is a single period.
export function outOfHoursNoticeDue(
  schedule: Schedule,
  now: Date,
  last: { sentAt: Date | null; fate: string | null },
  fate: OutOfHoursFate,
): boolean {
  if (last.sentAt === null || last.fate !== fate) return true;
  return (
    nextOpenAt(schedule, last.sentAt)?.getTime() !==
    nextOpenAt(schedule, now)?.getTime()
  );
}

// Is the customer owed the message again? Once per LOCAL day per conversation, in the schedule's
// timezone: a WhatsApp conversation is never closed, so once per conversation would mean once per
// lifetime, and a UTC day rolls over three hours early for America/Sao_Paulo (Chatwoot's own
// out-of-office uses the same daily rule). Reads the away message's OWN watermark, never the note's:
// a note sent earlier today must not suppress the first message an operator writes.
export function awayMessageDue(
  schedule: Schedule,
  now: Date,
  lastSentAt: Date | null,
): boolean {
  if (lastSentAt === null) return true;
  return (
    localDateKey(lastSentAt, schedule.timezone) !==
    localDateKey(now, schedule.timezone)
  );
}
