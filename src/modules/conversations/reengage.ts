import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { resolveGraphThreadId } from "@/graph/checkpointer";
import {
  clearFlushHold,
  isFlushHeld,
  isTurnInFlight,
  markFlushHold,
} from "@/graph/inflight";
import { type AgentConfig, loadAgentConfig } from "@/graph/prepare";
import type { RunAgentTurnOutcome, RuntimeDeps } from "@/graph/runtime";
import { turnOwnsThread } from "@/graph/thread-claim";
import {
  AppError,
  NotFoundError,
  TenantTargetRequiredError,
} from "@/lib/errors";
import { ModelCredentialUnavailableError } from "@/lib/model-credential";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import {
  type ChatwootMessageRow,
  outboundAuthor,
  pendingIncoming,
} from "@/modules/chatwoot/messages";
import { shouldBotHandle } from "@/modules/chatwoot/normalize";
import { botsOf } from "@/modules/chatwoot/our-bots";
import type { AuthContext } from "@/modules/contact-auth/check";
import {
  authorizeContact,
  type ContactAuthStage,
  contactAuthFlowEvent,
} from "@/modules/contact-auth/service";
import {
  contactAuthHasEndpointStage,
  contactAuthHasRuleStage,
} from "@/modules/contact-auth/settings";
import { recordConversationAction } from "@/modules/conversations/audit";
import { responderOf } from "@/modules/conversations/responder";
import { coalesceAndRunTurn, readBurstPage } from "@/modules/debounce/handler";
import {
  readClaimedMessageIds,
  readHandledWatermark,
} from "@/modules/debounce/watermark";
import { emitFlowEvent } from "@/modules/flowlog/service";
import { fixedActionTaps } from "@/modules/proactive-messages/tap";
import {
  announceSpendCeiling,
  type SpendCeilingResult,
  spendCeilingVerdict,
} from "@/modules/spend-ceiling/service";
import { clearConversationError } from "./error";

// Manual re-engage: re-fires the agent turn on a conversation without a new customer message, the
// recovery path after a failed turn. It answers the unanswered tail through the debounce flush's
// coalesce machinery (the shared reply claim makes a double click, a racing flush and its retry post
// at most once). It honors the assignee gate (a human-owned conversation does nothing) and the
// contact-authorization gate, since it runs the model and sends. A successful post clears lastError.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

function requireTenant(ctx: TenantContext): bigint {
  if (ctx.tenantId === null) {
    throw new TenantTargetRequiredError();
  }
  return ctx.tenantId;
}

// The unanswered tail: incoming customer messages after the last outgoing/template message (what the
// customer said that we have not replied to). No outgoing yet ⇒ the whole page (first turn failed).
//
// A PRIVATE outgoing message is a note to the operator's own team, not a reply, and Chatwoot stores
// it after the message it is about — so counting one as the last reply makes the tail empty and the
// re-engage a no-op. The conversations most likely to be re-engaged are exactly the ones carrying
// such a note: a failed turn, an out-of-hours notice, a contact-authorization refusal. Same reason
// `pendingIncoming` skips private messages on the incoming side.
function incomingAfterLastOutgoing(
  messages: ChatwootMessageRow[],
  endsTail?: (m: ChatwootMessageRow) => boolean,
): ChatwootMessageRow[] {
  let lastOut = 0;
  for (const m of messages) {
    const by = outboundAuthor(m, null);
    if (
      by !== null &&
      // An automatic message answers nothing, by the platform's mark.
      by !== "platform" &&
      // NOTE: An operator's reaction is not a reply either: an emoji on an older message would close
      // the request asked after it. Same exclusion as `foreignReplyBoundary`.
      !m.isReaction &&
      (endsTail?.(m) ?? true) &&
      m.id > lastOut
    ) {
      lastOut = m.id;
    }
  }
  return pendingIncoming(messages, lastOut > 0 ? lastOut : null);
}

