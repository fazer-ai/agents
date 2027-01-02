import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { pageErrors } from "@/client/lib/errorReporting";

/** Put the screen on the page, and have its own errors reported even when it breaks at once. */
export function mountScreen(container: Element, screen: ReactNode) {
  const root = createRoot(container, {
    // What React does by itself, and then the page is told that nobody is left to read the session.
    onUncaughtError(error) {
      reportError(error);
      pageErrors.lostScreen();
    },
  });
  root.render(screen);
  return root;
}
