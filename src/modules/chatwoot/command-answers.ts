// What the agent writes in a Chatwoot conversation to answer `/teste` and `/reset`, and the notices of
// an agent that stays silent before them, in the language of the Chatwoot account. Not the server's
// error catalogue (src/api/lib/i18n.ts): that one follows the request's language and has no Spanish.
// See docs/chatwoot.md, "The language of the command answers".

export type CommandLanguage = "pt-BR" | "en" | "es";

// Chatwoot spells its locales `en`, `es`, `pt`, `pt_BR`. One with no translation here reads Portuguese.
export function commandLanguage(accountLocale: string | null): CommandLanguage {
  const language = accountLocale?.toLowerCase().split(/[_-]/)[0];
  return language === "en" || language === "es" ? language : "pt-BR";
}

// What `/reset` clears, keyed by the Portuguese name its steps and its log line use.
const RESET_PARTS = {
  "follow-up pendente": {
    en: "pending follow-up",
    es: "seguimiento pendiente",
  },
  "follow-up de conversa adiada": {
    en: "snoozed conversation follow-up",
    es: "seguimiento de conversación pospuesta",
  },
  "resumo para outras caixas": {
    en: "summary for other inboxes",
    es: "resumen para otras bandejas",
  },
  "resposta na abertura do horário": {
    en: "answer at the opening",
    es: "respuesta en la apertura del horario",
  },
  "abertura da conversa para a equipe": {
    en: "opening the conversation for the team",
    es: "apertura de la conversación para el equipo",
  },
  "entrega de conversa para a equipe": {
    en: "handing the conversation to the team",
    es: "entrega de la conversación al equipo",
  },
  "follow-up de redirecionamento": {
    en: "redirect follow-up",
    es: "seguimiento de redirección",
  },
  "lembretes de agendamento": {
    en: "appointment reminders",
    es: "recordatorios de citas",
  },
  "mensagens em espera": { en: "waiting messages", es: "mensajes en espera" },
  "respostas em texto pendentes": {
    en: "pending text replies",
    es: "respuestas de texto pendientes",
  },
  marcadores: { en: "markers", es: "marcadores" },
  memória: { en: "memory", es: "memoria" },
  "preferência de áudio": {
    en: "audio preference",
    es: "preferencia de audio",
  },
  "etiquetas, atributos e card do kanban": {
    en: "labels, attributes and Kanban card",
    es: "etiquetas, atributos y tarjeta del Kanban",
  },
  etiquetas: { en: "labels", es: "etiquetas" },
  atributos: { en: "attributes", es: "atributos" },
  "card do kanban": { en: "Kanban card", es: "tarjeta del Kanban" },
  atribuição: { en: "assignment", es: "asignación" },
} as const satisfies Record<string, { en: string; es: string }>;

export type ResetPart = keyof typeof RESET_PARTS;

// Why the agent does not answer after a `/reset`, when it does not.
export type ResetHeldBack =
  "disabled" | "disabled-held" | "still-replying" | "taken-over";

interface CommandTexts {
  // `/teste`
  activated: string;
  activatedNotHeld: string;
  activatedDisabled: string;
  // `/reset`
  cleared: string;
  partial: (parts: string) => string;
  heldBack: Record<ResetHeldBack, string>;
  // The notice of an agent that stays silent
  silent: string;
  silentOpened: string;
  silentNotHeld: string;
  disabled: string;
  disabledOpened: string;
}

