# Multi-tenancy & isolation

fazer.ai agents is multi-tenant. Isolation is **hybrid and defense-in-depth**: a Prisma `$extends` layer auto-scopes writes, and **Postgres Row-Level Security (RLS) is the hard guarantee**. Both are load-bearing; never rely on one alone.

## The non-negotiables

1. **Runtime connects as a NON-SUPERUSER, NON-BYPASSRLS role.** Superusers and table owners bypass RLS, so a superuser runtime connection makes the entire isolation model a no-op. `DATABASE_URL` must point at `fazerai_app` (provisioned by [`scripts/db-bootstrap.sql`](../scripts/db-bootstrap.sql)); `MIGRATION_DATABASE_URL` is the superuser/owner used only for DDL/migrations. The two MUST differ in production. This holds for the cross-tenant path too: it is a role with no attribute of its own, reached by `SET ROLE`, never a `BYPASSRLS` account — see the policy section below.
2. **Tenant scope is transaction-local.** `runScoped` opens a `$transaction` and issues `set_config('app.tenant_id', <id>, true)` as the first statement. The `true` makes it reset on commit/rollback, so it cannot leak to the next request on a pooled connection. A missing GUC yields NULL in the policy → **fail-closed (zero rows)**.
3. **No network/LLM `await` inside a scoped transaction.** It pins a pooled connection; long I/O exhausts the pool. Do network I/O outside; keep the tx to DB work.
4. **Never read the tenant from AsyncLocalStorage at query time.** The `$extends` is *closure-bound* to a fixed `tenantId` (reading ALS inside the extension callback is unreliable on `create`). ALS is plumbing for carrying context to nodes/workers, not the source of truth for a query's tenant.
5. **A module takes the caller's `TenantContext`, never its `tenantId`.** `runScopedOn` verifies that an unknown tenant exists only when `ctx.role` is `SUPER_ADMIN`, because the role is the whole predicate: an id that reached this process from OUTSIDE it arrives with `SUPER_ADMIN` (the `X-Tenant-Id` selector the console persists, an MCP `tenant` argument), while every context the process builds for itself carries an id it just read from a row, and `TENANT_ADMIN`. A module that takes `tenantId: bigint` and rebuilds a context around it (`{ tenantId, userId: null, role: "TENANT_ADMIN" }`) tells that check the id was internal whatever its real provenance, and a dead selection then reads as an empty tenant instead of a refusal. The rebuild is correct where the id genuinely came from a row — the graph, the scheduler, the ingest job, the webhook receiver — and that is exactly the case the role lets through for free. The lint rule `biome-plugins/no-bare-tenant-id-in-api.grit` holds the REST controllers to it.
6. **An FK does not validate ownership.** When a tenant-scoped row points at another entity, `tenant_isolation` checks only the new row's own `tenant_id`; the `agent_id`/`inbox_id` that came from the request is validated by nobody, because Postgres documents that referential-integrity checks (FK, unique, PK) always bypass row security to preserve consistency. So an `INSERT` carrying another tenant's FK returns `INSERT 0 1` under `FORCE ROW LEVEL SECURITY`, even when RLS hides that row from the writer. Measured on the public PR #132: tenant A wrote `playground_share_links(tenant_id=1, agent_id=<tenant B's agent>)` without being able to see the agent. Inert on its own; it became a leak because the read that followed ran `asSuperAdminOn` and joined `agent.name` into a public, `BIGSERIAL`-enumerable route. **Isolation comes from the scoped READ, never from the constraint**: read the referenced entity with `runScopedOn` first and let RLS refuse (the pattern `src/modules/agents/transfer.ts` already uses), and in any `asSuperAdminOn` read that joins across entities, compare the two `tenantId`s explicitly — RLS will not save you there.

## API

Everything lives under [`@/lib/tenancy`](../src/lib/tenancy):

