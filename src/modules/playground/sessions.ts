import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { getCheckpointer } from "@/graph/checkpointer";
import { DATA_FENCE } from "@/graph/nudge";
import { customerFacingReply, proactiveReply } from "@/graph/silence";
import { PLAYGROUND_SIMULATED_NATIVE_TOOL_NAMES } from "@/graph/tools/channel-natives";
import {
  buildPlaygroundTrace,
  collectTraceSources,
  type TraceEntry,
  type TraceGuardrail,
  type TraceSource,
  withCallVerdicts,
} from "@/graph/trace";
import {
  addUsageGroup,
  emptyTurnUsage,
  type TurnUsage,
  usdOrNull,
} from "@/graph/usage";
import { NotFoundError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import { AUDIO_SEM_TRANSCRICAO_A_TEMPO } from "@/modules/chatwoot/render";
import { documentToolName } from "@/modules/documents/templates";
import { listThreadMedia } from "./media";
import { isValidPlaygroundThread, newPlaygroundThreadId } from "./thread";
import { type LoadedTurnNote, listThreadTurnNotes } from "./turn-notes";

// Server-side playground session history. The PlaygroundSession table holds ONLY metadata
// (threadId + title + timestamps, tenant-scoped + RLS); the conversation itself lives in the
// LangGraph checkpointer keyed by threadId — the single source of truth. Reopening a session
// reconstructs the transcript from the checkpointer (no conversation body duplicated in our DB).

// Conversation native tools are always simulated in the playground, so label their results as such
// on reopen too (the mock config isn't persisted, so mocked results show unlabeled on replay).
const SIMULATED_TOOL_NAMES = new Set<string>(
  PLAYGROUND_SIMULATED_NATIVE_TOOL_NAMES,
);

const TITLE_MAX = 80;
const LIST_LIMIT = 30;

function msgType(m: BaseMessage): string {
  const anyM = m as unknown as {
    getType?: () => string;
    _getType?: () => string;
  };
  return anyM.getType?.() ?? anyM._getType?.() ?? "";
}

// The turn's reply: the last AI message in the slice. Not the graph's lastAssistantText, which
// returns the last message regardless of type and would echo a silent follow-up's nudge text.
function lastAi(
  messages: BaseMessage[],
  // Which rule sanitizes it, the one the live run used: `proactiveReply` strips a stray token from a
  // follow-up's reply; `customerFacingReply` keeps it in an ordinary turn (editing a customer-facing
  // answer is the data loss docs/graph.md prohibits).
  followup: boolean,
): { text: string; id?: string } {
  // NOTE: the LAST AI message, even when it is empty: a silent turn ends with an empty AI message,
  // and an earlier tool-calling AI message in the slice can carry text that was never the reply.
  for (let k = messages.length - 1; k >= 0; k--) {
    const m = messages[k] as BaseMessage;
    if (msgType(m) === "ai") {
      const terminal = contentToText(m.content).trim();
      if (!terminal) {
        const id = (m as unknown as { id?: unknown }).id;
        return { text: "", id: typeof id === "string" ? id : undefined };
      }
      const txt = contentToText(m.content).trim();
      if (txt) {
        const id = (m as unknown as { id?: unknown }).id;
        // NOTE: the checkpointer holds the RAW turn, so the reload re-sanitizes (else `[[SKIP]]`
        // shows again). After picking which message is the reply: a sentinel-only turn is silent,
        // and walking past it would render the previous exchange's text.
        return {
          text: followup
            ? proactiveReply(txt).text
            : customerFacingReply(txt).text,
          id: typeof id === "string" ? id : undefined,
        };
      }
    }
  }
  return { text: "" };
}

function messageId(m: BaseMessage): string | undefined {
  const id = (m as unknown as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) =>
        typeof c === "string"
          ? c
          : c && typeof c === "object" && "text" in c
            ? String((c as { text: unknown }).text)
            : "",
      )
      .join("");
  }
  return "";
}

// Inbound audio is fed to the agent wrapped as <mensagem-de-audio>…</mensagem-de-audio> (or an
// "inaudible" marker). Unwrap it back to the bare transcription for display + flag it as audio.
function unwrapAudio(raw: string): { text: string; audio: boolean } {
  const m = raw.match(/^<mensagem-de-audio>([\s\S]*)<\/mensagem-de-audio>$/);
  if (m) return { text: (m[1] ?? "").trim(), audio: true };
  if (
    raw.startsWith("<mensagem de áudio não audível") ||
    raw.startsWith(`<${AUDIO_SEM_TRANSCRICAO_A_TEMPO}`)
  )
    return { text: "", audio: true };
  return { text: raw, audio: false };
}

