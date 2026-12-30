import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { isUniqueViolation } from "@/lib/pg-error";
import { maskPhones } from "@/lib/phone-mask";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import type { LoadChatwootClientDeps } from "@/modules/chatwoot/instance";
import type { TemplateDefinition } from "@/modules/service-window/service";
import {
  inboxContentKind,
  inboxRisksBan,
  inboxSupportsTemplates,
  inboxTextReach,
  type ProactiveChannel,
  type ProactiveContentKind,
  type ProactiveInbox,
  type TextReach,
} from "./channel";
import { chatwootProactiveChannel } from "./chatwoot-channel";
import {
  contentOf,
  optionKey,
  type ProactiveDefinitionInput,
  type ProactiveDefinitionPatch,
  type ProactiveDefinitionWrite,
  type ProactiveOption,
  type ProactiveTemplate,
  proactiveDefinitionPatchSchema,
  proactiveDefinitionWriteSchema,
  readProactiveOptions,
  readStoredContents,
  unknownPlaceholder,
} from "./definition";
import { proactiveOptionsProblem, proactiveTemplateProblem } from "./template";

// The definitions an operator registers on an agent (docs/proactive-messages.md), and the dispatch
// history the console lists under each. One core for the three transports: the REST routes, the MCP
// tools and the editor all reach these functions, which audit their own writes.

export interface ProactiveDefinitionDto {
  id: string;
  agentId: string;
  key: string;
  name: string;
  inboxId: string | null;
  // Whether the inbox can send an approved template. False with no inbox.
  inboxSupportsTemplates: boolean;
  // What the inbox sends, null for none: with no inbox, or one no proactive message goes out on.
  inboxContent: ProactiveContentKind | null;
  // Whether the inbox sends what this definition holds. False: every dispatch is refused.
  canSend: boolean;
  description: string;
  // One of the two, the other null.
  template: ProactiveTemplate | null;
  text: string | null;
  options: ProactiveOption[];
  answerWindowHours: number;
  createdAt: Date;
  updatedAt: Date;
}

// A customer's tap on one of the dispatch's options, and what came of it.
export interface ProactiveTapDto {
  optionIndex: number;
  optionText: string;
  behavior: string;
  // `running`, `succeeded`, `failed`, `repeated`, `repeat_unsent` or `agent`.
  outcome: string;
  toolName: string | null;
  // For a sensitive tool, only a status line or an error class (action.ts).
  detail: string | null;
  // Null for a sensitive tool's tap: the text can be a field of its answer.
  replyText: string | null;
  sensitive: boolean;
  createdAt: Date;
}

export interface ProactiveDispatchDto {
  id: string;
  eventId: string;
  key: string;
  status: string;
  reason: string | null;
  conversationId: string | null;
  chatwootConversationId: number | null;
  answerUntil: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  // Oldest first. Empty on a dispatch nobody answered with a tap.
  taps: ProactiveTapDto[];
}

const SELECT = {
  id: true,
  agentId: true,
  key: true,
  name: true,
  inboxId: true,
  description: true,
  template: true,
  text: true,
  options: true,
  answerWindowHours: true,
  createdAt: true,
  updatedAt: true,
  inbox: { select: { channelType: true, provider: true } },
} as const;

type Row = Prisma.ProactiveMessageDefinitionGetPayload<{
  select: typeof SELECT;
}>;

