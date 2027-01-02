import { App } from "@/client/App";
import { pageErrors } from "@/client/lib/errorReporting";
import { mountScreen } from "@/client/lib/mountScreen";

pageErrors.watch();

function start() {
  // biome-ignore lint/style/noNonNullAssertion: Entry point always exists.
  mountScreen(document.getElementById("root")!, <App />);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
