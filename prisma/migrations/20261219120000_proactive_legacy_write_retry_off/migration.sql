-- A fixed action saved before the retry existed holds no `retry`, and reads back with the default,
-- which is on (docs/proactive-messages.md, "When the tool fails"). For a tool that changes data that
-- would be a silent change: a route that was called once, and never had to be idempotent, would be
-- called again after a 5xx or a timeout, and could book twice. So an option stored without `retry`
-- whose HTTP tool is not a GET gets the retry written off, until its operator turns it on. A GET
-- keeps the default, and so does a code tool (it is retried only when the sandbox never ran it). An
-- option whose tool is gone keeps the default too: it fails the same way on every call.
--
-- FORCE ROW LEVEL SECURITY binds the table owner, so both tables are lifted for the update and put
-- back, inside the file's own transaction.
BEGIN;

ALTER TABLE "proactive_message_definitions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "tool_definitions" NO FORCE ROW LEVEL SECURITY;

UPDATE "proactive_message_definitions" AS d
SET "options" = (
  SELECT jsonb_agg(
    CASE
      WHEN o -> 'behavior' ->> 'type' = 'action'
        AND NOT (o -> 'behavior' ? 'retry')
        AND o -> 'behavior' -> 'tool' ->> 'kind' = 'http'
        AND EXISTS (
          SELECT 1 FROM "tool_definitions" AS t
          WHERE t."tenant_id" = d."tenant_id"
            AND t."id"::text = o -> 'behavior' -> 'tool' ->> 'id'
            AND upper(t."method") <> 'GET'
        )
      THEN jsonb_set(o, '{behavior,retry}', '{"enabled": false, "attempts": 3, "windowSeconds": 60}'::jsonb)
      ELSE o
    END
    ORDER BY e.ord
  )
  FROM jsonb_array_elements(d."options") WITH ORDINALITY AS e(o, ord)
)
WHERE jsonb_typeof(d."options") = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(d."options") AS x(o)
    WHERE o -> 'behavior' ->> 'type' = 'action' AND NOT (o -> 'behavior' ? 'retry')
  );

ALTER TABLE "tool_definitions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "proactive_message_definitions" FORCE ROW LEVEL SECURITY;

COMMIT;
