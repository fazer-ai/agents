-- The family of a refresh token, and its link to the successor: a replay revokes a whole family, and
-- the reuse and replay log walks the chain back through rotated_to. Built concurrently, since refresh
-- tokens are written while the previous image still serves (.claude/rules/prisma.md); the drop first
-- lets a redeploy rebuild what an interrupted build left invalid. Additive: one index.
DROP INDEX IF EXISTS "mcp_oauth_refresh_tokens_family_id_rotated_to_idx";
CREATE INDEX CONCURRENTLY "mcp_oauth_refresh_tokens_family_id_rotated_to_idx" ON "mcp_oauth_refresh_tokens"("family_id", "rotated_to");
