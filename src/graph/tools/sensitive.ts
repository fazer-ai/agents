import type { BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { describeShape } from "@/modules/flowlog/shape";

// A tool whose arguments and result are never RECORDED: the operator's `sensitive` switch on an
// HTTP or code tool, which wins over `logToolValues` and Langfuse `sendContent`. The model still
// receives the result. Design: docs/logs.md, "Sensitive tools win over the switch".
//
// Carried by the tool OBJECT, as the effect-free mark is: the prototype carries it through every
// `Object.create(inner)` wrapper, and a mark by name could be inherited by another tool answering
// to it. `Symbol.for`, so two module copies agree.
export const SENSITIVE_TOOL = Symbol.for("fazerai.tool.sensitive");

export function markSensitiveTool<T extends StructuredToolInterface>(t: T): T {
  (t as unknown as Record<symbol, boolean>)[SENSITIVE_TOOL] = true;
  return t;
}

// The mark a message about a sensitive call carries in the conversation state: the assistant step
// that asks for one and every answer to it (graph.ts). A later turn that replays them from the
// checkpoint still knows, whatever the toolset says by then: the grant removed, the tool renamed,
// switched off or deleted. An `additional_kwargs` key of ours, as the other marks (markers.ts): no
// adapter sends it.
export const SENSITIVE_KWARG = "fazerSensitive";

export function markedSensitive<M extends BaseMessage>(message: M): M {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    [SENSITIVE_KWARG]: true,
  };
  return message;
}

// What a sensitive tool's failure is recorded as: a known HTTP status (`HTTP 503`, the first line
// every HTTP tool failure starts with) or the error's class name, never free text, which can quote
// what the tool was handed or answered (a code tool's error message is the operator's code's own).
const HTTP_STATUS_LINE = /^HTTP [1-5]\d\d$/;
const ERROR_CLASS = /^[A-Z][A-Za-z]{0,40}Error$/;
export function sensitiveFailureCause(err: unknown): string {
  const text =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : (JSON.stringify(err) ?? "");
  const first = (text.split("\n", 1)[0] ?? "").trim();
  if (HTTP_STATUS_LINE.test(first)) return first;
  const name = err instanceof Error ? err.name : "";
  return ERROR_CLASS.test(name) && name !== "Error"
    ? `${name} (sensitive tool, detail not recorded)`
    : "failed (sensitive tool, detail not recorded)";
}

export function isSensitiveTool(t: unknown): boolean {
  return (
    !!t &&
    typeof t === "object" &&
    (t as Record<symbol, unknown>)[SENSITIVE_TOOL] === true
  );
}

// The names, in this toolset, of the tools marked sensitive. Names are unique within a turn's
// toolset (unique-names.ts), so the name is how a callback, which only sees the run's name, asks.
export function sensitiveToolNames(
  tools: readonly StructuredToolInterface[] | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const t of tools ?? []) if (isSensitiveTool(t)) out.add(t.name);
  return out;
}

// How deep, and through how many values, `carriesSensitiveTool` looks. A span's input is a message
// list or a graph state at most a few levels deep; the bound keeps a pathological value from costing
// more than the turn did. Past it the answer is TRUE: unread is treated as carrying the tool.
const MAX_DEPTH = 12;
const MAX_NODES = 200_000;

function calledName(call: unknown): string | undefined {
  if (!call || typeof call !== "object") return undefined;
  const c = call as { name?: unknown; function?: { name?: unknown } };
  if (typeof c.name === "string") return c.name;
  if (typeof c.function?.name === "string") return c.function.name;
  return undefined;
}

// The provider-native forms of a call, as content blocks or response items (graph.ts `withoutCalls`
// reads the same ones): a generation cut off mid-call can hold one while its normalized `tool_calls`
// is empty.
const CALL_BLOCK_TYPES = new Set([
  "tool_use",
  "tool_call",
  "tool_call_chunk",
  "function_call",
]);
// Where a message lists its calls: the normalized ones, the ones whose arguments did not parse, and
// a stream's chunks, by LangChain, and by a provider's raw `additional_kwargs`.
const CALL_LISTS = ["tool_calls", "invalid_tool_calls", "tool_call_chunks"];