- `runScoped(ctx, fn)` — runs `fn(db)` in a tenant-scoped transaction. `db` is a branded `ScopedDb`; only the provider can produce one, so passing the base `prisma` into a service that expects a `ScopedDb` does not type-check. `create`/`createMany`/`upsert` auto-inject `tenant_id` (and override any caller-supplied value). Throws `TenantTargetRequiredError` if `ctx.tenantId` is null.
- `asSuperAdmin(fn)` — audited fleet/cross-tenant path. Becomes the fleet role for the length of the transaction (`set_config('role', …, true)`, which resets on commit and on rollback), and that role is what every table's `fleet_super_admin` policy is written `TO` — so RLS allows every row (incl. `tenant_id NULL` audit rows and creating new tenants). Only call when the principal is `SUPER_ADMIN`.
- `resolveMembership(memberships, headerTenantId)` ([`membership.ts`](../src/lib/tenancy/membership.ts)) — which of a PERSON's memberships a request runs under (issue #756). `getAuthUser` calls it: a selector naming a membership runs under it with the role held there, a selector outside them is **refused** (`403`, the rejected id in `X-Tenant-Id-Invalid` so the console drops it) and never exchanged for another tenant, and no selector runs under the oldest membership.
- `resolveRequestTenantContext(user, headerTenantId)` — pure resolution of the request `TenantContext`. For `SUPER_ADMIN` (who has no membership and selects a target per request) the header picks any tenant. A person's selector was already resolved against their memberships above. For a principal bound to one tenant (an API key) it is forgeable and ignored — a mismatch is flagged as an anomaly to log, never accepted.
- `roleAtLeast` / `isAdminRole` — role hierarchy `SUPER_ADMIN > TENANT_ADMIN > AGENT` (the rank itself lives in the pure [`@/lib/roles`](../src/lib/roles.ts), shared with the React client and CLI scripts). Gate by rank, never by `!== "AGENT"`.

The Elysia boundary is [`tenancyPlugin`](../src/api/middlewares/tenancy.ts): it derives `tenantContext` from the authenticated user + `X-Tenant-Id`. Handlers/services then pass it to `runScoped`/`asSuperAdmin`.

## RLS policy shape (see `20260827000000_rls_split_tenant_and_fleet_policies`)

Tenant-scoped tables (`tenant_id NOT NULL`) get `ENABLE` + `FORCE ROW LEVEL SECURITY` and **two** policies:

```sql
CREATE POLICY tenant_isolation ON <table>
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);

CREATE POLICY fleet_super_admin ON <table> TO <fleet role> USING (true) WITH CHECK (true);
```

The split is not cosmetic. Until #382 both branches lived in one policy, ORed together
(`current_setting('app.is_super_admin', true) = 'on' OR tenant_id = …`), and a branch that names no
column cannot become an index condition — so neither could the branch beside it, and every
`@@index([tenantId])` and `(tenantId, …)` composite was unreachable through the policy. Measured on
1,000,000 rows, returning a page of 51 to a tenant holding 0.01% of the table: **108 ms and 509,949
rows discarded**, against 0.033 ms and none. Two *permissive* policies do not help — Postgres ORs
those and the qual comes out identical, buffer for buffer. `TO <role>` does, because a policy whose
role does not match the caller is not part of the qual at all.

Two consequences worth knowing before touching this:

- **The tenant policy carries no `TO` clause**, deliberately. The runtime role's *name* is deployment
  configuration (`DATABASE_URL`) and a migration cannot read a deployment's env, so a policy that had
  to name it could not be written in a migration at all. Only the fleet policy names a role, and that
  name is a fixed constant ([`@/lib/tenancy/fleet-role`](../src/lib/tenancy/fleet-role.ts)).
- **The fleet role's NAME carries the database** — `fazerai_fleet_<database>_<8 hex of its md5>`,
  resolved by `public.fazerai_fleet_role()`. Roles are cluster-wide while databases are not, so a
  fixed name would be one role shared by every installation on a server: installation A's runtime
  role could connect to installation B's database (databases grant `CONNECT` to `PUBLIC` by
  default), `SET ROLE` into it, and pick up the grants and the fleet policy B gave it. Measured
  across two databases with distinct app roles: **permission denied before this design, 30 of 30
  rows with a fixed name** — and with the cluster superuser as the migration role on both, the
  second bootstrap wires it with no manual step. The eight hex digits are there because the
  identifier limit is 63 bytes and Postgres truncates silently.
