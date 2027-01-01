# Langfuse (self-hosted) for fazer.ai

Optional companion service for **agent tracing**. Langfuse is wired into fazer.ai agents **per-tenant
via a `langfuse` vault credential** (never a global env var); see `docs/deploy.md`
and `docs/graph.md`. This folder vendors a deploy that actually works, in the
project's three flavors (Coolify primary; Portainer and a generic "Outros" path, per
`docs/deploy.md`).

## Why this exists (the bug the one-click hides)

Langfuse v3 **requires S3-compatible blob storage for ingestion**: on every
`POST /api/public/ingestion`, the web container uploads the raw event JSON to S3 **before** queueing
it to ClickHouse. The official Langfuse one-click / Coolify template declares the `LANGFUSE_S3_*`
variable **names** but ships them **empty** and bundles **no** object-storage service.

Result, observed in production-like testing:

- `GET /api/public/projects` reads **Postgres only** → returns `200`. A naive "test connection"
  (which is exactly what the Langfuse credential test does) **passes**, so the instance looks healthy.
- `POST /api/public/ingestion` tries to upload to S3 with empty creds → the AWS SDK throws
  `Could not load credentials from any providers` → `Failed to upload events to blob storage,
  aborting event processing` → **HTTP 500** (plain text, not JSON).
- The Langfuse client SDK then chokes parsing the non-JSON 500 body, and in its background flush
  path the error is swallowed. Net effect: **traces silently never arrive**, with no client-side
  error and nothing in the producing app's logs.

This is **not** a bug in fazer.ai agents (the trace handler builds, enqueues, and POSTs correctly) and
**not** a flush/runtime issue: it is a missing-storage deploy gap. These compose files bundle
**MinIO** and wire all three S3 families (`EVENT_UPLOAD`, `MEDIA_UPLOAD`, `BATCH_EXPORT`) to it.

## Files

| File | Use |
| --- | --- |
| `docker-compose.coolify.yml` | **Coolify** (primary). Uses Coolify magic vars (`SERVICE_*`); secrets auto-generated. |
| `docker-compose.yml` | **Generic**: Portainer / EasyPanel / Dokploy / plain Docker. Secrets from `.env`. |
| `.env.example` | Template for the generic flavor. `cp .env.example .env`, fill every `CHANGE_ME`. |

Both composes are identical in topology, `langfuse` (web) + `langfuse-worker` + `postgres` +
`redis` + `clickhouse` + **`minio`**, and differ only in how secrets are supplied.

## Deploy

### Coolify (primary)

1. New Resource → **Docker Compose** → paste `docker-compose.coolify.yml`.
2. Set the service **Domain** to your Langfuse FQDN (Coolify fills `SERVICE_FQDN_LANGFUSE_3000` /
   `SERVICE_URL_LANGFUSE`). Coolify generates `SERVICE_USER_MINIO`, `SERVICE_PASSWORD_MINIO`, and all
   other `SERVICE_*` secrets automatically; **do not** set them by hand.
3. Deploy. Confirm `minio` becomes healthy, then verify ingestion (below).

> The blob-storage creds are the same Coolify magic vars used by the `minio` service, so the web,
> the worker, and MinIO always agree without you copying a secret around. That is the point of using
> magic vars here instead of hardcoded `LANGFUSE_S3_*` values.

### Portainer / EasyPanel / Dokploy / plain Docker (generic)

```sh
cp .env.example .env      # fill every CHANGE_ME (see the openssl hints in the file)
docker compose up -d
```

Portainer: paste `docker-compose.yml` as a Stack and provide the same variables via the Stack env
editor instead of a `.env` file. Put your own TLS-terminating reverse proxy in front of port 3000.

### Magic var ↔ generic env mapping