// Whether this object is a message (an instance, its serialized `kwargs`, or Langfuse's flattened
// tool message) whose metadata carries the mark. Only there: a tool's arguments or result that
// happen to hold the same key are data, not the platform's mark.
function markedMessage(o: Record<string, unknown>): boolean {
  if (!("content" in o)) return false;
  const kw = o.additional_kwargs;
  return (
    !!kw &&
    typeof kw === "object" &&
    (kw as Record<string, unknown>)[SENSITIVE_KWARG] === true
  );
}

// What a message holds as payload rather than envelope: its text and blocks, a call's arguments, a
// tool's artifact. The mark is never inside them, so the scan for it skips them, and its cost is the
// number of messages, not the size of what they say.
const PAYLOAD_KEYS = new Set([
  "content",
  "args",
  "arguments",
  "text",
  "artifact",
  // A toolset's declarations: a schema's example is not a message.
  "tools",
]);

// Whether a value replays a message marked sensitive. Past its node budget the answer is TRUE: a
// history whose envelopes alone exceed it cannot be shown to be free of one. Depth only stops the
// descent: a message sits a few levels down in every form a span or a checkpoint holds it (a state's
// `messages`, a batch of message lists, a serialized `kwargs`), and the provider metadata below that
// holds no message.
const MARK_MAX_DEPTH = 8;
function carriesMark(value: unknown): boolean {
  const seen = new Set<object>();
  let budget = MAX_NODES;
  const walk = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== "object" || depth > MARK_MAX_DEPTH) return false;
    if (seen.has(v)) return false;
    seen.add(v);
    budget -= 1;
    if (budget <= 0) return true;
    if (Array.isArray(v)) {
      for (const item of v) if (walk(item, depth + 1)) return true;
      return false;
    }
    const o = v as Record<string, unknown>;
    if (markedMessage(o)) return true;
    for (const key of Object.keys(o)) {
      if (PAYLOAD_KEYS.has(key)) continue;
      if (walk(o[key], depth + 1)) return true;
    }
    return false;
  };
  return walk(value, 0);
}

// Whether a value holds a call to one of `names` or the result of one: an assistant message whose
// calls name it (in any of the lists above, a provider's content block or `function_call`, or the
// list Langfuse's handler flattens), or a tool message answering under that name. A call is read by
// its name and never descended into, nor are a call's arguments, a tool's artifact or a toolset's
// declarations (`tools`): what an unrelated tool was handed or declares says nothing about which
// tool ran. Depth stops the descent (a message sits a few levels down). Past the node budget the
// answer is TRUE: unread is treated as carrying the tool.
const NOT_DESCENDED = new Set([
  ...CALL_LISTS,
  "function_call",
  "args",
  "arguments",
  "artifact",
  "tools",
]);
export function callsSensitiveTool(
  value: unknown,
  names: ReadonlySet<string>,
): boolean {
  if (names.size === 0) return false;
  const seen = new Set<object>();
  let budget = MAX_NODES;
  const walk = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== "object" || depth > MAX_DEPTH) return false;
    if (seen.has(v)) return false;
    seen.add(v);
    budget -= 1;
    if (budget <= 0) return true;
    if (Array.isArray(v)) {
      for (const item of v) if (walk(item, depth + 1)) return true;
      return false;
    }
    const o = v as Record<string, unknown>;
    for (const list of CALL_LISTS) {
      const calls = o[list];
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        const n = calledName(call);
        if (n !== undefined && names.has(n)) return true;
      }
    }
    const fn = calledName(o.function_call);
    if (fn !== undefined && names.has(fn)) return true;
    const isCallBlock =
      typeof o.type === "string" && CALL_BLOCK_TYPES.has(o.type);
    // A tool message: LangChain's instance and its serialized kwargs carry `tool_call_id`, the
    // flattened form Langfuse's handler builds carries `role: "tool"`.
    const isToolMessage =
      typeof o.tool_call_id === "string" ||
      o.role === "tool" ||
      o.type === "tool";
    if (
      typeof o.name === "string" &&
      names.has(o.name) &&
      (isToolMessage || isCallBlock)
    ) {
      return true;
    }
    // Read by its name only: a call's arguments and a result's content are the data of the tool
    // that ran, and a record in them named like a call says nothing about which tool that was.
    if (isCallBlock || isToolMessage) return false;
    for (const key of Object.keys(o)) {
      if (NOT_DESCENDED.has(key)) continue;
      if (walk(o[key], depth + 1)) return true;
    }
    return false;
  };
  return walk(value, 0);
}

