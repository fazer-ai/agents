import { type EventFrame, framesOf } from "@/api/lib/error-frames";

// What an error becomes before it leaves the process (docs/error-reporting.md). The event is built
// field by field out of what is known to be safe, never filtered out of the error: a field nobody
// wrote here cannot leave. No message does, of any class, since a provider, a tool or a database
// quotes in it the conversation it was given.

export const MESSAGE_WITHHELD = "(message withheld)";

export interface ErrorContext {
  // The path as registered (`/api/v1/agents/:id`), never the one requested.
  route?: string;
  method?: string;
  // The internal id of the signed-in account.
  account?: string;
  // Set when nothing caught the error and the process is ending.
  crash?: boolean;
}

interface EventException {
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

export interface ErrorEvent {
  event_id: string;
  timestamp: number;
  platform: "node";
  level: "error" | "fatal";
  release: string;
  environment: string;
  transaction?: string;
  tags: Record<string, string>;
  user?: { id: string };
  exception: { values: EventException[] };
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

const PRISMA_CODE = /^P\d{4}$/;
// A SQLSTATE, or what Node calls a connection that failed.
const DATABASE_CODE = /^(?:[0-9A-Z]{5}|E[A-Z]{3,20})$/;
const codeAmong = (shape: RegExp, ...found: unknown[]) =>
  found.find(
    (code): code is string => typeof code === "string" && shape.test(code),
  );

// The codes of an error of Prisma, of its driver adapter or of `pg`. A failed COMMIT throws the
// adapter's own error, and any other query one of Prisma's that keeps it under `meta`; both hold the
// code of Postgres in a plain object.
function databaseCodes(type: string, error: Error): string[] {
  const { code, meta } = error as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: unknown } };
  };
  const prisma = /^PrismaClient\w*Error$/.test(type);
  if (!prisma && type !== "DatabaseError" && type !== "DriverAdapterError")
    return [];
  const held = (prisma ? meta?.driverAdapterError?.cause : error.cause) as
    | { originalCode?: unknown; code?: unknown }
    | null
    | undefined;
  const prismaCode = prisma ? codeAmong(PRISMA_CODE, code) : undefined;
  const databaseCode = codeAmong(
    DATABASE_CODE,
    held?.originalCode,
    held?.code,
    prisma ? undefined : code,
  );
  return [
    ...(prismaCode ? [`Prisma error ${prismaCode}`] : []),
    ...(databaseCode ? [`database error ${databaseCode}`] : []),
  ];
}

// The error and the ones it carries (its cause, the items of an AggregateError), each with a parent.
function exceptionsOf(error: unknown, handled: boolean): EventException[] {
  const values: EventException[] = [];
  const add = (one: unknown, mechanism: string, parent?: number) => {
    if (values.length >= MAX_ERRORS) return;
    const id = values.length;
    const known = one instanceof Error;
    const type = known ? classOf(one) : "NonError";
    const codes = known ? databaseCodes(type, one) : [];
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

export function errorEvent(
  error: unknown,
  { route, method, account, crash = false }: ErrorContext,
  app: { release: string; environment: string },
): ErrorEvent {
  return {
    event_id: crypto.randomUUID().replaceAll("-", ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: crash ? "fatal" : "error",
    release: app.release,
    environment: app.environment,
    ...(method && route ? { transaction: `${method} ${route}` } : {}),
    tags: {
      ...(route ? { route } : {}),
      ...(method ? { method } : {}),
      ...(crash ? { process: "crash" } : {}),
    },
    ...(account ? { user: { id: account } } : {}),
    exception: { values: exceptionsOf(error, !crash) },
  };
}
