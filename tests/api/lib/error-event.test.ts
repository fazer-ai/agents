import { describe, expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";
import { APIError as AnthropicError } from "@anthropic-ai/sdk";
import { ToolInputParsingException } from "@langchain/core/tools";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { APIError as OpenAIError } from "openai";
import { DatabaseError } from "pg";
import { Prisma } from "@/../generated/prisma/client";
import { errorEvent } from "@/api/lib/error-event";
import { asProviderFailure } from "@/lib/provider-failure";
import { parseSentryDsn } from "@/lib/sentry-dsn";
import { ChatwootApiError } from "@/modules/chatwoot/client";
import {
  errorCollector,
  NativeResponse,
  PLANTED,
  PLANTED_TEXT,
  plantedIn,
} from "@/tests/utils/error-collector";

// A file of the app, and how an event names it.
const APP_FILE = Bun.resolveSync("@/lib/sentry-dsn", import.meta.dir);
const APP_FILE_NAME = relative(process.cwd(), APP_FILE);

const APP = { release: "agents@1.2.3", environment: "test" };
const eventOf = (error: unknown, context = {}) =>
  errorEvent(error, context, APP);
const lastOf = (error: unknown) => {
  const value = eventOf(error).exception.values.at(-1);
  if (!value) throw new Error("no exception in the event");
  return value;
};

// Thrown by the app's own source, so its stack has a call in src/.
function thrownByTheApp(): Error {
  try {
    parseSentryDsn("nope");
  } catch (error) {
    return error as Error;
  }
  throw new Error("parseSentryDsn took a value that is no DSN");
}

const planted = (error: object) =>
  Object.assign(error, {
    body: PLANTED_TEXT,
    headers: { authorization: PLANTED.key },
    url: PLANTED.webhook,
    phone: PLANTED.phone,
  }) as unknown as Error;

describe("no message leaves, of any class", () => {
  const cases: [string, unknown][] = [
    [
      "APIError",
      planted(
        new OpenAIError(
          401,
          { message: PLANTED_TEXT },
          PLANTED_TEXT,
          new Headers({ "x-key": PLANTED.key }),
        ),
      ),
    ],
    [
      "APIError",
      planted(
        new AnthropicError(
          529,
          { message: PLANTED_TEXT },
          PLANTED_TEXT,
          new Headers(),
        ),
      ),
    ],
    [
      "ToolInputParsingException",
      planted(new ToolInputParsingException(PLANTED_TEXT, PLANTED_TEXT)),
    ],
    ["McpError", planted(new McpError(-32603, PLANTED_TEXT, PLANTED))],
    [
      "ChatwootApiError",
      planted(
        Object.assign(Object.create(ChatwootApiError.prototype), {
          message: PLANTED_TEXT,
          stack: `Error: ${PLANTED_TEXT}`,
        }),
      ),
    ],
    [
      "PrismaClientKnownRequestError",
      planted(
        new Prisma.PrismaClientKnownRequestError(PLANTED_TEXT, {
          code: "P2002",
          clientVersion: "7",
          meta: { target: PLANTED_TEXT },
        }),
      ),
    ],
    ["TypeError", planted(new TypeError(PLANTED_TEXT))],
    ["Error", planted(asProviderFailure(new Error(PLANTED_TEXT)) as Error)],
    ["NonError", PLANTED_TEXT],
    ["NonError", { ...PLANTED }],
    ["NonError", undefined],
  ];
  test.each(cases)("%s", (type, error) => {
    const raw = JSON.stringify(eventOf(error));
    expect(plantedIn(raw)).toEqual([]);
    const value = lastOf(error);
    if (type !== "Error") expect(value.type).toBe(type);
    expect(value.value).toEndWith("(message withheld)");
  });

  test("the refusal of Google's own client, which quotes the answer", async () => {
    const google = errorCollector(() =>
      NativeResponse.json(
        { error: { message: PLANTED_TEXT } },
        { status: 400 },
      ),
    );
    try {
      const error = (await new ChatGoogleGenerativeAI({
        model: "gemini-2.5-flash",
        apiKey: PLANTED.key,
        baseUrl: new URL(google.destination.url).origin,
        maxRetries: 0,
      })
        .invoke(PLANTED_TEXT)
        .catch((e: unknown) => e)) as Error;
      expect(error.message).toContain(PLANTED.sentence);
      expect(lastOf(error).type).toBe("GoogleGenerativeAIFetchError");
      expect(plantedIn(JSON.stringify(eventOf(error)))).toEqual([]);
    } finally {
      await google.stop();
    }
  });

  test("the causes and the items go with their class and nothing else", () => {
    const error = new AggregateError(
      [planted(new RangeError(PLANTED_TEXT)), PLANTED_TEXT],
      PLANTED_TEXT,
      {
        cause: new TypeError(PLANTED_TEXT, { cause: new Error(PLANTED_TEXT) }),
      },
    );
    error.name = PLANTED.phone;
    const { exception } = eventOf(error);
    expect(exception.values.map((value) => value.type).reverse()).toEqual([
      "AggregateError",
      "TypeError",
      "Error",
      "RangeError",
      "NonError",
    ]);
    expect(new Set(exception.values.map((value) => value.value))).toEqual(
      new Set(["(message withheld)"]),
    );
    expect(plantedIn(JSON.stringify(exception))).toEqual([]);
    const parents = exception.values
      .map(({ mechanism }) => mechanism.parent_id)
      .reverse();
    expect(parents).toEqual([undefined, 0, 1, 0, 0]);
  });

  test("a name written on the error is not its class", () => {
    for (const name of [PLANTED.phone, PLANTED.person, "Marisa"]) {
      expect(lastOf(Object.assign(new Error("x"), { name })).type).toBe(
        "Error",
      );
    }
    expect(lastOf(new DOMException("x", "AbortError")).type).toBe("AbortError");
  });

  test("a chain of causes that closes on itself ends", () => {
    const error = new Error("x");
    error.cause = error;
    expect(eventOf(error).exception.values).toHaveLength(6);
  });
});

describe("the codes of a database error", () => {
  const prisma = (code: string, cause?: object) =>
    new Prisma.PrismaClientKnownRequestError(PLANTED_TEXT, {
      code,
      clientVersion: "7",
      meta: { driverAdapterError: { cause } },
    });
  const pg = (code: string) =>
    Object.assign(new DatabaseError(PLANTED_TEXT, 1, "error"), { code });
  const cases: [Error, string][] = [
    [prisma("P2021"), "Prisma error P2021 (message withheld)"],
    [
      prisma("P2010", { originalCode: "57P01", originalMessage: PLANTED_TEXT }),
      "Prisma error P2010, database error 57P01 (message withheld)",
    ],
    [pg("40P01"), "database error 40P01 (message withheld)"],
    [prisma(PLANTED.phone), "(message withheld)"],
    [pg(PLANTED.sentence), "(message withheld)"],
    [Object.assign(new Error("x"), { code: "ABCDE" }), "(message withheld)"],
  ];
  test.each(cases)("%#", (error, value) => {
    expect(lastOf(error).value).toBe(value);
  });
});

describe("the calls", () => {
  test("a call of the app keeps its file, its line and its name", () => {
    const frames = lastOf(thrownByTheApp()).stacktrace?.frames ?? [];
    expect(frames.at(-1)).toEqual({
      filename: APP_FILE_NAME,
      function: "parseSentryDsn",
      lineno: expect.any(Number),
      colno: expect.any(Number),
      in_app: true,
    });
  });

  const withStack = (...calls: string[]) => {
    const error = new Error("x");
    error.stack = ["Error: x", ...calls.map((call) => `    at ${call}`)].join(
      "\n",
    );
    return lastOf(error).stacktrace?.frames.reverse();
  };
  const file = APP_FILE;
  const dependency = Bun.resolveSync("elysia/package.json", import.meta.dir);

  test("a name made at runtime is dropped, and so is a file that is not ours", () => {
    expect(
      withStack(
        `${PLANTED.person} (${file}:3:1)`,
        `async parseSentryDsn (${file}:3:1)`,
        `new ErrorDestination (${file}:3:1)`,
        `tool_${PLANTED.phone} (${dependency}:3:1)`,
        `parseSentryDsn (/home/someone/${PLANTED.phone}.ts:3:1)`,
        `parseSentryDsn (${join(dirname(file), PLANTED.phone)}.ts:3:1)`,
        `map (native:1:11)`,
      ),
    ).toEqual([
      { filename: APP_FILE_NAME, lineno: 3, colno: 1, in_app: true },
      {
        filename: APP_FILE_NAME,
        function: "async parseSentryDsn",
        lineno: 3,
        colno: 1,
        in_app: true,
      },
      {
        filename: APP_FILE_NAME,
        function: "new ErrorDestination",
        lineno: 3,
        colno: 1,
        in_app: true,
      },
      {
        filename: "node_modules/elysia/package.json",
        lineno: 3,
        colno: 1,
        in_app: false,
      },
      { filename: "(outside the app)", in_app: false },
      { filename: "(outside the app)", in_app: false },
      { filename: "(runtime)", in_app: false },
    ]);
  });

  test("a number that is no line of the file is not sent", () => {
    const raw = JSON.stringify(
      withStack(
        `parseSentryDsn (${file}:${PLANTED.phone}:1)`,
        `parseSentryDsn (${file}:3:${PLANTED.phone})`,
        `x (${dependency}:${PLANTED.phone}:${PLANTED.phone})`,
      ),
    );
    expect(raw).not.toContain(PLANTED.phone);
  });

  test("a line of the message shaped like a call is no call", () => {
    const error = new Error(`x\n    at parseSentryDsn (${file}:3:1)`);
    const names = lastOf(error).stacktrace?.frames.map(
      (frame) => frame.function,
    );
    expect(names).not.toContain("parseSentryDsn");
  });
});

test("the event holds the request it was given and the app that sent it", () => {
  const context = { route: "/api/x/:id", method: "PATCH", account: "7" };
  expect(eventOf(new Error("x"), context)).toMatchObject({
    release: "agents@1.2.3",
    environment: "test",
    level: "error",
    transaction: "PATCH /api/x/:id",
    tags: { route: "/api/x/:id", method: "PATCH" },
    user: { id: "7" },
  });
  const crash = eventOf(new Error("x"), { crash: true });
  expect(crash).toMatchObject({ level: "fatal", tags: { process: "crash" } });
  expect(crash).not.toHaveProperty("user");
});