// Whether an assistant message ASKS for one of `names`, read off its call envelopes only: the call
// lists, the provider's raw copies (`additional_kwargs`, the Responses items in `response_metadata`)
// and the call blocks of its content, never inside a call's arguments. This decides the mark the
// message keeps in the thread, which hides it on every later turn, so a plain call whose arguments
// merely mention the name, or nest deeply, must not earn it.
export function stepCallsSensitiveTool(
  step: object,
  names: ReadonlySet<string>,
): boolean {
  if (names.size === 0) return false;
  const message = step as {
    content?: unknown;
    additional_kwargs?: Record<string, unknown>;
    response_metadata?: Record<string, unknown>;
  } & Record<string, unknown>;
  const named = (call: unknown): boolean => {
    const n = calledName(call);
    return n !== undefined && names.has(n);
  };
  const lists = [
    ...CALL_LISTS.map((k) => message[k]),
    message.additional_kwargs?.tool_calls,
  ];
  for (const list of lists)
    if (Array.isArray(list) && list.some(named)) return true;
  if (named(message.additional_kwargs?.function_call)) return true;
  const block = (b: unknown): boolean => {
    if (!b || typeof b !== "object") return false;
    const o = b as { type?: unknown; value?: unknown };
    if (o.type === "non_standard") return block(o.value);
    return (
      typeof o.type === "string" && CALL_BLOCK_TYPES.has(o.type) && named(o)
    );
  };
  if (Array.isArray(message.content) && message.content.some(block))
    return true;
  const output = message.response_metadata?.output;
  return Array.isArray(output) && output.some(block);
}

// Whether a value carries a sensitive call or its result: one of `names` this turn has (by name, in
// any form above), or a message marked sensitive, whatever its name (a later turn replaying a call the
// toolset no longer has). Message INSTANCES and their serialized form (`kwargs`) are read alike, since
// a graph state carries the former and a checkpoint the latter. Used on every span's input and
// output, so a later turn whose history replays the call is caught as well as the turn that made it.
export function carriesSensitiveTool(
  value: unknown,
  names: ReadonlySet<string>,
): boolean {
  return carriesMark(value) || callsSensitiveTool(value, names);
}

// What a sensitive tool's side-effect report (a clip, an appointment its response declared) may
// carry into the flow log: numbers and switches as they are (sizes and limits are not the customer's
// data), every other value as its shape, and only the first line of the error, the part the tool
// wrote. Wraps the reporter a tool builder was given; a tool that is not sensitive keeps its own.
export interface SideEffectReport {
  tool: string;
  phase: string;
  detail?: Record<string, unknown>;
  err: unknown;
}

// The phases whose error text the PLATFORM writes, from sizes, limits and the operator's own template
// paths (http.ts, code.ts): kept, since it says what to fix. Any other phase's text is free (a caught
// error, a server's message) and is recorded as `sensitiveFailureCause` says.
const PLATFORM_WORDED = new Set([
  "response_clipped",
  "response_template",
  "appointment_declaration",
]);

export function withoutValues<E extends SideEffectReport>(
  report: ((e: E) => void) | undefined,
): ((e: E) => void) | undefined {
  if (!report) return undefined;
  return (e) => {
    const detail = e.detail
      ? Object.fromEntries(
          Object.entries(e.detail).map(([k, v]) => [
            k,
            typeof v === "number" || typeof v === "boolean"
              ? v
              : describeShape(v),
          ]),
        )
      : undefined;
    const text = e.err instanceof Error ? e.err.message : String(e.err);
    report({
      ...e,
      ...(detail ? { detail } : {}),
      err: new Error(
        PLATFORM_WORDED.has(e.phase)
          ? (text.split("\n", 1)[0] ?? "")
          : sensitiveFailureCause(e.err),
      ),
    });
  };
}