| Coolify magic var | Generic `.env` | Purpose |
| --- | --- | --- |
| `SERVICE_USER_MINIO` / `SERVICE_PASSWORD_MINIO` | `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | MinIO creds = the S3 access key/secret |
| `SERVICE_USER_POSTGRES` / `SERVICE_PASSWORD_POSTGRES` | `POSTGRES_USER` / `POSTGRES_PASSWORD` | Postgres |
| `SERVICE_USER_CLICKHOUSE` / `SERVICE_PASSWORD_CLICKHOUSE` | `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` | ClickHouse |
| `SERVICE_PASSWORD_REDIS` | `REDIS_PASSWORD` | Redis |
| `SERVICE_PASSWORD_SALT` | `LANGFUSE_SALT` | Langfuse salt |
| `SERVICE_PASSWORD_64_LANGFUSE` | `LANGFUSE_ENCRYPTION_KEY` | 256-bit encryption key (64 hex) |
| `SERVICE_BASE64_NEXTAUTHSECRET` | `LANGFUSE_NEXTAUTH_SECRET` | NextAuth secret |
| `SERVICE_URL_LANGFUSE` | `LANGFUSE_PUBLIC_URL` | Public URL |

## Seed everything headless (agent-driven, one deploy)

The agent does **not** ask the user to copy keys out of the UI, and does **not** open signup. It
provisions everything on the first boot (Langfuse's own recommended headless-init pattern):

1. The agent generates a `pk-lf-…` / `sk-lf-…` key pair, an org id + name, a project id + name, and a
   strong temporary password (include a non-alphanumeric char). The user email is the operator's, reused
   from the Chatwoot admin so they have one login across tools.
2. The agent sets, on the service env (Coolify) or `.env` (generic), and deploys **once** with
   `AUTH_DISABLE_SIGNUP=true` (the template default):
   - `LANGFUSE_INIT_USER_EMAIL` / `_NAME` / `_PASSWORD`
   - `LANGFUSE_INIT_ORG_ID` / `_NAME`
   - `LANGFUSE_INIT_PROJECT_ID` / `_NAME` / `_PUBLIC_KEY` / `_SECRET_KEY`

   On boot Langfuse creates the **user (org OWNER) + org + project + keys**. The user requires the org
   (seed them together); it upserts by id, so a redeploy never duplicates.
3. The operator **signs in** at `/auth/sign-in` (never signs up) with the seeded email + the generated
   password (the agent shows it) and changes it on first login. The seed is create-if-not-exists
   (verified: the password change survives redeploys), so the operator's real password never passes
   through the agent. The agent already holds the keys and wires them into fazer.ai agents (below).

Empirically validated with this template's compose: the `LANGFUSE_INIT_USER` becomes org `OWNER`, the
seeded user signs in (session shows `role: OWNER`), the seeded keys authenticate ingestion, and
signup returns `422 Sign up is disabled` from the start, with no open-signup window.

## Verify ingestion actually works

A green health check is **not** enough (it only proves Postgres). Confirm a trace round-trips:

```sh
# 1) use the seeded pk-lf-…/sk-lf-… pair (or create one in the UI), then:
PK=pk-lf-...; SK=sk-lf-...; BASE=https://langfuse.example.com

# 2) POST one OTLP span (the endpoint the app exports to), expect HTTP 200 (NOT 500)
#    and no partialSuccess.rejectedSpans in the body:
NOW=$(date +%s)000000000
curl -s -u "$PK:$SK" -H 'Content-Type: application/json' -X POST "$BASE/api/public/otel/v1/traces" \
  -d '{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"scope":{"name":"langfuse-sdk"},"spans":[{"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"b7ad6b7169203331","name":"verify","kind":1,"startTimeUnixNano":"'$NOW'","endTimeUnixNano":"'$NOW'","attributes":[{"key":"langfuse.observation.type","value":{"stringValue":"span"}}]}]}]}]}' \
  -w '\n[http %{http_code}]\n'

# 3) read it back (give the worker a few seconds to flush to ClickHouse):
curl -s -u "$PK:$SK" "$BASE/api/public/traces?limit=5"
```

A `500` here means blob storage is still misconfigured: check the `langfuse` (web) container logs
for `Failed to upload events to blob storage`.

## ClickHouse logs: what the template limits

ClickHouse writes logs about itself into `system.*_log` tables and into `/var/log/clickhouse-server`. By
default the file log is at `trace` level (10 files of 1000 MB) and 18 of the 23 configured tables never
expire, so on a small server they can take far more disk than the traces. Langfuse reads none of them.

Both composes carry the same inline config (`configs: clickhouse-logs`), mounted as one extra file in
`config.d`, beside the ones the image already has there:

- **Off:** `trace_log`, `text_log`, `metric_log`, `asynchronous_metric_log`, `opentelemetry_span_log`
  (the tables the [Langfuse docs](https://langfuse.com/self-hosting/configuration/scaling#clickhouse-system-log-tables)
  suggest turning off).
- **Kept, with an expiration:** every other one, from 3 days (`query_metric_log`) to 30 (`crash_log`), the longest any
  table is kept.
- **File log:** `information` level, 3 files of 100 MB.

The inline config needs Docker Compose 2.23.1 or newer (`docker compose version`).

This query lists the log tables that would grow forever. On a new install it returns nothing, and it is the check to repeat after changing the ClickHouse image:

```sh
docker exec -i <clickhouse> sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"' <<'SQL'
SELECT name, formatReadableSize(total_bytes) AS size FROM system.tables
WHERE database = 'system' AND engine LIKE '%MergeTree' AND match(name, '_log(_[0-9]+)?$')
  AND NOT match(engine_full, '\\bTTL\\b')