const TEXTS: Record<CommandLanguage, CommandTexts> = {
  "pt-BR": {
    activated: "🧪 Modo teste ativado para esta conversa.",
    activatedNotHeld:
      "🧪 Modo teste ativado para esta conversa. Mas ela não está com este agente, então ele ainda não vai responder. Envie /reset para devolvê-la ao agente.",
    activatedDisabled:
      "🧪 Modo teste ativado para esta conversa. Mas este agente está desativado, então ele não vai responder.",
    cleared:
      "🔄 Memória, preferência de áudio e etiquetas/atributos desta conversa foram limpos.",
    partial: (parts) =>
      `⚠️ Reset parcial: não consegui limpar ${parts}. O restante foi limpo.`,
    heldBack: {
      disabled: "Este agente está desativado, então ele não vai responder.",
      "disabled-held":
        "Este agente está desativado, então ele não vai responder e a conversa continua com quem a atendia.",
      "still-replying":
        "Uma resposta anterior ao reset ainda está sendo gerada, então a conversa continua com quem a atendia. Digite /reset de novo quando ela terminar.",
      "taken-over":
        "Alguém assumiu a conversa durante o reset, então ela continua com essa pessoa.",
    },
    silent:
      "🧪 Este agente está em modo teste. Ele não responde automaticamente nesta conversa. Envie /teste para ativar as respostas aqui.",
    silentOpened:
      "🧪 Este agente está em modo teste e não responde automaticamente nesta conversa, então ela foi aberta para a equipe. Envie /teste para que o agente passe a responder aqui.",
    silentNotHeld:
      "🧪 Este agente está em modo teste e esta conversa não está com ele, então ele não vai responder. Envie /teste para ativar as respostas aqui e, em seguida, /reset para devolver a conversa ao agente.",
    disabled:
      "🧪 Este agente está desativado, então ele não vai responder nesta conversa.",
    disabledOpened:
      "🧪 Este agente está desativado, então ele não vai responder nesta conversa. Ela foi aberta para a equipe.",
  },
  en: {
    activated: "🧪 Test mode is on for this conversation.",
    activatedNotHeld:
      "🧪 Test mode is on for this conversation. But it is not with this agent, so it will not reply yet. Send /reset to return it to the agent.",
    activatedDisabled:
      "🧪 Test mode is on for this conversation. But this agent is turned off, so it will not reply.",
    cleared:
      "🔄 This conversation's memory, audio preference and labels/attributes were cleared.",
    partial: (parts) =>
      `⚠️ Partial reset: could not clear ${parts}. Everything else was cleared.`,
    heldBack: {
      disabled: "This agent is turned off, so it will not reply.",
      "disabled-held":
        "This agent is turned off, so it will not reply and the conversation stays with whoever was handling it.",
      "still-replying":
        "A reply from before the reset is still being written, so the conversation stays with whoever was handling it. Send /reset again when it finishes.",
      "taken-over":
        "Someone took over the conversation during the reset, so it stays with them.",
    },
    silent:
      "🧪 This agent is in test mode. It does not reply automatically in this conversation. Send /test to turn on replies here.",
    silentOpened:
      "🧪 This agent is in test mode and does not reply automatically in this conversation, so it was opened for the team. Send /test to have the agent reply here.",
    silentNotHeld:
      "🧪 This agent is in test mode and this conversation is not with it, so it will not reply. Send /test to turn on replies here and then /reset to return the conversation to the agent.",
    disabled:
      "🧪 This agent is turned off, so it will not reply in this conversation.",
    disabledOpened:
      "🧪 This agent is turned off, so it will not reply in this conversation. It was opened for the team.",
  },
  es: {
    activated: "🧪 Modo de prueba activado para esta conversación.",
    activatedNotHeld:
      "🧪 Modo de prueba activado para esta conversación. Pero no está con este agente, así que todavía no va a responder. Envía /reset para devolverla al agente.",
    activatedDisabled:
      "🧪 Modo de prueba activado para esta conversación. Pero este agente está desactivado, así que no va a responder.",
    cleared:
      "🔄 Se borraron la memoria, la preferencia de audio y las etiquetas/atributos de esta conversación.",
    partial: (parts) =>
      `⚠️ Reset parcial: no se pudo borrar ${parts}. El resto se borró.`,
    heldBack: {
      disabled: "Este agente está desactivado, así que no va a responder.",
      "disabled-held":
        "Este agente está desactivado, así que no va a responder y la conversación sigue con quien la atendía.",
      "still-replying":
        "Todavía se está generando una respuesta anterior al reset, así que la conversación sigue con quien la atendía. Envía /reset de nuevo cuando termine.",
      "taken-over":
        "Alguien tomó la conversación durante el reset, así que sigue con esa persona.",
    },
    silent:
      "🧪 Este agente está en modo de prueba. No responde automáticamente en esta conversación. Envía /test para activar las respuestas aquí.",
    silentOpened:
      "🧪 Este agente está en modo de prueba y no responde automáticamente en esta conversación, así que se abrió para el equipo. Envía /test para que el agente responda aquí.",
    silentNotHeld:
      "🧪 Este agente está en modo de prueba y esta conversación no está con él, así que no va a responder. Envía /test para activar las respuestas aquí y luego /reset para devolver la conversación al agente.",
    disabled:
      "🧪 Este agente está desactivado, así que no va a responder en esta conversación.",
    disabledOpened:
      "🧪 Este agente está desactivado, así que no va a responder en esta conversación. Se abrió para el equipo.",
  },
};

export function commandAnswers(language: CommandLanguage) {
  const t = TEXTS[language];
  return {
    activated: t.activated,
    activatedNotHeld: t.activatedNotHeld,
    activatedDisabled: t.activatedDisabled,
    // Why the agent stays silent before `/teste`; `opened` when the silence opened the conversation.
    silence: (
      blocker: "none" | "ownership" | "disabled",
      opened: boolean,
    ): string => {
      if (blocker === "disabled") return opened ? t.disabledOpened : t.disabled;
      // NOTE: /reset needs the activation, so this one names both commands, in working order.
      if (blocker === "ownership") return t.silentNotHeld;
      return opened ? t.silentOpened : t.silent;
    },
    reset: (failed: ResetPart[], held: ResetHeldBack | null): string => {
      const names = failed.map((part) =>
        language === "pt-BR" ? part : RESET_PARTS[part][language],
      );
      const outcome =
        names.length === 0 ? t.cleared : t.partial(names.join(", "));
      return held === null ? outcome : `${outcome} ${t.heldBack[held]}`;
    },
  };
}
