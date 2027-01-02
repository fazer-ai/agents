// What an error becomes before it leaves, on the server and on the page (docs/error-reporting.md).
// Free of server-only imports, since the page's bundle has it too.

export const MESSAGE_WITHHELD = "(message withheld)";

export interface EventFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

export interface EventException {
  type: string;
  value: string;
  stacktrace?: { frames: EventFrame[] };
  mechanism: {
    type: string;
    handled: boolean;
    exception_id: number;
    parent_id?: number;
  };
}

const MAX_ERRORS = 6;
const GENERIC = new Set(["Error", "DOMException"]);

// A class name is written in code, so it never looks like a phrase or a number.
function isClassName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[A-Za-z_$][\w$]{0,79}$/.test(name) &&
    !/\d{4}/.test(name)
  );
}

// The constructor and not `name`, which is a plain property anyone can write on. `name` answers only
// where the constructor says nothing: a plain Error, or a class a bundler renamed to a letter or two.
function classOf(error: Error): string {
  const made: unknown = error.constructor?.name;
  const named: unknown = error.name;
  if (isClassName(made) && made.length > 3 && !GENERIC.has(made)) return made;
  if (isClassName(named) && /(?:Error|Exception)$/.test(named)) return named;
  return "Error";
}

// The error and the ones it carries (its cause, the items of an AggregateError), each with a parent.
export function exceptionsOf(
  error: unknown,
  {
    handled,
    framesOf,
    codesOf = () => [],
  }: {
    handled: boolean;
    framesOf: (error: Error) => EventFrame[];
    codesOf?: (type: string, error: Error) => string[];
  },
): EventException[] {
  const values: EventException[] = [];
  const add = (one: unknown, mechanism: string, parent?: number) => {
    if (values.length >= MAX_ERRORS) return;
    const id = values.length;
    const known = one instanceof Error;
    const type = known ? classOf(one) : "NonError";
    const codes = known ? codesOf(type, one) : [];
    const frames = known ? framesOf(one) : [];
    values.push({
      type,
      value: [codes.join(", "), MESSAGE_WITHHELD].filter(Boolean).join(" "),
      ...(frames.length ? { stacktrace: { frames } } : {}),
      mechanism: {
        type: mechanism,
        handled,
        exception_id: id,
        ...(parent === undefined ? {} : { parent_id: parent }),
      },
    });
    if (!known) return;
    if (one.cause instanceof Error) add(one.cause, "chained", id);
    const { errors } = one as { errors?: unknown };
    if (Array.isArray(errors))
      for (const item of errors) add(item, "chained", id);
  };
  add(error, "generic");
  // NOTE: the protocol reads the last one as the error itself.
  return values.reverse();
}
