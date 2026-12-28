import { useEffect } from "react";

// How old the last `/auth/me` of a page in view may get, and how often that is checked.
const SESSION_READ_EVERY_MS = 60 * 60 * 1000;
const SESSION_READ_CHECK_MS = 10 * 60 * 1000;

/**
 * Read the session again on a page nobody reloads.
 *
 * The server extends the session on `/auth/me`, which the app otherwise reads only when
 * it opens. It is read again while someone is looking at the page: on every way back to the tab, so a
 * session ended elsewhere does not look signed in, and on a timer for a screen that stays in view.
 * `read` answers whether the server gave a definitive answer, and the timer tries a failed read again.
 */
export function useSessionReads(
  signedIn: boolean,
  read: () => Promise<boolean>,
): void {
  useEffect(() => {
    if (!signedIn) return;
    // A page opened in the background extended nothing yet, so it reads when first shown.
    let readAt = document.hidden ? 0 : Date.now();
    let reading = false;
    const readInView = async () => {
      if (document.hidden || reading) return;
      reading = true;
      if (await read()) readAt = Date.now();
      reading = false;
    };
    const readWhenDue = () => {
      if (Date.now() - readAt >= SESSION_READ_EVERY_MS) void readInView();
    };
    const timer = setInterval(readWhenDue, SESSION_READ_CHECK_MS);
    document.addEventListener("visibilitychange", readInView);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", readInView);
    };
  }, [signedIn, read]);
}
