import { decisionsIssues } from "@/modules/decisions/config";
import {
  MONITORING_DEFAULTS,
  type MonitoringAnalysis,
  type MonitoringAttendedBy,
  type MonitoringConfig,
  type MonitoringEngine,
  type MonitoringNoteTrigger,
  NOTE_PREFIX_MAX_CHARS,
  OBSERVE_WINDOW_MAX_SECONDS,
  OBSERVE_WINDOW_MIN_SECONDS,
  readMonitoringConfig,
  WINDOW_MESSAGES_MAX,
  WINDOW_MESSAGES_MIN,
} from "@/modules/observe/settings";
import {
  type CustomTools,
  type DecisionsForm,
  decisionsFormIssues,
  decisionsToForm,
  decisionsToStored,
  decisionsUntouched,
  startingDecisionsForm,
} from "./decisionsFormState";

// The agent editor's Observation block, as the same pair of pure functions the Memory and TTS blocks
// are: stored settings → form state → stored settings. The Behavior save REPLACES the whole
// `monitoring` block with what the form holds, so a field the form does not carry is DELETED on the
// next save; the round-trip test (tests/client/observation-form-state.test.ts) guards the next field.

export interface ObservationState {
  // Whether the settings as read carried a `monitoring` key at all. An answering agent that never
  // had one saves without one (./monitoringPatch).
  storedPresent: boolean;
  engine: MonitoringEngine;
  // The engine as it was read. Written back, with the stored block, while the section that chooses
  // it is hidden (an agent flipped to production): a choice nobody can see is not a choice to save.
  storedEngine: MonitoringEngine;
  // The decisions block as the form edits it (./decisionsFormState), null while the agent has none.
  decisions: DecisionsForm | null;
  // The block as it was read, carried beside the form: an untouched block is written back as stored,
  // and a draft that cannot run is not written over a block that can while the engine is `llm`.
  storedDecisions: Record<string, unknown> | null;
  // Whether the operator has edited the block since it was read. A stored value the form normalizes
  // (an empty model, a threshold stored as text) reads back equal to what the form shows, so an
  // edit that lands on that same reading is still an edit, and has to be written.
  decisionsEdited: boolean;
  analysis: MonitoringAnalysis;
  // Who must be handling the conversation for the agent to look.
  attendedBy: MonitoringAttendedBy;
  // Which private notes start a turn, and the prefix `prefix` asks for. The prefix is kept while
  // another mode is chosen, so switching back does not lose it.
  noteTrigger: MonitoringNoteTrigger;
  notePrefix: string;
  // What each transcript line shows beyond its role and text (`monitoring.transcript`).
  transcriptMessageIds: boolean;
  transcriptDates: boolean;
  transcriptSenderNames: boolean;
  // Numbers travel as text: an emptied field is a state the operator passes through, not a value.
  windowMessages: string;
  windowSeconds: string;
  maxWindowSeconds: string;
}

export const OBSERVATION_LIMITS = Object.freeze({
  windowMessagesMin: WINDOW_MESSAGES_MIN,
  windowMessagesMax: WINDOW_MESSAGES_MAX,
  secondsMin: OBSERVE_WINDOW_MIN_SECONDS,
  secondsMax: OBSERVE_WINDOW_MAX_SECONDS,
  notePrefixMax: NOTE_PREFIX_MAX_CHARS,
});

export function observationToForm(settings: unknown): ObservationState {
  // Through the runtime's own reader, for the reason every other block goes through its reader:
  // a bag written by REST or MCP can carry what the runtime tolerates (a string, a value out of
  // range), and a stricter reading here would show one thing while the runtime ran another, then
  // persist the difference on the next save.
  const c = readMonitoringConfig(settings);
  return {
    storedPresent:
      typeof settings === "object" &&
      settings !== null &&
      (settings as Record<string, unknown>).monitoring !== undefined,
    engine: c.engine,
    storedEngine: c.engine,
    // An agent stored on the decisions engine with NO block is one every tick skips. It opens on
    // an empty draft, as a first switch to the engine does, so the fields and what is missing are
    // on screen instead of an engine choice with nothing under it.
    decisions:
      decisionsToForm(c.decisions) ??
      (c.engine === "decisions" ? startingDecisionsForm() : null),
    storedDecisions: c.decisions,
    decisionsEdited: false,
    analysis: c.analysis,
    attendedBy: c.attendedBy,
    noteTrigger: c.notes.trigger,
    notePrefix: c.notes.prefix,
    transcriptMessageIds: c.transcript.messageIds,
    transcriptDates: c.transcript.dates,
    transcriptSenderNames: c.transcript.senderNames,
    windowMessages: String(c.window.messages),
    windowSeconds: String(c.debounce.windowSeconds),
    maxWindowSeconds: String(c.debounce.maxWindowSeconds),
  };
}

function intOr(v: string, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v.trim() !== "" ? Math.round(n) : fallback;
}

