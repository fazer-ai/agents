import { useCallback, useEffect, useMemo, useState } from "react";
import { getActiveTenantId } from "@/client/lib/activeTenant";
import { api } from "@/client/lib/api";
import { canonicalVaultRef, formatVaultRef } from "@/client/lib/credentialRef";
import { dialableBaseUrl } from "@/client/lib/secretTypes";
import type { VaultRefFacts } from "@/modules/agents/config-health";

// Derived from the treaty response, never hand-mirrored (see docs/eden-treaty.md).
export type VaultEntry = NonNullable<
  Awaited<ReturnType<typeof api.api.v1.vault.get>>["data"]
>["entries"][number];

// A page can mount several CredentialPickers at once (the Behavior tab alone has STT + vision + TTS,
// plus the model key on General), and this tiny shared cache collapses their GET /vault into ONE: a
// short per-tenant TTL + an in-flight promise concurrent callers await. Keyed by the active-tenant
// selector so a value is never served across tenants (a tenant SWITCH reloads the page anyway).
const TTL_MS = 30_000;

// Bumped by every announced vault change. Clearing the in-flight map does not cancel the request it
// was tracking, so a read that started before the change is still on the wire and still carries the
// vault as it WAS. Landing last, it would overwrite the cache and every listener with pre-mutation
// data — the created credential reading as deleted, for a whole TTL. The generation is what lets
// such an answer be recognised and dropped.
let generation = 0;

type CacheEntry = { entries: VaultEntry[]; at: number };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<VaultEntry[]>>();

// Mounted pickers listen for this to re-read after a create/update/delete (their own or elsewhere),
// so the list stays coherent without each re-fetching independently.
export const VAULT_CHANGED_EVENT = "vault:changed";

function tenantKey(): string {
  return getActiveTenantId() ?? "";
}

function notifyChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(VAULT_CHANGED_EVENT));
  }
}

async function fetchVault(k: string, startedAt: number): Promise<VaultEntry[]> {
  // The treaty reports a non-2xx by resolving with `data: null`, not by rejecting, so a 500 and an
  // empty vault arrive in the same shape. Callers already treat a rejection as "unknown" (both
  // catch it), and one of them turns an empty list into "no credential resolves", so a failed
  // load must not pass for a successful one.
  const { data, error } = await api.api.v1.vault.get();
  // Overtaken: the vault changed after this read left, so this answer is about a vault that no
  // longer exists and the caller asked what it holds NOW. Checked BEFORE the response is judged,
  // because a superseded FAILURE is just as irrelevant as a superseded list — reported as the
  // caller's own failure it would drive them to "unknown" on top of the fresh list that already
  // arrived, with nothing coming to put it back. Either way they get the current answer instead,
  // from the cache or from the read that replaced this one.
  if (startedAt !== generation) return loadVault();
  if (error || !data) throw new Error("vault load failed");
  const entries = [...data.entries];
  cache.set(k, { entries, at: Date.now() });
  return entries;
}

// Returns the vault list, served from the per-tenant cache when fresh and de-duplicated across
// concurrent callers (the many pickers a page mounts → one GET, not N).
export function loadVault(): Promise<VaultEntry[]> {
  const k = tenantKey();
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.entries);
  const pending = inflight.get(k);
  if (pending) return pending;
  // The in-flight entry is cleared by whoever set it, and only while it is still theirs: an
  // invalidation empties the map, and a request that finished after that must not delete the entry
  // belonging to the read that replaced it.
  const p = fetchVault(k, generation).finally(() => {
    if (inflight.get(k) === p) inflight.delete(k);
  });
  inflight.set(k, p);
  return p;
}

// Force a refetch (after a create/update) and notify listeners once the fresh list is in the cache.
//
// Listeners are told either way, and the failure path is the one that needs saying: the caller has
// just CHANGED the vault and usually pointed a field at the result, so a listener left holding the
// pre-change list would answer from a vault that no longer exists — a credential created a moment
// ago reading as deleted. The notification sends them back to `loadVault`, which either gets the
// fresh list or fails again and leaves them at "not loaded", and both of those are honest.
export async function refreshVault(): Promise<VaultEntry[]> {
  // NOTE: announce the drop NOW, through the same call every other mutation uses: between dropping
  // the old list and receiving the new one, a listener still holding the old one would report the
  // credential the caller just created as deleted, and waiting for the GET would leave that window open.
  invalidateVault();
  try {
    const entries = await loadVault();
    notifyChanged();
    return entries;
  } catch (err) {
    notifyChanged();
    throw err;
  }
}

