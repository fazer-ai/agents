# Error reporting

An installation can send its unexpected errors to an error service that speaks the Sentry protocol: Sentry itself, or a self-hosted one such as GlitchTip or Bugsink. It is off by default. Code: `src/api/lib/error-reporting.ts` (when), `error-event.ts` and `error-frames.ts` (what), `error-sender.ts` (how), `src/lib/sentry-dsn.ts` (the address), `src/api/lib/failed-request.ts` and `src/lib/outside-failure.ts` (which failed requests count).

It is not the alert channels (`docs/logs.md`). Those tell an operator what happened to the conversations and to the health of the instance. This one tells whoever runs the server that the code failed.

## Turning it on

Two variables, read when the server starts:

| variable | default | meaning |
| --- | --- | --- |
| `SENTRY_DSN` | empty | The DSN of the project, `https://<key>@<host>/<project id>`. Empty, nothing is sent and no connection is made. |
| `SENTRY_ENVIRONMENT` | `NODE_ENV` | The environment written on each event, to tell staging from production. |

The three compose files pass both on. A value that is not a DSN, or one that carries a secret key, stops the boot with a message that says how to fix it and does not repeat the value. The boot log masks the key. They have no screen, because they belong to whoever runs the server, like the database address. No other `SENTRY_*` variable is read.

The server needs to reach the service. A private address is accepted, since the value comes from the environment and not from a tenant.

## What becomes an event

Each place that reports calls `reportError`, and a log line reports nothing by itself.

- **A request that ended in an unexpected 500**, including one the code caught and answered in its own words (an `AppError` with status 500, which keeps the failure in `cause`) and an answer of ours that does not match its own schema. One failed request is one event.
- **A client-channel turn that failed after its stream began.** The status is already 200 by then, so the page reads a `500` in the stream's `error` event and the handlers of `src/app.ts` never see the error: `streamClientTurn` tells the route, which reports it the same way.
- **An error nothing caught**, on its way out of the process. The process prints it and exits with 1, as it does without a DSN, after waiting at most 2 seconds for the service. Under `bun --hot` it is not reported, since there the process goes on.

Not an event: a refusal (4xx), a 503 the app chose to answer, and a failure of something outside the app that the app already shows to whoever operates it. An invalid key, no credit or a provider's limit answers 502 in the playground, with the reason, and is a line in Logs. A tool or an MCP server that failed is in the result of its test and in Logs.

Some of those failures reach the catch-all untranslated and answer a plain 500: a refused model on the client channel, a refused embedding in a knowledge search, a Chatwoot that refuses or is down when the console hands off a conversation or changes its status. They are no event either, or one expired key would fill the service. They are told apart by a mark put where the call is made (`src/lib/outside-failure.ts`), never by the text or the code of the error: a refused connection reads the same whether it was Chatwoot or our own database. So code that calls a new outside service goes through `fetchBounded`, `asProviderFailure` or `fromOutside`. A failed query or a mistake in our code that happens inside such a call is not marked, and is an event. An error nothing caught is always an event, marked or not, because it ends the process.

Errors in the console's pages, in the background work and inside an agent's turn are not reported yet.

## What an event carries

- The class of the error, and of its causes and of the items of an `AggregateError`, up to six.
- The code of a database error (`Prisma error P2002`, `database error 57P01`).
- The calls: the file, the line and the function. The stack of a failed query ends inside the database client, so for a query in a scoped transaction (`src/lib/tenancy`) the calls of the code that opened it go next to its own (`src/lib/error-callers.ts`).
- The release (`agents@<version>`) and the environment.
- The method and the route as registered (`/api/v1/agents/:id`), or `unmatched`.
- The internal id of the signed-in account. A request with an API key carries none.

## What never leaves

**The message of an error, of any class.** Model providers, tools, MCP servers and Chatwoot quote the request in their refusals, so the text of an error is often the text of a conversation. The event says `(message withheld)`, and the process log has the message.

Nothing else leaves either: customer messages, prompts, model replies, tool arguments and results, phone numbers, names, emails, keys, webhook addresses, the address requested, request bodies, headers, cookies, query strings, IP addresses and the name of the machine. The service sees the address the connection came from, which is the server's.

The event is built field by field (`error-event.ts`) and never filtered out of the error, so a field nobody wrote there cannot leave. What comes from the error itself is checked first:

- The class is the name of the constructor. The `name` of an error is a property anyone can write on, and it answers only when it ends in `Error` or `Exception` and the constructor says nothing.
- A file leaves only when it exists on disk, relative to the app. Any other one is `(outside the app)`.
- A function name leaves only for a file of `src/`, and only when its words are written in that file, because a name made at runtime can come from what someone typed.

Before adding a field, or a place that reports, add to `tests/api/lib/error-event.test.ts` the case with the planted data.

## When the service fails

Nobody waits for the sending. A request to the service has 10 seconds, at most 30 are on their way at once, and a service that asks for a pause (`429`, `Retry-After`, `X-Sentry-Rate-Limits`) gets it. An event that did not get through is not tried again, and the log says so at most once a minute, without the address. A shutdown waits for the events on their way for at most 1 second, less than the 2 of a crash, because it comes after the drain and both have to fit in the 10 seconds Docker gives (`docs/deploy.md`).

## Why there is no SDK

The event and the envelope are small, and the SDK would bring what this app cannot have. It collects by default what must not leave, so it would have to be filtered. It also sets up a global OpenTelemetry, which here belongs to Langfuse (`src/graph/langfuse-otel.ts`), and reads other variables of the environment.

## Trying it locally

Any server that answers 200 is a collector:

```sh
bun -e 'Bun.serve({ port: 8900, async fetch(r) { console.log(await r.text()); return new Response("{}") } })'
SENTRY_DSN=http://key@127.0.0.1:8900/1 bun src/index.ts
```
