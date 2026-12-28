import { Elysia, t } from "elysia";
import {
  binaryResponse,
  doc,
  errors,
  successResponses,
} from "@/api/lib/openapi";
import { tRanged } from "@/api/lib/ranged";
import { uploadedFile } from "@/api/lib/uploaded-file";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import config from "@/config";
import {
  ForbiddenError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import { TEMPLATE_MESSAGE_MAX } from "@/modules/agents/text-caps";
import { testLangfuseConnection } from "@/modules/analytics/langfuse-test";
import { APPROVAL_LINK_TEMPLATE_MAX } from "@/modules/documents/approval-link";
import {
  clearCompanyLogo,
  LOGO_CONTENT_TYPE,
  LOGO_MAX_BYTES,
  logoExtOf,
  readCompanyLogo,
  setCompanyLogo,
} from "@/modules/documents/company";
import {
  PRICE_OVERRIDE_PROVIDERS,
  PRICE_OVERRIDE_RATE_MAX,
  PRICE_OVERRIDES_MAX,
} from "@/modules/pricing/overrides";
import {
  getProactiveBreakerStatus,
  resumeProactiveBreaker,
} from "@/modules/proactive-breaker/service";
import { FIXED_LIMIT_RANGE } from "@/modules/proactive-breaker/settings";
import { spendCeilingUsage } from "@/modules/spend-ceiling/service";
import { SPEND_CEILING_RANGES } from "@/modules/spend-ceiling/settings";
import {
  getTenantSettings,
  LANGFUSE_SAMPLE_RATE_RANGE,
  type LangfuseSettings,
  updateApprovalLink,
  updateCompanySettings,
  updateEmbeddingSettings,
  updateLangfuse,
  updatePriceOverrides,
  updateProactiveBreakerSettings,
  updateSpendCeiling,
} from "@/modules/tenant-settings/service";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.invalidApprovalLinkTemplate', "The approval link must be a full address starting with https:// or http://, with {id} where the request's id goes.")
// translate('errors.invalidCredentialKind', 'This setting requires a credential of kind {{kind}}.')

// Per-tenant feature settings (TENANT_ADMIN). Embedding (provider/model/credential for RAG) and
// Langfuse (tracing) configs live in Tenant.settings. Secret VALUES are never returned. The langfuse
// credential is a vault entry (kind `langfuse`); this endpoint only stores the reference. GET exposes `credentialRef` (the picker needs it to show the selection).

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// translate('errors.invalidPriceOverride', 'Price row {{row}} is not valid: {{reason}}')
// translate('errors.priceOverrideModelRequired', 'model: a model name is required for this provider')
// translate('errors.priceOverrideDuplicate', 'model: duplicate provider and model')
// translate('errors.priceOverrideValidatorSaid', '{{field}}: the validator answered "{{detail}}"')
function rateField(what: string) {
  return t.Number({
    minimum: 0,
    maximum: PRICE_OVERRIDE_RATE_MAX,
    description: `USD per million tokens: ${what}`,
  });
}

/**
 * The Langfuse block as GET and PUT return it, with the deployment's rate beside the tenant's so the
 * console can show what an empty rate follows.
 */
export function langfuseView(langfuse: LangfuseSettings) {
  return {
    enabled: langfuse.enabled,
    credentialRef: langfuse.credentialRef,
    sendContent: langfuse.sendContent,
    debug: langfuse.debug,
    sampleRate: langfuse.sampleRate,
    defaultSampleRate: config.langfuse.sampleRate,
  };
}

export const tenantSettingsController = new Elysia({
  prefix: "/v1/tenant-settings",
  tags: ["Settings"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext }) => {
      const {
        embedding,
        langfuse,
        company,
        spendCeiling,
        priceOverrides,
        approvalLink,
      } = await getTenantSettings(ctxOrThrow(tenantContext));
      return {
        instance: instanceIdentity,
        embedding,
        company,
        approvalLink,
        spendCeiling,
        priceOverrides,
        langfuse: langfuseView(langfuse),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get tenant settings",
        "Returns the tenant's embedding, Langfuse, company-profile, approval-link and token-ceiling settings.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .put(
    "/embedding",
    async ({ tenantContext, body }) => {
      const embedding = await updateEmbeddingSettings(
        ctxOrThrow(tenantContext),
        body,
      );
      return { instance: instanceIdentity, embedding };
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        provider: t.Optional(
          t.Union([t.Literal("openai"), t.Literal("openai_compatible")], {
            description: "Embedding provider.",
          }),
        ),
        model: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 200,
            description: "Embedding model name.",
          }),
        ),
        credentialRef: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Vault reference (`vault:<id>`, from GET /v1/vault) for the provider key. Never the secret itself, and never an entry name; null clears it.",
          }),
        ),
        baseURL: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "Base URL for openai_compatible providers (null clears it).",
          }),
        ),
      }),
      detail: doc(
        "Update embedding settings",
        "Updates the tenant's RAG embedding configuration.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .put(
    "/langfuse",
    async ({ tenantContext, body }) => {
      const langfuse = await updateLangfuse(ctxOrThrow(tenantContext), body);
      return {
        instance: instanceIdentity,
        langfuse: langfuseView(langfuse),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        enabled: t.Optional(
          t.Boolean({ description: "Whether Langfuse tracing is enabled." }),
        ),
        credentialRef: t.Optional(
          t.Nullable(
            t.String({
              description:
                "Vault reference (`vault:<id>`, from GET /v1/vault) for the Langfuse credential. Never the secret itself, and never an entry name; null clears it.",
            }),
          ),
        ),
        sendContent: t.Optional(
          t.Boolean({
            description: "Whether message content is sent to Langfuse.",
          }),
        ),
        debug: t.Optional(
          t.Boolean({
            description:
              "Debug mode: also send the full tool schemas to every trace (heavy; tool names are always sent).",
          }),
        ),
        sampleRate: t.Optional(
          t.Nullable(
            tRanged(LANGFUSE_SAMPLE_RATE_RANGE, {
              description:
                "Share of turns traced, from 0 to 1. A turn is traced whole or not at all. null follows the deployment's LANGFUSE_SAMPLE_RATE (returned as defaultSampleRate).",
            }),
          ),
        ),
      }),
      detail: doc(
        "Update Langfuse settings",
        "Updates the tenant's Langfuse tracing configuration.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/spend-ceiling/usage",
    async ({ tenantContext }) => {
      return {
        instance: instanceIdentity,
        ...(await spendCeilingUsage({ ctx: ctxOrThrow(tenantContext) })),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get spend-ceiling usage",
        "Dollars spent this calendar month per traffic source, as the usage ledger priced the calls, against the ceiling, with when the figure was refreshed, whether the poll is failing and the unpriced calls by model. Both sources answer with or without a ceiling, so whoever picks one sees the number.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .put(
    "/spend-ceiling",
    async ({ tenantContext, body }) => {
      const spendCeiling = await updateSpendCeiling(
        ctxOrThrow(tenantContext),
        body,
      );
      return { instance: instanceIdentity, spendCeiling };
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        enabled: t.Optional(
          t.Boolean({ description: "Whether the spend ceiling is enforced." }),
        ),
        monthlyInboxUsd: t.Optional(
          tRanged(SPEND_CEILING_RANGES.monthlyUsd, {
            description:
              "Dollars (USD, as the usage ledger prices the month's calls) allowed per calendar month for customer traffic, rounded to the cent. 0 = no ceiling on this half.",
          }),
        ),
        monthlyPlaygroundUsd: t.Optional(
          tRanged(SPEND_CEILING_RANGES.monthlyUsd, {
            description:
              "The same, for playground traffic. Kept apart so testing cannot silence the agent for customers.",
          }),
        ),
        monthlyClientUsd: t.Optional(
          tRanged(SPEND_CEILING_RANGES.monthlyUsd, {
            description:
              "The same, for client channel traffic (the users of host applications that embed the agent). Kept apart so a host cannot silence the agent for the inbox, or the other way round.",
          }),
        ),
        overCeilingMessage: t.Optional(
          t.Union([t.String({ maxLength: TEMPLATE_MESSAGE_MAX }), t.Null()], {
            description:
              "What the customer is told when a turn is refused. null says nothing.",
          }),
        ),
        handoffEnabled: t.Optional(
          t.Boolean({
            description:
              "Whether a refused conversation is opened for humans to pick up.",
          }),
        ),
        noticeCooldownSeconds: t.Optional(
          tRanged(SPEND_CEILING_RANGES.noticeCooldownSeconds, {
            description:
              "Cooldown on the customer copy and the operator note. Never on the verdict, which is evaluated every message.",
          }),
        ),
        warnAtPercent: t.Optional(
          tRanged(SPEND_CEILING_RANGES.warnAtPercent, {
            description:
              "Warn through the alert channels once usage crosses this percentage of a ceiling. 0 = no warning.",
          }),
        ),
      }),
      detail: doc(
        "Update token-ceiling settings",
        "Updates the tenant's monthly spend ceiling.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/proactive-breaker",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      proactiveBreaker: await getProactiveBreakerStatus(
        ctxOrThrow(tenantContext),
      ),
    }),
    {
      detail: doc(
        "Get the proactive breaker",
        "The account-wide breaker for proactive messages: its mode (`auto`, `fixed` or `off`), the limit in force and the peak an automatic one came from, the messages counted now and whether it is tripped, since when and at what count. Every member can read it, because the console shows a banner on every page while it is tripped.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .put(
    "/proactive-breaker",
    async ({ tenantContext, body }) => {
      const ctx = ctxOrThrow(tenantContext);
      await updateProactiveBreakerSettings(ctx, body);
      return {
        instance: instanceIdentity,
        proactiveBreaker: await getProactiveBreakerStatus(ctx),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        mode: t.Optional(
          t.Union([t.Literal("auto"), t.Literal("fixed"), t.Literal("off")], {
            description:
              "`auto`: 3x the account's largest 24h proactive volume of the last 30 days, never below 1,000. `fixed`: the `limit` below. `off`: no breaker.",
          }),
        ),
        limit: t.Optional(
          t.Union([
            tRanged(FIXED_LIMIT_RANGE, {
              description:
                "Proactive messages per 24 hours for the whole account, used when `mode` is `fixed` and kept otherwise.",
            }),
            t.Null(),
          ]),
        ),
      }),
      detail: doc(
        "Set the proactive breaker",
        "Changes the breaker's mode or fixed limit. Changing the limit does not reopen a tripped breaker; resume does.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/proactive-breaker/resume",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      proactiveBreaker: await resumeProactiveBreaker(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Resume proactive messages",
        "Reopens a tripped breaker. The count toward the limit starts again from zero. On an open breaker it changes nothing.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .put(
    "/price-overrides",
    async ({ tenantContext, body }) => {
      const priceOverrides = await updatePriceOverrides(
        ctxOrThrow(tenantContext),
        body.overrides,
      );
      return { instance: instanceIdentity, priceOverrides };
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        overrides: t.Array(
          t.Object({
            provider: t.UnionEnum([...PRICE_OVERRIDE_PROVIDERS], {
              description:
                "The model's provider, as the agent's model config names it.",
            }),
            model: t.String({
              maxLength: 200,
              description:
                "The model id as the provider names it. Empty only for a single-model openai-compatible server.",
            }),
            input: rateField("Input tokens not served from the cache."),
            output: rateField("Output tokens, reasoning included."),
            cachedInput: t.Optional(
              rateField("Input tokens served from the provider's cache."),
            ),
            cacheWrite: t.Optional(
              rateField("Input tokens written to the provider's cache."),
            ),
          }),
          { maxItems: PRICE_OVERRIDES_MAX },
        ),
      }),
      detail: doc(
        "Replace the tenant's model prices",
        "Replaces the tenant's own prices for model calls (USD per million tokens). A call whose provider and model match one is priced with it instead of the price table, from the next call on; rows already written keep their price.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/langfuse/test",
    async ({ tenantContext, body }) => {
      // Enforce TENANT_ADMIN + a tenant target, then probe with the supplied (unsaved) keys. The
      // outcome (ok / invalid_credentials / unreachable) is returned as data, not thrown.
      ctxOrThrow(tenantContext);
      return testLangfuseConnection({
        publicKey: body.publicKey,
        secretKey: body.secretKey,
        baseUrl: body.baseUrl ?? null,
      });
    },
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        publicKey: t.String({
          minLength: 1,
          description: "Langfuse public key (pk-lf-...).",
        }),
        secretKey: t.String({
          minLength: 1,
          description: "Langfuse secret key (sk-lf-...).",
        }),
        baseUrl: t.Optional(
          t.Union([t.String(), t.Null()], {
            description: "Instance base URL (defaults to Langfuse Cloud).",
          }),
        ),
      }),
      detail: doc(
        "Test Langfuse connection",
        "Probes the Langfuse instance with the supplied keys without saving them.",
      ),
      response: errors(400, 401, 403, 422),
    },
  )
  .put(
    "/approval-link",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      approvalLink: await updateApprovalLink(ctxOrThrow(tenantContext), body),
    }),
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        mode: t.Union(
          [t.Literal("console"), t.Literal("custom"), t.Literal("none")],
          {
            description:
              "Where the link at the end of an approval request's private note points: `console` (the request's page in this console, the default), `custom` (urlTemplate) or `none` (the note carries no link; it is still written).",
          },
        ),
        urlTemplate: t.Optional(
          t.String({
            maxLength: APPROVAL_LINK_TEMPLATE_MAX,
            description:
              "For `custom`: a full https:// or http:// address with `{id}` where the request's id goes, e.g. `https://app.example.com/documents?approval={id}`. Empty with `custom` stores `console`. Absent keeps the saved template, so `{mode}` alone switches the mode.",
          }),
        ),
      }),
      detail: doc(
        "Set the approval note link",
        "Sets where the link in an approval request's Chatwoot private note points. Applies to the next note written, including notes about requests opened before the change.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .put(
    "/company",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      company: await updateCompanySettings(ctxOrThrow(tenantContext), body),
    }),
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        name: t.Optional(
          t.String({
            maxLength: 200,
            description: "Legal or trading name printed on issued documents.",
          }),
        ),
        document: t.Optional(
          t.String({
            maxLength: 40,
            description: "Tax id printed on issued documents (CNPJ/CPF/VAT).",
          }),
        ),
        address: t.Optional(
          t.String({ maxLength: 300, description: "Postal address." }),
        ),
        phone: t.Optional(
          t.String({ maxLength: 40, description: "Contact phone." }),
        ),
        email: t.Optional(
          t.String({ maxLength: 200, description: "Contact email." }),
        ),
        website: t.Optional(
          t.String({ maxLength: 200, description: "Website." }),
        ),
      }),
      detail: doc(
        "Update company profile",
        "Updates the letterhead the tenant's issued documents carry.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/company/logo",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      company: await setCompanyLogo(
        ctxOrThrow(tenantContext),
        uploadedFile(body.file),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      body: t.Object({
        file: t.File({
          maxSize: LOGO_MAX_BYTES,
          description:
            "Letterhead logo. PNG or JPEG only — the PDF renderer decodes neither WebP nor SVG.",
        }),
      }),
      detail: doc(
        "Upload company logo",
        "Stores the letterhead logo used by document templates whose header shows one.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .delete(
    "/company/logo",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      company: await clearCompanyLogo(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Remove company logo",
        "Clears the letterhead logo; documents fall back to a typographic header.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .get(
    "/company/logo",
    async ({ tenantContext, set }) => {
      const ctx = ctxOrThrow(tenantContext);
      const { company } = await getTenantSettings(ctx);
      const logo = await readCompanyLogo(company);
      if (!logo) {
        set.status = 404;
        throw new NotFoundError("logo not found", "errors.logoNotFound");
      }
      const ext = logoExtOf(company.logoKey ?? "") ?? "png";
      return new Response(new Uint8Array(logo.data), {
        headers: {
          "Content-Type": LOGO_CONTENT_TYPE[ext],
          // NOTE: not stored at all. `logoVersion` (a millisecond timestamp) can collide across
          // tenants, `private` does not separate tenants inside ONE browser, and `Vary: X-Tenant-Id`
          // only helps a SUPER_ADMIN (nobody else sends the header, so after signing into another
          // tenant the cache would replay the previous tenant's logo). A refetch per remount is cheap.
          "Cache-Control": "private, no-store",
        },
      });
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: {
        ...doc(
          "Download company logo",
          "Streams the tenant's letterhead logo.",
        ),
        ...successResponses({
          200: binaryResponse("The logo's bytes.", ["image/png", "image/jpeg"]),
        }),
      },
      response: errors(401, 403, 404),
    },
  );