// Normalized through the reader, since the server accepts an out-of-range window that the reader
// narrows on load; otherwise "saved" would show one value while the runtime runs another. Normalize
// a field here only if the write boundary lets it through: anything the server REFUSES must travel
// as typed, or the save succeeds with the value quietly deleted.
export function observationToStored(
  form: ObservationState,
  watcher = true,
  tools: CustomTools | null = null,
): StoredMonitoring {
  const { decisions, ...rest } = readMonitoringConfig({
    monitoring: draftFromForm(form, watcher, tools),
  });
  // A negative window is REFUSED by the write boundary, so it travels as typed: read through the
  // reader it would become 0, the one value that changes what the agent costs, saved by a typo.
  // Asked of what was TYPED, before the draft rounds it: -0.5 rounds to a zero.
  const typed = Number(form.windowSeconds);
  if (form.windowSeconds.trim() !== "" && typed < 0)
    rest.debounce.windowSeconds = typed;
  // No block, no key: the reader answers null for a missing `decisions`, and writing that null
  // back would store a key the agent never had.
  return decisions === null ? rest : { ...rest, decisions };
}

// What the save stores: the reader's shape, with `decisions` present only when there is a block.
export type StoredMonitoring = Omit<MonitoringConfig, "decisions"> & {
  decisions?: Record<string, unknown>;
};

// An edit to the decisions block, through the one door every field of it uses.
export function editDecisions(
  prev: ObservationState,
  next: (d: DecisionsForm) => DecisionsForm,
): ObservationState {
  return prev.decisions
    ? { ...prev, decisions: next(prev.decisions), decisionsEdited: true }
    : prev;
}

// The stored block the form is judged against: the block as read until the operator edits it,
// nothing after, so an edit is judged (and written) as the form's own block.
export function decisionsBaseline(
  form: ObservationState,
): Record<string, unknown> | null {
  return form.decisionsEdited ? null : form.storedDecisions;
}

// The `monitoring` part of a Behavior save, spread into the settings it writes. The block is
// replaced for a watcher and for an agent that already has one; an answering agent whose settings
// never carried it saves without it, so a save that changed nothing writes nothing there.
export function monitoringPatch(
  form: ObservationState,
  watcher: boolean,
  tools: CustomTools | null = null,
): { monitoring?: StoredMonitoring } {
  if (!watcher && !form.storedPresent) return {};
  return { monitoring: observationToStored(form, watcher, tools) };
}

// The decisions block a save writes: a form nobody touched writes the stored block back as it is; a
// draft that could not run while the model engine is chosen (its fields are not on screen) is not
// stored over the block that was there, since the server would refuse the whole save about fields
// nobody can see; anything else is the form. `watcher` false is the section hidden altogether.
export function decisionsBlockToStore(
  form: ObservationState,
  watcher = true,
  tools: CustomTools | null = null,
): Record<string, unknown> | null {
  // Hidden means the STORED pair goes back whole, engine and block: a block that runs under an
  // engine choice that was never saved is still half of a change nobody can see.
  if (!watcher) return form.storedDecisions;
  const drawn = form.engine === "decisions";
  if (form.decisions === null) return form.storedDecisions;
  if (
    !form.decisionsEdited &&
    decisionsUntouched(form.decisions, form.storedDecisions)
  ) {
    return form.storedDecisions;
  }
  const block = decisionsToStored(form.decisions);
  // A custom tool's missing argument counts too, asked as the save asks it (`tools`, when known):
  // the server would refuse it the same way.
  if (
    !drawn &&
    (decisionsIssues(block).length > 0 ||
      (tools &&
        decisionsFormIssues(form.decisions, null, tools, form.storedDecisions)
          .size > 0))
  ) {
    return form.storedDecisions;
  }
  return block;
}

function draftFromForm(
  form: ObservationState,
  watcher: boolean,
  tools: CustomTools | null,
): MonitoringConfig {
  const d = MONITORING_DEFAULTS;
  const windowSeconds = intOr(form.windowSeconds, d.debounce.windowSeconds);
  return {
    engine:
      (watcher ? form.engine : form.storedEngine) === "decisions"
        ? "decisions"
        : "llm",
    decisions: decisionsBlockToStore(form, watcher, tools),
    analysis:
      form.analysis === "on_resolve" || form.analysis === "notes_only"
        ? form.analysis
        : "incremental",
    attendedBy:
      form.attendedBy === "human" || form.attendedBy === "ai"
        ? form.attendedBy
        : "any",
    notes: { trigger: form.noteTrigger, prefix: form.notePrefix },
    window: { messages: intOr(form.windowMessages, d.window.messages) },
    transcript: {
      messageIds: form.transcriptMessageIds,
      dates: form.transcriptDates,
      senderNames: form.transcriptSenderNames,
    },
    debounce: {
      windowSeconds,
      // The ceiling is never below the window: the reader would raise it on load, and a save that
      // stores less than it reads back is a false dirty on every open.
      maxWindowSeconds: Math.max(
        windowSeconds,
        intOr(form.maxWindowSeconds, d.debounce.maxWindowSeconds),
      ),
    },
  };
}