export type ReengageOutcome =
  // Said as "taken-over" here: for whoever pressed the button it is the same event.
  | Exclude<RunAgentTurnOutcome, "agent-changed">
  | "empty"
  | "gate-closed"
  | "not-authorized"
  // The tenant is past its month's tokens. Its own outcome rather than a silent no-reply, because
  // this path is an operator pressing a button: they are owed the reason, and it is one they can
  // act on from the settings page.
  | "over-ceiling"
  // Outro turno já estava lendo esta thread de memória quando o botão foi apertado. Recusar, e não
  // enfileirar, porque a rota é síncrona e o console segura o botão: uma espera sem teto vira
  // spinner eterno e 502 do proxy, que diz ao operador menos do que este desfecho diz. Ele clica de
  // novo, e quem responde o cliente nesse meio-tempo é o turno que já estava rodando.
  | "busy";

export interface ReengageResult {
  outcome: ReengageOutcome;
  // Of `over-ceiling` and `not-authorized`, what a delivery refused the same way does with the
  // conversation: "team" opens it, "stays" is the operator's setting not to, "retry" is a gate that
  // could not answer. Nothing is done here, because an operator is looking at the button.
  refusal?: "team" | "stays" | "retry";
  // A turn ran to one of its own ends, so asking again would run it again.
  ran?: true;
}

const TURN_ENDED = new Set<RunAgentTurnOutcome>([
  "posted",
  "posted-partial",
  "skipped",
  "empty",
  "blocked",
]);

// Whether a turn is reading this conversation's memory now, here or on another replica.
export async function turnRunning(
  tenantId: bigint,
  conversationDbId: bigint,
  base: PrismaClient,
): Promise<boolean> {
  const conv = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.conversation.findUnique({
      where: { id: conversationDbId },
      select: {
        chatwootInstanceId: true,
        chatwootConversationId: true,
        contactInboxId: true,
      },
    }),
  );
  if (!conv) return false;
  const { chatwootInstanceId: instanceId, contactInboxId } = conv;
  const graphThreadId = resolveGraphThreadId(
    tenantId,
    instanceId,
    conv.chatwootConversationId,
    contactInboxId,
  );
  if (isTurnInFlight(graphThreadId) || isFlushHeld(graphThreadId)) return true;
  return (
    contactInboxId !== null &&
    turnOwnsThread(
      { tenantId, instanceId, contactInboxId, graphThreadId },
      base,
    )
  );
}

// Scoped read: resolve the conversation + its inbox's agent config (DB only; network is the turn).
// Named, because the preview asks for it too — see `assertConversationReengageable`.
type ResolvedReengage = Awaited<ReturnType<typeof resolveReengage>>;

function resolveReengage(
  base: PrismaClient,
  tenantId: bigint,
  conversationDbId: bigint,
  // Set by the preview. Resolving an A/B variant INSERTS the thread's assignment
  // (`resolveVariantOverride`), which lands in the experiment's denominator: the apply is about to run
  // the tested prompt and wants it, while a dry run must not enrol a conversation that never took a
  // turn. Memory compaction passes it for the same reason.
  opts: { skipExperiment?: boolean } = {},
) {
  return runScopedOn(base, sysCtx(tenantId), async (db) => {
    const conv = await db.conversation.findUnique({
      where: { id: conversationDbId },
      select: {
        id: true,
        chatwootInstanceId: true,
        chatwootConversationId: true,
        threadId: true,
        status: true,
        assigneeType: true,
        assigneeId: true,
        inboxId: true,
        // A CHAVE DA EXCLUSÃO. A memória de um contato é uma thread só, e as conversas dele são
        // várias: sem este campo a chave cai para a da conversa (`resolveGraphThreadId`), e um
        // segundo turno na mesma memória passa despercebido, que é o mesmo defeito por outra porta.
        contactInboxId: true,
      },
    });
    if (!conv) return "not-found" as const;
    if (!conv.inboxId) return "no-agent" as const;
    const { agentId, inbox } = await responderOf(
      db,
      { conversation: { id: conv.id }, stored: conv.inboxId },
      { inbox: { chatwootInboxId: true } },
    );
    if (agentId === null) return "no-agent" as const;
    const agentRow = await db.agent.findUnique({
      where: { id: agentId },
      select: { settings: true },
    });
    const loaded = await loadAgentConfig(
      db,
      {
        tenantId,
        instanceId: conv.chatwootInstanceId,
        conversationId: conv.chatwootConversationId,
        agentId,
        threadId: conv.threadId,
      },
      { skipExperiment: opts.skipExperiment, reportsMissingCredential: true },
    );
    if (!loaded) return "no-agent" as const;
    if (loaded.modelCredentialUnavailable) return "no-credential" as const;
    return {
      convDbId: conv.id,
      instanceId: conv.chatwootInstanceId,
      conversationId: conv.chatwootConversationId,
      inboxChatwootId: inbox.chatwootInboxId,
      threadId: conv.threadId,
      contactInboxId: conv.contactInboxId,
      status: conv.status,
      assigneeType: conv.assigneeType,
      assigneeId: conv.assigneeId,
      loaded,
      settings: agentRow?.settings ?? {},
    };
  });
}