// A playground file turn is rendered as a BARE marker (no inReplyTo/text prefix — the playground
// passes text:"" and no quote): <imagem>…</imagem>, <documento>…</documento>, or a "couldn't
// extract" notice. Recover the kind + extracted content so reopening shows the inline image / file
// chip + description. The content lives only here (checkpointer), never our DB.
function unwrapFileMarker(raw: string): {
  extractKind?: "image" | "document" | "unsupported";
  extracted?: string;
} {
  const img = raw.match(/^<imagem>([\s\S]*)<\/imagem>$/);
  if (img) return { extractKind: "image", extracted: (img[1] ?? "").trim() };
  const doc = raw.match(/^<documento>([\s\S]*)<\/documento>$/);
  if (doc) return { extractKind: "document", extracted: (doc[1] ?? "").trim() };
  if (raw.startsWith("<usuário enviou uma imagem"))
    return { extractKind: "image" };
  if (raw.startsWith("<usuário enviou um arquivo"))
    return { extractKind: "unsupported" };
  return {};
}

export interface RebuiltMedia {
  id: string;
  kind: string;
  mime: string;
  fileName: string | null;
}

export interface RebuiltTurn {
  role: "user" | "assistant";
  text: string;
  audio?: boolean;
  followup?: boolean;
  // For a user file turn: the extraction kind + content recovered from the rendered marker (so a
  // reopened session shows the inline image / file chip + the extracted description).
  extractKind?: "image" | "document" | "unsupported";
  extracted?: string;
  // The checkpointer message id this turn maps to (for joining persisted media on reopen).
  messageId?: string;
  // Persisted media attached to this turn (recorded audio / uploaded file / TTS reply).
  media?: RebuiltMedia[];
  // The guardrail removed a reply the agent DID write. Only meaningful on a follow-up, where the
  // client renders a suppression note instead of an empty bubble, because "nothing was sent" and
  // "the agent chose silence" are different statements.
  suppressed?: boolean;
  // A reply whose terminal message is empty, kept only so a turn note can annotate it where it
  // happened, with its trace, sources and usage. `applyTurnNotes` drops the ones no note claims,
  // unless the turn called a tool.
  emptyReply?: true;
  // The id of the human message that opened this turn, minted by the service as the turn's own id:
  // the turn's ledger rows carry it, which is how a reopened session gives each reply its usage line.
  // A follow-up opens on its nudge, so it has one too; a legacy SystemMessage follow-up does not.
  turnId?: string;
  // What this turn spent, from the ledger rows carrying its turnId. Absent for a turn from before
  // the column, and for one whose calls the ledger has no id for.
  usage?: TurnUsage;
  trace: TraceEntry[];
  sources: TraceSource[];
}

