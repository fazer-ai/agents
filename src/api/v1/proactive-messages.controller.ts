import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import type { TenantContext } from "@/lib/tenancy";
import {
  ACTION_LABELS_MAX,
  ACTION_RETRY_ATTEMPTS_MAX,
  ACTION_RETRY_ATTEMPTS_MIN,
  ACTION_RETRY_DEFAULT,
  ACTION_RETRY_WINDOW_SECONDS_MAX,
  ACTION_RETRY_WINDOW_SECONDS_MIN,
  ANSWER_WINDOW_HOURS_MAX,
  ANSWER_WINDOW_HOURS_MIN,
  PROACTIVE_OPTIONS_MAX,
  PROACTIVE_TEXT_MAX,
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
  proactiveMessagesInUse,
  updateProactiveDefinition,
} from "@/modules/proactive-messages/service";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.proactiveMessageNotFound', 'Proactive message not found.')
// translate('errors.proactiveInboxNotAgents', 'The inbox is not one of this agent\'s inboxes.')
// translate('errors.proactiveDefinitionChanged', 'This proactive message was changed by someone else since it was read. Load it again and repeat the change.')
// translate('errors.proactiveKeyTaken', 'Another proactive message of this workspace already uses the key "{{key}}".')
// translate('errors.proactiveOptionNoButton', 'Option {{index}} names no quick-reply button of template "{{name}}".')
// translate('errors.proactiveOptionRepeated', 'Two options name button {{index}}.')
// translate('errors.proactiveOptionToolMissing', 'Option {{index}} runs a tool that does not exist in this workspace.')
// translate('errors.proactiveOptionTextMismatch', 'Option {{index}} reads "{{text}}", but that button of the template reads "{{button}}".')
// translate('errors.proactiveOptionTextRepeated', 'Two options read "{{text}}".')
// translate('errors.proactiveOptionTeamOtherAccount', 'Option {{index}} hands over to a team of another Chatwoot account. Send the options again with a team of this inbox\'s account, or without one.')

// translate('errors.proactiveContentOne', 'A proactive message sends either an approved template or a text. Send exactly one of the two.')
// translate('errors.proactiveTextOptions', 'A text has no buttons, so it takes no options.')
// translate('errors.proactiveTextPlaceholder', 'The text has "{{placeholder}}", which is not a field of the data. Write a field as in the example of the text field.')
// translate('errors.proactiveTextNeedsTemplate', 'An official WhatsApp API inbox writes first only with an approved template. Send a template instead of a text.')
// translate('errors.proactiveInboxCannotSend', 'This inbox sends no proactive messages.')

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

const agentBehavior = t.Object(
  {
    type: t.Literal("agent", {
      description:
        "No fixed action: the tap reaches the agent as the customer's answer, with a record of it.",
    }),
  },
  { description: "Left to the agent." },
);

const actionBehavior = t.Object(
  {
    type: t.Literal("action", {
      description:
        "A fixed action: the tool runs with no model turn and the customer gets a fixed text back.",
    }),
    tool: t.Object(
      {
        kind: t.Union([t.Literal("http"), t.Literal("code")], {
          description: "An HTTP tool or a code tool of this workspace.",
        }),
        id: t.String({ description: "The tool's id (BigInt string)." }),
      },
      { description: "The tool the tap runs." },
    ),
    args: t.Optional(
      t.Record(t.String(), t.String(), {
        description:
          "The value of each argument of the tool. `{{data.<field>}}` is replaced by that field of the dispatch data, and a value that is only that placeholder keeps the field's type.",
      }),
    ),
    handoffTeamId: t.Optional(
      t.Union([t.Integer({ minimum: 1 }), t.Null()], {
        description:
          "A Chatwoot team to hand the conversation to after a success. Skipped while a person holds the conversation.",
      }),
    ),
    labels: t.Optional(
      t.Array(t.String(), {
        maxItems: ACTION_LABELS_MAX,
        description:
          "Labels added to the conversation after a success, keeping the ones it has.",
      }),
    ),
    resolve: t.Optional(
      t.Boolean({
        description: "Resolve the conversation after a success.",
      }),
    ),
    // NOTE: no `default` on the fields. Elysia fills it in before the service sees the body, and a field
    // left out of an update has to stay out to keep the stored value.
    retry: t.Optional(
      t.Object(
        {
          enabled: t.Optional(
            t.Boolean({
              description:
                "Call the tool again after a failure a later call may not have (a timeout, a network error, HTTP 408, 429 or 5xx), for any method. The tool's route must be idempotent: every call of one tap carries the same Idempotency-Key header. Default on.",
            }),
          ),
          attempts: t.Optional(
            t.Integer({
              minimum: ACTION_RETRY_ATTEMPTS_MIN,
              maximum: ACTION_RETRY_ATTEMPTS_MAX,
              description: `Calls in all, the first included. Default ${ACTION_RETRY_DEFAULT.attempts}.`,
            }),
          ),
          windowSeconds: t.Optional(
            t.Integer({
              minimum: ACTION_RETRY_WINDOW_SECONDS_MIN,
              maximum: ACTION_RETRY_WINDOW_SECONDS_MAX,
              description: `Seconds from the first call in which a new call may start. Default ${ACTION_RETRY_DEFAULT.windowSeconds}. The pause before each new call is 10 s and doubles, longer when the system sends Retry-After; a call that would start past the window is not made.`,
            }),
          ),
        },
        {
          description:
            "The short retry of a failed call, silent for the customer, with the same arguments. Left out, whole or a field of it: on an update, what the option of the same text has stored. On a new option, on, 3 calls within 60 seconds.",
        },
      ),
    ),
    onFailure: t.Optional(
      t.Object(
        {
          labels: t.Optional(
            t.Array(t.String(), {
              maxItems: ACTION_LABELS_MAX,
              description:
                "Labels added to the conversation after the last failed call, keeping the ones it has.",
            }),
          ),
          handoffTeamId: t.Optional(
            t.Union([t.Integer({ minimum: 1 }), t.Null()], {
              description:
                "A Chatwoot team to hand the conversation to after the last failed call. Skipped while a person holds the conversation.",
            }),
          ),
        },
        {
          description:
            "What happens after the last failed call, besides the failure text, best effort. Left out, whole or a field of it: on an update, what the option of the same text has stored. On a new option, nothing (no labels, no team).",
        },
      ),
    ),
    reply: t.Object(
      {
        success: t.String({
          description: "The text the customer gets when the tool succeeds.",
        }),
        failure: t.String({
          description:
            "The text the customer gets when the tool fails (an error, or an HTTP status outside 2xx).",
        }),
        field: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              "A path into the tool's answer (`a.b.0.c`) whose value is sent instead of the success text. The success text when the field is missing.",
          }),
        ),
      },
      { description: "What the customer receives." },
    ),
  },
  { description: "A fixed action." },
);