function toDto(r: Row): ProactiveDefinitionDto {
  const contents = readStoredContents(r);
  const inboxContent = r.inbox ? inboxContentKind(r.inbox) : null;
  const content = contentOf(contents);
  return {
    id: String(r.id),
    agentId: String(r.agentId),
    key: r.key,
    name: r.name,
    inboxId: r.inboxId === null ? null : String(r.inboxId),
    inboxSupportsTemplates: r.inbox ? inboxSupportsTemplates(r.inbox) : false,
    inboxContent,
    canSend: content !== null && content.kind === inboxContent,
    description: r.description,
    ...contents,
    options: readProactiveOptions(r.options),
    answerWindowHours: r.answerWindowHours,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// What the audit trail keeps of a definition: everything but the timestamps.
function auditProjection(d: ProactiveDefinitionDto) {
  return {
    key: d.key,
    name: d.name,
    agentId: d.agentId,
    inboxId: d.inboxId,
    description: d.description,
    template: d.template,
    text: d.text,
    options: d.options,
    answerWindowHours: d.answerWindowHours,
  };
}

function tenantOf(ctx: TenantContext): bigint {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  return ctx.tenantId;
}

export interface ProactiveServiceDeps {
  base?: PrismaClient;
  // The channel a save reads the inbox's templates from. Defaults to Chatwoot.
  channel?: (agentId: bigint) => ProactiveChannel;
  // The Chatwoot client the default channel uses (tests).
  makeClient?: LoadChatwootClientDeps["makeClient"];
}

function channelOf(
  ctx: TenantContext,
  agentId: bigint,
  deps: ProactiveServiceDeps,
): ProactiveChannel {
  return (
    deps.channel?.(agentId) ??
    chatwootProactiveChannel({
      tenantId: tenantOf(ctx),
      agentId,
      deps: {
        base: deps.base ?? basePrisma,
        ...(deps.makeClient ? { makeClient: deps.makeClient } : {}),
      },
    })
  );
}

function notFound(): NotFoundError {
  return new NotFoundError(
    "proactive message not found",
    "errors.proactiveMessageNotFound",
  );
}

async function requireAgent(db: ScopedDb, agentId: bigint): Promise<void> {
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { id: true },
  });
  if (!agent)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
}

// The inbox a definition names: one of THIS agent's inboxes. Another agent's inbox, or one the
// mirror does not have, is refused by the same sentence: the operator picks from the agent's own.
async function requireAgentInbox(
  db: ScopedDb,
  agentId: bigint,
  inboxId: bigint,
): Promise<ProactiveInbox> {
  // biome-ignore lint/plugin/one-conversation-responder: a definition sends only from an inbox its agent is bound to.
  const inbox = await db.inbox.findUnique({
    where: { id: inboxId },
    select: {
      id: true,
      agentId: true,
      chatwootInstanceId: true,
      chatwootInboxId: true,
      channelType: true,
      provider: true,
    },
  });
  // biome-ignore lint/plugin/one-conversation-responder: a definition sends only from an inbox its agent is bound to.
  if (!inbox || inbox.agentId !== agentId)
    throw new AppError(
      "the inbox is not one of this agent's inboxes",
      400,
      "errors.proactiveInboxNotAgents",
      undefined,
      "inboxId",
    );
  return inbox;
}

// A definition holds one content, a template or a text. A text has no buttons, so no options, and takes
// only the fields of the dispatch data.
function assertOneContent(d: ProactiveDefinitionInput): void {
  const content = contentOf(d);
  if (content === null)
    throw new AppError(
      "a proactive message sends either an approved template or a text: send exactly one of the two",
      400,
      "errors.proactiveContentOne",
      undefined,
      d.text === null ? "template" : "text",
    );
  if (content.kind !== "text") return;
  if (d.options.length > 0)
    throw new AppError(
      "a text has no buttons, so it takes no options",
      400,
      "errors.proactiveTextOptions",
      undefined,
      "options",
    );
  const unknown = unknownPlaceholder(content.text);
  if (unknown !== null)
    throw new AppError(
      `the text has "${unknown}", which is no field of the dispatch data: write a field as {{data.name}}`,
      400,
      "errors.proactiveTextPlaceholder",
      { placeholder: unknown },
      "text",
    );
}

