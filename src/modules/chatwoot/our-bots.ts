// WHICH BOTS COUNT AS OURS where a conversation or a message is judged. One id is the bot that answers,
// and any other bot is somebody else. A list is a conversation that was handed over: every bot of this
// instance on the account is ours there, since the one that had it, or the one that spoke last, may be the
// previous agent's. Null is no bot known.
export type OurBots = number | readonly number[] | null;

export function isOurBot(ours: OurBots, botId: number | null): boolean {
  if (ours === null || botId === null) return false;
  return typeof ours === "number" ? ours === botId : ours.includes(botId);
}

// The bots a turn goes by: every one of ours once its conversation was handed over, its own otherwise.
export function botsOf(config: {
  agentBotId: number | null;
  handedOverBots: readonly number[] | null;
}): OurBots {
  return config.handedOverBots ?? config.agentBotId;
}
