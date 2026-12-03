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

// The stored form of a set of signals: each category the set covers whole goes by its name, the rest
// as signals. Empty in, empty out, which the callers refuse before saving.
export function compactSelection(set: Iterable<string>): {
  categories: AlertCategory[];
  signals: string[];
} {
  const chosen = new Set(set);
  const categories = ALERT_CATEGORIES.filter((c) =>
    signalsOfCategory(c).every((s) => chosen.has(s)),
  );
  const signals = SIGNALS.map((s) => s.name).filter(
    (n) =>
      chosen.has(n) &&
      !categories.includes(categoryOfSignal(n) as AlertCategory),
  );
  return { categories, signals };
}
