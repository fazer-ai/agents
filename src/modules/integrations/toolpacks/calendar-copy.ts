// Whether what a calendar answers for an event's id is the event itself, or only a guest's copy of it.
// Both have the same id. Google names the organizer on each, and says `self` only on the calendar that
// organizes it: on a copy the field does not come at all, over REST and over MCP alike (measured). An
// event with no organizer is one seen without its details, which says nothing here.
//
// Every read of a booking asks this, on its recorded calendar too: once the team moves it, the calendar
// it left may keep a copy, and cancelling that one leaves the real event standing.
export function isEventItself(ev: Record<string, unknown> | null): boolean {
  const organizer = ev?.organizer;
  if (!organizer || typeof organizer !== "object") return true;
  return (organizer as { self?: unknown }).self === true;
}