// Walk the full checkpointer message list into display turns. A turn opens on a human message (a
// user turn + the agent reply) or a system message (an injected follow-up nudge → a proactive
// assistant turn; silent follow-ups produce nothing and are skipped). Per-turn traces are rebuilt
// from each slice. Intermediate tool/AI messages belong to the turn's trace, never a separate bubble.
export function rebuildPlaygroundTurns(
  messages: BaseMessage[],
  // Tool names simulated for THIS agent beyond the fixed conversation set — the document tools its
  // granted templates produce. The live trace labels them; without them here the same result loses
  // its badge on reopen and reads as a document that was really issued.
  extraSimulated: Iterable<string> = [],
  // Also return a turn for a reply whose terminal message is empty (`emptyReply`), for
  // `applyTurnNotes` to annotate in place. Off for readers that want only what renders.
  opts: { emptyReplies?: boolean } = {},
): RebuiltTurn[] {
  const simulated = new Set<string>([
    ...SIMULATED_TOOL_NAMES,
    ...extraSimulated,
  ]);
  const turns: RebuiltTurn[] = [];
  const n = messages.length;
  let i = 0;
  while (i < n) {
    const ty = msgType(messages[i] as BaseMessage);
    if (ty !== "human" && ty !== "system") {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n) {
      const tj = msgType(messages[j] as BaseMessage);
      if (tj === "human" || tj === "system") break;
      j++;
    }
    const slice = messages.slice(i, j);
    const trace = buildPlaygroundTrace(slice, {
      simulatedNames: simulated,
    });
    const sources = collectTraceSources(trace);
    const human = ty === "human" ? (messages[i] as BaseMessage) : null;
    const opening = human ? messageId(human) : undefined;
    const turn = opening ? { turnId: opening } : {};
    const raw = human ? contentToText(human.content) : "";
    // A slice is a FOLLOW-UP when its opening human turn carries the nudge fence, or when it is a
    // system message at all (the legacy shape below). Decided before the reply is read, because it
    // decides which rule reads it.
    const isFollowup = human ? raw.includes(DATA_FENCE) : true;
    const reply = lastAi(slice, isFollowup);
    if (human) {
      // NOTE: A proactive follow-up is injected as a HUMAN turn (a SystemMessage would make strict
      // providers reject the call — see graph.ts). renderNudge always embeds DATA_FENCE, which can't
      // be forged from user input, so it cleanly distinguishes a nudge from a real user message.
      if (isFollowup) {
        if (reply.text || (opts.emptyReplies && reply.id))
          turns.push({
            role: "assistant",
            text: reply.text,
            followup: true,
            ...(reply.id ? { messageId: reply.id } : {}),
            ...(reply.text ? {} : { emptyReply: true as const }),
            ...turn,
            trace,
            sources,
          });
        i = j;
        continue;
      }
      const { text, audio } = unwrapAudio(raw);
      // A file turn's marker isn't user-facing text — the inline image / chip carries it, so blank
      // the bubble text and surface the parsed kind + extraction instead.
      const file = audio ? {} : unwrapFileMarker(raw);
      turns.push({
        role: "user",
        text: file.extractKind ? "" : text,
        ...(audio ? { audio: true } : {}),
        ...(file.extractKind ? { extractKind: file.extractKind } : {}),
        ...(file.extracted ? { extracted: file.extracted } : {}),
        ...(messageId(human) ? { messageId: messageId(human) } : {}),
        ...turn,
        trace: [],
        sources: [],
      });
      if (reply.text || (opts.emptyReplies && reply.id))
        turns.push({
          role: "assistant",
          text: reply.text,
          ...(reply.id ? { messageId: reply.id } : {}),
          ...(reply.text ? {} : { emptyReply: true as const }),
          ...turn,
          trace,
          sources,
        });
    } else if (reply.text) {
      // Legacy: a follow-up persisted as a SystemMessage by an older build → proactive reply
      // (silent follow-ups added nothing → skip).
      turns.push({
        role: "assistant",
        text: reply.text,
        followup: true,
        ...(reply.id ? { messageId: reply.id } : {}),
        trace,
        sources,
      });
    }
    i = j;
  }
  return turns;
}

// Where a placement goes. `after` is the message it follows; `whenUnanchored` is what a NULL after
// means: an input block with no anchor happened on an empty thread and belongs first, while an
// annotation whose user message was never recorded belongs at the end. An `after` that is set but
// never seen falls to the end either way.
interface Placement {
  after: string | null;
  whenUnanchored: "start" | "end";
  render: () => RebuiltTurn[];
}

// Direction IS position: the input screening ran before the graph and the output one after, so
// appending both would report an execution sequence the turn never had.
function verdictsAround(note: LoadedTurnNote, own: TraceEntry[]): TraceEntry[] {
  const before = note.guardrails.filter((g) => g.direction === "input");
  const after = note.guardrails.filter((g) => g.direction !== "input");
  return [...before, ...withCallVerdicts(own, after)];
}

// A reply the guardrail EMPTIED, which is not the same as an agent that had nothing to say. Read
// off the verdicts rather than off the text, or a turn the agent ended in silence would be
// reported as moderated.
// The one rule the live turn and the reopened session both read.
export function suppressedByGuardrail(note: {
  guardrails: readonly TraceGuardrail[];
  reply: string | null;
}): boolean {
  return note.guardrails.some(
    (g) =>
      g.outcome === "suppressed" ||
      // A hand-over that says nothing to the customer empties the reply the same way.
      (g.outcome === "handed-off" && !note.reply),
  );
}

// The turn the operator should read, in place of the one the thread produced.
function annotated(note: LoadedTurnNote, turn: RebuiltTurn): RebuiltTurn {
  return {
    ...turn,
    text: note.reply,
    ...(suppressedByGuardrail(note) ? { suppressed: true } : {}),
    trace: verdictsAround(note, turn.trace),
  };
}

