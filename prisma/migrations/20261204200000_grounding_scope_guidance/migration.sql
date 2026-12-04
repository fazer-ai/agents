-- The factual-grounding reviewer's instructions are split into a fixed core with no domain examples
-- and a per-agent business scope, `guardrails.factualGrounding.scopeGuidance` (issue #1948). An
-- agent with no scope text is reviewed under a generic one. The previous core carried examples of an
-- online store (the orders area, signing in, transferring a purchase, the checkout page), and the
-- agents tuned on it keep reading them: this file writes that text into their scope field, so their
-- reviews do not change on upgrade. The operator can edit or clear it on the Guardrails tab.
--
-- WHO GETS IT: every agent that stores a `factualGrounding` object, the ones where the check was ever
-- configured or saved from the Guardrails tab. An agent without one never ran the check and has no
-- tuned behaviour to keep, so it starts on the generic scope. Only that nested object is written:
-- no agent gains a top-level block, so a later write that replaces the bag without naming
-- `guardrails` is answered exactly as before. A row that already names `scopeGuidance` is left
-- alone, and the WHERE makes a second run a no-op.
--
-- The text below is the previous core's general-guidance rule, with the two store examples the core
-- no longer carries (buying for someone the sources exclude, the checkout page). It is under
-- GROUNDING_SCOPE_MAX (src/modules/agents/text-caps.ts), and it holds no semicolon, which the
-- migration test splits statements on.
--
-- `updated_at` moves on every row written: an editor opened before the upgrade sends the block it
-- loaded, with no scope, and the stale-save check answers it with a conflict instead of letting the
-- save drop the rule.
--
-- One transaction, because the RLS lift below must not outlive a failure: FORCE ROW LEVEL SECURITY
-- binds the table owner too, so the UPDATE would otherwise reach zero rows.
-- `tests/prisma/grounding-scope-guidance-migration.test.ts` asks for this file by name.

BEGIN;

ALTER TABLE "agents" NO FORCE ROW LEVEL SECURITY;

UPDATE "agents"
SET "updated_at" = NOW(),
    "settings" = jsonb_set(
  "settings",
  '{guardrails,factualGrounding,scopeGuidance}',
  to_jsonb('General guidance about how the service or platform works, the same for every product or offer, is not an in-scope claim: where something is found in the customer''s account (the orders area, the order details, the confirmation e-mail), how to sign in, activate the account or recover access, how to buy, use, open, download, transfer or return a purchase, how a product page and the purchase flow work (choosing among the options shown there, no outside link is needed), that purchases are made on the site or app and not in this chat, that prices, rules and conditions are set by the business or provider of the offer and cannot be changed in this conversation. In-scope facts are about a specific product, plan or offer. Saying the customer can buy a given quantity, or buy for a given person, is not general guidance: it is availability and eligibility, in scope, and advice to buy for someone the SOURCES exclude is a contradiction. The checkout page is not a SOURCE: saying it shows or does not show something, when no result describes it, is unsupported. General guidance becomes in scope when the SOURCES of this review address that very point and say something different or narrower.'::text)
)
WHERE jsonb_typeof("settings" #> '{guardrails,factualGrounding}') = 'object'
  AND NOT ("settings" #> '{guardrails,factualGrounding}') ? 'scopeGuidance';

ALTER TABLE "agents" FORCE ROW LEVEL SECURITY;

COMMIT;
