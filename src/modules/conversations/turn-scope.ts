import { AsyncLocalStorage } from "node:async_hooks";

// What the turn running here has done with its own conversation: whether it handed it over
// (./handover.ts), and with which messages. They are the next agent's from then on, and the turn that let
// them go may still say its last line. Held in memory because it ends with the turn: a run after it is the
// next agent's.
interface TurnStore {
  conversationDbId: bigint | null;
  gave: { messageIds: Set<number>; ourBots: readonly number[] } | null;
}
const scope = new AsyncLocalStorage<TurnStore>();

export function inTurnOf<T>(
  conversationDbId: bigint | null,
  run: () => Promise<T>,
): Promise<T> {
  return conversationDbId === null
    ? run()
    : scope.run({ conversationDbId, gave: null }, run);
}

// The same for a turn that reads its conversation as it runs: `bind` says which, once it is known.
export function inTurnBoundLater<T>(
  run: (bind: (conversationDbId: bigint | null) => void) => Promise<T>,
): Promise<T> {
  const store: TurnStore = { conversationDbId: null, gave: null };
  return scope.run(store, () =>
    run((conversationDbId) => {
      store.conversationDbId = conversationDbId;
    }),
  );
}

function turnOf(conversationDbId: bigint | null): TurnStore | null {
  const store = scope.getStore();
  return store &&
    conversationDbId !== null &&
    store.conversationDbId === conversationDbId
    ? store
    : null;
}

export function runsInTurnOf(conversationDbId: bigint): boolean {
  return turnOf(conversationDbId) !== null;
}

export function noteHandedOver(
  conversationDbId: bigint,
  messageIds: readonly number[],
  ourBots: Iterable<number>,
): void {
  const store = turnOf(conversationDbId);
  if (store)
    store.gave = {
      messageIds: new Set([...(store.gave?.messageIds ?? []), ...messageIds]),
      ourBots: [...ourBots],
    };
}

// The messages this turn handed over with the conversation, and the bots that count as ours on it from
// then on, or null when it did not hand it over.
export function handedOverHere(conversationDbId: bigint | null): {
  messageIds: ReadonlySet<number>;
  ourBots: readonly number[];
} | null {
  return turnOf(conversationDbId)?.gave ?? null;
}
