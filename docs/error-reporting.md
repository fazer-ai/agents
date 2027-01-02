# Error reporting

An installation can send its unexpected errors to an error service that speaks the Sentry protocol: Sentry itself, or a self-hosted one such as GlitchTip or Bugsink. It is off by default. Code: `src/api/lib/error-reporting.ts` (when), `error-event.ts` and `error-frames.ts` (what), `error-sender.ts` (how), `src/lib/sentry-dsn.ts` (the address), `src/api/lib/failed-request.ts` and `src/lib/outside-failure.ts` (which failed requests count). The page: `src/client/lib/errorReporting.ts` (when), `errorFrames.ts` (the calls), `errorReportingSender.ts` (how). Both sides share `src/lib/error-shape.ts` and `src/lib/sentry-envelope.ts`.

It is not the alert channels (`docs/logs.md`). Those tell an operator what happened to the conversations and to the health of the instance. This one tells whoever runs the server that the code failed.

## Turning it on

Two variables, read when the server starts:

| variable | default | meaning |
| --- | --- | --- |
| `SENTRY_DSN` | empty | The DSN of the project, `https://<key>@<host>/<project id>`. Empty, nothing is sent and no connection is made. |
| `SENTRY_ENVIRONMENT` | `NODE_ENV` | The environment written on each event, to tell staging from production. |

The three compose files pass both on. A value that is not a DSN, or one that carries a secret key, stops the boot with a message that says how to fix it and does not repeat the value. The boot log masks the key. They have no screen, because they belong to whoever runs the server, like the database address. No other `SENTRY_*` variable is read.

The server needs to reach the service, and so does the browser of whoever uses the console. A private address is accepted, since the value comes from the environment and not from a tenant, but the errors of a page opened outside that network are lost. So are those of any page when the service is on plain `http`, because the page's policy turns the address into `https` (the same machine is the exception).

## What becomes an event

Each place that reports calls `reportError`, and a log line reports nothing by itself.

- **A request that ended in an unexpected 500**, including one the code caught and answered in its own words (an `AppError` with status 500, which keeps the failure in `cause`) and an answer of ours that does not match its own schema. One failed request is one event.
- **A client-channel turn that failed after its stream began.** The status is already 200 by then, so the page reads a `500` in the stream's `error` event and the handlers of `src/app.ts` never see the error: `streamClientTurn` tells the route, which reports it the same way.
- **An error nothing caught**, on its way out of the process. The process prints it and exits with 1, as it does without a DSN, after waiting at most 2 seconds for the service. Under `bun --hot` it is not reported, since there the process goes on.

Not an event: a refusal (4xx), a 503 the app chose to answer, and a failure of something outside the app that the app already shows to whoever operates it. An invalid key, no credit or a provider's limit answers 502 in the playground, with the reason, and is a line in Logs. A tool or an MCP server that failed is in the result of its test and in Logs.

Some of those failures reach the catch-all untranslated and answer a plain 500: a refused model on the client channel, a refused embedding in a knowledge search, a Chatwoot that refuses or is down when the console hands off a conversation or changes its status. They are no event either, or one expired key would fill the service. They are told apart by a mark put where the call is made (`src/lib/outside-failure.ts`), never by the text or the code of the error: a refused connection reads the same whether it was Chatwoot or our own database. So code that calls a new outside service goes through `fetchBounded`, `asProviderFailure` or `fromOutside`. A failed query or a mistake in our code that happens inside such a call is not marked, and is an event. An error nothing caught is always an event, marked or not, because it ends the process.

