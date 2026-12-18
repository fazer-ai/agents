-- The family of a refresh token, and its link to the successor: a replay revokes a whole family, and
-- the reuse and replay log walks the chain back through rotated_to. Additive: one index, nothing
-- existing is touched.
BEGIN;

CREATE INDEX "mcp_oauth_refresh_tokens_family_id_rotated_to_idx" ON "mcp_oauth_refresh_tokens"("family_id", "rotated_to");

COMMIT;
