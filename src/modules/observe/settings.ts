import { clipText } from "@/lib/text";
import { isMonitoring } from "@/modules/agents/mode";
import { MONITORING_RANGES } from "@/modules/agents/number-ranges";
import { projectDecisionsBlock } from "@/modules/decisions/config";

// What a monitoring agent DOES with what it reads, configured under `agent.settings.monitoring`.
// Read leniently, like every other behavior block: a missing or malformed field takes its default.
// It holds only what is about OBSERVING (when to look, how much to read): what a watcher does with
// a conversation is its prompt and tools, as for a responder (labelling is `set_labels`).

export type MonitoringAnalysis = "incremental" | "on_resolve" | "notes_only";

// WHICH PRIVATE NOTES start an observation turn (docs/chatwoot.md, "Notes as a trigger"). `off` keeps
// the watcher deaf to notes, the default, so an agent that observed before this key existed does
// exactly what it did. `all` is any note a PERSON writes; `prefix` only a note whose text starts with
// `prefix`. A note turn answers in a private note and nothing else (job.ts, NOTE_TURN_NATIVES).
export type MonitoringNoteTrigger = "off" | "all" | "prefix";

export interface MonitoringNotes {
  trigger: MonitoringNoteTrigger;
  // Asked of the note's text with its leading whitespace dropped, ignoring case. Empty under `prefix`
  // matches nothing: a prefix nobody wrote is not "every note".
  prefix: string;
}

// A prefix is a short command word (`/ra`), not a sentence: bounded so a pasted paragraph cannot
// become one.
export const NOTE_PREFIX_MAX_CHARS = 40;

// HOW the watcher decides: `llm` is the ordinary graph with the agent's prompt and tools;
// `decisions` asks a classification API typed questions and turns the answers
// into tool calls by rule (modules/decisions, docs/decisions.md). Anything else reads as `llm`, so a
// row written before the key existed, or with a value this build does not know, keeps today's path.
export type MonitoringEngine = "llm" | "decisions";

// WHO MUST BE HANDLING THE CONVERSATION for the watcher to look at a burst. `any` is every
// conversation, the default, so an agent that observed before this key existed does exactly what it
// did. `human` skips while an AI agent holds the conversation (a monitor that works the team's
// conversations while an SDR agent does its own bookkeeping), `ai` skips while a person does (a
// monitor reviewing the AI). Asked of customer bursts only: the final pass on resolve and a note a
// person wrote to the watcher run whoever was attending (docs/chatwoot.md, "Who is attending").
export type MonitoringAttendedBy = "any" | "human" | "ai";

export type Attendance = "human" | "ai";

export interface MonitoringTranscript {
  messageIds: boolean;
  dates: boolean;
  senderNames: boolean;
}

export interface MonitoringConfig {
  engine: MonitoringEngine;
  // The `decisions` engine's block, CARRIED as stored and validated where it is used
  // (modules/decisions/config.ts): this reader is the one every rewrite of `monitoring` goes through
  // (the MCP merge, the console's save), so a block it did not carry would be deleted by them.
  decisions: Record<string, unknown> | null;
  // `incremental`: a turn per debounced burst of customer messages, and a final one on resolve.
  // `on_resolve`: the final one only. `notes_only`: neither, only the note trigger below; with that
  // trigger `off` it reads as `all`, since a watcher told to run on notes only and deaf to notes would
  // never run, which nobody configures on purpose.
  analysis: MonitoringAnalysis;
  attendedBy: MonitoringAttendedBy;
  notes: MonitoringNotes;
  // How much of the conversation the model reads, in messages, newest first.
  window: { messages: number };
  // WHAT EACH TRANSCRIPT LINE SHOWS beyond its role and text, every one off by default so a watcher
  // configured before the key existed reads what it read. `messageIds` prefixes `#<id>`, so a tool
  // argument can name the message the watcher acts on. `dates` its local date and time, in the
  // agent's timezone. `senderNames` the name of who sent a customer line, which in a WhatsApp group
  // is the participant and not the group (docs/chatwoot.md, "What the transcript shows").
  transcript: MonitoringTranscript;
  // The burst window the OBSERVE job coalesces on, separate from the responder's debounce because
  // a watcher's work can wait longer than a reply.
  debounce: { windowSeconds: number; maxWindowSeconds: number };
}

export const MONITORING_DEFAULTS: Readonly<MonitoringConfig> = Object.freeze({
  engine: "llm",
  decisions: null,
  analysis: "incremental",
  attendedBy: "any" as MonitoringAttendedBy,
  notes: { trigger: "off" as MonitoringNoteTrigger, prefix: "" },
  window: { messages: 20 },
  transcript: { messageIds: false, dates: false, senderNames: false },
  debounce: { windowSeconds: 20, maxWindowSeconds: 60 },
});

export const WINDOW_MESSAGES_MIN = MONITORING_RANGES.windowMessages.min;
export const WINDOW_MESSAGES_MAX = MONITORING_RANGES.windowMessages.max;
// ZERO IS A SETTING, not a floor to round up from: the observation is due the moment the message is
// ingested, one model call per customer message, for an operator who wants the verdict while the
// conversation is happening. The drain is woken at the row's own instant (`wakeObserveDrainAt`), so
// a window below the drain's interval is honored and not rounded up to it.
export const OBSERVE_WINDOW_MIN_SECONDS = MONITORING_RANGES.windowSeconds.min;
export const OBSERVE_WINDOW_MAX_SECONDS = MONITORING_RANGES.windowSeconds.max;

function clampInt(v: unknown, min: number, max: number, fallback: number) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(Math.max(Math.round(v), min), max);
}

