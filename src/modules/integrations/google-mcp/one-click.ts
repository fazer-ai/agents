// A browser sends a POST again by itself when the connection drops before the answer, and each copy
// would book or move the test event once more. The blob a request carries is new for every click, so
// a copy that arrives while the first runs, or soon after, gets the first one's answer. Kept in this
// process only: a copy that reaches another replica runs again.
const KEEP_MS = 30_000;

const clicks = new Map<string, Promise<unknown>>();

export function oncePerClick<T>(
  key: (string | bigint | null | undefined)[],
  run: () => Promise<T>,
): Promise<T> {
  const id = JSON.stringify(key.map(String));
  const first = clicks.get(id) as Promise<T> | undefined;
  if (first) return first;
  const mine = run();
  clicks.set(id, mine);
  mine.then(
    () => setTimeout(() => clicks.delete(id), KEEP_MS).unref(),
    // Refused with an error, the person may send the same one again.
    () => clicks.delete(id),
  );
  return mine;
}