// The keys the reader produces, for the test that asserts the form carries all of them. Exported
// rather than inlined in the test so the list cannot be written to match the form.
export function monitoringReaderKeys(): string[] {
  const c: MonitoringConfig = readMonitoringConfig({});
  return Object.keys(c).sort();
}

// THE TWO HALVES OF THE BLOCK, saved by different tabs (agents#1224). The decision setup (engine and
// decisions block) is edited on General and on the Questions and rules tab and saved by either; the
// timing (when the agent looks) is the Behavior tab's. Each save writes its own half from the form
// and the other half AS SYNCED, so neither carries the other's pending edits.

// `base` with the decision setup of `from`: `withDecisionsOf(synced, form)` is what the decisions
// save writes, `withDecisionsOf(form, synced)` what the Behavior save writes.
export function withDecisionsOf(
  base: ObservationState,
  from: ObservationState,
): ObservationState {
  return {
    ...base,
    engine: from.engine,
    storedEngine: from.storedEngine,
    decisions: from.decisions,
    storedDecisions: from.storedDecisions,
    decisionsEdited: from.decisionsEdited,
  };
}

// The form after the decision setup was saved: that setup as synced, the timing as edited, and the
// block now stored, so a later Behavior save of an agent flipped back to answering still writes it
// (`monitoringPatch` skips a block that was never stored).
export function withSavedDecisions(
  form: ObservationState,
  synced: ObservationState,
): ObservationState {
  return {
    ...withDecisionsOf(form, synced),
    storedPresent: synced.storedPresent,
  };
}

// The form with what is STORED taken from the server's copy (`synced`), never from the form: the
// stored engine and block are what a save falls back to and what an untouched setup is judged by,
// and a copy kept in the form goes stale when a save's answer is kept off an edited form.
export function withStoredOf(
  form: ObservationState,
  synced: ObservationState | null,
): ObservationState {
  if (!synced) return form;
  return {
    ...form,
    storedPresent: synced.storedPresent,
    storedEngine: synced.storedEngine,
    storedDecisions: synced.storedDecisions,
  };
}

// The halves as text, for the unsaved marks. The setup is split once more by where it is drawn: the
// head (engine and Classifier) on General, the body (questions, rules, rehearsal or live) on its tab.
export function timingOf(form: ObservationState): string {
  return JSON.stringify({
    analysis: form.analysis,
    attendedBy: form.attendedBy,
    noteTrigger: form.noteTrigger,
    notePrefix: form.notePrefix,
    windowMessages: form.windowMessages,
    transcriptMessageIds: form.transcriptMessageIds,
    transcriptDates: form.transcriptDates,
    transcriptSenderNames: form.transcriptSenderNames,
    windowSeconds: form.windowSeconds,
    maxWindowSeconds: form.maxWindowSeconds,
  });
}

export function decisionsHeadOf(
  form: ObservationState,
  tools: CustomTools | null = null,
): string {
  // Of the block the save would WRITE, not of the form: a draft left behind the language
  // model that could not run is not written, so switching back leaves nothing unsaved.
  const d = decisionsBlockToStore(form, true, tools);
  return JSON.stringify({
    engine: form.engine,
    provider: d?.provider ?? null,
    model: d?.model ?? null,
    credentialRef: d?.credentialRef ?? null,
  });
}

export function decisionsBodyOf(
  form: ObservationState,
  tools: CustomTools | null = null,
): string {
  const d = decisionsBlockToStore(form, true, tools);
  if (!d) return "null";
  const { provider: _p, model: _m, credentialRef: _c, ...body } = d;
  return JSON.stringify(body);
}

// The engine cards' one move. A first switch to questions and rules starts from an empty draft in
// rehearsal, so nothing is written before the operator has read what it would do; switching back
// keeps the draft (and a stored block) for the next time.
export function withEngine(
  prev: ObservationState,
  engine: MonitoringEngine,
): ObservationState {
  return {
    ...prev,
    engine,
    decisions:
      engine === "decisions" && prev.decisions === null
        ? startingDecisionsForm()
        : prev.decisions,
  };
}

// Whether the form still owes a choice of when to look: notes only, kept from the language model, under
// questions and rules, which answer no note. The reader would run such an agent on every burst, so the
// save waits for the operator to pick (AgentEditorPage), and going back to the model keeps the choice.
export function timingMissing(form: ObservationState): boolean {
  return form.engine === "decisions" && form.analysis === "notes_only";
}

// The saved settings with the engine the editor shows, for the configuration warnings: the warnings
// that depend on the engine follow the card before the save. Only the engine moves; every other
// stored value, the decisions block included, is read as saved. Unchanged for an answering agent.
export function withDraftEngine<S>(
  settings: S,
  form: ObservationState,
  watcher: boolean,
): S {
  if (!watcher) return settings;
  const bag = (settings ?? {}) as Record<string, unknown>;
  const monitoring = (bag.monitoring ?? {}) as Record<string, unknown>;
  return { ...bag, monitoring: { ...monitoring, engine: form.engine } } as S;
}