ORDER BY total_bytes DESC
SQL
```

### Limit the ClickHouse logs of an existing install

Updating the compose does not free the disk by itself. When the definition of a log table changes,
ClickHouse renames the old one to `<table>_0` (then `_1`, ...) and starts an empty one, and a table that
was turned off just stops receiving rows. Both keep their data until someone drops them.

**Do "Raw events and container logs of an existing install", below, first, whichever route you take.** The
new compose also makes MinIO delete raw events older than 30 days. In the plain Docker Compose route the
last command only recreates `clickhouse`, but the new `minio` is already in the file, and the next
`docker compose up -d` in that folder applies it.

1. Update the compose and recreate the `clickhouse` container. The volumes and the `.env` stay as they are.

   - **Plain Docker Compose**, in the folder the install runs from, where `<template>` is this folder. If
     you already updated the compose for the raw events, skip to the check below. If you edited the old
     compose, carry your edits over to the new one before the last command. This block recreates only
     `clickhouse`:

     ```sh
     n=1
     while [ -e "docker-compose.yml.bak.$n" ]; do n=$((n + 1)); done
     b="docker-compose.yml.bak.$n"
     (set -C; : > "$b") && { cat docker-compose.yml >| "$b" || { rm "$b"; false; }; } &&
       cp <template>/docker-compose.yml docker-compose.yml
     docker compose config -q && docker compose up -d --wait clickhouse
     ```

     Each run keeps a new backup and never writes over an older one. The original is the oldest,
     `docker-compose.yml.bak.1`: from the second run on, what is saved is already the new compose. If the
     backup fails, on a full disk for example, the compose is not replaced: free some space and repeat.

     A `docker-compose.yml.bak` with no number comes from an earlier version of this step. It is the original
     if that step ran once. Run twice, it wrote the new compose over it, so look inside before you use it.

   - **`scripts/stack.py`:** repeat `prepare langfuse` with the same arguments, then `up langfuse`.
   - **Coolify:** on the service's page, replace the compose with `docker-compose.coolify.yml`, save and
     redeploy. The generated `SERVICE_*` values stay.
   - **Portainer and other panels:** replace the compose in the stack's editor and redeploy it.

   Then check that the new file is in place. This prints its path:

   ```sh
   docker exec <clickhouse> ls /etc/clickhouse-server/config.d/zz-langfuse-logs.xml
   ```

2. See what is left over and how much it holds. This only reads:

   ```sh
   cat > leftover.sql <<'SQL'
   SELECT name, formatReadableSize(total_bytes) AS size FROM system.tables
   WHERE database = 'system' AND engine LIKE '%MergeTree'
     AND (match(name, '_log_[0-9]+$') OR name IN
       ('trace_log', 'text_log', 'metric_log', 'asynchronous_metric_log', 'opentelemetry_span_log'))
   ORDER BY total_bytes DESC
   SQL
   docker exec -i <clickhouse> sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"' < leftover.sql
   ```

3. With the operator's OK, drop each table of that list, and nothing else. Traces live in the `default`
   database, never in `system`. `crash_log_0` and `error_log_0` hold the history from before the change:
   look at them first if this server is being investigated.

   ```sql
   DROP TABLE system.trace_log SYNC SETTINGS max_table_size_to_drop = 0;
   ```

   `SYNC` gives the disk back before the command returns, usually in seconds. Without it ClickHouse keeps
   the files for 8 more minutes. The setting is what lets it drop a table above 50 GB, which it refuses
   by default (code 359).
4. Each remaining table is only renamed when ClickHouse next writes to it. Make it go through all of them
   now, then repeat steps 2 and 3 until the list comes back empty:

   ```sh
   docker exec <clickhouse> sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --query "SYSTEM FLUSH LOGS"'
   ```

   Keep this order when the disk is full: with no space left this command waits 3 minutes and fails, while
   the drops of step 3 still work.
5. Old files in `/var/log/clickhouse-server` beyond the new limit are removed by ClickHouse at the next
   rotation, which can take long at this level. To free that space now, list the rotated files and
   delete them. The logs in use end in `.log` and are not touched:

   ```sh
   docker exec <clickhouse> sh -c 'ls -lh /var/log/clickhouse-server'
   docker exec <clickhouse> sh -c 'rm -f /var/log/clickhouse-server/clickhouse-server.log.*.gz /var/log/clickhouse-server/clickhouse-server.err.log.*.gz'
   ```

## Raw events and container logs: what the template limits

- **Raw events: 30 days.** Langfuse stores the raw body of every ingestion request in the bucket, under
  `events/`, and then writes the trace to ClickHouse. It never deletes the raw file. The `minio` service
  adds one expiration rule for that prefix the first time it starts, unless the bucket already has a rule
  that covers it, and never touches the rules again. Traces stay on the screen after the raw file is gone.
  What is lost is replaying an old trace from it. 30 days is what the
  [Langfuse docs](https://langfuse.com/self-hosting/configuration/scaling#s3--blob-storage-disk-usage)
  suggest for most installs.
- **`media/` never expires.** It is in the same bucket, and expiring it breaks the traces that show those
  files.
- **Another application** that sends to this Langfuse through the legacy `/api/public/ingestion` endpoint
  uses the raw files to join late updates to a record. fazer.ai agents sends OpenTelemetry, which does not.
- **Container logs:** 3 files of 10 MB per service. `docker logs` shows what still fits.

To choose another number of days before the first start, set `LANGFUSE_RAW_EVENTS_DAYS` in the service's
env. `0` keeps the raw events forever. After the first start the rule in the bucket is what counts, and a
restart or a redeploy keeps what you did to it:

```sh
docker exec <minio> mc ilm rule ls langfuse/langfuse
docker exec <minio> mc ilm rule edit --id <id> --expire-days 60 langfuse/langfuse
docker exec <minio> mc ilm rule rm --id <id> langfuse/langfuse
```

### Raw events and container logs of an existing install

Both limits start when the containers are recreated from the new compose. From then on MinIO deletes, in
the background, the raw events that are already older than 30 days, and that cannot be undone. The traces
stay. What is lost is reprocessing an old trace from its raw file. A bucket that already has a rule covering
all of `events/`, even a disabled one, is left as it is, and there the operator's rule sets how long the
files stay. A rule for only part of it (`events/x/`, a tag, a size), or one that does not expire files, does
not count: the 30-day rule is added next to it.

1. Before updating, see how much there is. This only reads. The first number is everything under `events/`,
   the second is how many files are already older than 30 days:

   ```sh
   docker exec <minio> sh -c 'mc alias set langfuse http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null && mc du langfuse/langfuse/events/ && mc find langfuse/langfuse/events/ --older-than 30d | wc -l'
   ```

   And the size of each container log on the server, largest last:

   ```sh
   sudo sh -c 'du -h /var/lib/docker/containers/*/*-json.log | sort -h'
   ```

2. Get the operator's OK. To keep the raw events for longer, or forever (`0`), set
   `LANGFUSE_RAW_EVENTS_DAYS` in the `.env`, or in the panel's env editor, before the next step.
3. Update the compose and recreate every service. In the plain Docker Compose route, from the folder the
   install runs from, where `<template>` is this folder. If you edited the old compose, carry your edits
   over to the new one before the last command. This block recreates every service:

   ```sh
   n=1
   while [ -e "docker-compose.yml.bak.$n" ]; do n=$((n + 1)); done
   b="docker-compose.yml.bak.$n"
   (set -C; : > "$b") && { cat docker-compose.yml >| "$b" || { rm "$b"; false; }; } &&
     cp <template>/docker-compose.yml docker-compose.yml
   docker compose config -q && docker compose up -d --wait
   ```

   Each run keeps a new backup, and the original is the oldest, `docker-compose.yml.bak.1`. If there is a
   `docker-compose.yml.bak` with no number, from an earlier version of this step, it is the original only if
   that step ran once: look inside before you use it. If the backup fails, the compose is not replaced.

   On a slow server the last command can end with `container ... is unhealthy` only because Langfuse took
   long to start. Look at `docker compose ps` until every service that shows a health is `healthy`, and
   repeat the last command.

   With `scripts/stack.py`, Coolify, Portainer and other panels, use the routes of step 1 of "Limit the
   ClickHouse logs of an existing install": they already recreate every service. The containers are new, so
   the old log files go away with the old containers.
4. Check that there is one rule, for `events/` (none if you chose `0`). If it is missing, `docker logs <minio>`
   says why, and the next start of the container tries again:

   ```sh
   docker exec <minio> mc ilm rule ls langfuse/langfuse
   ```

## Wire into fazer.ai agents

Tracing is per-tenant. The agent uses the MCP **`langfuse_connect`** tool: it takes the public key +
secret key + base URL inline, creates the `langfuse` vault credential, and turns tracing on in one call
(`docs/mcp.md`). The equivalent by hand is a `langfuse` vault credential (`POST /v1/vault` with
`kind:"langfuse"`, `value:{publicKey, secretKey}`, `baseUrl:"https://langfuse.example.com"`) then
`PUT /v1/tenant-settings/langfuse {enabled:true, credentialRef:"vault:<id>"}`. The connection test on
the credential checks reachability + auth (Postgres path); the **ingestion** verification above is what
proves traces will land. See `references/05-langfuse.md`.
