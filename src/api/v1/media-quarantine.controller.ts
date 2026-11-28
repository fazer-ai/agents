import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  listMediaQuarantines,
  releaseMediaQuarantine,
} from "@/modules/media-quarantine/service";

// Media quarantine (docs/media-quarantine.md): the contacts whose files no longer go to any vision
// provider after a read raised a child-safety signal. Listing is for every member; releasing is the
// administrator's, on the audit trail. There is no route that turns the guard off: it has no setting.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

// The list's query. Exported so a test can read what an omitted `includeReleased` arrives as: the
// default is the quarantines in force, never the released ones.
export const LIST_QUERY = t.Object({
  includeReleased: t.Optional(
    t.UnionEnum(["false", "true"], {
      default: "false",
      description:
        "`true` lists released episodes too. By default only the quarantines in force.",
    }),
  ),
  before: t.Optional(
    t.String({
      description:
        "The `nextBefore` of the previous page: lists the older episodes.",
    }),
  ),
});

export const mediaQuarantineController = new Elysia({
  prefix: "/v1/media-quarantines",
  tags: ["Conversations"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext, query }) => ({
      instance: instanceIdentity,
      ...(await listMediaQuarantines(ctxOrThrow(tenantContext), {
        includeReleased: query.includeReleased === "true",
        before:
          query.before === undefined ? undefined : requireDbId(query.before),
      })),
    }),
    {
      query: LIST_QUERY,
      detail: doc(
        "List media quarantines",
        "The contacts whose files are not sent to any vision provider, newest first, 100 per page (`nextBefore` asks for the next one): when, which signal (`provider_refusal`, `provider_safety_block`, `model_sentinel`), and the conversation, message and attachment it came from. A signal is a suspicion, not a confirmed detection. No content is ever stored or returned.",
      ),
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .post(
    "/:id/release",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      quarantine: await releaseMediaQuarantine(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      params: t.Object({
        id: t.String({
          description: "The quarantine's id, as the list returns it.",
        }),
      }),
      detail: doc(
        "Release a media quarantine",
        "Lifts the quarantine: the contact's next file is read again. Recorded on the audit trail. On an episode already released it changes nothing.",
      ),
      response: errors(400, 401, 403, 404),
    },
  );
