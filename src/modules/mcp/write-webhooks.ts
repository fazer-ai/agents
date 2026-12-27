import type {
  InboundAuthStrategy,
  PrismaClient,
} from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { redactEndpoint } from "@/modules/audit/projection";
import { sendAlertChannelTest } from "@/modules/flowlog/channel-test";
import {
  assertAlertChannelWritable,
  assertAlertEvents,
  assertExcludedAgents,
  createAlertChannel,
  deleteAlertChannel,
  listAlertChannels,
  updateAlertChannel,
} from "@/modules/flowlog/channels";
import {
  type CalendarSwitchDeps,
  planCalendarSwitch,
  switchCalendarIntegration,
} from "@/modules/integrations/calendar-switch";
import { isKnownCatalogType } from "@/modules/integrations/catalog";
import type { CalendarType } from "@/modules/integrations/google-calendar-paths";
import {
  assertFetchBackTool,
  assertIntegrationCreatable,
  assertIntegrationWritable,
  createIntegrationInstance,
  deleteIntegrationInstance,
  getIntegrationInstance,
  updateIntegrationInstance,
} from "@/modules/integrations/service";
import {
  getWebhookDelivery,
  requeueWebhookDelivery,
} from "@/modules/webhooks/outbound/deliveries";
import { isSubscribableEvent } from "@/modules/webhooks/outbound/events";
import type { WebhookHeaderInput } from "@/modules/webhooks/outbound/headers";
import {
  WEBHOOK_ATTEMPTS_DEFAULT,
  WEBHOOK_RETRY_WINDOW_MINUTES_DEFAULT,
} from "@/modules/webhooks/outbound/limits";
import {
  assertWebhookSubscriptionCreatable,
  assertWebhookSubscriptionUpdatable,
  createWebhookSubscription,
  deleteWebhookSubscription,
  listWebhookSubscriptions,
  resumeWebhookSubscription,
  updateWebhookSubscription,
} from "@/modules/webhooks/outbound/subscriptions";
import { sendWebhookTest } from "@/modules/webhooks/outbound/test";
import { integrationsUrl } from "./console-links";
import type { VerifiedToken } from "./oauth/tokens";
import {
  diffFields,
  err,
  gate,
  ok,
  parseMcpId,
  resolveSecretRef,
  resolveSecretValue,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP webhook + alert + integration write tools. These register EXTERNAL destinations (the
// outbound worker has SSRF/HMAC; the alert/integration URLs are operator-supplied). Secrets travel by
// reference: webhook/integration signing secrets are vault NAMES (resolveSecretRef → vault:<id>), the
// token-bearing alert URL is a vault NAME (resolveSecretValue → plaintext, server-side only), and a
// generated integration route token is NOT returned raw — the tool returns a console URL to reveal it.

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

// ── outbound webhooks ──

// One extra header as the tool takes it: a literal `value`, or `secret_ref` naming a vault entry
// (its NAME or `vault:<id>`), whose value the server reads at send time.
export interface WebhookHeaderArg {
  name: string;
  value?: string | null;
  secret_ref?: string | null;
}

// The tool's headers in the service's vocabulary: every `secret_ref` resolved to `vault:<id>` the way
// the signing secret's is, so a name the vault does not hold answers with the same "create it in the
// console" result.
async function resolveHeaderArgs(
  ctx: TenantContext,
  headers: WebhookHeaderArg[],
  base: PrismaClient,
): Promise<{ headers: WebhookHeaderInput[] } | { fail: WriteResult }> {
  const out: WebhookHeaderInput[] = [];
  for (const h of headers) {
    if (h.secret_ref) {
      const resolved = await resolveSecretRef(ctx, h.secret_ref, base);
      if ("fail" in resolved) return resolved;
      out.push({ name: h.name, secretRef: resolved.ref });
    } else {
      out.push({ name: h.name, value: h.value });
    }
  }
  return { headers: out };
}

// What a preview or a diff shows of a header: its name and either the literal value or the vault
// entry the caller named. Never a vault value, which this tool never reads.
function headerPreview(headers: WebhookHeaderInput[]) {
  return headers.map((h) =>
    h.secretRef
      ? { name: h.name, value: null, secretRef: h.secretRef }
      : { name: h.name, value: h.value ?? "", secretRef: null },
  );
}

export interface WebhookCreateArgs {
  url: string;
  events: string[];
  secret_ref?: string | null;
  headers?: WebhookHeaderArg[];
  enabled?: boolean;
  max_attempts?: number;
  retry_window_minutes?: number;
  content_retention_days?: number | null;
  dry_run?: boolean;
}

export async function webhookCreate(
  principal: VerifiedToken,
  args: WebhookCreateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const bad = args.events.filter((e) => !isSubscribableEvent(e));
  if (bad.length) return err(`unknown event(s): ${bad.join(", ")}`);
  let secretRef: string | null | undefined;
  if (args.secret_ref) {
    const resolved = await resolveSecretRef(ctx, args.secret_ref, base);
    if ("fail" in resolved) return resolved.fail;
    secretRef = resolved.ref;
  }
  let headers: WebhookHeaderInput[] | undefined;
  if (args.headers !== undefined) {
    const resolved = await resolveHeaderArgs(ctx, args.headers, base);
    if ("fail" in resolved) return resolved.fail;
    headers = resolved.headers;
  }
  try {
    if (args.dry_run !== false) {
      // NOTE: the core's own question, asked INSIDE the branch because the apply reaches the core,
      // which asks it again; above the branch it would be a second lookup that can disagree.
      await assertWebhookSubscriptionCreatable({
        url: args.url,
        events: args.events,
        secretRef,
        headers,
        enabled: args.enabled,
        maxAttempts: args.max_attempts,
        retryWindowMinutes: args.retry_window_minutes,
        contentRetentionDays: args.content_retention_days,
      });
      return ok({
        dryRun: true,
        action: "create",
        resource: "webhook",
        preview: {
          url: args.url,
          events: args.events,
          secretRef: args.secret_ref ?? null,
          headers: headerPreview(headers ?? []),
          enabled: args.enabled ?? true,
          maxAttempts: args.max_attempts ?? WEBHOOK_ATTEMPTS_DEFAULT,
          retryWindowMinutes:
            args.retry_window_minutes ?? WEBHOOK_RETRY_WINDOW_MINUTES_DEFAULT,
          contentRetentionDays: args.content_retention_days ?? null,
        },
      });
    }
    const created = await createWebhookSubscription(
      ctx,
      {
        url: args.url,
        events: args.events,
        secretRef,
        headers,
        enabled: args.enabled,
        maxAttempts: args.max_attempts,
        retryWindowMinutes: args.retry_window_minutes,
        contentRetentionDays: args.content_retention_days,
      },
      base,
    );
    return ok({ dryRun: false, applied: true, webhook: created });
  } catch (e) {
    return failOf(e);
  }
}

export interface WebhookUpdateArgs {
  webhook_id: string;
  url?: string;
  events?: string[];
  secret_ref?: string | null;
  headers?: WebhookHeaderArg[];
  enabled?: boolean;
  max_attempts?: number;
  retry_window_minutes?: number;
  content_retention_days?: number | null;
  dry_run?: boolean;
}

export async function webhookUpdate(
  principal: VerifiedToken,
  args: WebhookUpdateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.webhook_id, "webhook_id");
  if (typeof id !== "bigint") return id;
  if (args.events) {
    const bad = args.events.filter((e) => !isSubscribableEvent(e));
    if (bad.length) return err(`unknown event(s): ${bad.join(", ")}`);
  }
  const patch: {
    url?: string;
    events?: string[];
    secretRef?: string | null;
    headers?: WebhookHeaderInput[];
    enabled?: boolean;
    maxAttempts?: number;
    retryWindowMinutes?: number;
    contentRetentionDays?: number | null;
  } = {};
  if (args.url !== undefined) patch.url = args.url;
  if (args.max_attempts !== undefined) patch.maxAttempts = args.max_attempts;
  if (args.retry_window_minutes !== undefined)
    patch.retryWindowMinutes = args.retry_window_minutes;
  if (args.content_retention_days !== undefined)
    patch.contentRetentionDays = args.content_retention_days;
  if (args.events !== undefined) patch.events = args.events;
  if (args.enabled !== undefined) patch.enabled = args.enabled;
  if (args.secret_ref !== undefined) {
    if (args.secret_ref === null || args.secret_ref === "") {
      patch.secretRef = null;
    } else {
      const resolved = await resolveSecretRef(ctx, args.secret_ref, base);
      if ("fail" in resolved) return resolved.fail;
      patch.secretRef = resolved.ref;
    }
  }
  if (args.headers !== undefined) {
    const resolved = await resolveHeaderArgs(ctx, args.headers, base);
    if ("fail" in resolved) return resolved.fail;
    patch.headers = resolved.headers;
  }
  if (Object.keys(patch).length === 0) {
    return err(
      "no updatable fields provided (url, events, secret_ref, headers, enabled, max_attempts, retry_window_minutes)",
    );
  }
  try {
    const all = await listWebhookSubscriptions(ctx, base);
    const current = all.find((w) => w.id === String(id));
    if (!current) return err("webhook not found");
    const target = `webhook:${id}`;
    const beforeProj: Record<string, unknown> = {};
    const afterProj: Record<string, unknown> = {};
    for (const k of Object.keys(patch) as (keyof typeof patch)[]) {
      beforeProj[k] = (current as unknown as Record<string, unknown>)[k];
      afterProj[k] =
        k === "headers" ? headerPreview(patch.headers ?? []) : patch[k];
    }
    if (args.dry_run !== false) {
      // NOTE: the core's own question, asked INSIDE the branch because the apply reaches the core,
      // which asks it again; above the branch it would be a second lookup that can disagree.
      await assertWebhookSubscriptionUpdatable(patch);
      return ok({
        dryRun: true,
        target,
        diff: diffFields(beforeProj, afterProj),
      });
    }
    const updated = await updateWebhookSubscription(ctx, id, patch, base);
    return ok({ dryRun: false, applied: true, target, webhook: updated });
  } catch (e) {
    return failOf(e);
  }
}

export async function webhookResume(
  principal: VerifiedToken,
  args: { webhook_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.webhook_id, "webhook_id");
  if (typeof id !== "bigint") return id;
  const target = `webhook:${id}`;
  try {
    if (args.dry_run !== false) {
      const all = await listWebhookSubscriptions(ctx, base);
      const current = all.find((w) => w.id === String(id));
      if (!current) return err("webhook not found");
      return ok({
        dryRun: true,
        action: "resume",
        target,
        current: { url: current.url, pausedUntil: current.pausedUntil },
        preview: { pausedUntil: null },
      });
    }
    const webhook = await resumeWebhookSubscription(ctx, id, base);
    return ok({ dryRun: false, applied: true, target, webhook });
  } catch (e) {
    return failOf(e);
  }
}

export async function webhookDelete(
  principal: VerifiedToken,
  args: { webhook_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.webhook_id, "webhook_id");
  if (typeof id !== "bigint") return id;
  try {
    const all = await listWebhookSubscriptions(ctx, base);
    const current = all.find((w) => w.id === String(id));
    if (!current) return err("webhook not found");
    const target = `webhook:${id}`;
    const beforeProj = {
      id: current.id,
      url: current.url,
      events: current.events,
    };
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "delete",
        target,
        current: beforeProj,
      });
    }
    await deleteWebhookSubscription(ctx, id, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

// Put a DEAD outbound delivery back in the worker's queue. The dry run READS THE ROW: the only way
// the call fails is the row not being DEAD, so a preview from the id alone would approve exactly
// what the apply refuses.
export async function webhookDeliveryRequeue(
  principal: VerifiedToken,
  args: { delivery_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.delivery_id, "delivery_id");
  if (typeof id !== "bigint") return id;
  const target = `webhook_delivery:${id}`;
  try {
    // The preview reads the row; the APPLY does not. They are different questions: a preview says
    // what would happen if the write ran now, and an unlocked read is the only thing it can say it
    // from — while an apply that repeated that read would refuse cases the service accepts. The
    // worker turning SENDING into DEAD is the case: uncommitted, it still reads SENDING here, and
    // the service is built to wait on that transition and requeue the row that comes out of it.
    // So the apply defers to the locked check, and its refusal is the service's own.
    if (args.dry_run !== false) {
      const current = await getWebhookDelivery(ctx, id, base);
      if (current.status !== "DEAD")
        return err(
          `only a dead delivery can be requeued (this one is ${current.status})`,
        );
      if (current.contentClearedAt)
        return err(
          "this delivery's content was cleared by the retention period of its subscription, so there is nothing left to send",
        );
      return ok({
        dryRun: true,
        action: "requeue",
        target,
        current: {
          id: current.id,
          status: current.status,
          attempts: current.attempts,
          event: current.event,
          subscriptionId: current.subscriptionId,
          subscriptionEnabled: current.subscriptionEnabled,
          subscriptionPausedUntil: current.subscriptionPausedUntil,
        },
        // Named rather than implied: `attempts` going back to 0 is what buys a full retry ladder
        // instead of a single post, and a disabled subscription means the queue holds the row.
        preview: {
          status: "PENDING",
          attempts: 0,
          // The requeue ends the pause, for this delivery and for the others waiting.
          subscriptionPausedUntil: null,
          willBeClaimed: current.subscriptionEnabled,
        },
      });
    }
    // `before` is the service's own LOCKED read, which is what makes the audit describe the write
    // that happened: any read this tool took first would be one the row can move away from, and
    // for a URL the SSRF guard refuses that takes a single tick.
    const after = await requeueWebhookDelivery(ctx, id, base);
    return ok({ dryRun: false, applied: true, target, delivery: after });
  } catch (e) {
    return failOf(e);
  }
}

// Send a signed test event to a registered webhook's destination. External request; runs immediately
// (the per-call approval of the MCP client is the gate). Returns delivery status, never state change.
export async function webhookTest(
  principal: VerifiedToken,
  args: { webhook_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.webhook_id, "webhook_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ result: await sendWebhookTest(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── alert channels ──

// Where a channel's destination comes from: the raw URL (write-only, like `deployment_connect`'s
// admin token, docs/mcp.md) or the NAME of a vault entry holding it. Exactly one on create; at most
// one on update.
type UrlSource = { raw?: string; ref?: string };

function urlSourceOf(
  args: { url?: string; url_ref?: string },
  required = true,
): UrlSource | WriteResult {
  if (args.url !== undefined && args.url_ref !== undefined) {
    return err("pass either url or url_ref, not both");
  }
  if (required && args.url === undefined && args.url_ref === undefined) {
    return err("url or url_ref is required");
  }
  return { raw: args.url, ref: args.url_ref };
}

async function urlValueOf(
  ctx: TenantContext,
  source: UrlSource,
  base: PrismaClient,
): Promise<{ value: string } | { fail: WriteResult }> {
  if (source.raw !== undefined) return { value: source.raw };
  return resolveSecretValue(ctx, source.ref as string, base);
}

export interface AlertChannelCreateArgs {
  name: string;
  type: "discord" | "webhook";
  url?: string;
  url_ref?: string;
  min_level?: "info" | "warn" | "error";
  stages?: string[];
  exclude_events?: string[];
  exclude_agent_ids?: string[];
  secret_ref?: string | null;
  enabled?: boolean;
  dry_run?: boolean;
}

export async function alertChannelCreate(
  principal: VerifiedToken,
  args: AlertChannelCreateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const source = urlSourceOf(args);
  if ("ok" in source) return source;
  if (source.ref !== undefined) {
    // The URL credential exists (a token-bearing URL kept as a vault secret).
    const urlRefCheck = await resolveSecretRef(ctx, source.ref, base);
    if ("fail" in urlRefCheck) return urlRefCheck.fail;
  }
  let secretRef: string | null | undefined;
  if (args.secret_ref) {
    const resolved = await resolveSecretRef(ctx, args.secret_ref, base);
    if ("fail" in resolved) return resolved.fail;
    secretRef = resolved.ref;
  }
  if (args.dry_run !== false) {
    // The core's own two questions. The URL is RESOLVED here, as the apply does, because the
    // destination is the value behind `url_ref`, and vetting the ref instead would approve
    // `not-a-url` or a loopback address. Only the verdict is returned, never the value.
    const urlValue = await urlValueOf(ctx, source, base);
    if ("fail" in urlValue) return urlValue.fail;
    try {
      await assertAlertChannelWritable({
        url: urlValue.value,
        stages: args.stages ?? [],
      });
      assertAlertEvents(args.exclude_events ?? []);
      // the agent ids are answered the same way the apply answers them, so a typo fails here
      await assertExcludedAgents(ctx, args.exclude_agent_ids ?? [], base);
    } catch (e) {
      return failOf(e);
    }
    return ok({
      dryRun: true,
      action: "create",
      resource: "alert_channel",
      preview: {
        name: args.name,
        type: args.type,
        ...(source.ref !== undefined
          ? { urlRef: source.ref }
          : { urlMasked: redactEndpoint(urlValue.value) }),
        minLevel: args.min_level ?? "error",
        stages: args.stages ?? [],
        excludeEvents: args.exclude_events ?? [],
        excludeAgentIds: args.exclude_agent_ids ?? [],
        secretRef: args.secret_ref ?? null,
        enabled: args.enabled ?? true,
      },
    });
  }
  const url = await urlValueOf(ctx, source, base);
  if ("fail" in url) return url.fail;
  try {
    const created = await createAlertChannel(
      ctx,
      {
        name: args.name,
        type: args.type,
        url: url.value,
        minLevel: args.min_level,
        stages: args.stages,
        excludeEvents: args.exclude_events,
        excludeAgentIds: args.exclude_agent_ids,
        secretRef,
        enabled: args.enabled,
      },
      base,
    );
    return ok({ dryRun: false, applied: true, channel: created });
  } catch (e) {
    return failOf(e);
  }
}

export interface AlertChannelUpdateArgs {
  channel_id: string;
  name?: string;
  type?: "discord" | "webhook";
  url?: string;
  url_ref?: string;
  min_level?: "info" | "warn" | "error";
  stages?: string[];
  exclude_events?: string[];
  exclude_agent_ids?: string[];
  secret_ref?: string | null;
  enabled?: boolean;
  dry_run?: boolean;
}

interface AlertChannelPatch {
  name?: string;
  type?: "discord" | "webhook";
  url?: string;
  minLevel?: "info" | "warn" | "error";
  stages?: string[];
  excludeEvents?: string[];
  excludeAgentIds?: string[];
  secretRef?: string | null;
  enabled?: boolean;
}

export async function alertChannelUpdate(
  principal: VerifiedToken,
  args: AlertChannelUpdateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.channel_id, "channel_id");
  if (typeof id !== "bigint") return id;
  const source = urlSourceOf(args, false);
  if ("ok" in source) return source;
  if (source.ref !== undefined) {
    const refCheck = await resolveSecretRef(ctx, source.ref, base);
    if ("fail" in refCheck) return refCheck.fail;
  }
  let secretRef: string | null | undefined;
  if (args.secret_ref !== undefined) {
    if (args.secret_ref === null || args.secret_ref === "") {
      secretRef = null;
    } else {
      const resolved = await resolveSecretRef(ctx, args.secret_ref, base);
      if ("fail" in resolved) return resolved.fail;
      secretRef = resolved.ref;
    }
  }
  // Non-secret fields only (used for the diff preview); url/secretRef are handled separately.
  const nonSecret: AlertChannelPatch = {};
  if (args.name !== undefined) nonSecret.name = args.name;
  if (args.type !== undefined) nonSecret.type = args.type;
  if (args.min_level !== undefined) nonSecret.minLevel = args.min_level;
  if (args.stages !== undefined) nonSecret.stages = args.stages;
  if (args.exclude_events !== undefined)
    nonSecret.excludeEvents = args.exclude_events;
  if (args.exclude_agent_ids !== undefined)
    nonSecret.excludeAgentIds = args.exclude_agent_ids;
  if (args.enabled !== undefined) nonSecret.enabled = args.enabled;
  const urlRotated = source.raw !== undefined || source.ref !== undefined;
  const secretRotated = args.secret_ref !== undefined;
  if (Object.keys(nonSecret).length === 0 && !urlRotated && !secretRotated) {
    return err("no updatable fields provided");
  }
  try {
    const all = await listAlertChannels(ctx, base);
    const current = all.find((c) => c.id === String(id));
    if (!current) return err("alert channel not found");
    const target = `alert_channel:${id}`;
    const beforeProj: Record<string, unknown> = {};
    const afterProj: Record<string, unknown> = {};
    for (const k of Object.keys(nonSecret) as (keyof AlertChannelPatch)[]) {
      beforeProj[k] = (current as unknown as Record<string, unknown>)[k];
      afterProj[k] = nonSecret[k];
    }
    if (args.dry_run !== false) {
      // Same pair as on create, on the patch: the stage list, and the VALUE behind a rotated
      // `url_ref`. Resolved only when the patch rotates it, so a rename reads no secret.
      let urlValue: string | undefined;
      if (urlRotated) {
        const resolved = await urlValueOf(ctx, source, base);
        if ("fail" in resolved) return resolved.fail;
        urlValue = resolved.value;
      }
      await assertAlertChannelWritable({
        url: urlValue,
        stages: nonSecret.stages,
      });
      // Against the channel as listed, as the apply asks it against the row it locks.
      if (nonSecret.excludeEvents !== undefined)
        assertAlertEvents(nonSecret.excludeEvents, current.excludeEvents);
      if (nonSecret.excludeAgentIds !== undefined) {
        await assertExcludedAgents(
          ctx,
          nonSecret.excludeAgentIds,
          base,
          current.excludeAgentIds,
        );
      }
      return ok({
        dryRun: true,
        target,
        diff: diffFields(beforeProj, afterProj),
        urlRotated,
        ...(urlValue !== undefined && {
          urlMasked: redactEndpoint(urlValue),
        }),
        secretRotated,
      });
    }
    const patch: AlertChannelPatch = { ...nonSecret };
    if (urlRotated) {
      const url = await urlValueOf(ctx, source, base);
      if ("fail" in url) return url.fail;
      patch.url = url.value;
    }
    if (secretRotated) patch.secretRef = secretRef;
    const updated = await updateAlertChannel(ctx, id, patch, base);
    return ok({ dryRun: false, applied: true, target, channel: updated });
  } catch (e) {
    return failOf(e);
  }
}

export async function alertChannelDelete(
  principal: VerifiedToken,
  args: { channel_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.channel_id, "channel_id");
  if (typeof id !== "bigint") return id;
  try {
    const all = await listAlertChannels(ctx, base);
    const current = all.find((c) => c.id === String(id));
    if (!current) return err("alert channel not found");
    const target = `alert_channel:${id}`;
    const beforeProj = {
      id: current.id,
      name: current.name,
      type: current.type,
    };
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "delete",
        target,
        current: beforeProj,
      });
    }
    await deleteAlertChannel(ctx, id, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

// Post a sample alert to a channel's destination. External request; runs immediately (the per-call
// approval of the MCP client is the gate), exactly like `webhook_test` next door. Returns the
// delivery outcome, never a state change: no delivery row, no flow-log line, no audit row.
export async function alertChannelTest(
  principal: VerifiedToken,
  args: { channel_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.channel_id, "channel_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({ result: await sendAlertChannelTest(ctx, id, base) });
  } catch (e) {
    return failOf(e);
  }
}

// ── integration instances ──

export interface IntegrationCreateArgs {
  catalog_type: string;
  name: string;
  config?: Record<string, unknown>;
  credential_ref?: string | null;
  inbound_auth_strategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
  inbound_secret_ref?: string | null;
  enabled?: boolean;
  content_retention_days?: number | null;
  dry_run?: boolean;
}

export async function integrationCreate(
  principal: VerifiedToken,
  args: IntegrationCreateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  if (!isKnownCatalogType(args.catalog_type)) {
    return err(`unknown catalog_type: ${args.catalog_type}`);
  }
  let credentialRef: string | null | undefined;
  if (args.credential_ref) {
    const resolved = await resolveSecretRef(ctx, args.credential_ref, base);
    if ("fail" in resolved) return resolved.fail;
    credentialRef = resolved.ref;
  }
  let inboundSecretRef: string | null | undefined;
  if (args.inbound_secret_ref) {
    const resolved = await resolveSecretRef(ctx, args.inbound_secret_ref, base);
    if ("fail" in resolved) return resolved.fail;
    inboundSecretRef = resolved.ref;
  }
  try {
    // NOTE: before the preview, not only before the write: `dry_run` defaults to true, so the
    // preview is the operator's FIRST answer and must refuse what the apply refuses.
    assertIntegrationCreatable(args.catalog_type, {
      config: args.config,
      inboundAuthStrategy: args.inbound_auth_strategy as
        | InboundAuthStrategy
        | undefined,
      contentRetentionDays: args.content_retention_days,
    });
    if (args.config) {
      const config = args.config;
      await runScopedOn(base, ctx, (db) => assertFetchBackTool(db, config));
    }
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "create",
        resource: "integration",
        preview: {
          catalogType: args.catalog_type,
          name: args.name,
          config: args.config ?? {},
          credentialRef: args.credential_ref ?? null,
          inboundAuthStrategy: args.inbound_auth_strategy ?? null,
          inboundSecretRef: args.inbound_secret_ref ?? null,
          enabled: args.enabled ?? true,
          contentRetentionDays: args.content_retention_days ?? null,
        },
      });
    }
    const created = await createIntegrationInstance(
      ctx,
      {
        catalogType: args.catalog_type,
        name: args.name,
        config: args.config,
        credentialRef,
        inboundAuthStrategy: args.inbound_auth_strategy as
          | InboundAuthStrategy
          | undefined,
        inboundSecretRef,
        contentRetentionDays: args.content_retention_days,
        enabled: args.enabled,
      },
      base,
    );
    // The route token is a generated secret: surface it via the console, never raw to the model.
    return ok({
      dryRun: false,
      applied: true,
      id: String(created.id),
      message:
        "Integration created. The inbound route token is shown once in the console; it is not returned here.",
      configureAt: integrationsUrl(ctx.tenantId),
    });
  } catch (e) {
    return failOf(e);
  }
}