// A text on an inbox that never sends one is refused at the save. The other way around, a template on an
// inbox that sends texts, is saved and never sent (`canSend`): definitions stored before an inbox could
// send a text are like that, and stay editable.
function assertInboxTakesText(
  d: ProactiveDefinitionInput,
  inbox: ProactiveInbox,
): void {
  if (d.text === null) return;
  const kind = inboxContentKind(inbox);
  if (kind === "text") return;
  throw kind === "template"
    ? new AppError(
        "an official WhatsApp API inbox writes first only with an approved template: send a template instead of a text",
        400,
        "errors.proactiveTextNeedsTemplate",
        undefined,
        "text",
      )
    : new AppError(
        "this inbox sends no proactive messages",
        400,
        "errors.proactiveInboxCannotSend",
        undefined,
        "inboxId",
      );
}

// The template, checked against the inbox's approved ones when the channel answers. An inbox with no
// templates is let through (the editor warns), and so is a channel that cannot be read right now: a
// save is not refused for an outage, and the dispatch checks again before it sends.
async function assertTemplateUsable(
  channel: ProactiveChannel,
  inbox: ProactiveInbox,
  template: ProactiveTemplate | null,
  options: ProactiveOption[],
): Promise<void> {
  if (!template || !channel.supportsTemplates(inbox)) return;
  let defs: TemplateDefinition[];
  try {
    defs = await channel.templates(inbox);
  } catch (err) {
    logger.warn(
      { err, inboxId: String(inbox.id) },
      "proactive message: could not read the inbox's templates; saved without checking",
    );
    return;
  }
  const problem = proactiveTemplateProblem(template, defs);
  if (problem)
    throw new AppError(
      problem.message,
      400,
      `errors.${problem.key}`,
      problem.params,
      "template",
    );
  // The same check the dispatch asks again before a send (template.ts).
  const optionsProblem = proactiveOptionsProblem(template, options, defs);
  if (optionsProblem)
    throw new AppError(
      optionsProblem.message,
      400,
      `errors.${optionsProblem.key}`,
      optionsProblem.params,
      "options",
    );
}

function assertOptionsDistinct(options: ProactiveOption[]): void {
  const seen = new Set<number>();
  const texts = new Set<string>();
  for (const o of options) {
    if (seen.has(o.index))
      throw new AppError(
        `two options name button ${o.index + 1}`,
        400,
        "errors.proactiveOptionRepeated",
        { index: o.index + 1 },
        "options",
      );
    seen.add(o.index);
    // Checked whether or not the template can be read now: a tap on a text two options share names
    // neither.
    const key = optionKey(o.text);
    if (texts.has(key))
      throw new AppError(
        `two options read "${o.text}"`,
        400,
        "errors.proactiveOptionTextRepeated",
        { text: o.text },
        "options",
      );
    texts.add(key);
  }
}

// A fixed action names one of the workspace's own tools: a reference to a tool that does not exist
// is refused at the save, not discovered at the customer's tap.
async function assertActionToolsExist(
  db: ScopedDb,
  options: ProactiveOption[],
): Promise<void> {
  for (const o of options) {
    if (o.behavior.type !== "action") continue;
    const { kind, id } = o.behavior.tool;
    // biome-ignore lint/plugin/no-bigint-cast: the schema admits only digits.
    const where = { id: BigInt(id) };
    const found =
      kind === "code"
        ? await db.codeToolDefinition.findUnique({
            where,
            select: { id: true },
          })
        : await db.toolDefinition.findUnique({ where, select: { id: true } });
    if (!found)
      throw new AppError(
        `option ${o.index + 1} runs a tool that does not exist in this workspace`,
        400,
        "errors.proactiveOptionToolMissing",
        { index: o.index + 1 },
        "options",
      );
  }
}

function sent(raw: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(raw as object).filter(([, v]) => v !== undefined),
  );
}

