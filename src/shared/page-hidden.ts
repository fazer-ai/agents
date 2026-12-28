// Sent by a page nobody is looking at (`document.hidden`), so what it reads in the background does not
// extend the session (docs/auth.md). Lowercase, the way the server reads header names.
export const PAGE_HIDDEN_HEADER = "x-page-hidden";
