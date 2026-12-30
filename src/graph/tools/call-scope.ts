import { AsyncLocalStorage } from "node:async_hooks";
import type { SaidInCall } from "../markers";
import type { NoEffectReporter } from "./effect-free";

// One tool invocation, as the tools node runs it. A handler that refuses without doing what the call
// asked says so in two ways that both read, to the model, as an ordinary result: a report on the
// call's config (fence-report.ts) and the `onNoEffect` callback (effect-free.ts), which carries the
// tool's name and no call. The scope ties either one to the invocation it happened in, so the graph
// can keep the fact on that call's own result, whatever ids the batch carries.
export interface CallWords {
  // What the call says to the customer while it runs (`sayInCall`).
  said: SaidInCall[];
  // The call took the turn's reply (`takeReplyInCall`).
  tookReply: boolean;
}
export const noWords = (): CallWords => ({ said: [], tookReply: false });

type CallStore = {
  didNothing: boolean;
  failed: boolean;
  handedBack: boolean;
  // Which call it is (`callKey`), null outside the graph.
  callKey: string | null;
  words: CallWords;
};
const scope = new AsyncLocalStorage<CallStore>();

// What ties a call to its result: its id, or its tool's name when the provider gave none.
export function callKey(id: string | null | undefined, name: string): string {
  return id ? `id:${id}` : `name:${name}`;
}

// Runs one invocation and says whether the call was reported as having done nothing. `run` gets
// the invocation's own marker, for a report that names its call (the reporter on the call's config):
// that one is true wherever it fires, also from another call's context.
export async function inCallScope<T>(
  run: (didNothing: () => void) => Promise<T>,
  // Given by a caller that has to know what was said even when the call throws.
  call: { callKey: string | null; words: CallWords } = {
    callKey: null,
    words: noWords(),
  },
): Promise<{
  value: T;
  didNothing: boolean;
  failed: boolean;
  handedBack: boolean;
}> {
  const store: CallStore = {
    didNothing: false,
    failed: false,
    handedBack: false,
    ...call,
  };
  const value = await scope.run(store, () =>
    run(() => {
      store.didNothing = true;
    }),
  );
  return {
    value,
    didNothing: store.didNothing,
    failed: store.failed,
    handedBack: store.handedBack,
  };
}

// Runs something as the invocation that asked for it. Taken inside a call and used later by
// whoever settles that call from elsewhere: calls written together are settled by the one that
// opened the write, in its context, and a report made there would land on the wrong result. Taken
// outside any invocation, what runs in it is heard by nobody.
export type AsCall = <T>(fn: () => T) => T;
export function asThisCall(): AsCall {
  const store = scope.getStore() ?? {
    didNothing: false,
    failed: false,
    handedBack: false,
    callKey: null,
    words: noWords(),
  };
  return (fn) => scope.run(store, fn);
}

// Called by a tool once a message it sent into THIS conversation has landed: the words exist nowhere
// but in the call, and an agent that does not see the call still has to know they were said
// (../agent-view.ts). Outside an invocation it is a no-op.
export function sayInCall(
  text: string | undefined,
  as: { holding?: true } = {},
): void {
  const said = text?.trim();
  if (said) scope.getStore()?.words.said.push({ text: said, ...as });
}

// Called by a transfer that decided what the customer reads, its own line or nothing: what the turn's
// model writes after it is never sent, whether or not that line goes out in the end.
export function takeReplyInCall(): void {
  const store = scope.getStore();
  if (store) store.words.tookReply = true;
}

// The call being run, for text that a tool leaves for the runtime to send later: what the
// runtime sent is kept on that call's result (../refused-turn.ts, `rememberSaidInCalls`).
export function currentCallKey(): string | null {
  return scope.getStore()?.callKey ?? null;
}

// Called where a handler reports that the call did nothing. Outside an invocation it is a no-op.
function noteCallDidNothing(): void {
  const store = scope.getStore();
  if (store) store.didNothing = true;
}

// The `onNoEffect` callback handed to the tool sources, noted on the invocation before the caller's
// own counter hears it. Always a function: the reactive turn passes no callback, and its handlers
// still have to be heard.
export function scopedNoEffect(inner?: NoEffectReporter): NoEffectReporter {
  return (toolName) => {
    noteCallDidNothing();
    inner?.(toolName);
  };
}

// Called where a tool's failure is turned into the text the model reads (failure.ts). A call that
// carries an id says it on its own result, as an error. One without an id comes back as bare text,
// so the invocation keeps the fact for the graph to put on the result it builds.
export function noteCallFailed(): void {
  const store = scope.getStore();
  if (store) store.failed = true;
}

// What a native tool's handler answers: its text, said as one of the two things it can be. `acted`
// is a call that did what it was asked, or was accepted to do it (a deferred close, an image
// queued for the reply), and also one that found things already as it asked (the label already
// set, the card already in that step): the reply that says so is true, and sending it back would
// end in the fallback. `didNothing` is every other answer: a refusal, a missing scope, a run
// called off, a call that named nothing to do. The type is the contract: a handler
// cannot return a bare string (native.ts, `nativeTool`), so a new answer has to pick one. Only
// `acted` lets the call excuse a turn review rule (`unlessTools`, docs/turn-review.md).
declare const OUTCOME: unique symbol;
export type Outcome = string & { readonly [OUTCOME]: true };

export function acted(text: string): Outcome {
  return text as Outcome;
}

export function didNothing(text: string): Outcome {
  noteCallDidNothing();
  return text as Outcome;
}

// A `didNothing` the model is meant to answer by making the call again with what the text gives it.
// The graph keeps it out of the turn's tool-call budget (markers.ts, `markedHandedBack`), so the tool
// that returns it must return it a bounded number of times per turn.
export function handedBack(text: string): Outcome {
  const store = scope.getStore();
  if (store) store.handedBack = true;
  return didNothing(text);
}