// The two ways this resolution refuses, in one place, because the MCP preview must give the same
// answer (a preview saying "would re-engage" for an inbox with no agent names a message that can never
// be sent). An assertion function, so the caller keeps the resolved value with the sentinels narrowed.
function assertResolved(
  resolved: ResolvedReengage,
): asserts resolved is Exclude<
  ResolvedReengage,
  "not-found" | "no-agent" | "no-credential"
> {
  if (resolved === "not-found") {
    throw new NotFoundError(
      "conversation not found",
      "errors.conversationNotFound",
    );
  }
  if (resolved === "no-agent") {
    throw new AppError(
      "no agent is bound to this conversation's inbox",
      400,
      "errors.reengageNoAgent",
    );
  }
  if (resolved === "no-credential") throw new ModelCredentialUnavailableError();
}

// ADVISORY, like every other preview-side read on this surface: it runs outside the turn, so an
// inbox unbound between the two answers still refuses there.
export async function assertConversationReengageable(
  ctx: TenantContext,
  conversationDbId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  const tenantId = requireTenant(ctx);
  assertResolved(
    await resolveReengage(base, tenantId, conversationDbId, {
      skipExperiment: true,
    }),
  );
}

export async function reengageConversation(
  ctx: TenantContext,
  conversationDbId: bigint,
  deps: RuntimeDeps = {},
  base: PrismaClient = basePrisma,
  // For the pass over held conversations (./held-evidence.ts), which nobody pressed: Chatwoot's own
  // greeting after the customer's message does not answer it, and what an arriving message's turn leaves
  // out stays out.
  endsTail?: (m: ChatwootMessageRow, provider: string | null) => boolean,
  // That pass's job's signal, handed to the turn as a flush's is.
  signal?: AbortSignal,
): Promise<ReengageResult> {
  return answerTail(ctx, conversationDbId, null, deps, base, endsTail, signal);
}

// The same answer, asked by the agent's schedule opening instead of a person
// (../availability/resume-job.ts). It differs from the button in what counts as unanswered, in having
// a job behind it that can be retired or retried, and in owing the conversation the refusal a click
// reports to whoever pressed it.
export interface OpeningAnswer {
  // The customer's messages this opening still owes an answer to.
  selectTail: (messages: ChatwootMessageRow[]) => Promise<ChatwootMessageRow[]>;
  // The first message the closed schedule silenced, where the catch-up read starts.
  sinceMessageId: number;
  signal?: AbortSignal;
  afterThrow: "retry" | "dead_letter";
  stillWanted: (opts: { strict: boolean }) => Promise<boolean>;
  onOverCeiling: (
    verdict: SpendCeilingResult,
    loaded: AgentConfig,
  ) => Promise<void>;
}

export function answerAtOpening(
  tenantId: bigint,
  conversationDbId: bigint,
  opening: OpeningAnswer,
  deps: RuntimeDeps = {},
  base: PrismaClient = basePrisma,
): Promise<ReengageResult> {
  return answerTail(sysCtx(tenantId), conversationDbId, opening, deps, base);
}

