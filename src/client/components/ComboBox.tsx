import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Loader2, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import { Tooltip } from "./Tooltip";
import { useItemSearch } from "./useItemSearch";

// One selectable option. `label` is the human name (falls back to `id`); `hint` is a subtler trailing
// note (e.g. the raw id when it differs from the label; an explicit "" suppresses it everywhere,
// including the trigger's fallback-to-value); `color` draws a small dot (Chatwoot labels).
export interface ComboItem {
  id: string;
  label?: string;
  hint?: string;
  color?: string;
  // Named on its chip but not offered in the list: a value already chosen that can no longer be
  // picked (an inbox that lost its agent). `note` is said on that chip, beside the label.
  unlisted?: boolean;
  note?: string;
  // The heading the option is listed under (`groups`), after the options with none.
  group?: string;
}

// A toggle drawn at the end of an option's row (the voice picker's "play sample"). It is a menu item of
// its own, so the arrow keys reach it and Enter presses it, and pressing it never selects the option.
export interface ComboItemAction {
  label: string;
  // A hover/focus hint for an icon-only control.
  hint?: string;
  pressed: boolean;
  icon: ReactNode;
  onPress: () => void;
}

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; items: ComboItem[] }
  | { status: "error" };

// What a typed text means when it is a value rather than a name to look for (a pasted address): the
// value to choose, with the sentence its row shows, or why it cannot be one. `maybeName` is a text that
// could also be an option's name: it is searched for too, and Enter chooses it only when no option
// matches.
export type ComboTextValue =
  | { id: string; label: string; maybeName?: boolean }
  | { error: string };

type CommonProps = {
  items?: ComboItem[];
  // Optional async source. When set, the dropdown fetches on first open (and on `loaderKey` change),
  // showing loading/error states. Results are kept until the key changes. Static `items` are merged in.
  loader?: () => Promise<ComboItem[]>;
  // A source searched as the operator types, for a list longer than one answer carries; it replaces
  // `loader`. Opening the menu calls it with "". See `useItemSearch`.
  searchItems?: (term: string) => Promise<ComboItem[]>;
  // Reads the typed text as a value. Its row is chosen with Enter from the search box, and the text is
  // not searched for unless it could be a name.
  readText?: (text: string) => ComboTextValue | null;
  // What the menu says when the source has no option at all, when none matches the typed text, and
  // when it fails. Each has a generic default.
  emptyLabel?: string;
  noMatchLabel?: string;
  errorLabel?: (error: unknown) => ReactNode;
  // Bumping this string re-runs the loader (e.g. provider/credential changed) and clears the cache.
  loaderKey?: string;
  // Allow choosing a value not in the list by typing it (the "use custom" row). Default true.
  allowCustom?: boolean;
  // Load on mount/loaderKey change (not just on first open), so the trigger can show the selected
  // option's human label without the dropdown being opened. Off by default (load lazily on open).
  eager?: boolean;
  // Waits this long after the key settles before the eager load (a typed endpoint), so no load
  // starts for each keystroke; opening the menu still loads at once.
  eagerDelayMs?: number;
  placeholder?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  needsCredential?: boolean;
  // A floor for the open menu's width, for a narrow field whose options carry a line of description.
  menuMinWidth?: string;
  itemAction?: (item: ComboItem) => ComboItemAction | null;
  // Headings for the options that name one (`ComboItem.group`), in this order after the rest. `empty`
  // is said under a heading with no option at all.
  groups?: { id: string; label: string; empty?: string }[];
  "aria-label"?: string;
};

type SingleProps = CommonProps & {
  multiple?: false;
  value: string;
  // The chosen option as the closed field shows it, for a source that lists only once open. It is not
  // offered in the list, which keeps its own row for the same id.
  selected?: ComboItem;
  // `item` is the option chosen, absent for a value that was typed.
  onChange: (value: string, item?: ComboItem) => void;
};

type MultiProps = CommonProps & {
  multiple: true;
  values: string[];
  onChange: (values: string[]) => void;
};

type ComboBoxProps = SingleProps | MultiProps;

function ColorDot({ color }: { color?: string }) {
  if (!color) return null;
  return (
    <span
      className="border-border h-2.5 w-2.5 shrink-0 rounded-full border"
      style={{ backgroundColor: color }}
      aria-hidden="true"
    />
  );
}