- **The runtime role must hold the fleet role WITHOUT inheriting it, and must be able to `SET` it.**
  Two different questions: `SET ROLE` needs the membership's SET option, while INHERITING it applies
  `fleet_super_admin` to the runtime role passively — and then an ordinary scoped request reads
  every tenant's rows with no error and no plan difference. The grant is made
  `WITH INHERIT FALSE, SET TRUE` and the effective state is asserted in two places — `db-bootstrap`
  refuses to provision, and [`db-guard`](../src/lib/db-guard.ts) refuses to serve. **Both** states
  refuse: inheriting is a silent isolation loss, and being unable to `SET ROLE` is not "only fleet
  administration" — `asSuperAdminOn` is how an API key is verified (the tenant is unknown until the
  key row is read), how a Chatwoot route is resolved, how the scheduler claims work and how the
  first admin is created, so an installation without it starts and then fails every authenticated
  request. On PostgreSQL 16+ the grant's own options are the control: `ALTER ROLE …
  NOINHERIT` does **not** override an existing membership, and `pg_has_role(…, 'MEMBER')` answers
  true for a grant made `SET FALSE` that denies every `SET ROLE`.
- **A database restored under a different name resolves a name its own policies do not carry.**
  Nothing errors — `SET ROLE` succeeds and every fleet read then matches no policy and answers zero
  rows — so `db-guard` refuses to serve and prints the repair, which rewrites the POLICIES to name
  the resolved role. Renaming the role instead is the obvious alternative and does not work: the
  documented boot order is bootstrap → migrate → serve, so by the time the guard fires bootstrap has
  already created the resolved role and `ALTER ROLE … RENAME TO` fails on a name that is taken — and
  roles are cluster-wide, so on a server that also runs the database the dump came from, that rename
  would break the live one. The policy rewrite touches nothing outside this database and is safe to
  re-run.

`tenants` is keyed by `id`; `audit_logs` allows `tenant_id NULL` rows only through the fleet policy
(never leaked to a tenant — `tenant_id = <value>` is never TRUE for a NULL row, and a missing GUC
yields NULL, which is not TRUE either). The `users`, `tenant_users` and `mcp_oauth_*` tables are
**global identity tables, NOT under tenant RLS** — they are read before a tenant context exists, so
isolation there is by explicit `tenant_id` filtering + the `authorize()` gate (see
[`admin.service.ts`](../src/api/features/admin/admin.service.ts)).

### A scoped read cannot index an enum column

Under `tenant_isolation` Postgres evaluates a user predicate below the policy only when every function
in it is `LEAKPROOF`, and enum equality (`enum_eq`) is not. So in a scoped transaction `kind = 'X'` or
`status = 'PENDING'` stays above the security barrier, as a `Filter`, and never reaches an index:
`(tenant_id, kind, dedupe_key)` is walked across every kind of the tenant. A partial index is the
exception: its predicate is proved when the query is planned, so it serves a scoped read when the enum is
a literal in the SQL (below, on what the client sends). `bigint` and `text` equality are leakproof and do reach the index, and
the fleet role (`fleet_super_admin`, `USING (true)`) has no barrier to stay above. Measured on a
production tenant (issue #1700): the snoozed follow-up selection took 43 ms as a superuser and
8,429 ms as the app role, and the stranded-delivery drain 16 s with 6.9M rows removed by filter.

Two consequences. Measure a scoped query **as the app role with `app.tenant_id` set**, never as the
database owner, which bypasses the policy and shows the fast plan. And an index a scoped read depends
on must not need the enum column: `scheduler_jobs (tenant_id, dedupe_key)` exists for this, and a
system sweep that filters by an enum runs as the fleet with the tenant as an explicit filter
(`drainStoredChatwootDeliveries`). `tests/modules/scoped-index-plans.test.ts` holds both.

A new read of this kind fails the CI. The tests record every statement sent under a workspace (`tests/scoped-plan-recorder.ts`), and `scripts/scoped-plans.ts` reads their plans and refuses one that only an enum, a `LIKE` or a JSON field narrows. Three ways out, in this order: narrow by a text key (`dedupeKeyStartsWith`, since `LIKE` is not leakproof and `starts_with` is), a partial index with the enum as a literal (`alert_deliveries_open_burst_idx`), or an entry in the script's `ACCEPTED` with the time measured. The script's header says what it does not see, so a green check is not proof that a read is fast.

A list an operator pages by `id` and filters by an enum needs one thing more. As the fleet, `status = 'DEAD' ORDER BY id DESC` can still walk the whole history: an equality makes the order `id` alone, which the primary key and `(tenant_id, id)` serve too, and the planner cannot see that the status is rare (below). So the webhook delivery list (`src/modules/webhooks/outbound/deliveries.ts`) asks for the status as a range, `status >= X AND (status, id) < (X, cursor) ORDER BY status DESC, id DESC`, an order only `(tenant_id, status, id)` serves, whose scan starts at the cursor. It also turns sorts off for its transaction (`enable_sort`, `enable_incremental_sort`): with one more filter that few rows pass, the planner otherwise takes the worker's `(status, next_attempt_at)`, reads that status for every tenant, and sorts. That list (`listDeliveriesByStatus`) is the only place where the rows of ONE tenant are found as the fleet for that tenant's own caller, and a second one takes its shape out of there instead of calling `asSuperAdminOn` on its own. The direct calls behind a tenant's route ask what one tenant cannot answer: which tenant a token belongs to, whether an account is claimed elsewhere. It is safe because the tenant is required, the fleet read answers ids only, the rows are read again by id under the tenant policy, and nothing of the first read reaches the answer: the rows, the cursor and whether there is a next page all come from the second. Rows that leave the status between the two reads are made up for by reading on, up to five times, and a page still not filled is an error rather than a false end of the list. `tests/modules/webhook-delivery-list-cost.test.ts` counts the rows each status reads.

With no status that list stays under the tenant policy, and the planner needs a push of another kind. `ORDER BY id DESC LIMIT 51` is served by the primary key and by `(tenant_id, id)`, both cost pages, and the planner assumes a tenant's rows are spread evenly over the table, so for a tenant with a large share of it the two look alike and it may take the primary key. The page then walks past every row other tenants wrote since: 501,378 rows for a page of 50, measured on 1.2M rows with 58% of them in the tenant. So the list sets `cpu_tuple_cost` to 10 for its transaction, which makes the plan that reads and discards other tenants' rows the dearer one, up to a share of 97% as measured, with and without the other filters, and turns the JIT off, which costs that high would turn on. A filter few rows pass (a rare `event`) still reads the tenant's rows until the page fills. The same test counts the rows of these reads.

The same rule reaches a key built from an outer row. From PostgreSQL 17.12 on, a non-leakproof function applied to an outer reference counts as leaky too (CVE-2026-116327), and `||` is not leakproof, so a correlated lookup written `j.dedupe_key = 'followup:' || c.thread_id` stays above the barrier as a `Filter` and walks the table once per outer row. Measured on a copy at production volume (407k jobs in one tenant): the snoozed selection went from 17 ms on 17.11 to 16.1 s on 17.12, the inactivity selection to 6.4 s. The bare comparison is leakproof on both, so each such statement builds the key beside the outer row, in a `CROSS JOIN LATERAL (SELECT 'followup:' || c.thread_id AS dedupe_key OFFSET 0) k`, and the lookup compares `j.dedupe_key = k.dedupe_key`. The `OFFSET 0` is what keeps the planner from folding the expression back into the lookup. `scoped-index-plans.test.ts` reads the plan of the follow-up selections and of the portal sync's document read, and the CI runs it on the build deployments pull.

The fleet role escapes the barrier but not the planner's half of the same rule: with any policy on the table, Postgres hides a column's statistics from a predicate whose operator is not leakproof, so even as the fleet the planner does not know that almost no row is `PENDING` (it guesses a fixed fraction) and does not know the partial index of open rows is nearly empty. Two things keep such a read on its index regardless. The enum value is a literal in the SQL (`status = 'PENDING'`): the client sends `CAST($1::text AS "InboundDeliveryStatus")`, which is not a constant at plan time, so the planner cannot prove a partial index's `WHERE status IN (...)` from it. And the order is the index's own (`ORDER BY received_at` for `(tenant_id, received_at)`), so a capped read stops early on the index instead of walking the primary key in `id` order hoping to fill its batch, which is the plan that took 16 s. Both stranded-delivery reads are written this way, and `tests/modules/delivery-strands-plans.test.ts` holds them, with a fixture whose event mix is the one measured in production.

A read across EVERY tenant has neither: no tenant leads the index, and nothing bounds the walk. There the guessed size is what decides, and for `status IN ('PENDING','PROCESSING')` the guess is the whole table, so the planner scans it. Measured on a production ledger of 8.5M rows (issue #1815): the dead-claims pass and the instance-health sampler's oldest-PENDING age each read 198k buffers per call, every 15 seconds, at 0.8 s and 0.55 s mean, against about 900 buffers and 20 ms on the same index with sequential scans disabled. Two shapes fix it. A partial index whose predicate is a null test, whose statistics the policy does not hide: the dead-claims pass reads `(claimed_at) WHERE claimed_by IS NOT NULL`, which the planner sees nearly empty. Or one tenant at a time, oldest first, so each probe is the capped ordered read above: the sampler takes `min` over a `CROSS JOIN LATERAL` per tenant with `ORDER BY received_at LIMIT 1`. The same test file holds both.

## Roles & first-run

`UserRole` is `SUPER_ADMIN | TENANT_ADMIN | AGENT`.

**A person is one user, and the tenants they work in are memberships** (issue #756, Chatwoot's `users` + `account_users`). `users` holds the person: the email is unique across the install (case-insensitive, `users_email_key` on `lower(email)`) and there is one password. `tenant_users` holds one row per (tenant, person) with the role held THERE, so the same person can be `TENANT_ADMIN` in one tenant and `AGENT` in another; a CHECK keeps `SUPER_ADMIN` out of it. `SUPER_ADMIN` is a property of the person (`users.is_super_admin`), needs no membership and reaches every tenant. The session re-reads the person and their memberships on every request and runs under the one the `X-Tenant-Id` selector names (above); the console shows a tenant switcher to anyone with more than one.

Who may do what to a person follows from that split. A tenant administrator manages MEMBERSHIPS of their own tenant: they change the role held there and remove the person from the tenant (the account goes with its last membership, since it has nowhere left to enter). The account itself (name, email, password, deletion, the other tenants) is the person's and the `SUPER_ADMIN`'s, so an administrator of one tenant cannot take over the account somebody uses in another. An invitation to an email that already has an account adds a membership to it, proven by being signed in as that account or by its current password, and changes nothing else about it.

Since #308 `api_keys` carries a CHECK "`SUPER_ADMIN` ⟺ `tenant_id IS NULL`", so a fleet-scoped API key resolves to the same kind of principal as a SUPER_ADMIN user (no tenant, `X-Tenant-Id` honoured per request; see [`api-and-fleet.md`](api-and-fleet.md) → API keys). The first account is created via `/setup` as `SUPER_ADMIN` together with an initial `Tenant`, inside one `asSuperAdmin` transaction with an advisory lock + count re-check. `bun set-admin` makes the person `TENANT_ADMIN` of the first tenant (or `SUPER_ADMIN` when no tenant exists yet). After that, a `SUPER_ADMIN` makes another person one from the users tab (`POST /api/admin/super-admins`, signed-in session plus password): an existing account is promoted on the spot and keeps its memberships (with public signup open, only one with a Google identity; a password account then gets the invitation, see [`auth.md`](auth.md)), and an email with no account gets a FLEET invitation, an `invitations` row with `tenant_id` NULL that is valid for 24 hours and single-use, whose acceptance creates the account as `SUPER_ADMIN` with no membership. A CHECK ties `role = 'SUPER_ADMIN'` to `tenant_id IS NULL`, so a tenant invitation still cannot carry the fleet role, and a partial unique index keeps one fleet invitation per email. Promotion, issuance and acceptance are recorded on the fleet's audit trail. The fleet grant and the tenant grants stay separate, as Chatwoot keeps `SuperAdmin` apart from `account_users`: removing a person's fleet role (`demoteFleet` without a tenant) leaves every membership they hold exactly as it was, and only a person with no membership is asked for the tenant and role they land in, since an account with none has nowhere to sign in to. The fleet's users list shows a `SUPER_ADMIN` once, with their memberships carried on that row rather than as rows of their own, because they do nothing while the person reaches every tenant; a tenant's list still shows the role held there.

### Role attributes are not inherited, so the reach checks ask about SET

`SUPERUSER` and `BYPASSRLS` are **role attributes**, and attributes are not inherited through membership: only object privileges are. Against an RLS table, a role that inherits a `BYPASSRLS` role still sees 1 row; it sees 2 only after `SET ROLE` to it. Inheritance (`pg_has_role(…, 'USAGE')`) is therefore the wrong question, and the escalation depends on SET permission, which is transitive along a chain of grants.

The reach checks (the boot guard in `src/lib/db-guard.ts`, and the runtime-role and fleet-role checks in `scripts/db-bootstrap.ts` and its `.sql` twin) ask whether a role can BECOME a privileged one, through `privilegedReachSql` in `src/lib/tenancy/privileged-reach.ts`. On PostgreSQL 16 and later they ask `SET`; before 16 a grant carries no options, so `MEMBER` is the whole answer, and the server picks the branch from its own `server_version_num`. On 16 and later:

| membership | escalates? | check |
| --- | --- | --- |
| INHERIT TRUE, SET TRUE | yes | refuses |
| INHERIT FALSE, SET TRUE | yes | refuses |
| INHERIT FALSE, SET FALSE | no | accepts |
| INHERIT TRUE, SET FALSE | no | refuses (reported as inherited) |

The last row is refused conservatively, because the checks also ask inheritance, and an inherited privileged role is reported as such. The second row is the one an inheritance check alone misses, and it is not exotic: on a `NOINHERIT` runtime role a plain `GRANT` already yields `inherit_option false, set_option true`. Each privileged role found is reported as inherited or reachable via SET ROLE, because the repairs differ (revoke the membership, or `GRANT … WITH SET FALSE`). The fleet role is checked against a wider attribute set (`OUTLIVES_SET_ROLE`: SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE, REPLICATION), since the runtime role acquires each of them on entering it; LOGIN is excluded because a session is already open by then. The measurement is in `tests/scripts/db-bootstrap.test.ts`.

## LangGraph checkpointer

Lives in a separate `langgraph` Postgres schema (outside Prisma). `thread_id` is `${tenantId}:${chatwootInstanceId}:${conversationId}` — a raw Chatwoot conversation id collides across tenants, so the prefix is the tenant fence there.

## Verifying isolation

[`tests/lib/tenancy.integration.test.ts`](../tests/lib/tenancy.integration.test.ts) proves fail-closed, scoped reads, RLS overriding an explicit cross-tenant `WHERE`, blocked cross-tenant writes, and `asSuperAdmin` visibility against a real Postgres. [`tests/lib/rls-policy-shape.test.ts`](../tests/lib/rls-policy-shape.test.ts) proves the other half — that the tenant predicate lands as an `Index Cond` rather than a `Filter`, that `app.is_super_admin` now grants nothing, and that every table under RLS carries the policy pair and the membership is not inherited. It reads `TEST_APP_DATABASE_URL` (the app role) and skips when no DB is reachable, though the suite no longer starts at all in that state unless the run declares `ALLOW_NO_DB=1` (see [`tests/db-gate.ts`](../tests/db-gate.ts)).
