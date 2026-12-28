import { intRange } from "@/lib/number-range";

// For how many days the content of an event is kept, on an integration and on a webhook subscription
// (docs/logs.md, "Content retention"). Null, the default, keeps it as long as its row.
export const CONTENT_RETENTION_DAYS_RANGE = intRange(1, 3650);
export const CONTENT_RETENTION_DAYS_SUGGESTED = 30;
