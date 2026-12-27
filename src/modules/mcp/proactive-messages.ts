import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import type {
  ProactiveDefinitionPatch,
  ProactiveDefinitionWrite,
} from "@/modules/proactive-messages/definition";
import {
  assertProactiveDefinitionCreatable,
  assertProactiveDefinitionUpdatable,
  createProactiveDefinition,
  deleteProactiveDefinition,
  getProactiveDefinition,
  listProactiveDefinitions,
  listProactiveDispatches,
  listProactiveInboxes,
  updateProactiveDefinition,
} from "@/modules/proactive-messages/service";
import type { VerifiedToken } from "./oauth/tokens";
import {
  diffFields,
  err,
  gate,
  ok,
  parseMcpId,
  readGate,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP tools for proactive message definitions (docs/proactive-messages.md). The same core the REST
// routes and the console reach, which audits its own writes. Writes preview unless dry_run is false.

function serviceDeps(deps: WriteDeps) {
  return {
    base: deps.base ?? basePrisma,
    ...(deps.makeClient ? { makeClient: deps.makeClient } : {}),
  };
}

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

export interface ProactiveTemplateArg {
  name: string;
  language: string;
  category: string;
  body_fields?: string[];
  header_fields?: string[];
  button_fields?: string[];
}

export interface ProactiveActionArg {
  tool_kind: "http" | "code";
  tool_id: string;
  // Values are texts. Anything else is written as its JSON, and the definition's own schema judges it.
  args?: Record<string, unknown>;
  handoff_team_id?: number | null;
  labels?: string[];
  resolve?: boolean;
  // Left out: the stored option's on an update, else on, 3 calls within 60 seconds.
  retry?: { enabled?: boolean; attempts?: number; window_seconds?: number };
  // Left out: the stored option's on an update, else no labels and no team after the last failure.
  on_failure?: { labels?: string[]; handoff_team_id?: number | null };
  reply_success: string;
  reply_failure: string;
  reply_field?: string | null;
}

export interface ProactiveOptionArg {
  index: number;
  text: string;
  behavior?: "agent" | "action";
  action?: ProactiveActionArg;
}

// An option as the core reads it. `behavior: "action"` with no `action` reaches the schema as an
// action without its settings, which the save refuses naming the missing fields.
function toOption(o: ProactiveOptionArg) {
  if (o.behavior !== "action")
    return {
      index: o.index,
      text: o.text,
      behavior: { type: "agent" as const },
    };
  const a = o.action;
  return {
    index: o.index,
    text: o.text,
    behavior: {
      type: "action" as const,
      tool: { kind: a?.tool_kind ?? "http", id: a?.tool_id ?? "" },
      args: Object.fromEntries(
        Object.entries(a?.args ?? {}).map(([k, v]) => [
          k,
          typeof v === "string" ? v : JSON.stringify(v),
        ]),
      ),
      handoffTeamId: a?.handoff_team_id ?? null,
      labels: a?.labels ?? [],
      resolve: a?.resolve ?? false,
      // NOTE: a field left out stays out, so the stored value or the definition's default applies.
      ...(a?.retry
        ? {
            retry: {
              ...(a.retry.enabled !== undefined
                ? { enabled: a.retry.enabled }
                : {}),
              ...(a.retry.attempts !== undefined
                ? { attempts: a.retry.attempts }
                : {}),
              ...(a.retry.window_seconds !== undefined
                ? { windowSeconds: a.retry.window_seconds }
                : {}),
            },
          }
        : {}),
      ...(a?.on_failure
        ? {
            onFailure: {
              ...(a.on_failure.labels !== undefined
                ? { labels: a.on_failure.labels }
                : {}),
              ...(a.on_failure.handoff_team_id !== undefined
                ? { handoffTeamId: a.on_failure.handoff_team_id }
                : {}),
            },
          }
        : {}),
      reply: {
        success: a?.reply_success ?? "",
        failure: a?.reply_failure ?? "",
        field: a?.reply_field ?? null,
      },
    },
  };
}

export interface ProactiveWriteArgs {
  key?: string;
  name?: string;
  inbox_id?: string;
  description?: string;
  template?: ProactiveTemplateArg;
  text?: string;
  options?: ProactiveOptionArg[];
  answer_window_hours?: number;
}

function toWrite(a: ProactiveWriteArgs): ProactiveDefinitionPatch {
  const out: ProactiveDefinitionPatch = {};
  if (a.key !== undefined) out.key = a.key;
  if (a.name !== undefined) out.name = a.name;
  if (a.inbox_id !== undefined) out.inboxId = a.inbox_id;
  if (a.description !== undefined) out.description = a.description;
  if (a.template !== undefined)
    out.template = {
      name: a.template.name,
      language: a.template.language,
      category: a.template.category,
      bodyFields: a.template.body_fields ?? [],
      headerFields: a.template.header_fields ?? [],
      buttonFields: a.template.button_fields ?? [],
    };
  if (a.text !== undefined) out.text = a.text;
  if (a.options !== undefined) out.options = a.options.map(toOption);
  if (a.answer_window_hours !== undefined)
    out.answerWindowHours = a.answer_window_hours;
  return out;
}

export async function proactiveMessageList(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  try {
    return ok({
      proactiveMessages: await listProactiveDefinitions(
        ctx,
        agentId,
        deps.base ?? basePrisma,
      ),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function proactiveMessageInboxes(
  principal: VerifiedToken,
  args: { agent_id: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  try {
    return ok({
      inboxes: await listProactiveInboxes(ctx, agentId, serviceDeps(deps)),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function proactiveMessageDispatches(
  principal: VerifiedToken,
  args: { proactive_message_id: string; limit?: number },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.proactive_message_id, "proactive_message_id");
  if (typeof id !== "bigint") return id;
  try {
    return ok({
      dispatches: await listProactiveDispatches(
        ctx,
        id,
        args.limit ?? 20,
        deps.base ?? basePrisma,
      ),
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function proactiveMessageCreate(
  principal: VerifiedToken,
  args: ProactiveWriteArgs & { agent_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  const input = toWrite(args) as ProactiveDefinitionWrite;
  try {
    if (args.dry_run !== false) {
      const checked = await assertProactiveDefinitionCreatable(
        ctx,
        agentId,
        input,
        serviceDeps(deps),
      );
      return ok({
        dryRun: true,
        action: "create",
        resource: "proactive_message",
        preview: { agentId: String(agentId), ...checked },
      });
    }
    const created = await createProactiveDefinition(
      ctx,
      agentId,
      input,
      serviceDeps(deps),
    );
    return ok({
      dryRun: false,
      applied: true,
      target: `proactive_message:${created.id}`,
      proactiveMessage: created,
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function proactiveMessageUpdate(
  principal: VerifiedToken,
  args: ProactiveWriteArgs & {
    proactive_message_id: string;
    dry_run?: boolean;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.proactive_message_id, "proactive_message_id");
  if (typeof id !== "bigint") return id;
  const patch = toWrite(args);
  if (Object.keys(patch).length === 0)
    return err(
      "no updatable fields provided (key, name, inbox_id, description, template, text, options, answer_window_hours)",
    );
  try {
    const target = `proactive_message:${id}`;
    if (args.dry_run !== false) {
      const { current, next } = await assertProactiveDefinitionUpdatable(
        ctx,
        id,
        patch,
        serviceDeps(deps),
      );
      return ok({
        dryRun: true,
        target,
        diff: diffFields(
          {
            key: current.key,
            name: current.name,
            inboxId: current.inboxId,
            description: current.description,
            template: current.template,
            text: current.text,
            options: current.options,
            answerWindowHours: current.answerWindowHours,
          },
          { ...next },
        ),
      });
    }
    const updated = await updateProactiveDefinition(
      ctx,
      id,
      patch,
      serviceDeps(deps),
    );
    return ok({
      dryRun: false,
      applied: true,
      target,
      proactiveMessage: updated,
    });
  } catch (e) {
    return failOf(e);
  }
}

export async function proactiveMessageDelete(
  principal: VerifiedToken,
  args: { proactive_message_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.proactive_message_id, "proactive_message_id");
  if (typeof id !== "bigint") return id;
  try {
    const current = await getProactiveDefinition(ctx, id, base);
    const target = `proactive_message:${id}`;
    if (args.dry_run !== false)
      return ok({
        dryRun: true,
        action: "delete",
        target,
        current: { id: current.id, key: current.key, name: current.name },
      });
    await deleteProactiveDefinition(ctx, id, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}
