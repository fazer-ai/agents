// Who may change what an agent does with a message received out of hours, and what counts as somebody
// having confirmed it. Applied by `updateAgent` under the row lock, so REST, MCP and the console obey
// one rule. docs/chatwoot.md, "Messages received out of hours".

type Bag = Record<string, unknown>;

function asBag(v: unknown): Bag | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Bag) : null;
}

const CHOICE_KEYS = ["outOfHoursAction", "outOfHoursUnconfirmed"] as const;

// Rewrites `next` in place. A write that does not name the action keeps the stored one, confirmed or
// not, unless it clears the mark by hand. One that names it confirms it, unless it sends the stored
// action back together with the mark, which is what a caller editing another field of the bag it read
// does. A mark nobody stored is dropped: only the upgrade writes one.
export function keepOutOfHoursChoice(
  next: unknown,
  before: unknown,
  opts: { replace: boolean },
): void {
  const settings = asBag(next);
  if (!settings) return;
  const stored = asBag(asBag(before)?.availability) ?? {};
  const kept: Bag = {};
  for (const key of CHOICE_KEYS) {
    if (stored[key] !== undefined) kept[key] = stored[key];
  }
  if (settings.availability === undefined) {
    if (kept.outOfHoursAction === undefined) return;
    // With more than the choice stored, a bag without the block is dropping configuration, and the
    // refusal for that is `assertSettingsBlocksKept`'s, which a restored key here would hide.
    const onlyTheChoice = Object.keys(stored).every((k) =>
      (CHOICE_KEYS as readonly string[]).includes(k),
    );
    if (opts.replace || onlyTheChoice) settings.availability = kept;
    return;
  }
  // A null block names no choice either: it clears the rest of the block.
  const availability =
    settings.availability === null ? {} : asBag(settings.availability);
  if (!availability) return;
  if (availability.outOfHoursAction === undefined) {
    const {
      outOfHoursAction: _,
      outOfHoursUnconfirmed: mark,
      ...rest
    } = availability;
    if (mark === false) delete kept.outOfHoursUnconfirmed;
    const block = { ...rest, ...kept };
    if (settings.availability !== null || Object.keys(block).length > 0)
      settings.availability = block;
    return;
  }
  const stillUnconfirmed =
    availability.outOfHoursUnconfirmed === true &&
    stored.outOfHoursUnconfirmed === true &&
    availability.outOfHoursAction === stored.outOfHoursAction;
  if (stillUnconfirmed) return;
  const { outOfHoursUnconfirmed: _, ...confirmed } = availability;
  settings.availability = confirmed;
}
