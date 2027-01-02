import { framesOf } from "@/api/lib/error-frames";
import { type EventException, exceptionsOf } from "@/lib/error-shape";

// What an error becomes before it leaves the process (docs/error-reporting.md). The event is built
// field by field out of what is known to be safe, never filtered out of the error: a field nobody
// wrote here cannot leave. No message does, of any class, since a provider, a tool or a database
// quotes in it the conversation it was given.

export interface ErrorContext {
  // The path as registered (`/api/v1/agents/:id`), never the one requested.
  route?: string;
  method?: string;
  // The internal id of the signed-in account.
  account?: string;
  // Set when nothing caught the error and the process is ending.
  crash?: boolean;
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
    exception: {
      values: exceptionsOf(error, {
        handled: !crash,
        framesOf,
        codesOf: databaseCodes,
      }),
    },
  };
}