export interface IntegrationUpdateArgs {
  integration_id: string;
  name?: string;
  config?: Record<string, unknown>;
  credential_ref?: string | null;
  inbound_auth_strategy?: "NONE" | "STATIC_HEADER" | "HMAC_SHA256";
  inbound_secret_ref?: string | null;
  enabled?: boolean;
  content_retention_days?: number | null;
  dry_run?: boolean;
}

export async function integrationUpdate(
  principal: VerifiedToken,
  args: IntegrationUpdateArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.integration_id, "integration_id");
  if (typeof id !== "bigint") return id;
  const patch: {
    name?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    credentialRef?: string | null;
    inboundAuthStrategy?: InboundAuthStrategy;
    inboundSecretRef?: string | null;
    contentRetentionDays?: number | null;
  } = {};
  if (args.name !== undefined) patch.name = args.name;
  if (args.enabled !== undefined) patch.enabled = args.enabled;
  if (args.config !== undefined) patch.config = args.config;
  if (args.content_retention_days !== undefined)
    patch.contentRetentionDays = args.content_retention_days;
  if (args.inbound_auth_strategy !== undefined)
    patch.inboundAuthStrategy =
      args.inbound_auth_strategy as InboundAuthStrategy;
  if (args.credential_ref !== undefined) {
    if (args.credential_ref === null || args.credential_ref === "") {
      patch.credentialRef = null;
    } else {
      const resolved = await resolveSecretRef(ctx, args.credential_ref, base);
      if ("fail" in resolved) return resolved.fail;
      patch.credentialRef = resolved.ref;
    }
  }
  if (args.inbound_secret_ref !== undefined) {
    if (args.inbound_secret_ref === null || args.inbound_secret_ref === "") {
      patch.inboundSecretRef = null;
    } else {
      const resolved = await resolveSecretRef(
        ctx,
        args.inbound_secret_ref,
        base,
      );
      if ("fail" in resolved) return resolved.fail;
      patch.inboundSecretRef = resolved.ref;
    }
  }
  if (Object.keys(patch).length === 0) {
    return err("no updatable fields provided");
  }
  try {
    const current = await getIntegrationInstance(ctx, id, base);
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    const beforeProj: Record<string, unknown> = {};
    const afterProj: Record<string, unknown> = {};
    for (const k of keys) {
      beforeProj[k] = (current as unknown as Record<string, unknown>)[k];
      afterProj[k] = patch[k];
    }
    const target = `integration:${id}`;
    assertIntegrationWritable(
      current.catalogType,
      patch,
      current.config,
      current.inboundAuthStrategy as InboundAuthStrategy,
    );
    if (patch.config) {
      const config = patch.config;
      await runScopedOn(base, ctx, (db) => assertFetchBackTool(db, config));
    }
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        target,
        diff: diffFields(beforeProj, afterProj),
      });
    }
    const updated = await updateIntegrationInstance(ctx, id, patch, base);
    const appliedProj: Record<string, unknown> = {};
    for (const k of keys)
      appliedProj[k] = (updated as unknown as Record<string, unknown>)[k];
    return ok({
      dryRun: false,
      applied: true,
      target,
      diff: diffFields(beforeProj, appliedProj),
    });
  } catch (e) {
    return failOf(e);
  }
}