// The same turn when the thread has none to override: the agent's reply was empty, so the rebuild
// dropped it, and the verdict would go with it.
function annotatedReply(note: LoadedTurnNote): RebuiltTurn {
  return {
    role: "assistant",
    text: note.reply,
    ...(note.userMessageId ? { turnId: note.userMessageId } : {}),
    ...(suppressedByGuardrail(note) ? { suppressed: true } : {}),
    trace: verdictsAround(note, []),
    sources: [],
  };
}

// Whether a turn no note claims is drawn. An empty reply is only for its tools: an observer's turn
// ends without text, and what it called is all it has to show.
const shows = (t: RebuiltTurn): boolean =>
  !t.emptyReply || (!t.followup && t.trace.length > 0);

function shownTurn({ emptyReply: _, ...turn }: RebuiltTurn): RebuiltTurn {
  return turn;
}

// Folds the transcript notes over the checkpointer-derived turns. A note WITH a message id overrides
// that reply; one without is a turn the thread never received (the input block); an override whose
// message the rebuild dropped (an empty reply) is placed like the latter. A target that no longer
// resolves still renders, at the end: losing the turn is what this store exists to prevent.
export function applyTurnNotes(
  turns: RebuiltTurn[],
  notes: LoadedTurnNote[],
): RebuiltTurn[] {
  if (notes.length === 0) return turns.filter(shows).map(shownTurn);
  // What the transcript actually shows. An id the rebuild kept can be overridden in place; anything
  // else has to be placed, however it was stored.
  const shown = new Set(
    turns.map((t) => t.messageId).filter((id): id is string => !!id),
  );
  const overrides = new Map<string, LoadedTurnNote>();
  const placements: Placement[] = [];
  for (const n of notes) {
    if (n.messageId && shown.has(n.messageId)) {
      overrides.set(n.messageId, n);
    } else if (n.messageId) {
      // The reply this annotates was empty, so the rebuild dropped it (an AI message with no text
      // adds no bubble). The verdict still has to reach the operator, next to the message it judged.
      placements.push({
        after: n.userMessageId,
        whenUnanchored: "end",
        render: () => [annotatedReply(n)],
      });
    } else {
      // A turn the thread never received at all. A null anchor is a statement, not a failure: the
      // thread was empty when it happened, so it goes first.
      placements.push({
        after: n.anchorMessageId,
        whenUnanchored: "start",
        render: () => blockedTurns(n),
      });
    }
  }
  // A turn the thread never received is rebuilt through the SAME renderer as every other turn, from
  // the two messages it would have been. Building it by hand is what lost the audio/file unwrapping
  // and the media join: the marker text rendered as a plain bubble, and there was no message id to
  // hang the recording on. The verdict lands on the last turn of the pair, which is the one the
  // operator reads it against.
  const blockedTurns = (n: LoadedTurnNote): RebuiltTurn[] => {
    const msgs: BaseMessage[] = [
      new HumanMessage({
        content: n.userText ?? "",
        ...(n.userMessageId ? { id: n.userMessageId } : {}),
      }),
    ];
    if (n.reply) msgs.push(new AIMessage({ content: n.reply }));
    const built = rebuildPlaygroundTurns(msgs);
    // A `silent` action leaves no reply, and the renderer drops an empty AI message by design (a
    // follow-up the agent declined adds nothing). Here it has to stay visible: the client discards
    // a user turn's trace, so hanging the verdict there loses it, and the operator is left with a
    // bare message and no sign that anything blocked it.
    if (!n.reply) {
      built.push({
        role: "assistant",
        text: "",
        suppressed: true,
        // NOTE: the note stands for this turn's reply, so it carries the turn's usage line.
        ...(n.userMessageId ? { turnId: n.userMessageId } : {}),
        trace: [...n.guardrails],
        sources: [],
      });
      return built;
    }
    const last = built[built.length - 1];
    if (last) last.trace = [...last.trace, ...n.guardrails];
    return built;
  };
  const out: RebuiltTurn[] = [];
  const placed = new Set<Placement>();
  for (const pl of placements) {
    if (pl.after === null && pl.whenUnanchored === "start") {
      out.push(...pl.render());
      placed.add(pl);
    }
  }
  for (const turn of turns) {
    const note = turn.messageId ? overrides.get(turn.messageId) : undefined;
    if (note && turn.role === "assistant") {
      const { emptyReply: _, ...kept } = annotated(note, turn);
      out.push(kept);
    } else if (shows(turn)) out.push(shownTurn(turn));
    for (const pl of placements) {
      if (!placed.has(pl) && pl.after !== null && pl.after === turn.messageId) {
        out.push(...pl.render());
        placed.add(pl);
      }
    }
  }
  for (const pl of placements) if (!placed.has(pl)) out.push(...pl.render());
  return out;
}