// A searchable single/multi select with optional async loading and a "use custom" escape hatch. The
// shared shell behind ModelPicker (chat/TTS models), the TTS voice picker, and the label picker — one
// dropdown UX everywhere (replaces the old free-input ComboInput and the duplicated Select+Input).
export function ComboBox(props: ComboBoxProps) {
  const {
    items: staticItems,
    loader,
    loaderKey,
    searchItems,
    readText,
    emptyLabel,
    noMatchLabel,
    errorLabel,
    allowCustom = true,
    eager,
    eagerDelayMs,
    placeholder,
    searchPlaceholder,
    disabled,
    needsCredential,
    menuMinWidth,
    itemAction,
    groups,
    "aria-label": ariaLabel,
  } = props;
  const multiple = props.multiple === true;
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [loadState, setLoadState] = useState<LoadState>({ status: "idle" });
  // The loaderKey we've already loaded (or are loading), so doLoad is idempotent without depending on
  // the loadState closure (which would be stale when called right after a reset).
  const loadedKey = useRef<string | undefined>(undefined);
  // The key on screen now. A load answers only for the key it was asked for: a key that changed
  // while it ran (an endpoint typed on) starts its own load, and the late answer is dropped.
  const currentKey = useRef(loaderKey);
  currentKey.current = loaderKey;

  async function doLoad() {
    if (!loader) return;
    if (loadedKey.current === loaderKey) return;
    const key = loaderKey;
    loadedKey.current = key;
    setLoadState({ status: "loading" });
    try {
      const items = await loader();
      if (currentKey.current !== key) return;
      setLoadState({ status: "ok", items });
    } catch {
      if (currentKey.current !== key) return;
      loadedKey.current = undefined; // allow a retry on the next open
      setLoadState({ status: "error" });
    }
  }

  // Reset when the key changes; eagerly (re)load when asked and a credential is present.
  // biome-ignore lint/correctness/useExhaustiveDependencies: loaderKey is the explicit re-fetch trigger.
  useEffect(() => {
    if (!loader) return;
    loadedKey.current = undefined;
    setLoadState({ status: "idle" });
    if (!eager || needsCredential) return;
    if (!eagerDelayMs) {
      void doLoad();
      return;
    }
    const timer = setTimeout(() => void doLoad(), eagerDelayMs);
    return () => clearTimeout(timer);
  }, [loaderKey]);

  const contentRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchTrimmed = search.trim();
  const typedValue = searchTrimmed ? (readText?.(searchTrimmed) ?? null) : null;
  const searched = useItemSearch({
    search: searchItems,
    sourceKey: loaderKey,
    open,
    term:
      !typedValue || ("id" in typedValue && typedValue.maybeName)
        ? searchTrimmed
        : null,
  });
  // A value read from the text stands on its own, whatever its search as a name comes to.
  const failed =
    loadState.status === "error" || (searched.error !== null && !typedValue);

  const loaded = searchItems
    ? searched.items
    : loadState.status === "ok"
      ? loadState.items
      : [];
  // Merge static + loaded, de-duplicated by id (static first so curated labels win).
  const merged: ComboItem[] = [];
  const seen = new Set<string>();
  for (const it of [...(staticItems ?? []), ...loaded]) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    merged.push(it);
  }

  // A searched source already answered for the text: a name it matched by its own rules stays.
  const q = searchItems ? "" : searchTrimmed.toLowerCase();
  const offered = merged.filter((m) => !m.unlisted);
  const filtered = q
    ? offered.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          (m.label ?? "").toLowerCase().includes(q),
      )
    : offered;
  // With options already on screen a search in progress shows in the search box, where it does not push
  // them down.
  const loading =
    loadState.status === "loading" ||
    (searched.loading && filtered.length === 0 && !typedValue);
  const showCustom =
    allowCustom &&
    !typedValue &&
    searchTrimmed.length > 0 &&
    !merged.some((m) => m.id === searchTrimmed);

  const selectedValues = multiple
    ? (props as MultiProps).values
    : (props as SingleProps).value
      ? [(props as SingleProps).value]
      : [];
  const selectedSet = new Set(selectedValues);

  function pick(id: string) {
    if (multiple) {
      const cur = (props as MultiProps).values;
      const next = cur.includes(id)
        ? cur.filter((v) => v !== id)
        : [...cur, id];
      (props as MultiProps).onChange(next);
      setSearch("");
    } else {
      (props as SingleProps).onChange(id, itemOf(id));
      setOpen(false);
    }
  }

  // Enter on a text that could also be a name waits for its search, so a name is never taken as the
  // value because the answer was still on its way.
  const [enteredText, setEnteredText] = useState<string | null>(null);
  const searching = searched.loading;
  const matches = filtered.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: decided once per Enter, when the search for that text settles.
  useEffect(() => {
    if (enteredText === null) return;
    if (enteredText === searchTrimmed && searching && matches === 0) return;
    setEnteredText(null);
    if (
      enteredText === searchTrimmed &&
      matches === 0 &&
      typedValue &&
      "id" in typedValue
    )
      pick(typedValue.id);
  }, [enteredText, searchTrimmed, searching, matches]);

  function itemOf(id: string): ComboItem | undefined {
    return merged.find((m) => m.id === id);
  }

  const single = !multiple ? (props as SingleProps) : null;
  const singleSelected = single
    ? (single.selected ?? itemOf(single.value))
    : undefined;
  // Secondary text next to the selected label: an explicit item `hint` wins ("" = none); otherwise
  // fall back to the raw id when a label is shown, so the operator still sees what gets saved.
  const singleHint =
    singleSelected?.hint ??
    (singleSelected?.label && singleSelected.label !== single?.value
      ? (single?.value ?? "")
      : "");

  // A single choice is marked only in a searched list, where the chosen one can be anywhere in it.
  const marksChosen = multiple || Boolean(searchItems && single?.value);

  const renderItem = (m: ComboItem) => {
    const checked = selectedSet.has(m.id);
    const action = itemAction?.(m);
    const hint = m.hint ?? (m.label ? m.id : "");
    const text = (
      <>
        <span className="min-w-0 flex-1 truncate">{m.label ?? m.id}</span>
        {hint && (
          <span
            className={cn("text-text-muted truncate text-xs", {
              "sm:max-w-[45%]": Boolean(searchItems),
              "max-w-[45%]": !searchItems,
            })}
          >
            {hint}
          </span>
        )}
      </>
    );
    const item = (
      <DropdownMenuPrimitive.Item
        key={m.id}
        aria-current={(marksChosen && !multiple && checked) || undefined}
        className="text-text-secondary data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors outline-none"
        onSelect={(e) => {
          if (multiple) e.preventDefault();
          pick(m.id);
        }}
      >
        {marksChosen && (
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            {checked && (
              <Check className="text-accent h-3.5 w-3.5" aria-hidden="true" />
            )}
          </span>
        )}
        <ColorDot color={m.color} />
        {/* On a phone a searched source's hint goes under the name: it is what tells two options of the
            same name apart, and beside the name it would be cut. */}
        {searchItems ? (
          <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
            {text}
          </span>
        ) : (
          text
        )}
      </DropdownMenuPrimitive.Item>
    );
    if (!action) return item;
    return (
      <div key={m.id} className="flex items-center gap-1">
        {item}
        <Tooltip content={action.hint ?? action.label}>
          <DropdownMenuPrimitive.CheckboxItem
            checked={action.pressed}
            aria-label={action.label}
            onSelect={(e) => {
              e.preventDefault();
              action.onPress();
            }}
            className="text-text-muted data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary data-[state=checked]:text-accent inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors outline-none"
          >
            {action.icon}
          </DropdownMenuPrimitive.CheckboxItem>
        </Tooltip>
      </div>
    );
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <DropdownMenuPrimitive.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          setEnteredText(null);
          if (next) {
            setSearch("");
            void doLoad();
          }
        }}
      >
        <DropdownMenuPrimitive.Trigger asChild disabled={disabled}>
          <button
            type="button"
            disabled={disabled}
            aria-label={ariaLabel}
            className="border-border-hover bg-bg-tertiary text-text-primary focus:border-border-focus focus:ring-accent-soft flex min-h-8 w-full items-center gap-2 rounded-md border px-2.5 py-1 text-sm transition-colors focus:ring-2 focus:outline-none disabled:opacity-60"
          >
            <span
              className={cn(
                "flex min-w-0 flex-1 items-baseline gap-1.5 text-left",
                {
                  "text-text-muted":
                    multiple || (!single?.value && !singleSelected),
                },
              )}
            >
              {multiple ? (
                <span className="truncate">
                  {placeholder ?? t("common.comboBoxAddMore", "Add…")}
                </span>
              ) : (
                <>
                  <ColorDot color={singleSelected?.color} />
                  <span className="truncate">
                    {singleSelected?.label ?? (single?.value || placeholder)}
                  </span>
                  {singleHint && (
                    <span className="text-text-muted max-w-[45%] truncate text-xs">
                      {`(${singleHint})`}
                    </span>
                  )}
                </>
              )}
            </span>
            <ChevronDown
              aria-hidden="true"
              className="text-text-muted h-4 w-4 shrink-0"
            />
          </button>
        </DropdownMenuPrimitive.Trigger>

        <DropdownMenuPrimitive.Portal>
          <DropdownMenuPrimitive.Content
            ref={contentRef}
            align="start"
            sideOffset={6}
            // Focus that would land on the menu itself (it opened, or the pointer left an option)
            // goes to the search box, so what is typed or pasted is searched for.
            onFocus={(e) => {
              if (e.target !== e.currentTarget) return;
              e.preventDefault();
              searchRef.current?.focus({ preventScroll: true });
            }}
            // Typing on an option goes back to the search box: moving the focus before the key acts
            // puts the character there, and the menu's own jump-by-letter does not run. The paste
            // shortcut moves it too, or the paste would land on the option and be lost.
            onKeyDownCapture={(e) => {
              // The menu swallows Tab, and a link in a status message (the console page an error
              // points to) is not an option the arrows reach: Tab goes to it and back.
              const link =
                e.key === "Tab" &&
                contentRef.current?.querySelector<HTMLElement>(
                  '[role="status"] a',
                );
              if (link) {
                e.preventDefault();
                e.stopPropagation();
                (e.target === link ? searchRef.current : link)?.focus();
                return;
              }
              if (e.target === searchRef.current) return;
              const pastes =
                ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") ||
                (e.shiftKey && e.key === "Insert");
              if (!pastes && (e.ctrlKey || e.metaKey || e.altKey)) return;
              const types = e.key.length === 1 && e.key !== " ";
              if (!pastes && !types && e.key !== "Backspace") return;
              e.stopPropagation();
              searchRef.current?.focus({ preventScroll: true });
            }}
            style={{
              zIndex: "calc(var(--z-modal) + 5)",
              // The floor never pushes the menu past the room the viewport has (a phone).
              minWidth: menuMinWidth
                ? `min(max(var(--radix-dropdown-menu-trigger-width), ${menuMinWidth}), var(--radix-dropdown-menu-content-available-width))`
                : "var(--radix-dropdown-menu-trigger-width)",
              // A searched source brings names of any length, and its refusals are whole sentences:
              // they wrap or truncate inside the field's width instead of widening the menu.
              maxWidth: searchItems
                ? "var(--radix-dropdown-menu-trigger-width)"
                : undefined,
            }}
            className="data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 border-border bg-bg-secondary data-[state=closed]:animate-out data-[state=open]:animate-in rounded-lg border shadow-lg"
          >
            <div className="border-border flex items-center gap-1.5 border-b px-2 py-1.5">
              <Search
                className="text-text-muted pointer-events-none h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key.length === 1 ||
                    e.key === "Backspace" ||
                    e.key === "Delete"
                  ) {
                    e.stopPropagation();
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    contentRef.current
                      ?.querySelector<HTMLElement>('[role^="menuitem"]')
                      ?.focus();
                  }
                  if (e.key === "Enter") {
                    // NOTE: the menu is a portal of the form's dialog, which must not take this Enter.
                    e.preventDefault();
                    if (typedValue && "id" in typedValue)
                      setEnteredText(searchTrimmed);
                  }
                }}
                placeholder={searchPlaceholder ?? t("common.search", "Search")}
                aria-label={searchPlaceholder ?? t("common.search", "Search")}
                className="text-text-primary placeholder:text-text-muted flex-1 bg-transparent text-sm outline-none"
              />
              {searched.loading && !loading && (
                <Loader2
                  aria-hidden="true"
                  className="text-text-muted h-3.5 w-3.5 shrink-0 animate-spin"
                />
              )}
            </div>

            <div className="max-h-72 overflow-y-auto p-1">
              {showCustom && (
                <DropdownMenuPrimitive.Item
                  className="text-text-secondary data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors outline-none"
                  // Keep the menu open in multi mode so several can be added in a row.
                  onSelect={(e) => {
                    if (multiple) e.preventDefault();
                    pick(searchTrimmed);
                  }}
                >
                  <span className="flex-1 truncate italic">
                    {t("common.comboBoxUseCustom", 'Use "{{value}}"', {
                      value: searchTrimmed,
                    })}
                  </span>
                </DropdownMenuPrimitive.Item>
              )}

              {typedValue && "id" in typedValue && (
                <DropdownMenuPrimitive.Item
                  className="text-text-secondary data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors outline-none"
                  onSelect={(e) => {
                    if (multiple) e.preventDefault();
                    pick(typedValue.id);
                  }}
                >
                  <span className="flex-1 truncate">{typedValue.label}</span>
                </DropdownMenuPrimitive.Item>
              )}

              <div role="status">
                {typedValue && "error" in typedValue && (
                  <div className="text-error px-2 py-1.5 text-sm">
                    {typedValue.error}
                  </div>
                )}

                {loading && (
                  <div className="text-text-muted flex items-center gap-2 px-2 py-1.5 text-sm">
                    <Loader2
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 animate-spin"
                    />
                    {t("common.comboBoxLoading", "Loading…")}
                  </div>
                )}

                {failed && (
                  <div className="text-error px-2 py-1.5 text-sm">
                    {(searched.error !== null &&
                      errorLabel?.(searched.error)) ||
                      t("common.comboBoxLoadError", "Could not load the list.")}
                  </div>
                )}

                {loadState.status === "idle" && loader && needsCredential && (
                  <div className="text-text-muted px-2 py-1.5 text-sm">
                    {t(
                      "common.comboBoxNeedsCredential",
                      "Select a credential to list options.",
                    )}
                  </div>
                )}

                {filtered.length === 0 &&
                  !showCustom &&
                  !typedValue &&
                  !loading &&
                  !failed && (
                    <div className="text-text-muted px-2 py-1.5 text-sm">
                      {(searchTrimmed ? noMatchLabel : emptyLabel) ??
                        t("common.comboBoxEmpty", "No options")}
                    </div>
                  )}
              </div>

              {filtered.filter((m) => !m.group).map(renderItem)}
              {groups?.map((group) => {
                const inGroup = filtered.filter((m) => m.group === group.id);
                const any = offered.some((m) => m.group === group.id);
                if (inGroup.length === 0 && (any || !group.empty)) return null;
                return (
                  <DropdownMenuPrimitive.Group key={group.id}>
                    <DropdownMenuPrimitive.Label className="text-text-muted px-2 pt-2 pb-1 text-xs font-medium">
                      {group.label}
                    </DropdownMenuPrimitive.Label>
                    {inGroup.length > 0 ? (
                      inGroup.map(renderItem)
                    ) : (
                      <div className="text-text-muted px-2 py-1.5 text-xs">
                        {group.empty}
                      </div>
                    )}
                  </DropdownMenuPrimitive.Group>
                );
              })}
            </div>
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>

      {/* Selected chips (multi only), under the field so choosing one never moves the field down. */}
      {multiple && selectedValues.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selectedValues.map((v) => {
            const it = itemOf(v);
            return (
              <span
                key={v}
                className="border-border bg-bg-tertiary text-text-primary inline-flex items-center gap-1.5 rounded-full border py-0.5 pr-1 pl-2 text-xs"
              >
                <ColorDot color={it?.color} />
                <span className="truncate">{it?.label ?? v}</span>
                {it?.note && (
                  <span className="text-text-muted shrink-0">{it.note}</span>
                )}
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t("common.remove", "Remove")}
                  onClick={() => pick(v)}
                  className="text-text-muted hover:bg-bg-hover hover:text-text-primary rounded-full p-0.5"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