// The preview runs the same review as the apply, so what it shows is what would be refused.
export async function integrationSwitch(
  principal: VerifiedToken,
  args: {
    integration_id: string;
    to: CalendarType;
    confirm_missing_permission?: boolean;
    dry_run?: boolean;
  },
  deps: WriteDeps & CalendarSwitchDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.integration_id, "integration_id");
  if (typeof id !== "bigint") return id;
  const target = `integration:${id}`;
  try {
    if (args.dry_run !== false)
      return ok({
        dryRun: true,
        target,
        plan: await planCalendarSwitch(ctx, id, args.to, base, deps),
      });
    const plan = await switchCalendarIntegration(
      ctx,
      id,
      { to: args.to, confirmed: args.confirm_missing_permission === true },
      base,
      deps,
    );
    return ok({ dryRun: false, applied: true, target, plan });
  } catch (e) {
    return failOf(e);
  }
}

export async function integrationDelete(
  principal: VerifiedToken,
  args: { integration_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.integration_id, "integration_id");
  if (typeof id !== "bigint") return id;
  try {
    const current = await getIntegrationInstance(ctx, id, base);
    const target = `integration:${id}`;
    const beforeProj = {
      id: current.id,
      catalogType: current.catalogType,
      name: current.name,
    };
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "delete",
        target,
        current: beforeProj,
      });
    }
    await deleteIntegrationInstance(ctx, id, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}
