import { CDN_URL } from "@/client/lib/env";
import type { EventFrame } from "@/lib/error-shape";

// The calls of an error of the page, as an event may carry them (docs/error-reporting.md). Of a stack,
// which is text and can repeat what someone typed, only two things are read: which script of ours the
// call points at, and where in it. The name of the function stays: the build shortens most of them, and
// one that is long may have been made out of data.

export interface ErrorPlace {
  filename?: string;
  lineno?: number;
  colno?: number;
}

const MAX_FRAMES = 50;
// V8 writes `at name (address:1:2)`, and Firefox and Safari `name@address:1:2`.
const CALL = /(?:^|[\s(@])([a-z][a-z\d+.-]*:\/\/[^\s()]+?):(\d+):(\d+)\)?$/i;

const withoutQuery = (address: string) => address.replace(/[?#].*$/, "");

// The scripts the document itself loads from the app or its CDN, by address. Anything else, the page's
// own address included, is not a file of ours.
function ourScript(address: string): string | undefined {
  const bare = withoutQuery(address);
  const loaded = [...document.scripts].some(
    ({ src }) =>
      withoutQuery(src) === bare &&
      (src.startsWith(`${location.origin}/`) ||
        (CDN_URL !== "" && src.startsWith(`${CDN_URL}/`))),
  );
  return loaded ? bare.slice(bare.lastIndexOf("/") + 1) : undefined;
}

function frameOf(address: string, line: number, column: number): EventFrame {
  const filename = ourScript(address);
  if (!filename) return { filename: "(outside the app)", in_app: false };
  return {
    filename,
    // NOTE: a number past the size of the bundle could be a phone number.
    ...(line < 1_000_000 ? { lineno: line } : {}),
    ...(column < 10_000_000 ? { colno: column } : {}),
    in_app: true,
  };
}

// Oldest call first, which is the order the protocol asks for.
export function framesOf({ stack, message }: Error): EventFrame[] {
  if (typeof stack !== "string") return [];
  // V8 repeats the message before the calls, and a line of it can be shaped like one.
  const at = message ? stack.indexOf(`: ${message}`) : -1;
  const calls = at === -1 ? stack : stack.slice(at + 2 + message.length);
  return calls
    .split("\n")
    .map((line) => CALL.exec(line))
    .filter((call) => call !== null)
    .slice(0, MAX_FRAMES)
    .map(([, address = "", line, column]) =>
      frameOf(address, Number(line), Number(column)),
    )
    .reverse();
}

// Where the browser says a value that is no error, and so has no stack, was thrown.
export function framesOfPlace(place: ErrorPlace | undefined): EventFrame[] {
  if (!place?.filename || !place.lineno) return [];
  return [frameOf(place.filename, place.lineno, place.colno ?? 0)];
}