// Whether the agent decides by questions and rules, which no model reads and no table is looked up by.
export function decidesByRules(agent: {
  mode: string;
  settings: unknown;
}): boolean {
  return (
    isMonitoring(agent.mode) &&
    readMonitoringConfig(agent.settings).engine === "decisions"
  );
}

export function readMonitoringConfig(settings: unknown): MonitoringConfig {
  const def = MONITORING_DEFAULTS;
  const m =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).monitoring
      : undefined;
  if (!m || typeof m !== "object") {
    return {
      ...def,
      notes: { ...def.notes },
      window: { ...def.window },
      transcript: { ...def.transcript },
      debounce: { ...def.debounce },
    };
  }
  const bag = m as Record<string, unknown>;
  const window =
    bag.window && typeof bag.window === "object"
      ? (bag.window as Record<string, unknown>)
      : {};
  const debounce =
    bag.debounce && typeof bag.debounce === "object"
      ? (bag.debounce as Record<string, unknown>)
      : {};
  const windowSeconds = clampInt(
    debounce.windowSeconds,
    OBSERVE_WINDOW_MIN_SECONDS,
    OBSERVE_WINDOW_MAX_SECONDS,
    def.debounce.windowSeconds,
  );
  const maxWindowSeconds = clampInt(
    debounce.maxWindowSeconds,
    windowSeconds,
    OBSERVE_WINDOW_MAX_SECONDS,
    Math.max(def.debounce.maxWindowSeconds, windowSeconds),
  );
  const engine: MonitoringEngine =
    bag.engine === "decisions" ? "decisions" : "llm";
  // The decisions engine answers no note: a `notes_only` stored under it (an engine switched after
  // the analysis was saved) reads as the default, so the watcher still runs.
  const analysis: MonitoringAnalysis =
    bag.analysis === "on_resolve" ||
    (bag.analysis === "notes_only" && engine === "llm")
      ? bag.analysis
      : "incremental";
  const notesBag =
    bag.notes && typeof bag.notes === "object"
      ? (bag.notes as Record<string, unknown>)
      : {};
  const storedTrigger: MonitoringNoteTrigger =
    notesBag.trigger === "all" || notesBag.trigger === "prefix"
      ? notesBag.trigger
      : "off";
  const transcriptBag =
    bag.transcript && typeof bag.transcript === "object"
      ? (bag.transcript as Record<string, unknown>)
      : {};
  const attendedBy: MonitoringAttendedBy =
    bag.attendedBy === "human" || bag.attendedBy === "ai"
      ? bag.attendedBy
      : "any";
  return {
    engine,
    decisions: projectDecisionsBlock(bag.decisions),
    analysis,
    attendedBy,
    notes: {
      trigger:
        analysis === "notes_only" && storedTrigger === "off"
          ? "all"
          : storedTrigger,
      prefix:
        typeof notesBag.prefix === "string"
          ? clipText(notesBag.prefix.trim(), NOTE_PREFIX_MAX_CHARS)
          : "",
    },
    window: {
      messages: clampInt(
        window.messages,
        WINDOW_MESSAGES_MIN,
        WINDOW_MESSAGES_MAX,
        def.window.messages,
      ),
    },
    transcript: {
      messageIds: transcriptBag.messageIds === true,
      dates: transcriptBag.dates === true,
      senderNames: transcriptBag.senderNames === true,
    },
    debounce: { windowSeconds, maxWindowSeconds },
  };
}

// Whether a note with this text starts a turn for this configuration. The decisions engine never
// answers a note: it has no prompt to read one with and no note to write back, so a note turn there
// would only bill a classification of the same evidence the bursts already classify.
export function noteStartsTurn(cfg: MonitoringConfig, text: string): boolean {
  if (cfg.engine !== "llm") return false;
  if (cfg.notes.trigger === "all") return true;
  if (cfg.notes.trigger !== "prefix") return false;
  const prefix = cfg.notes.prefix.toLowerCase();
  return prefix !== "" && text.trimStart().toLowerCase().startsWith(prefix);
}

// Whether customer bursts arm a turn, and whether the resolve does: one question per trigger, so the
// arm and the tick's fences cannot disagree about a value added later.
export const burstsArm = (cfg: MonitoringConfig) =>
  cfg.analysis === "incremental";
export const resolveArms = (cfg: MonitoringConfig) =>
  cfg.analysis !== "notes_only";

// WHO HOLDS THE CONVERSATION, read off the mirror: an AI agent while it is `pending`, nobody on the
// team is assigned, and whoever answers it is an AI (`holderAnswers`: the inbox's responder, or the
// holding bot's agent on an inbox with none, enabled and not monitoring, or a bot this instance does
// not know). Anything else is the team's: `open` or `snoozed`, a person assigned, a handoff made, a
// reply sent from the phone (the takeover moves it to `open`), or a pending conversation whose
// answerer is a watcher or is switched off.
export function attendanceOf(
  conv: { status: string | null; assigneeType: string | null },
  holderAnswers: boolean,
): Attendance {
  if (conv.status !== "pending" || conv.assigneeType === "User") return "human";
  return holderAnswers ? "ai" : "human";
}

// Whether the setting lets the watcher look at a conversation held this way. Unknown (null) runs:
// a reading nobody could make is not a reason to drop a verdict.
export function attendanceAllows(
  cfg: Pick<MonitoringConfig, "attendedBy">,
  attendance: Attendance | null,
): boolean {
  if (cfg.attendedBy === "any" || attendance === null) return true;
  return cfg.attendedBy === attendance;
}
