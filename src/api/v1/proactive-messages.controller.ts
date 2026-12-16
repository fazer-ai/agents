import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  ANSWER_WINDOW_HOURS_MAX,
  ANSWER_WINDOW_HOURS_MIN,
  PROACTIVE_OPTIONS_MAX,
  type ProactiveDefinitionPatch,
  type ProactiveDefinitionWrite,
} from "@/modules/proactive-messages/definition";
import {
  createProactiveDefinition,
  DISPATCH_LIST_MAX,
  deleteProactiveDefinition,
  getProactiveDefinition,
  listProactiveDefinitions,
  listProactiveDispatches,
  listProactiveInboxes,
  updateProactiveDefinition,
} from "@/modules/proactive-messages/service";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.proactiveMessageNotFound', 'Proactive message not found.')
// translate('errors.proactiveInboxNotAgents', 'The inbox is not one of this agent\'s inboxes.')
// translate('errors.proactiveDefinitionChanged', 'This proactive message was changed by someone else since it was read. Load it again and repeat the change.')
// translate('errors.proactiveKeyTaken', 'Another proactive message of this workspace already uses the key "{{key}}".')
// translate('errors.proactiveOptionNoButton', 'Option {{index}} names no quick-reply button of template "{{name}}".')
// translate('errors.proactiveOptionRepeated', 'Two options name button {{index}}.')

// Proactive message definitions (docs/proactive-messages.md): what an external system fires by key
// through the GENERIC receptor, per agent. TENANT_ADMIN.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

const templateSchema = t.Object({
  name: t.String({ description: "The approved template's name." }),
  language: t.String({ description: "The template's language, e.g. pt_BR." }),
  category: t.String({
    description: "The template's category (MARKETING, UTILITY).",
  }),
  bodyFields: t.Optional(
    t.Array(t.String(), {
      description:
        "For each body variable, in order, the field of the dispatch data that fills it.",
    }),
  ),
  headerFields: t.Optional(
    t.Array(t.String(), {
      description:
        "For each header variable, in order, the data field that fills it.",
    }),
  ),
  buttonFields: t.Optional(
    t.Array(t.String(), {
      description:
        "One per template button, in order: the data field that ends a dynamic URL button, empty for a button that takes nothing.",
    }),
  ),
});

const optionSchema = t.Object({
  index: t.Integer({
    minimum: 0,
    maximum: PROACTIVE_OPTIONS_MAX - 1,
    description: "The template button this option is, by position (0-based).",
  }),
  text: t.String({ description: "The button's text." }),
  behavior: t.Optional(
    t.Object(
      {
        type: t.Literal("agent", {
          description:
            "What a tap runs. `agent`: no fixed action, the tap reaches the agent as the customer's answer.",
        }),
      },
      { description: "What a tap on this option runs." },
    ),
  ),
});

const writeBody = t.Object({
  key: t.Optional(
    t.String({
      description:
        "What the external system sends as `message`. Unique in the workspace, letters, digits, `_`, `.` and `-`.",
    }),
  ),
  name: t.Optional(t.String({ description: "Name shown in the console." })),
  inboxId: t.Optional(
    t.String({
      description:
        "One of the agent's inboxes (BigInt string). Only an official WhatsApp API inbox can send.",
    }),
  ),
  description: t.Optional(
    t.String({
      description:
        "What this message is and how to act on replies. The agent reads it in the send record.",
    }),
  ),
  template: t.Optional(templateSchema),
  options: t.Optional(
    t.Array(optionSchema, {
      description: "One per template quick-reply button.",
    }),
  ),
  answerWindowHours: t.Optional(
    t.Integer({
      minimum: ANSWER_WINDOW_HOURS_MIN,
      maximum: ANSWER_WINDOW_HOURS_MAX,
      description:
        "How long a reply still counts as an answer to a dispatch, in hours. Default 168 (7 days).",
    }),
  ),
});

const CREATE_REQUIRED = ["key", "name", "inboxId", "template"] as const;
const createBody = t.Composite([
  t.Omit(writeBody, CREATE_REQUIRED),
  t.Required(t.Pick(writeBody, CREATE_REQUIRED)),
  t.Object({
    agentId: t.String({
      description: "The agent the definition belongs to (BigInt string).",
    }),
  }),
]);

const idParams = t.Object({
  id: t.String({ description: "Proactive message id (BigInt string)." }),
});
const agentQuery = t.Object({
  agentId: t.String({ description: "Agent id (BigInt string)." }),
});

export const proactiveMessagesController = new Elysia({
  prefix: "/v1/proactive-messages",
  tags: ["Resources"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext, query }) => ({
      instance: instanceIdentity,
      proactiveMessages: await listProactiveDefinitions(
        ctxOrThrow(tenantContext),
        requireDbId(query.agentId, "agentId"),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List proactive messages",
        "List an agent's proactive message definitions.",
      ),
      query: agentQuery,
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/inboxes",
    async ({ tenantContext, query }) => ({
      instance: instanceIdentity,
      inboxes: await listProactiveInboxes(
        ctxOrThrow(tenantContext),
        requireDbId(query.agentId, "agentId"),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List proactive message inboxes",
        "List an agent's inboxes with whether each can send an approved template, and its templates.",
      ),
      query: agentQuery,
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      proactiveMessage: await getProactiveDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get proactive message",
        "Fetch a proactive message definition.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => {
      const { agentId, ...input } = body;
      return {
        instance: instanceIdentity,
        proactiveMessage: await createProactiveDefinition(
          ctxOrThrow(tenantContext),
          requireDbId(agentId, "agentId"),
          input as ProactiveDefinitionWrite,
        ),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create proactive message",
        "Register a proactive message on an agent. The key must be unique in the workspace.",
      ),
      body: createBody,
      response: errors(400, 401, 403, 404, 409, 422),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      proactiveMessage: await updateProactiveDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as ProactiveDefinitionPatch,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update proactive message",
        "Change a proactive message definition. Fields left out keep their value.",
      ),
      params: idParams,
      body: writeBody,
      response: errors(400, 401, 403, 404, 409, 422),
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params }) => {
      await deleteProactiveDefinition(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      );
      return { instance: instanceIdentity, ok: true as const };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete proactive message",
        "Delete a proactive message definition. Its dispatches stay, with the key they were fired with.",
      ),
      params: idParams,
      response: errors(400, 401, 403, 404),
    },
  )
  .get(
    "/:id/dispatches",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      dispatches: await listProactiveDispatches(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        query.limit ?? 20,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List proactive message dispatches",
        "The definition's recent dispatches, newest first, with status and the reason one stopped.",
      ),
      params: idParams,
      query: t.Object({
        limit: t.Optional(
          t.Integer({
            minimum: 1,
            maximum: DISPATCH_LIST_MAX,
            description: "How many to return. Default 20.",
          }),
        ),
      }),
      response: errors(400, 401, 403, 404, 422),
    },
  );