const optionSchema = t.Object({
  index: t.Integer({
    minimum: 0,
    maximum: PROACTIVE_OPTIONS_MAX - 1,
    description: "The template button this option is, by position (0-based).",
  }),
  text: t.String({ description: "The button's text." }),
  behavior: t.Optional(
    t.Union([agentBehavior, actionBehavior], {
      description:
        "What a tap on this option runs. Default `agent`. Each option runs its action at most once per dispatch.",
    }),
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
        "One of the agent's inboxes (BigInt string). It decides what the message is: an official WhatsApp API inbox sends an approved `template`, the others a `text` (`GET /inboxes` says which).",
    }),
  ),
  description: t.Optional(
    t.String({
      description:
        "What this message is and how to act on replies. The agent reads it in the send record.",
    }),
  ),
  template: t.Optional(
    t.Union([templateSchema, t.Null()], {
      description:
        "The approved template, for an inbox that sends one. Sending it clears `text`.",
    }),
  ),
  text: t.Optional(
    t.Union([t.String({ maxLength: PROACTIVE_TEXT_MAX }), t.Null()], {
      description:
        "The text, for an inbox that sends one. `{{data.<field>}}` is replaced by that field of the dispatch data, and every field named is required on the dispatch. Sending it clears `template` and `options`.",
    }),
  ),
  options: t.Optional(
    t.Array(optionSchema, {
      description: "One per template quick-reply button. None for a text.",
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

const updateBody = t.Composite([
  writeBody,
  t.Object({
    expectedUpdatedAt: t.Optional(
      t.String({
        format: "date-time",
        description:
          "The `updatedAt` the caller read (ISO). When the stored one is another, nothing is written and the answer is 409. Left out, the fields sent are written over whatever is stored.",
      }),
    ),
  }),
]);

const CREATE_REQUIRED = ["key", "name", "inboxId"] as const;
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
        "List an agent's inboxes with what each sends (`content`: an approved template, a text, or null for none), who a text reaches (`textReach`), whether writing first risks a ban (`banRisk`), and its templates.",
      ),
      query: agentQuery,
      response: errors(400, 401, 403, 404, 422),
    },
  )
  .get(
    "/in-use",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      inUse: await proactiveMessagesInUse(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Tell whether proactive messages are in use",
        "Whether the workspace has at least one proactive message definition, in any agent.",
      ),
      response: errors(400, 401, 403, 404),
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
        "Register a proactive message on an agent, with either a `template` or a `text`. The key must be unique in the workspace.",
      ),
      body: createBody,
      response: errors(400, 401, 403, 404, 409, 422),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => {
      const { expectedUpdatedAt, ...patch } = body;
      return {
        instance: instanceIdentity,
        proactiveMessage: await updateProactiveDefinition(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          patch as ProactiveDefinitionPatch,
          {},
          expectedUpdatedAt
            ? { expectedUpdatedAt: new Date(expectedUpdatedAt) }
            : {},
        ),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update proactive message",
        "Change a proactive message definition. Fields left out keep their value.",
      ),
      params: idParams,
      body: updateBody,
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
        "The definition's recent dispatches, newest first, with status, the reason one stopped and each tap on its options with its outcome.",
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