// The options of a patch, with what an action left out of `retry` and `onFailure` filled from the stored
// option of the same button: a caller that does not know those fields must not turn a retry back on or
// drop the failure team. `teams` are the indexes whose failure team came from the stored one.
function keepFailureSettings(
  options: NonNullable<ProactiveDefinitionPatch["options"]>,
  stored: readonly ProactiveOption[],
): { options: ProactiveDefinitionPatch["options"]; teams: number[] } {
  const teams: number[] = [];
  const kept = options.map((o) => {
    if (o.behavior?.type !== "action") return o;
    const was = stored.find(
      (s) => optionKey(s.text) === optionKey(o.text),
    )?.behavior;
    if (was?.type !== "action") return o;
    const onFailure = sent(o.behavior.onFailure ?? {});
    if (!("handoffTeamId" in onFailure) && was.onFailure.handoffTeamId !== null)
      teams.push(o.index);
    return {
      ...o,
      behavior: {
        ...o.behavior,
        retry: { ...was.retry, ...sent(o.behavior.retry ?? {}) },
        onFailure: { ...was.onFailure, ...onFailure },
      },
    };
  });
  return { options: kept, teams };
}

// A Chatwoot team id belongs to one account. A patch that moves the definition to an inbox of another
// account and leaves `options`, or the failure team of one, as stored would carry the old account's team
// ids into the new one, where the same number can name another team: refused until the options say again
// (or drop) the team, as the contact-auth hand-over refuses a team picked in another account (webhook.ts).
async function assertTeamsStayInAccount(
  db: ScopedDb,
  current: ProactiveDefinitionDto,
  // The options whose failure team the patch left as stored, or null when it left them all.
  keptTeams: readonly number[] | null,
  next: ProactiveInbox,
): Promise<void> {
  // The success's team and the failure's alike.
  const index =
    keptTeams === null
      ? current.options.find(
          (o) =>
            o.behavior.type === "action" &&
            (o.behavior.handoffTeamId !== null ||
              o.behavior.onFailure.handoffTeamId !== null),
        )?.index
      : keptTeams[0];
  if (index === undefined) return;
  const before =
    current.inboxId === null
      ? null
      : await db.inbox.findUnique({
          // biome-ignore lint/plugin/no-bigint-cast: the definition's own inbox, read back as a string.
          where: { id: BigInt(current.inboxId) },
          select: { chatwootInstanceId: true },
        });
  if (before?.chatwootInstanceId === next.chatwootInstanceId) return;
  throw new AppError(
    `option ${index + 1} hands over to a team of another Chatwoot account; send the options again with a team of this inbox's account, or without one`,
    400,
    "errors.proactiveOptionTeamOtherAccount",
    { index: index + 1 },
    "options",
  );
}

// `field` tells a client that named the revision it edited that this is what was refused, apart from
// the other 409 of a save (a key already taken).
function definitionChanged(expected: Date | undefined): AppError {
  return new AppError(
    "this proactive message was changed by someone else since it was read; load it again and repeat the change",
    409,
    "errors.proactiveDefinitionChanged",
    undefined,
    expected ? "expectedUpdatedAt" : undefined,
  );
}

function keyTaken(key: string): AppError {
  return new AppError(
    `another proactive message of this workspace already uses the key "${key}"`,
    409,
    "errors.proactiveKeyTaken",
    { key },
    "key",
  );
}

export async function listProactiveDefinitions(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<ProactiveDefinitionDto[]> {
  return runScopedOn(base, ctx, async (db) => {
    await requireAgent(db, agentId);
    const rows = await db.proactiveMessageDefinition.findMany({
      where: { agentId },
      orderBy: { id: "asc" },
      select: SELECT,
    });
    return rows.map(toDto);
  });
}

// Whether the workspace has any definition, in any agent: what a screen outside the feature asks before
// showing a piece of it.
export async function proactiveMessagesInUse(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<boolean> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.proactiveMessageDefinition.findFirst({ select: { id: true } }),
  );
  return row !== null;
}