async function answerTail(
  ctx: TenantContext,
  conversationDbId: bigint,
  opening: OpeningAnswer | null,
  deps: RuntimeDeps,
  base: PrismaClient,
  endsTail?: (m: ChatwootMessageRow, provider: string | null) => boolean,
  signal?: AbortSignal,
): Promise<ReengageResult> {
  const tenantId = requireTenant(ctx);
  const label = opening ? "resume" : "reengage";

  const resolved = await resolveReengage(base, tenantId, conversationDbId);

  assertResolved(resolved);

  // Assignee gate: never re-fire over a conversation a human owns (they should "return to agent"
  // first). runLoadedTurn re-checks before posting too, but gating early avoids a wasted LLM call.
  const gateOpen = shouldBotHandle(
    {
      assigneeType: resolved.assigneeType,
      assigneeId: resolved.assigneeId,
      status: resolved.status,
    },
    { ourAgentBotId: botsOf(resolved.loaded) },
  );
  if (!gateOpen) return { outcome: "gate-closed" };

  const graphThreadId = resolveGraphThreadId(
    tenantId,
    resolved.instanceId,
    resolved.conversationId,
    resolved.contactInboxId,
  );
  const contactInboxId = resolved.contactInboxId;
  // Uma recusa sem rastro lê no flowlog como um clique que nunca aconteceu, e "a thread estava
  // tomada" e "o clique não chegou" mandam investigar coisas diferentes. `skipped`, não `error`: um
  // turno estava rodando e este clique cedeu a vez, que é o desfecho correto.
  const recusaOcupada = (onde: "cedo" | "adjacente"): ReengageResult => {
    logger.info(
      "reengage refused: a turn already owns thread=%s (conv=%s, check=%s)",
      graphThreadId,
      String(resolved.conversationId),
      onde,
    );
    emitFlowEvent(
      {
        tenantId,
        turnId: crypto.randomUUID(),
        source: "inbox",
        conversationId: resolved.convDbId,
        agentId: resolved.loaded.agentId,
        inboxId: resolved.loaded.inboxDbId,
        threadId: resolved.threadId,
        base,
      },
      {
        stage: "debounce",
        level: "info",
        status: "skipped",
        detail: {
          outcome: "busy",
          label,
          // Qual das duas checagens recusou, porque a resposta muda o que se investiga: a barata
          // diz "turno neste processo"; a adjacente pode ser de outra réplica.
          check: onde,
        },
      },
    );
    return { outcome: "busy" };
  };

  // WHAT THIS CLICK WOULD ANSWER, computed once and used twice: here, to decide whether there is a
  // turn at all, and inside `coalesceAndRunTurn`, to build it. One expression rather than two,
  // because the pre-check and the turn disagreeing is how a gate ends up refusing work that was
  // never going to happen (or letting through work it should have stopped).
  const authCfg = resolved.loaded.contactAuthConfig;
  // THE WATERMARK AS THIS CALL FOUND IT, read before the round-trip below and used twice: as the
  // origin of the authorization floor, and as the ceiling this click's claim will accept. Everything
  // at or under it was settled by whatever went before — a human-owned stretch, an out-of-hours
  // skip, a turn that ended without a reply — and that is precisely the tail this button exists to
  // answer. What moves the mark AFTER this read belongs to somebody else, on both counts.
  const floorAtEntry = await readHandledWatermark({
    tenantId,
    conversationDbId: resolved.convDbId,
    base,
  });
  // Already spoken for is not part of the tail. The burst comes from the channel, not a
  // watermark, so a claim whose send failed leaves its message in the tail with a row on it; the
  // all-or-nothing claim would roll back this click and every later one, taking the newer unanswered
  // message with it. A dispensal is left alone: overturning those is what the button is for.
  const dropAlreadyClaimed = async (
    tail: ChatwootMessageRow[],
  ): Promise<ChatwootMessageRow[]> => {
    const spoken = await readClaimedMessageIds({
      tenantId,
      conversationDbId: resolved.convDbId,
      messageIds: tail.map((m) => m.id),
      as: resolved.loaded,
      base,
    });
    if (spoken.size === 0) return tail;
    const free = tail.filter((m) => !spoken.has(m.id));
    // UNLESS THAT LEAVES NOTHING, and then the claim answers instead of this filter. A tail whose
    // every message is already spoken for is not an empty tail, and reporting it as one tells the
    // operator there was nothing to answer when the truth is that something else is answering it.
    // Handed on whole, the claim loses on the conflict and the click reports `superseded`, which is
    // the word that names what happened. The case this filter exists for — one claimed message
    // beside a newer free one — is unaffected.
    return free.length === 0 ? tail : free;
  };
  const unanswered = async (messages: ChatwootMessageRow[]) =>
    opening
      ? opening.selectTail(messages)
      : incomingAfterLastOutgoing(
          messages,
          endsTail && ((m) => endsTail(m, resolved.loaded.whatsappProvider)),
        );
  const selectTail = authCfg.enabled
    ? async (messages: ChatwootMessageRow[]) => {
        // With the gate on, the tail drops what something else handled DURING this call: a
        // message refused while the authorization round-trip ran has the watermark past it but no
        // outgoing message after it, so it would reach the model. Only that window (above the entry
        // mark, under the fresh one): at or below the entry mark predates the click and stays, since a
        // deliberate skip leaves the watermark ahead of the last outgoing message and answering that
        // tail is the button's purpose. The debounce flush carries the same guard.
        const tail = await unanswered(messages);
        const handled = await readHandledWatermark({
          tenantId,
          conversationDbId: resolved.convDbId,
          base,
        });
        if (handled === null) return tail;
        return tail.filter(
          (m) =>
            m.id > handled || (floorAtEntry !== null && m.id <= floorAtEntry),
        );
      }
    : unanswered;
  // A tap on a proactive message's fixed action is the action's to answer, running or over, and only a
  // person may have the agent answer over it. An imported row is old history, not a request.
  const leftToAutomatic = async (
    tail: ChatwootMessageRow[],
    seen: ChatwootMessageRow[],
  ): Promise<ChatwootMessageRow[]> => {
    const taps = await fixedActionTaps({
      tenantId,
      conversation: {
        chatwootInstanceId: resolved.instanceId,
        chatwootConversationId: resolved.conversationId,
      },
      page: tail,
      seen,
      initiatedBy: "automatic",
      base,
    });
    return tail.filter((m) => !m.imported && !taps.has(m.id));
  };
  const selectPending = async (messages: ChatwootMessageRow[]) => {
    const tail = await selectTail(messages);
    return dropAlreadyClaimed(
      endsTail ? await leftToAutomatic(tail, messages) : tail,
    );
  };

  // NOTHING TO ANSWER ⇒ NOTHING TO REFUSE, and the gates below are all about a TURN. A conversation
  // whose last message is ours has no tail, so this click was always going to be a no-op: reporting
  // a spent budget for it tells the operator to raise a ceiling that would change nothing, and
  // spends an authorization call on somebody else's endpoint for a turn that will not run.
  //
  // It costs one Chatwoot read, on a path that was going to make one anyway. Deliberately NOT a
  // spend: the gates sit in front of the billed call, and a message fetch is not one.
  const preview = await loadChatwootClient(tenantId, resolved.instanceId, {
    base,
    makeClient: deps.makeClient,
  });
  // The fork keeps a customer's reaction on the default page only when the message it reacts to
  // is among that page's last twenty, and this click has no arm that saw the webhook, so it always
  // asks the catch-up read from the mark the operator is looking past. With no mark there is no floor,
  // and the default page alone is read.
  const catchUp = {
    armedLast: null,
    // The opening looks past messages the mark already covers, so it reads from the first of them.
    after: opening ? opening.sinceMessageId - 1 : floorAtEntry,
    reactionArmed: true,
  };
  const readTail = () =>
    readBurstPage(preview, resolved.conversationId, catchUp);
  const previewTail = await selectPending(await readTail());
  if (previewTail.length === 0) return { outcome: "empty" };

  // NOTE: A mesma pergunta, cedo, para não pagar o teto de gasto nem a chamada de autorização só para
  // responder "ocupado". Depois do portão de cauda vazia: nada a responder, nada a recusar, e um
  // clique sem cauda numa thread ocupada é "empty", não "busy". Só o processo, sem ir ao banco: quem
  // decide é a checagem adjacente ao invoke, abaixo; esta é a barata e otimista.
  if (isTurnInFlight(graphThreadId) || isFlushHeld(graphThreadId)) {
    return recusaOcupada("cedo");
  }

  // The contact-authorization gate in two stages (docs/contact-auth.md): the RULE first, before the
  // spend ceiling, since it costs nothing and a conversation this agent does not serve should not be
  // reported to the operator as over a budget; the ENDPOINT where the gate always stood, below.
  const askAuth = (stage: ContactAuthStage) =>
    authorizeContact({
      tenantId,
      agentId: resolved.loaded.agentId,
      contactDbId: resolved.loaded.contactDbId,
      conversationDbId: resolved.convDbId,
      conversationId: resolved.conversationId,
      inboxId: resolved.inboxChatwootId,
      channelType: resolved.loaded.channelType,
      // A tail of messages is not one message: there is no single text to forward, and an unlock
      // code is something the CUSTOMER sends, on a message of their own.
      messageText: null,
      // Its own asking, for the reason the nudge has one: it carries no message text and must never
      // join (or be joined by) the flight of an incoming message that does.
      requestKey: label,
      stage,
      cfg: authCfg,
      base,
      fetchImpl: deps.contactAuthFetch,
    });
  const ruleVerdict =
    authCfg.enabled && contactAuthHasRuleStage(authCfg)
      ? await askAuth("rule")
      : null;
  // The rule's answer is the gate's when it refused, or when there is no endpoint stage after it.
  const ruleFinal =
    ruleVerdict !== null &&
    (ruleVerdict.outcome !== "allowed" || !contactAuthHasEndpointStage(authCfg))
      ? ruleVerdict
      : null;
  const ruleRefused = ruleFinal !== null && ruleFinal.outcome !== "allowed";

  // The spend ceiling, asked here for the reason every other turn seam asks it: this is a billed
  // call, and nothing above it is. An operator re-engaging a conversation by hand is spending the
  // same budget a customer's message spends, so the same wall applies — and unlike the customer
  // paths, this one REPORTS rather than going quiet, because somebody is looking at the button.
  const ceiling = ruleRefused
    ? null
    : await spendCeilingVerdict({
        tenantId,
        source: "inbox",
        base,
      });
  // ...AND THE TAIL IS RE-READ BEFORE THE REFUSAL, because the verdict above is two database reads
  // deep and this conversation is live the whole time. A delivery that answered the tail inside that
  // window leaves nothing for this click to run, so the refusal would tell the operator to raise a
  // ceiling for work that no longer exists — the same "nothing to answer ⇒ nothing to refuse" the
  // pre-fetch above applies, asked again at the moment the answer is used. Only on the refusing
  // path: `allowed` and `warning` both go on to coalesce for real, which re-reads anyway, and a
  // warning is a statement about the MONTH rather than about this turn.
  if (ceiling?.state === "over") {
    const freshTail = await selectPending(await readTail());
    if (freshTail.length === 0) return { outcome: "empty" };
  }
  if (ceiling) {
    announceSpendCeiling(
      {
        tenantId,
        turnId: crypto.randomUUID(),
        source: "inbox",
        conversationId: resolved.convDbId,
        agentId: resolved.loaded.agentId,
        inboxId: resolved.loaded.inboxDbId,
        threadId: resolved.threadId,
        base,
      },
      ceiling,
      "inbox",
      tenantId,
    );
  }
  if (ceiling?.state === "over") {
    await opening?.onOverCeiling(ceiling, resolved.loaded);
    return {
      outcome: "over-ceiling",
      refusal: ceiling.cfg.handoffEnabled ? "team" : "stays",
    };
  }

  // The contact-authorization gate (docs/contact-auth.md) applies because this runs the model and
  // sends: the operator's click is not the authorization, and the tail may be unanswered precisely
  // because it was refused, or the contact revoked since. A refusal is only reported to the operator
  // (there is no customer message for the refusal copy or a handoff to answer) and logged, so the
  // click still leaves a trace in the flowlog.
  let authContext: AuthContext | null = null;
  if (authCfg.enabled) {
    const auth =
      ruleFinal ?? (await askAuth(ruleVerdict ? "endpoint" : "both"));
    emitFlowEvent(
      {
        tenantId,
        turnId: crypto.randomUUID(),
        source: "inbox",
        conversationId: resolved.convDbId,
        agentId: resolved.loaded.agentId,
        inboxId: resolved.loaded.inboxDbId,
        threadId: resolved.threadId,
        base,
      },
      contactAuthFlowEvent(auth),
    );
    // NOTE: a check that did not answer says nothing about the contact. The button's operator presses
    // again; the opening has a job whose retries do.
    if (opening && auth.outcome === "error")
      throw new Error(
        `the contact authorization check did not answer (${auth.reason ?? "unknown"})`,
      );
    if (auth.outcome !== "allowed")
      return {
        outcome: "not-authorized",
        refusal:
          auth.outcome === "error"
            ? "retry"
            : authCfg.handoffEnabled
              ? "team"
              : "stays",
      };
    // The facts the endpoint volunteered about this contact, for the prompt of the turn below: this
    // path re-asks the gate for the same reason it re-reads the mirror, so the answer is current.
    authContext = auth.context ?? null;
    // Allowed, after a round-trip that may have taken ten seconds. The assignee gate above ran
    // before it, so a human arriving during the wait would have the turn's tools run on their
    // conversation — the post gate only withholds the reply. Re-read the mirror and report the same
    // "gate-closed" the early check reports, because from the operator's side that is what happened.
    const stillOurs = await runScopedOn(base, sysCtx(tenantId), async (db) => {
      const conv = await db.conversation.findUnique({
        where: { id: resolved.convDbId },
        // assigneeId is part of the question, not decoration: without it shouldBotHandle cannot
        // tell OUR bot from another one, and a conversation handed to a different bot during the
        // authorization call would read as still ours.
        select: { status: true, assigneeType: true, assigneeId: true },
      });
      return shouldBotHandle(
        {
          assigneeType: conv?.assigneeType ?? null,
          assigneeId: conv?.assigneeId ?? null,
          status: conv?.status ?? null,
        },
        { ourAgentBotId: botsOf(resolved.loaded) },
      );
    });
    if (!stillOurs) return { outcome: "gate-closed" };
  }

  // Adjacente ao invoke, e não na entrada: entre as duas correm o preview, o teto de gasto, a
  // autorização (até dez segundos) e a releitura do assignee, e o turno que uma checagem na entrada
  // ignorasse é o que está escrevendo no canal agora. `turnOwnsThread` pergunta ao processo E à linha,
  // e uma leitura que falha conta como ocupado. Sem `contact_inbox_id` não há claim durável (a linha é
  // chaveada por ele) e sobra o registro do processo. A leitura durável vem primeiro e depois nenhum
  // `await` até `markFlushHold`: um `await` entre a checagem e a marca deixa duas chamadas concorrentes
  // lerem "livre" e marcarem as duas (o teste da barreira fixa isso). Por isso este predicado não é
  // compartilhado com a checagem antecipada.
  const lerDono = deps.reengageOwnershipRead ?? turnOwnsThread;
  const donoDuravel =
    contactInboxId !== null &&
    (await lerDono(
      {
        tenantId,
        instanceId: resolved.instanceId,
        contactInboxId,
        graphThreadId,
      },
      base,
    ));
  if (
    donoDuravel ||
    isTurnInFlight(graphThreadId) ||
    isFlushHeld(graphThreadId)
  ) {
    return recusaOcupada("adjacente");
  }
  // NOTE: O mesmo registro que o flush usa: invisível para quem pergunta por turnos (ingestão,
  // compactação, rollback) e visível para o flush, que precisa adiar diante deste botão. Reusar o
  // registro do turno faria `drainPendingIngest` não alcançar nada e todo rollback pular.
  markFlushHold(graphThreadId);
  try {
    const outcome = await coalesceAndRunTurn(
      {
        // An operator pressing "re-engage" in the console: the turn IS the action, there is no queued
        // job behind it and nothing that could call it off while it runs. An opening has both.
        stillWanted: opening?.stillWanted ?? null,
        signal: opening?.signal ?? signal,
        afterThrow: opening?.afterThrow,
        tenantId,
        instanceId: resolved.instanceId,
        conversationId: resolved.conversationId,
        threadId: resolved.threadId,
        agentBotId: resolved.loaded.agentBotId,
        convDbId: resolved.convDbId,
        loaded: resolved.loaded,
        settings: resolved.settings,
        authContext,
        // The same expression the pre-check above used, re-evaluated against a FRESH fetch: the
        // authorization call between them is a round trip long enough for the tail to change.
        selectPending,
        ...(endsTail
          ? {
              countsAsAnswer: (m: ChatwootMessageRow) =>
                endsTail(m, resolved.loaded.whatsappProvider),
            }
          : {}),
        catchUp,
        // NOTE: The one caller that answers what the watermark already covers: a deliberate skip (a
        // human-owned stretch, an out-of-hours silence, a turn that ended without a reply) advances it
        // past the last outgoing message, and refusing a covered burst would make the button a no-op.
        // The ceiling is the mark read on the way in, NULL included: a skip that lands while the model
        // runs settled the tail for somebody else, and this click may not answer over it.
        claimHandledCeiling: () => floorAtEntry,
        // Both callers exist to answer over a silence chosen deliberately: a person asked for the
        // tail to be answered, or the schedule that silenced it opened.
        initiatedBy: opening ? "opening" : "operator",
        // NOTE: Os anexos que a passagem eager nunca viu. A parada mais comum que este botão atende
        // chegou antes de o agente observar a caixa, então nenhum anexo dela tem extração, e sem isto
        // o turno diria que não conseguiu ler a imagem.
        fillMissingMedia: "all",
        managedBotId: botsOf(resolved.loaded),
        whatsappProvider: resolved.loaded.whatsappProvider,
        label,
      },
      base,
      deps,
    );

    // NOTE: The reply is with the customer from here, and clearing the error badge is our own
    // bookkeeping: it can throw, and a row written only after it would be missing for a turn that did
    // post. Same seam as `conversations/audit.ts`.
    //
    // NOTE: A declared gap upstream: `coalesceAndRunTurn` advances the watermark after the post and
    // before it returns, so a failure there rejects without an outcome, and no row is written because
    // this call cannot know whether the customer was answered.
    try {
      if (outcome === "posted") {
        await clearConversationError({
          tenantId,
          instanceId: resolved.instanceId,
          chatwootConversationId: resolved.conversationId,
          base,
        });
      }
    } finally {
      // NOTE: Recorded only when the turn reached the customer, unlike the rest of this family: most
      // outcomes are the button declining to act, which changes nothing outside this process and the
      // flow log already narrates. `posted-partial` counts: part of the reply is with the customer.
      if (!opening && (outcome === "posted" || outcome === "posted-partial")) {
        await recordConversationAction(ctx, base, conversationDbId, {
          action: "conversation.reengage",
          after: { outcome },
        });
      }
    }
    return {
      outcome: outcome === "agent-changed" ? "taken-over" : outcome,
      ...(TURN_ENDED.has(outcome) ? { ran: true as const } : {}),
    };
  } finally {
    clearFlushHold(graphThreadId);
  }
}
