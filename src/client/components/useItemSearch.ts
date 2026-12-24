import { useEffect, useRef, useState } from "react";
import type { ComboItem } from "./ComboBox";

// The options of a ComboBox whose source is searched as the operator types (`searchItems`): an account
// with more records than one listing returns. Opening the menu asks for the empty term, which is the
// source's own first listing; typing asks for the term once it settles. The first listing stays on
// screen, filtered by name, while a search runs, and its order is kept: what only the search found
// goes after it.

const SETTLE_MS = 300;

type Answer = {
  key: string | undefined;
  term: string;
} & (
  | { status: "ok"; items: ComboItem[] }
  | { status: "error"; error: unknown }
);

export function useItemSearch({
  search,
  sourceKey,
  open,
  term,
}: {
  search?: (term: string) => Promise<ComboItem[]>;
  sourceKey?: string;
  open: boolean;
  // Null while what is typed is not a search (a pasted address).
  term: string | null;
}): { items: ComboItem[]; loading: boolean; error: unknown } {
  const [first, setFirst] = useState<{
    key: string | undefined;
    items: ComboItem[];
  } | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const latestSearch = useRef(search);
  latestSearch.current = search;
  const latestKey = useRef(sourceKey);
  latestKey.current = sourceKey;
  const active = search !== undefined && open && term !== null;

  useEffect(() => {
    if (!active || term === null) return;
    let stale = false;
    setAnswer(null);
    const timer = setTimeout(
      async () => {
        const at = { key: sourceKey, term };
        try {
          const items = (await latestSearch.current?.(term)) ?? [];
          // The first listing is kept even when typing started before it arrived: it is what the
          // typed text is matched against while the search runs.
          if (!term && latestKey.current === sourceKey)
            setFirst({ key: sourceKey, items });
          if (!stale) setAnswer({ ...at, status: "ok", items });
        } catch (error) {
          if (!stale) setAnswer({ ...at, status: "error", error });
        }
      },
      term ? SETTLE_MS : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [active, term, sourceKey]);

  const current =
    answer && answer.key === sourceKey && answer.term === term ? answer : null;
  const found = current?.status === "ok" ? current.items : [];
  const foundIds = new Set(found.map((m) => m.id));
  const needle = (term ?? "").toLowerCase();
  const listed = first && first.key === sourceKey ? first.items : [];
  // The empty term's own answer replaces the listing instead of adding to it. An option in both comes
  // twice, and the ComboBox keeps the first.
  const items =
    term === "" && current?.status === "ok"
      ? found
      : [
          ...listed.filter(
            (m) =>
              foundIds.has(m.id) ||
              (m.label ?? m.id).toLowerCase().includes(needle),
          ),
          ...found,
        ];
  return {
    items: term === null ? [] : items,
    loading: active && current === null,
    error: current?.status === "error" ? current.error : null,
  };
}