export async function getProactiveDefinition(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<ProactiveDefinitionDto> {
  const row = await runScopedOn(base, ctx, (db) =>
    db.proactiveMessageDefinition.findUnique({ where: { id }, select: SELECT }),
  );
  if (!row) throw notFound();
  return toDto(row);
}

// The writer's own question, for the MCP preview: what the create would refuse, without writing.
export async function assertProactiveDefinitionCreatable(
  ctx: TenantContext,
  agentId: bigint,
  input: ProactiveDefinitionWrite,
  deps: ProactiveServiceDeps = {},
): Promise<ProactiveDefinitionInput> {
  const base = deps.base ?? basePrisma;
  const data = parseInput(proactiveDefinitionWriteSchema, input);
  assertOneContent(data);
  assertOptionsDistinct(data.options);
  const inbox = await runScopedOn(base, ctx, async (db) => {
    await requireAgent(db, agentId);
    const taken = await db.proactiveMessageDefinition.findUnique({
      where: { tenantId_key: { tenantId: tenantOf(ctx), key: data.key } },
      select: { id: true },
    });
    if (taken) throw keyTaken(data.key);
    await assertActionToolsExist(db, data.options);
    // biome-ignore lint/plugin/no-bigint-cast: the schema admits only digits.
    return requireAgentInbox(db, agentId, BigInt(data.inboxId));
  });
  assertInboxTakesText(data, inbox);
  const channel = channelOf(ctx, agentId, deps);
  await assertTemplateUsable(channel, inbox, data.template, data.options);
  return data;
}

export async function createProactiveDefinition(
  ctx: TenantContext,
  agentId: bigint,
  input: ProactiveDefinitionWrite,
  deps: ProactiveServiceDeps = {},
): Promise<ProactiveDefinitionDto> {
  const base = deps.base ?? basePrisma;
  const data = await assertProactiveDefinitionCreatable(
    ctx,
    agentId,
    input,
    deps,
  );
  try {
    return await runScopedOn(base, ctx, async (db) => {
      const row = await db.proactiveMessageDefinition.create({
        data: {
          tenantId: tenantOf(ctx),
          agentId,
          key: data.key,
          name: data.name,
          // biome-ignore lint/plugin/no-bigint-cast: the schema admits only digits.
          inboxId: BigInt(data.inboxId),
          description: data.description,
          template: templateColumn(data.template),
          text: data.text,
          options: data.options as unknown as Prisma.InputJsonValue,
          answerWindowHours: data.answerWindowHours,
        },
        select: SELECT,
      });
      const dto = toDto(row);
      await auditMutation(db, ctx, {
        action: "proactive_message.create",
        target: `proactive_message:${dto.id}`,
        after: auditProjection(dto),
      });
      return dto;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw keyTaken(data.key);
    throw err;
  }
}

// What a patch that sends one content clears: the other one, and with a text the options of the template
// it replaces. A field the patch names is the caller's, and wins.
function replacedContent(
  patch: Record<string, unknown>,
): Partial<ProactiveDefinitionInput> {
  if (typeof patch.text === "string") return { template: null, options: [] };
  if (patch.template) return { text: null };
  return {};
}

function templateColumn(
  template: ProactiveTemplate | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return template === null
    ? Prisma.DbNull
    : (template as unknown as Prisma.InputJsonValue);
}

export async function assertProactiveDefinitionUpdatable(
  ctx: TenantContext,
  id: bigint,
  patch: ProactiveDefinitionPatch,
  deps: ProactiveServiceDeps = {},
  expectedUpdatedAt?: Date,
): Promise<{
  current: ProactiveDefinitionDto;
  next: ProactiveDefinitionInput;
}> {
  const base = deps.base ?? basePrisma;
  // Refused before anything is read, so the field named is the caller's.
  parseInput(proactiveDefinitionPatchSchema, patch);
  const current = await getProactiveDefinition(ctx, id, base);
  if (
    expectedUpdatedAt &&
    current.updatedAt.getTime() !== expectedUpdatedAt.getTime()
  )
    throw definitionChanged(expectedUpdatedAt);
  const kept = patch.options
    ? keepFailureSettings(patch.options, current.options)
    : null;
  // Only the fields the patch names, and one it left out keeps the stored value.
  const data = sent(
    parseInput(proactiveDefinitionPatchSchema, {
      ...patch,
      ...(kept ? { options: kept.options } : {}),
    }),
  );
  const merged = parseInput(proactiveDefinitionWriteSchema, {
    key: current.key,
    name: current.name,
    inboxId: current.inboxId ?? "",
    description: current.description,
    template: current.template,
    text: current.text,
    options: current.options,
    answerWindowHours: current.answerWindowHours,
    ...replacedContent(data),
    ...data,
  });
  assertOneContent(merged);
  assertOptionsDistinct(merged.options);
  // biome-ignore lint/plugin/no-bigint-cast: the definition's own agent, read back as a string.
  const agentId = BigInt(current.agentId);
  const inbox = await runScopedOn(base, ctx, async (db) => {
    if (merged.key !== current.key) {
      const taken = await db.proactiveMessageDefinition.findUnique({
        where: { tenantId_key: { tenantId: tenantOf(ctx), key: merged.key } },
        select: { id: true },
      });
      if (taken) throw keyTaken(merged.key);
    }
    await assertActionToolsExist(db, merged.options);
    // biome-ignore lint/plugin/no-bigint-cast: the schema admits only digits.
    const next = await requireAgentInbox(db, agentId, BigInt(merged.inboxId));
    await assertTeamsStayInAccount(
      db,
      current,
      kept?.teams ?? (replacedContent(data).options ? [] : null),
      next,
    );
    return next;
  });
  assertInboxTakesText(merged, inbox);
  const channel = channelOf(ctx, agentId, deps);
  await assertTemplateUsable(channel, inbox, merged.template, merged.options);
  return { current, next: merged };
}

// `expectedUpdatedAt`: the revision the caller edited. Another one stored refuses the write, before the
// patch is checked against fields the caller never saw. Without it, only the fields sent are written
// over whatever is stored.
export async function updateProactiveDefinition(
  ctx: TenantContext,
  id: bigint,
  patch: ProactiveDefinitionPatch,
  deps: ProactiveServiceDeps = {},
  opts: { expectedUpdatedAt?: Date } = {},
): Promise<ProactiveDefinitionDto> {
  const base = deps.base ?? basePrisma;
  const expected = opts.expectedUpdatedAt;
  const { current, next } = await assertProactiveDefinitionUpdatable(
    ctx,
    id,
    patch,
    deps,
    expected,
  );
  try {
    return await runScopedOn(base, ctx, async (db) => {
      // Written only over the revision that was read and validated, so two edits running together
      // cannot silently put back each other's fields, and the audit's `before` is that revision.
      const written = await db.proactiveMessageDefinition.updateMany({
        where: { id, updatedAt: current.updatedAt },
        data: {
          key: next.key,
          name: next.name,
          // biome-ignore lint/plugin/no-bigint-cast: the schema admits only digits.
          inboxId: BigInt(next.inboxId),
          description: next.description,
          template: templateColumn(next.template),
          text: next.text,
          options: next.options as unknown as Prisma.InputJsonValue,
          answerWindowHours: next.answerWindowHours,
        },
      });
      if (written.count === 0) throw definitionChanged(expected);
      const row = await db.proactiveMessageDefinition.findUniqueOrThrow({
        where: { id },
        select: SELECT,
      });
      const dto = toDto(row);
      await auditMutation(db, ctx, {
        action: "proactive_message.update",
        target: `proactive_message:${dto.id}`,
        before: auditProjection(current),
        after: auditProjection(dto),
      });
      return dto;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw keyTaken(next.key);
    throw err;
  }
}

export async function deleteProactiveDefinition(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    const row = await db.proactiveMessageDefinition.findUnique({
      where: { id },
      select: SELECT,
    });
    if (!row) throw notFound();
    await db.proactiveMessageDefinition.delete({ where: { id } });
    await auditMutation(db, ctx, {
      action: "proactive_message.delete",
      target: `proactive_message:${id}`,
      before: auditProjection(toDto(row)),
    });
  });
}

export const DISPATCH_LIST_MAX = 100;
const TAPS_PER_DISPATCH_MAX = 20;

// The definition's recent dispatches, newest first: what the console lists with each one's state and
// the reason it stopped.
export async function listProactiveDispatches(
  ctx: TenantContext,
  definitionId: bigint,
  limit = 20,
  base: PrismaClient = basePrisma,
): Promise<ProactiveDispatchDto[]> {
  const take = Math.min(Math.max(1, Math.trunc(limit)), DISPATCH_LIST_MAX);
  return runScopedOn(base, ctx, async (db) => {
    const def = await db.proactiveMessageDefinition.findUnique({
      where: { id: definitionId },
      select: { id: true },
    });
    if (!def) throw notFound();
    const rows = await db.proactiveDispatch.findMany({
      where: { definitionId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take,
      include: {
        taps: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: TAPS_PER_DISPATCH_MAX,
        },
      },
    });
    return rows.map(dispatchDto);
  });
}

export function dispatchDto(r: {
  id: bigint;
  eventId: string;
  definitionKey: string;
  status: string;
  reason: string | null;
  conversationId: bigint | null;
  chatwootConversationId: number | null;
  answerUntil: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  taps?: Array<{
    optionIndex: number;
    optionText: string;
    behavior: string;
    outcome: string;
    toolName: string | null;
    detail: string | null;
    replyText: string | null;
    sensitive: boolean;
    createdAt: Date;
  }>;
}): ProactiveDispatchDto {
  return {
    id: String(r.id),
    eventId: r.eventId,
    key: r.definitionKey,
    status: r.status,
    reason: r.reason === null ? null : maskPhones(r.reason),
    conversationId: r.conversationId === null ? null : String(r.conversationId),
    chatwootConversationId: r.chatwootConversationId,
    answerUntil: r.answerUntil,
    sentAt: r.sentAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    taps: (r.taps ?? []).map((t) => ({
      optionIndex: t.optionIndex,
      optionText: t.optionText,
      behavior: t.behavior,
      outcome: t.outcome,
      toolName: t.toolName,
      detail: t.detail,
      replyText: t.sensitive ? null : t.replyText,
      sensitive: t.sensitive,
      createdAt: t.createdAt,
    })),
  };
}

export interface ProactiveInboxOption {
  id: string;
  name: string | null;
  supportsTemplates: boolean;
  // What the inbox sends, null for one no proactive message goes out on.
  content: ProactiveContentKind | null;
  // Who a text reaches from it, null when it sends none. By the channel alone when its reply window could
  // not be read right now: the dispatch asks again.
  textReach: TextReach | null;
  // Writing first to people who never wrote to this number can get it banned.
  banRisk: boolean;
  // The inbox's approved templates. Empty for an inbox that cannot send one, and for one whose
  // templates could not be read (`templatesRead` false).
  templates: TemplateDefinition[];
  templatesRead: boolean;
}

// The agent's inboxes as the definition form offers them: what each one sends, to whom, and its templates.
export async function listProactiveInboxes(
  ctx: TenantContext,
  agentId: bigint,
  deps: ProactiveServiceDeps = {},
): Promise<ProactiveInboxOption[]> {
  const base = deps.base ?? basePrisma;
  const inboxes = await runScopedOn(base, ctx, async (db) => {
    await requireAgent(db, agentId);
    // biome-ignore lint/plugin/one-conversation-responder: the inboxes the agent is bound to, for the definition's form.
    return db.inbox.findMany({
      where: { agentId },
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        chatwootInstanceId: true,
        chatwootInboxId: true,
        channelType: true,
        provider: true,
      },
    });
  });
  const channel = channelOf(ctx, agentId, deps);
  return Promise.all(
    inboxes.map(async (ib) => {
      const supports = channel.supportsTemplates(ib);
      let templates: TemplateDefinition[] = [];
      let read = true;
      if (supports) {
        try {
          templates = await channel.templates(ib);
        } catch {
          read = false;
        }
      }
      return {
        id: String(ib.id),
        name: ib.name,
        supportsTemplates: supports,
        content: inboxContentKind(ib),
        textReach: await channel.textReach(ib).catch(() => inboxTextReach(ib)),
        banRisk: inboxRisksBan(ib),
        templates,
        templatesRead: read,
      };
    }),
  );
}