// The names a turn's sensitive HTTP and code tools reach the model under, read from the agent's
// loaded definitions, for a caller built before the toolset exists (the guardrails). The same
// canonical name the builders give the tool (`sanitizeToolName`).
export function sensitiveDefNames(
  defs: readonly { name: string; sensitive?: boolean }[],
  canonical: (name: string) => string,
): Set<string> {
  const out = new Set<string>();
  for (const d of defs) if (d.sensitive) out.add(canonical(d.name));
  return out;
}

// Whether a guardrail's text about a step may be logged with values: the agent's switch, and never
// when the step, or the turn it reads, carries a sensitive tool's call or result. A model's verdict
// quotes what it was shown, and it was shown that.
export function guardrailMayLogValues(
  logValues: boolean | undefined,
  names: ReadonlySet<string> | undefined,
  ...seen: unknown[]
): boolean {
  if (!logValues) return false;
  // Asked even with no sensitive tool bound: the turn may replay a marked result.
  const bound = names ?? new Set<string>();
  return !seen.some((v) => carriesSensitiveTool(v, bound));
}

// A `logValues` that may be decided late: the agent's switch as a boolean, or a getter a turn answers
// once it knows what it read.
export function valuesLogged(
  v: boolean | (() => boolean) | undefined,
): boolean {
  return typeof v === "function" ? v() : v === true;
}

// Whether text a turn wrote (a reply an output check judges, a hidden note) may be logged with its
// values: the agent's switch, and never once the turn called a sensitive tool or its thread holds a
// call to one or its result (by the current names, or the mark of one renamed or removed). Asked when
// the line is written, so a check that runs mid-turn and one after the invoke each get the answer for
// what the turn has read by then. The turn feeds it what it learns, in whatever order it learns it.
export class TurnValueLog {
  private messages: readonly unknown[] = [];
  private called: () => readonly { name: string }[] = () => [];
  constructor(
    private readonly logValues: boolean | undefined,
    private readonly names: ReadonlySet<string>,
  ) {}
  // The tools the turn has started so far (the flow logger's `calledTools`).
  calledBy(fn: () => readonly { name: string }[]): void {
    this.called = fn;
  }
  // The turn's whole thread, history included: as each model round reads it (before the history
  // ceiling cuts the window, `onThreadRead`) and once the invoke returned. Scanned when read, and again
  // only when the names grew since (a toolset built after the read): `sensitive()` is asked by every
  // check and failure line, and a long thread is not walked for each. A read that found a
  // sensitive call or result stays decided for the rest of the turn: a later read can hand a history
  // a repair or a rewrite took the call out of.
  read(messages: readonly unknown[]): void {
    this.messages = messages;
    this.scannedWith = -1;
    this.readSoFar();
  }
  private readSensitive = false;
  private scannedWith = -1;
  private readSoFar(): boolean {
    if (!this.readSensitive && this.scannedWith !== this.names.size) {
      this.scannedWith = this.names.size;
      if (!guardrailMayLogValues(true, this.names, this.messages))
        this.readSensitive = true;
    }
    return this.readSensitive;
  }
  // What a model call of the turn was actually handed, and what it answered (the flow logger's
  // `onModelInput`), decided as it is heard: a thread read before the invoke can be overtaken by a
  // concurrent turn's write.
  private heardSensitive = false;
  heard(input: unknown): void {
    if (!this.heardSensitive && carriesSensitiveTool(input, this.names))
      this.heardSensitive = true;
  }
  // Whether the turn has read a sensitive call or result so far, whatever the switch says.
  sensitive = (): boolean =>
    this.heardSensitive ||
    this.called().some((t) => this.names.has(t.name)) ||
    this.readSoFar();
  logged = (): boolean => this.logValues === true && !this.sensitive();
}

// A reviewer's error as its failure line records it: the provider's text, unless what the reviewer
// was sent carries a sensitive call or its result, since a rejection can quote the prompt back. Then
// only what `sensitiveFailureCause` keeps. Not gated by `logToolValues`: an error line is written
// whatever it says.
export function reviewErrorText(
  error: string | undefined,
  names: ReadonlySet<string> | undefined,
  ...seen: unknown[]
): string | undefined {
  if (error === undefined) return undefined;
  return guardrailMayLogValues(true, names, ...seen)
    ? error
    : sensitiveFailureCause(error);
}