// Hands each turn's ledger usage to the reply the operator read for it: the LAST agent-side bubble
// carrying that turnId, where the live turn drew its line. A turn that billed calls and replied
// nothing gets its empty bubble back after the user's message, with the line, but only where the
// ledger has rows for it. A silent follow-up has no user message to follow, so its calls stay in the
// session total only.
export function attachTurnUsage(
  turns: RebuiltTurn[],
  byTurn: ReadonlyMap<string, TurnUsage>,
): RebuiltTurn[] {
  if (byTurn.size === 0) return turns;
  const last = new Map<string, number>();
  turns.forEach((t, i) => {
    if (t.role === "assistant" && t.turnId && byTurn.has(t.turnId))
      last.set(t.turnId, i);
  });
  const out: RebuiltTurn[] = [];
  turns.forEach((t, i) => {
    const usage = t.turnId ? byTurn.get(t.turnId) : undefined;
    if (t.role === "assistant") {
      out.push(usage && last.get(t.turnId ?? "") === i ? { ...t, usage } : t);
      return;
    }
    out.push(t);
    if (usage && t.turnId && !last.has(t.turnId))
      out.push({
        role: "assistant",
        text: "",
        turnId: t.turnId,
        usage,
        trace: [],
        sources: [],
      });
  });
  return out;
}

async function usageByTurn(
  base: PrismaClient,
  ctx: TenantContext,
  threadId: string,
): Promise<Map<string, TurnUsage>> {
  const tenantId = ctx.tenantId as bigint;
  const groups = await runScopedOn(base, ctx, (db) =>
    db.llmUsage.groupBy({
      by: ["turnId", "node", "priceTable"],
      where: {
        tenantId,
        threadId,
        source: "playground",
        turnId: { not: null },
      },
      _count: { _all: true, costUsd: true },
      _sum: {
        promptTokens: true,
        cachedReadTokens: true,
        cacheCreationTokens: true,
        cacheCreation1hTokens: true,
        completionTokens: true,
        costUsd: true,
      },
    }),
  );
  const out = new Map<string, TurnUsage>();
  for (const g of groups) {
    if (!g.turnId) continue;
    const usage = out.get(g.turnId) ?? emptyTurnUsage();
    addUsageGroup(usage, {
      node: g.node,
      calls: g._count._all,
      promptTokens: g._sum.promptTokens,
      cachedReadTokens: g._sum.cachedReadTokens,
      cacheCreationTokens: g._sum.cacheCreationTokens,
      cacheCreation1hTokens: g._sum.cacheCreation1hTokens,
      completionTokens: g._sum.completionTokens,
      costUsd: usdOrNull(g._sum.costUsd),
      pricedCalls: g._count.costUsd,
      priceTable: g.priceTable,
    });
    out.set(g.turnId, usage);
  }
  return out;
}

// A playground thread whose agent was deleted while it ran: its notes and its checkpoint, written
// after the delete swept the agent's sessions.
async function forgetDeletedAgentThread(
  base: PrismaClient,
  ctx: TenantContext,
  agentId: bigint,
  threadId: string,
): Promise<void> {
  await runScopedOn(base, ctx, (db) =>
    db.playgroundTurnNote.deleteMany({ where: { agentId, threadId } }),
  );
  await (await getCheckpointer()).deleteThread(threadId);
}

