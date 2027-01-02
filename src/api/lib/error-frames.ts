import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { callersOf } from "@/lib/error-callers";

// The calls of an error, as an event may carry them (docs/error-reporting.md, "What never leaves").
// A stack is text: it repeats the message, and the name of a function can be made at runtime out of
// what someone typed. So nothing of it is taken on trust: a file leaves only when it is on disk, and
// a function name only when its words are written in the app's own source file the call points at.

export interface EventFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

const ROOT = join(import.meta.dir, "..", "..", "..");
const SOURCE = join(ROOT, "src");
const MAX_FRAMES = 50;
const CALL = /^\s+at (?:(.*) \()?([^()]+?)(?::(\d+))?(?::(\d+))?\)?$/;
// The words V8 and Bun put around a name, which the source does not have to hold.
const NOT_A_NAME = new Set(["new", "async", "get", "set", "Object", "Module"]);

interface Source {
  words: Set<string>;
  lines: number;
}
const sources = new Map<string, Source | null>();

function sourceOf(file: string): Source | null {
  const known = sources.get(file);
  if (known !== undefined) return known;
  let source: Source | null = null;
  try {
    const text = readFileSync(file, "utf8");
    source = {
      words: new Set(text.match(/[\w$]+/g)),
      lines: text.split("\n").length,
    };
  } catch {
    // NOTE: not a file of the app, whatever its path says.
  }
  sources.set(file, source);
  return source;
}

function nameIn(source: Source, name: string | undefined) {
  const words = name?.match(/[^\s.[\]]+/g) ?? [];
  const known = words.every(
    (word) => NOT_A_NAME.has(word) || source.words.has(word),
  );
  return known && words.length > 0 ? name : undefined;
}

function frameOf(line: string): EventFrame | null {
  const call = CALL.exec(line);
  if (!call) return null;
  const [, name, path = "", lineno, colno] = call;
  const file = path.replace(/^file:\/\//, "");
  if (/^(?:native|node:|bun:|\[native code\])/.test(file))
    return { filename: "(runtime)", in_app: false };
  // A number out of any file could be a phone number.
  const column = Number(colno) < 1_000_000 ? { colno: Number(colno) } : {};
  const dependency = file.lastIndexOf("/node_modules/");
  if (dependency !== -1 && existsSync(file)) {
    return {
      filename: file.slice(dependency + 1),
      ...(Number(lineno) < 1_000_000 ? { lineno: Number(lineno) } : {}),
      ...column,
      in_app: false,
    };
  }
  const source =
    file.startsWith(`${SOURCE}/`) && dependency === -1 ? sourceOf(file) : null;
  if (!source || Number(lineno) > source.lines)
    return { filename: "(outside the app)", in_app: false };
  const known = nameIn(source, name);
  return {
    filename: relative(ROOT, file),
    ...(known ? { function: known } : {}),
    ...(lineno ? { lineno: Number(lineno) } : {}),
    ...column,
    in_app: true,
  };
}

function callsIn(error: Error): EventFrame[] {
  const { stack, message } = error;
  if (typeof stack !== "string") return [];
  // A line of the message can be shaped like a call, so the message leaves before the lines are read.
  const at = message ? stack.indexOf(message) : -1;
  const calls = at === -1 ? stack : stack.slice(at + message.length);
  return calls
    .split("\n")
    .map(frameOf)
    .filter((frame) => frame !== null);
}

// Oldest call first, which is the order the protocol asks for.
export function framesOf(error: Error): EventFrame[] {
  const callers = callersOf(error);
  return [...callsIn(error), ...(callers ? callsIn(callers) : [])]
    .slice(0, MAX_FRAMES)
    .reverse();
}