- **An error of a page of the console that nothing caught**, rendering included, and a promise nobody handled. See [The console's pages](#the-consoles-pages).

Errors in the background work and inside an agent's turn are not reported yet.

## What an event carries

This is the server's. What a page's event has of its own is in [The console's pages](#the-consoles-pages).

- The class of the error, and of its causes and of the items of an `AggregateError`, up to six.
- The code of a database error (`Prisma error P2002`, `database error 57P01`).
- The calls: the file, the line and the function. The stack of a failed query ends inside the database client, so for a query in a scoped transaction (`src/lib/tenancy`) the calls of the code that opened it go next to its own (`src/lib/error-callers.ts`).
- The release (`agents@<version>`) and the environment.
- The method and the route as registered (`/api/v1/agents/:id`), or `unmatched`.
- The internal id of the signed-in account. A request with an API key carries none.

## What never leaves

**The message of an error, of any class.** Model providers, tools, MCP servers and Chatwoot quote the request in their refusals, so the text of an error is often the text of a conversation. The event says `(message withheld)`, and the process log has the message.

Nothing else leaves either: customer messages, prompts, model replies, tool arguments and results, phone numbers, names, emails, keys, webhook addresses, the address requested, request bodies, headers, cookies, query strings, IP addresses and the name of the machine. The service sees the address the connection came from, which is the server's, or the person's when the event is of a page.

The event is built field by field (`error-event.ts`) and never filtered out of the error, so a field nobody wrote there cannot leave. What comes from the error itself is checked first:

- The class is the name of the constructor. The `name` of an error is a property anyone can write on, and it answers only when it ends in `Error` or `Exception` and the constructor says nothing.
- A file leaves only when it exists on disk, relative to the app. Any other one is `(outside the app)`.
- A function name leaves only for a file of `src/`, and only when its words are written in that file, because a name made at runtime can come from what someone typed.

Before adding a field, or a place that reports, add to `tests/api/lib/error-event.test.ts` the case with the planted data.

## When the service fails

Nobody waits for the sending. A request to the service has 10 seconds, at most 30 are on their way at once, and a service that asks for a pause (`429`, `Retry-After`, `X-Sentry-Rate-Limits`) gets it. An event that did not get through is not tried again, and the log says so at most once a minute, without the address. A shutdown waits for the events on their way for at most 1 second, less than the 2 of a crash, because it comes after the drain and both have to fit in the 10 seconds Docker gives (`docs/deploy.md`).

## The console's pages

`GET /api/auth/me` hands the page the DSN, the release and the environment (`errorReporting`), and the origin of the DSN joins `connect-src` ([`csp.md`](csp.md)). A DSN is public by design: it only lets someone send. With no `SENTRY_DSN` the field is `null`, the CSP is the one of before, and the page asks for nothing and connects to nothing.

**The file that sends** is `error-reporting-<hash>.js`, about 2 KB, built apart from the bundle and asked for only when reporting is on, from the CDN when the installation has one. When it does not load, the console works the same and says nothing, and the page asks for it again after 5 seconds, 30 seconds and then every 2 minutes.

**An error from before** the answer or the file waits, already reduced to what may leave, and goes when they arrive, with the time it happened and the account of that moment. An error from before the first answer is of the session the page opened with. When someone signs in before that answer, nobody can tell, and it goes with no account.

**A screen that breaks at once** takes with it the code that reads the session, so the page itself reads `GET /api/auth/me`, once, and only when an error waits and no other read is on its way. A failure of that read says nothing and is not tried again until the page is reloaded. This is the one case in which an installation without a DSN gets a request it would not get otherwise, to itself and never outside.

**How often.** The same error goes once a minute, and a page sends at most 20 errors a minute in all. What waited is counted as it leaves. Two errors are the same when they have the same class and the same calls, causes included. The message does not count, so one place that fails with many messages is one error. The `fingerprint` of the event is this same list, so the service groups by it too. The names of the files change with each build, so an error that is still there after an update is a new one for the service.

**What it carries** is the class, the calls, the release, the environment, the internal id of the account and the tag `runtime: page`. It has no message, as on the server, and also:

- No address of the page, which can hold an invite or a token, not even in the `Referer`. The service sees the origin, which the browser always sends.
- Of a call, only the file, when it is a script the document loads from the app or its CDN, with the line and the column. Any other is `(outside the app)`.
- No function name. The build shortens most of them, and one that is long may have been made out of data. The line and the column are of the built file: build the same version, and the file with the same name has the code there.
- A request that no service can tie to a cookie (`credentials: "omit"`), and the explicit request not to record the address of the connection.

An event goes even when the person leaves the page right after the error (`keepalive`). The browser allows 64 KiB of such requests at a time and refuses the rest, so past that an event goes as an ordinary request.

## Why there is no SDK

The event and the envelope are small, and the SDK would bring what this app cannot have. It collects by default what must not leave, so it would have to be filtered. On the server it also sets up a global OpenTelemetry, which here belongs to Langfuse (`src/graph/langfuse-otel.ts`), and reads other variables of the environment.

## Trying it locally

Any server that answers 200 is a collector:

```sh
bun -e 'Bun.serve({ port: 8900, async fetch(r) { console.log(await r.text()); return new Response("{}") } })'
SENTRY_DSN=http://key@127.0.0.1:8900/1 bun src/index.ts
```
