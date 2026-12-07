# Eden treaty conventions

Two rules to keep the API client honest. Both exist because Eden's defaults silently misalign with how this template uses TypeScript.

## 1. `parseDate: false` on the treaty client

Set in `src/client/lib/api.ts`. **Do not remove.**

Eden's default `parseDate: true` runs every JSON response through a reviver that detects strings matching an ISO 8601 / RFC 1123 / `dd/mm/yyyy` regex and replaces them with `new Date(...)` before returning. The conversion is invisible to the type system, so it produces two failure modes that are expensive to debug:

- **Runtime guards break.** `typeof v.expiresAt === "string"` returns `"object"` for `Date` instances, so any narrowing guard silently rejects valid responses.
- **React identity comparisons break.** Each parse yields a fresh `Date` instance, so `useEffect` / `useMemo` deps that include a date field fire on every fetch, and `prev.updatedAt === next.updatedAt` is always `false`.

With `parseDate: false`, all date fields stay as ISO strings end-to-end (wire format = runtime format). The `formatDate` helper in `src/client/lib/utils.ts` already accepts `string | Date`, so call sites do not change.

If a call site truly needs a `Date`, wrap the string explicitly: `new Date(user.createdAt)`. Do not re-enable the global flag.

## 2. Never hand-declare a type that mirrors an API response

Always derive client-side types from the Eden client. The wire-format type (where Prisma `Date` columns flatten to `string`) is what Eden returns; a hand-written interface is a duplicate that drifts the moment the controller changes its `select`, adds a field, or renames one.

### Anti-pattern

```ts
// src/client/pages/AdminPage.tsx
interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  role: string;        // ← loses the "USER" | "ADMIN" union
  createdAt: Date;     // ← wrong: with parseDate: false, runtime is string
  lastLoginAt: Date | null;
}
```

The shape compiles, but every field is a guess. The `role` union widens to `string` and breaks exhaustiveness checks; `createdAt: Date` lies about the runtime value; adding a field on the server is invisible until the next manual sync.

### Pattern

```ts
import { api } from "@/client/lib/api";

type UsersResponse = Awaited<
  ReturnType<typeof api.api.admin.users.get>
>["data"];
type StatsResponse = Awaited<
  ReturnType<typeof api.api.admin.stats.get>
>["data"];

type AdminUser = NonNullable<UsersResponse>["users"][number];
type AdminStats = NonNullable<StatsResponse>["stats"];
```

Renames, additions, and union widenings on the server propagate to the client at the next `tsc` pass. The `NonNullable<...>` unwraps Eden's `data: T | undefined` envelope (it is `undefined` when the response fails, but inside a `if (data)` branch the call site already narrows).

For nested fetches (e.g. `api.api.admin.users({ id }).licenses.get`), repeat the pattern with `ReturnType<ReturnType<typeof api.api.admin.users>["licenses"]["get"]>`.

If you need to override a single field (e.g. typing a `Json` column more strictly), use `Omit<Base, "field"> & { field: BetterType }` instead of redeclaring the whole shape.

## Two more rules, same root cause

Both come from the same fact: Eden cannot tell statically which `return` maps to which status, because `set.status` is runtime.

- **Throw on error paths; never `set.status = 4xx; return { error }`.** A handler that returns its errors makes Eden infer the (undeclared) 200 `data` as the **union of every return**, so success fields come out as `string | undefined` in the client and the type-check breaks. Throw the classes from `@/lib/errors` (`NotFoundError`/`UnauthorizedError`/`ForbiddenError`/`AppError`) instead: they go to the global `onError` and stay **outside** the handler's return type, leaving `data` as just the success object. Keep `response: errors(...)` for the docs. Redirect/browser-only endpoints (e.g. `/authorize`) may keep `set.status + return`, since nothing consumes their `data` typed.
- **`response` keys must be numeric literals, never `Record<number, Schema>`.** An index signature tells the treaty that EVERY status (200 included) is the error schema, so `Awaited<ReturnType<typeof api….get>>["data"]` collapses to `{ error: string }` across the whole client — hundreds of TS errors in every consumer. `errors()` in `src/api/lib/openapi.ts` exists for this, with a `const` type param: `errors<const S extends readonly number[]>(...statuses: S): { [K in S[number]]: typeof ErrorResponse }`, so `errors(400, 404)` yields literal keys. Do not regress it to `Record<number>` or a plain `number[]`. This is doc-only and cannot validate the 200 path, because runtime errors are raw `Response.json({ error })` from `onError` and Elysia does not validate those. `.ws()` remains the exception: never give it a `response` at all.
- **The 2xx of the published spec comes from the handler's return type, never from `response`.** `bun openapi:generate` reads the type Eden reads (`App["~Routes"]`, through `scripts/lib/openapi-success.ts`), writes it to `src/api/lib/openapi-success.generated.json` and the spec route merges it into each operation, so a changed DTO fails `bun openapi:check` until the spec is regenerated. A handler that returns a raw `Response` (a file, a PDF, an HTML page) declares its success in `detail` with `successResponses(...)`, and one that sets `set.status = 201` (or 202) adds `successStatus(201)`. `openapi:check` refuses an operation published without a 2xx, with one named exception: the OAuth authorization endpoint, which only redirects, declares its 302 (`REDIRECT_ONLY` in `scripts/lib/openapi-responses.ts`). Every request a test drives through `app.handle()` is checked against the spec (`tests/openapi-contract.ts`): a 2xx whose status, media type or body the spec does not describe fails the test, so a stub that answers a body the route could never return fails too, and the fix is a stub with the real shape. The generator uses TypeScript 5.9 under the `typescript5` alias, because TypeScript 7 has no JavaScript API: it is not a leftover. The served document then moves every error response that two or more operations publish alike into `components.responses`, and the `x-tenant-id` header into `components.parameters`, each operation pointing at it by `$ref` (`sharedComponents` in `src/api/lib/openapi.ts`). The routes declare their errors as before: the sharing is only the shape of the file, which keeps `openapi.json` small enough to version.