// Upsert the session metadata after a turn. Best-effort: a history-write hiccup must never break the
// reply. The title is set once (on create, from the first turn) and only bumped afterwards.
export async function upsertPlaygroundSession(
  base: PrismaClient,
  ctx: TenantContext,
  agentId: bigint,
  threadId: string,
  titleHint: string,
): Promise<void> {
  const tenantId = ctx.tenantId as bigint;
  if (!isValidPlaygroundThread(threadId, tenantId, agentId)) return;
  const title = clipText(titleHint.replace(/\s+/g, " ").trim(), TITLE_MAX);
  try {
    const agentGone = await runScopedOn(base, ctx, async (db) => {
      // The agent row, shared against `deleteAgent`'s lock: a turn that ran while its agent was
      // deleted finds it gone here and recreates no session, and one that got here first has its
      // session taken by the delete.
      const [agent] = await db.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM agents WHERE id = ${agentId} FOR KEY SHARE`;
      if (!agent) return true;
      await db.playgroundSession.upsert({
        where: { tenantId_threadId: { tenantId, threadId } },
        create: { tenantId, agentId, threadId, title },
        update: { updatedAt: new Date() },
      });
      return false;
    });
    // NOTE: what that turn wrote after the delete took its sessions has no session left to reach it.
    if (agentGone) await forgetDeletedAgentThread(base, ctx, agentId, threadId);
  } catch (e) {
    logger.warn(
      "playground: session upsert failed: %s",
      e instanceof Error ? e.message : String(e),
    );
  }
}

export interface PlaygroundSessionMeta {
  threadId: string;
  title: string;
  updatedAt: string;
}

export async function listPlaygroundSessions(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<PlaygroundSessionMeta[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.playgroundSession.findMany({
      where: { agentId },
      orderBy: { updatedAt: "desc" },
      take: LIST_LIMIT,
      select: { threadId: true, title: true, updatedAt: true },
    }),
  );
  return rows.map((r) => ({
    threadId: r.threadId,
    title: r.title,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

// Reconstruct a past session's transcript. The session row existing in OUR tenant-scoped table is
// the authorization that this thread belongs to the tenant; the thread shape is re-validated too,
// since the checkpointer is not under RLS (the thread prefix is its fence).
export async function getPlaygroundSessionTurns(
  ctx: TenantContext,
  agentId: bigint,
  threadId: string,
  base: PrismaClient = basePrisma,
): Promise<RebuiltTurn[]> {
  const tenantId = ctx.tenantId as bigint;
  if (!isValidPlaygroundThread(threadId, tenantId, agentId)) {
    throw new NotFoundError("session not found", "errors.sessionNotFound");
  }
  const exists = await runScopedOn(base, ctx, (db) =>
    db.playgroundSession.findUnique({
      where: { tenantId_threadId: { tenantId, threadId } },
      select: { id: true },
    }),
  );
  if (!exists) {
    throw new NotFoundError("session not found", "errors.sessionNotFound");
  }
  const checkpointer = await getCheckpointer();
  const tuple = await checkpointer.getTuple({
    configurable: { thread_id: threadId },
  });
  const channel = tuple?.checkpoint?.channel_values as
    | { messages?: unknown }
    | undefined;
  const messages = Array.isArray(channel?.messages)
    ? (channel.messages as BaseMessage[])
    : [];
  // The agent's own document tools, so a simulated issuance keeps its badge on reopen.
  //
  // Derived from the grants as they stand NOW, which is a known limit rather than an oversight: a
  // template whose grant was removed, renamed or deleted since the turn loses its badge when the
  // session is reopened, and the call then reads as a live external action. Fixing it properly means
  // persisting the simulated names WITH each turn — a column, a migration and a write on every
  // playground turn, for a badge on a historical session whose tool no longer exists. The trade is
  // not worth it; the limit is written here so the next reader knows it was weighed.
  const documentTools = await runScopedOn(base, ctx, (db) =>
    db.agentToolSelection.findMany({
      where: { agentId, source: "DOCUMENT" },
      select: { documentTemplate: { select: { slug: true } } },
    }),
  );
  const turns = applyTurnNotes(
    rebuildPlaygroundTurns(
      messages,
      documentTools
        .map((g) => g.documentTemplate?.slug)
        .filter((slug): slug is string => !!slug)
        .map(documentToolName),
      { emptyReplies: true },
    ),
    await listThreadTurnNotes(base, ctx, threadId),
  );

  // Join persisted media onto the turns by message id (best-effort replay — if the checkpointer
  // didn't round-trip the message id, the media simply isn't re-attached, never an error).
  const media = await listThreadMedia(ctx, threadId, base);
  if (media.length > 0) {
    const byMessage = new Map<string, RebuiltMedia[]>();
    for (const m of media) {
      const list = byMessage.get(m.messageId) ?? [];
      list.push({ id: m.id, kind: m.kind, mime: m.mime, fileName: m.fileName });
      byMessage.set(m.messageId, list);
    }
    for (const turn of turns) {
      if (turn.messageId) {
        const attached = byMessage.get(turn.messageId);
        if (attached) turn.media = attached;
      }
    }
  }
  return attachTurnUsage(turns, await usageByTurn(base, ctx, threadId));
}

// A fresh thread for a session about to start, so its first call is billed to a thread
// the console already holds. Only an id: nothing is written until a turn runs on it. The agent is
// read under the caller's scope first, so an id for another tenant's agent is a 404, not a string.
export async function startPlaygroundThread(
  ctx: TenantContext,
  agentId: bigint,
  base: PrismaClient = basePrisma,
): Promise<string> {
  const agent = await runScopedOn(base, ctx, (db) =>
    db.agent.findUnique({ where: { id: agentId }, select: { id: true } }),
  );
  if (!agent)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
  return newPlaygroundThreadId(ctx.tenantId as bigint, agentId);
}

// What a session has spent so far, from the ledger: the total a reopened session
// shows. The live turns sum the same rows in process (`sumTurnUsage`), counted only when on this
// thread, so the two totals are one sum read two ways. The session row existing in OUR tenant-scoped
// table is the authorization, as in getPlaygroundSessionTurns.
export async function getPlaygroundSessionUsage(
  ctx: TenantContext,
  agentId: bigint,
  threadId: string,
  base: PrismaClient = basePrisma,
): Promise<TurnUsage> {
  const tenantId = ctx.tenantId as bigint;
  if (!isValidPlaygroundThread(threadId, tenantId, agentId)) {
    throw new NotFoundError("session not found", "errors.sessionNotFound");
  }
  // Grouped by step, so the session total names its calls the way each turn does.
  const groups = await runScopedOn(base, ctx, (db) =>
    db.llmUsage.groupBy({
      by: ["node", "priceTable"],
      where: { tenantId, threadId, source: "playground" },
      _count: { _all: true, costUsd: true },
      _sum: {
        promptTokens: true,
        cachedReadTokens: true,
        cacheCreationTokens: true,
        cacheCreation1hTokens: true,
        completionTokens: true,
        costUsd: true,
      },
    }),
  );
  const usage = emptyTurnUsage();
  for (const g of groups) {
    addUsageGroup(usage, {
      node: g.node,
      calls: g._count._all,
      promptTokens: g._sum.promptTokens,
      cachedReadTokens: g._sum.cachedReadTokens,
      cacheCreationTokens: g._sum.cacheCreationTokens,
      cacheCreation1hTokens: g._sum.cacheCreation1hTokens,
      completionTokens: g._sum.completionTokens,
      costUsd: usdOrNull(g._sum.costUsd),
      pricedCalls: g._count.costUsd,
      priceTable: g.priceTable,
    });
  }
  return usage;
}

// Remove a session from history, thread and all. The turn endpoint accepts any thread id that passes
// the fence, so a leftover thread could be reopened with its moderation notes gone: the raw replies
// a guardrail replaced, presented as the agent's own.
export async function deletePlaygroundSession(
  ctx: TenantContext,
  agentId: bigint,
  threadId: string,
  base: PrismaClient = basePrisma,
): Promise<void> {
  const tenantId = ctx.tenantId as bigint;
  // The fence is what makes the line below safe to run at all: `deleteThread` is scoped by nothing,
  // and every Chatwoot conversation is a thread in the same checkpointer.
  if (!isValidPlaygroundThread(threadId, tenantId, agentId)) {
    throw new NotFoundError("session not found", "errors.sessionNotFound");
  }
  // NOTE: verifies the tenant BEFORE the unscoped delete: checkpointer threads outlive the tenant row
  // (no RLS, no foreign key), and refusing afterwards would erase a transcript on a refused request.
  // `runScopedOn` verifies nothing for a caller whose id came from a row.
  await runScopedOn(base, ctx, async () => undefined);
  // First, and not swallowed: dropping our rows and leaving the thread is the state above.
  const checkpointer = await getCheckpointer();
  await checkpointer.deleteThread(threadId);
  await runScopedOn(base, ctx, async (db) => {
    // NOTE: the transcript notes go with it; pruned separately they would put a still-reloadable
    // session back to the raw reply.
    await db.playgroundTurnNote.deleteMany({ where: { agentId, threadId } });
    await db.playgroundSession.deleteMany({ where: { agentId, threadId } });
  });
}