// WHICH VAULT THIS TAB IS ON, as a number that moves when the vault is CHANGED and not when a
// listener is merely told to re-read. `refreshVault` announces twice on purpose (on the drop and
// when the new list lands), so counting notifications counts one mutation as two, and a reader that
// pins something to "the vault as it was" would see it expire between the halves of one refresh.
export function vaultRevision(): number {
  return generation;
}

// Drop cached vault data (after a mutation, e.g. a VaultPanel delete) and notify listeners; the next
// loadVault re-fetches.
export function invalidateVault(): void {
  generation += 1;
  cache.clear();
  inflight.clear();
  notifyChanged();
}

// The base URL a stored `vault:<id>` ref carries, resolved from the vault itself, whether or not the
// field that displays it is mounted. Reading it off a CredentialPicker's `onEntryChange` would tie
// it to what is MOUNTED: the agent editor renders one tab at a time, so opened on Behavior it would
// judge the agent as having no endpoint (a false "endpoint missing", Save disabled). Costs no
// request: loadVault() is the same shared, de-duplicated read the pickers already do.
export function useVaultBaseUrls(): (ref: string) => string | null {
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const load = useCallback(async () => {
    try {
      setEntries(await loadVault());
    } catch {
      // a failed load leaves the list empty, which reads the same as an unresolvable ref
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const onChanged = () => void load();
    window.addEventListener(VAULT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(VAULT_CHANGED_EVENT, onChanged);
  }, [load]);
  return useCallback(
    (ref: string) => {
      if (!ref) return null;
      // The DIALABLE one. The listing reports the row as it is, so a stray base URL stays
      // visible; what a page DECIDES with has to be what the runtime will use.
      const entry = entries.find(
        (e) => formatVaultRef(e.id) === canonicalVaultRef(ref),
      );
      return entry ? dialableBaseUrl(entry.kind, entry.baseUrl) : null;
    },
    [entries],
  );
}

// Which refs the vault holds right now, and which are still waiting for their secret, off the list
// the pickers already load, whether or not the displaying field is mounted (the agent editor judges
// the whole configuration on every tab). `known` is null until the first list lands: an empty set
// would declare every credential on the page unresolvable for the paint before the response.
// `pending` has no such state, since there the safe direction is the opposite: an unfilled
// credential goes unreported until the list arrives.
export function useVaultRefs(): {
  known: Set<string> | null;
  pending: Set<string>;
  // What the vault says each ref in `known` IS, keyed the same way, so a field can ask whether the
  // entry it names can actually serve it: resolving and serving are different questions. The value's
  // shape comes back as a boolean the server computed, never as the value. Null alongside `known` and
  // for the same reason: an empty map would read as "nothing fits".
  facts: Map<string, VaultRefFacts> | null;
  pendingEntries: VaultEntry[];
} {
  const [entries, setEntries] = useState<VaultEntry[] | null>(null);
  const load = useCallback(async () => {
    try {
      setEntries(await loadVault());
    } catch {
      // A failed load stays "not loaded": the vault is unknown, not empty.
      setEntries(null);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    // The announcement means the vault CHANGED, so the list in hand is now known to predate it —
    // and whoever changed it has usually just created the credential a field points at. Dropping to
    // not-loaded for the length of the re-read is what keeps that credential from reading as
    // deleted; every mutation in the app comes through here, so this one line covers all of them.
    const onChanged = () => {
      setEntries(null);
      void load();
    };
    window.addEventListener(VAULT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(VAULT_CHANGED_EVENT, onChanged);
  }, [load]);
  const pendingEntries = useMemo(
    () => (entries ?? []).filter((e) => e.status === "pending"),
    [entries],
  );
  return {
    known: useMemo(
      () =>
        entries ? new Set(entries.map((e) => formatVaultRef(e.id))) : null,
      [entries],
    ),
    pending: useMemo(
      () => new Set(pendingEntries.map((e) => formatVaultRef(e.id))),
      [pendingEntries],
    ),
    facts: useMemo(
      () =>
        entries
          ? new Map(
              entries.map((e) => [
                formatVaultRef(e.id),
                { kind: e.kind, valueFitsKind: e.valueFitsKind },
              ]),
            )
          : null,
      [entries],
    ),
    pendingEntries,
  };
}

// Whether the vault list has been read, for a page that must tell "this credential carries no
// endpoint" from "the list has not arrived" (or reading it failed): useVaultBaseUrls answers null
// for both. Served by the same shared cache, so it adds no request.
export function useVaultRead(): boolean {
  const [read, setRead] = useState(false);
  const load = useCallback(async () => {
    try {
      await loadVault();
      setRead(true);
    } catch {
      setRead(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const onChanged = () => void load();
    window.addEventListener(VAULT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(VAULT_CHANGED_EVENT, onChanged);
  }, [load]);
  return read;
}
