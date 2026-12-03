import { type AlertCategory, SIGNALS } from "./signals";

// The categories an instance alert channel is set up with, so choosing what to be alerted about does
// not take knowing the signals behind each one (docs/logs.md, instance alerts). Each signal declares
// its category in ./signals.ts.
//
// A channel stores `categories` and `signals`, and takes a signal when either names it. Both empty is
// how a channel stored before categories says "every signal", and keeps meaning that. A whole
// category is stored by its name, so a signal added to it later reaches the channel.

export type { AlertCategory };

export const ALERT_CATEGORIES: readonly AlertCategory[] = [
  "process",
  "model",
  "replies",
  "chatwoot",
  "jobs",
  "database",
  "job_rates",
];

// What a new channel starts with: everything but the per-kind rates, which are there to read on the
// health screen and not to page on.
export const DEFAULT_ALERT_CATEGORIES: readonly AlertCategory[] =
  ALERT_CATEGORIES.filter((c) => c !== "job_rates");

const CATEGORY_OF = new Map(SIGNALS.map((s) => [s.name, s.category]));

export function isAlertCategory(value: string): value is AlertCategory {
  return (ALERT_CATEGORIES as readonly string[]).includes(value);
}

export function categoryOfSignal(signal: string): AlertCategory | undefined {
  return CATEGORY_OF.get(signal);
}

export function signalsOfCategory(category: AlertCategory): string[] {
  return SIGNALS.filter((s) => s.category === category).map((s) => s.name);
}

export interface ChannelSelection {
  categories: readonly string[];
  signals: readonly string[];
}

export function channelTakesSignal(
  sel: ChannelSelection,
  signal: string,
): boolean {
  if (sel.categories.length === 0 && sel.signals.length === 0) return true;
  if (sel.signals.includes(signal)) return true;
  const category = categoryOfSignal(signal);
  return category !== undefined && sel.categories.includes(category);
}

// Every signal the channel takes today.
export function expandSelection(sel: ChannelSelection): Set<string> {
  return new Set(
    SIGNALS.map((s) => s.name).filter((n) => channelTakesSignal(sel, n)),
  );
}

// A selection being edited (the console's form): the categories chosen whole and the single signals
// chosen besides them, kept apart so a single signal is never widened into its category.
export interface EditableSelection {
  categories: ReadonlySet<AlertCategory>;
  signals: ReadonlySet<string>;
}

function categoryCovers(sel: EditableSelection, signal: string): boolean {
  const category = categoryOfSignal(signal);
  return category !== undefined && sel.categories.has(category);
}

// A stored selection opened for editing. Both empty is every signal, so every category.
export function editableSelection(stored: {
  categories?: readonly string[];
  signals: readonly string[];
}): EditableSelection {
  const storedCategories = stored.categories ?? [];
  if (storedCategories.length === 0 && stored.signals.length === 0) {
    return { categories: new Set(ALERT_CATEGORIES), signals: new Set() };
  }
  const categories = new Set(storedCategories.filter(isAlertCategory));
  const sel = { categories, signals: new Set<string>() };
  return {
    categories,
    signals: new Set(stored.signals.filter((s) => !categoryCovers(sel, s))),
  };
}

export function selectionTakes(
  sel: EditableSelection,
  signal: string,
): boolean {
  return sel.signals.has(signal) || categoryCovers(sel, signal);
}

// Checking a category takes it whole (its single signals fold into it); unchecking drops it and them.
export function toggleCategory(
  sel: EditableSelection,
  category: AlertCategory,
): EditableSelection {
  const categories = new Set(sel.categories);
  const own = new Set(signalsOfCategory(category));
  const signals = new Set([...sel.signals].filter((s) => !own.has(s)));
  if (categories.has(category)) categories.delete(category);
  else categories.add(category);
  return { categories, signals };
}

// A signal unchecked out of a whole category leaves the rest of that category as single signals.
export function toggleSignal(
  sel: EditableSelection,
  signal: string,
): EditableSelection {
  const categories = new Set(sel.categories);
  const signals = new Set(sel.signals);
  const category = categoryOfSignal(signal);
  if (category !== undefined && categories.has(category)) {
    categories.delete(category);
    for (const s of signalsOfCategory(category)) {
      if (s !== signal) signals.add(s);
    }
  } else if (signals.has(signal)) {
    signals.delete(signal);
  } else {
    signals.add(signal);
  }
  return { categories, signals };
}

// The selection as the API stores it, in the order the lists are declared.
export function storedSelection(sel: EditableSelection): {
  categories: AlertCategory[];
  signals: string[];
} {
  return {
    categories: ALERT_CATEGORIES.filter((c) => sel.categories.has(c)),
    signals: SIGNALS.map((s) => s.name).filter((n) => sel.signals.has(n)),
  };
}
