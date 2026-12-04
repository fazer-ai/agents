import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import logger from "@/api/lib/logger";
import { verdictAskMode } from "@/graph/model-config";
import { createChatModel } from "@/graph/models";
import {
  buildLangfuseHandler,
  type LangfuseConfig,
} from "@/graph/observability";
import {
  carriesSensitiveTool,
  sensitiveFailureCause,
  valuesLogged,
} from "@/graph/tools/sensitive";
import {
  recordDirectUsage,
  UsageCapture,
  type UsagePersist,
  usageAttribution,
} from "@/graph/usage";
import { scrubbedClip } from "@/lib/redact";
import { withSensitiveScope } from "@/lib/sensitive-scope";
import { clipText } from "@/lib/text";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { literalForChatwoot } from "@/modules/chatwoot/liquid";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { analyzeGuardrail } from "./analyze";
import {
  classifyGuardrail,
  type GuardrailScore,
  guardrailAsks,
} from "./classify";
import { type GuardrailContextMessage, guardrailContext } from "./context";
import type { ExternalReport } from "./external";
import type { FACTUAL_GROUNDING_KEY, GroundingClaim } from "./grounding";
import { loggableCategories } from "./log-categories";
import { judgesAnything } from "./prompts";
import {
  type GuardrailAction,
  type GuardrailsConfig,
  resolveGuardrailsChatModel,
} from "./settings";
import type { TURN_REVIEW_KEY } from "./turn-review";
import { analysisFailed } from "./verdict";

// The moderation gate both runtimes call, one unit so the reactive and proactive (follow-up) paths
// cannot drift. `GuardrailDecision` is what one screening DID, as a single union: separate flags for
// "was anything written down" invite a caller to read one answer for another's question.
export type GuardrailDecision =
  // Nothing was screened: guardrails off, this direction switched off, or nothing left to ask. No
  // model call, no delay, nothing written.
  | { kind: "not-run" }
  // Screened and approved. A model call happened; nothing was written down.
  | { kind: "clean" }
  // Could NOT be screened. Fail-open, so the subject still goes out — but a warn was written, and a
  // warn pages. `modelRan` separates the two ways in, because they cost different amounts of TIME:
  // an analysis that errored had already spent a round trip to the provider, while a credential
  // that never resolved and a model that would not build never left this process. A caller whose
  // earlier reads go stale while the judge thinks asks that question, not the kind.
  | { kind: "unavailable"; modelRan: boolean }
  // Tripped: send this instead of the subject. The operator note was written. `generated` marks a
  // reply the guardrails model wrote; without it the reply is the operator's `templateMessage`.
  | { kind: "replaced"; reply: string; generated?: true }
  // Tripped with the `silent` action: send nothing. The operator note was written.
  | { kind: "suppressed" }
  // Tripped with the `handoff` action: the subject is not sent, the conversation goes to the team,
  // and the customer reads `reply` instead, or nothing when it is null. The operator note was
  // written. The TRANSFER is the caller's (`applyGuardrailHandoff`), at the point where its own gates
  // say the turn may still act: this gate runs before them.
  | { kind: "handed-off"; reply: string | null };

// The text to send in place of `subject`, or null to send nothing.
export function screenedText(
  d: GuardrailDecision,
  subject: string,
): string | null {
  if (d.kind === "suppressed") return null;
  if (d.kind === "handed-off") return d.reply;
  return d.kind === "replaced" ? d.reply : subject;
}

// Whether `screenedText` answers with text the operator wrote (the template or the hand-over
// message) rather than a model's. The operator's text keeps Chatwoot's Liquid; a model's is escaped.
export function screenedByOperator(d: GuardrailDecision): boolean {
  return (d.kind === "replaced" && !d.generated) || d.kind === "handed-off";
}

// The policy acted on this text: it replaced it or removed it. The caller's OWN artefacts of the
// same turn (a queued image and its caption) fall with it.
export function guardrailTripped(d: GuardrailDecision): boolean {
  return (
    d.kind === "replaced" || d.kind === "suppressed" || d.kind === "handed-off"
  );
}

// Something an operator reads was written: the private note a trip leaves, or the warn an
// unavailable screening emits. A caller that can still abandon the turn has to know, because
// abandoning it means running it again, and running it again writes this again.
export function guardrailLeftAMark(d: GuardrailDecision): boolean {
  return guardrailTripped(d) || d.kind === "unavailable";
}

// A model call was attempted, so whatever the caller read before this is now as old as that call.
// Two of the answers are reached without one: nothing was screened, and the screening could not be
// set up at all. Neither spends the seconds this exists to detect.
export function guardrailRan(d: GuardrailDecision): boolean {
  if (d.kind === "not-run") return false;
  if (d.kind === "unavailable") return d.modelRan;
  return true;
}

export type GuardrailGate = (
  direction: "input" | "output",
  subject: string,
) => Promise<GuardrailDecision>;

// What one screening DID, in the words an operator reads. Distinct from `GuardrailDecision`, which
// is what the CALLER must do next: the decision deliberately carries no `rationale`, because a
// caller that branched on it would be branching on model-written prose.
export interface GuardrailReport {
  direction: "input" | "output";
  // `observed` is a trip under the `observe` action: the caller was told `clean` and went on, and
  // this is the only place the verdict is said.
  // `revised` is a factual-grounding trip under `revise`: the agent wrote the reply again.
  outcome:
    | Exclude<GuardrailDecision["kind"], "not-run">
    | "observed"
    | "revised";
  // As CARRIED OUT, and only on a trip. See the note on `effectiveAction` below.
  action?: GuardrailAction | "revise";
  // Set on a report of the factual-grounding check (./grounding-gate.ts), with the claims it found.
  check?: typeof FACTUAL_GROUNDING_KEY | typeof TURN_REVIEW_KEY;
  // Set on a turn-review report: which step was judged, and the tool for a call.
  step?: "call" | "reply";
  tool?: string;
  // The reviewed call's id, so a trace places the verdict beside the call it judged.
  callId?: string;
  // The same pairing for a call with no id: its place among the turn's calls, from 1.
  callOrdinal?: number;
  // On a verdict about a reply (a turn review's, a factual-grounding rewrite's): the id of the turn's
  // last call before it, so a trace places the verdict after that call's step and before the calls
  // a redo or a rewrite made.
  afterCallId?: string;
  // The same place when that call has no id: how many calls the turn had made, 0 for none.
  afterCalls?: number;
  claims?: GroundingClaim[];
  // Model-written, and only on a trip.
  categories?: string[];
  rationale?: string;
  // On a turn-review report an operator's rule made: the rule's name, with its note as `rationale`.
  rule?: string;
  // The rule matched the line a transfer carries for the customer, not the turn's reply.
  line?: true;
  // The text that was refused, on a hand-over only: the person taking the case over has to read what
  // the customer was not sent, and nobody else will ever show it to them.
  refused?: string;
  // Under a decisions provider, what each question answered and the threshold it was held to, on
  // every screening that ran (clean ones too, since "approved at 0.12 against 0.8" is what tells an
  // operator whether a threshold is right). Numbers and our own keys only; there is no rationale.
  scores?: GuardrailScore[];
  // A hand-over the `hold` failure mode made: the screening could not judge, so there is no verdict
  // to report, only the scores of the checks that did answer (decisions provider).
  held?: true;
  // Why a screening could not judge, on `unavailable` and on a held hand-over: the flow line's own
  // outcome word, so the note can say it without quoting provider text.
  cause?: GuardrailFailureCause;
  // Set when the external check (./external.ts) made this report: its decision, latency and reason.
  external?: ExternalReport;
}

export type GuardrailFailureCause =
  | "credential_not_found"
  | "model_unavailable"
  | "analysis_failed"
  // A turn review rule (turn-rules.ts) whose pattern ran out of time, or that the engine gave up on.
  | "pattern_timeout"
  | "pattern_error";

// The cause in the words the note's reader uses. The provider's own error stays in the flow line.
const HELD_CAUSE: Record<GuardrailFailureCause, string> = {
  credential_not_found: "a credencial do guardrail não foi encontrada",
  model_unavailable:
    "o modelo do guardrail não pôde ser usado com essa configuração",
  analysis_failed:
    "o modelo do guardrail falhou ou não respondeu dentro do limite",
  pattern_timeout:
    "o padrão de uma regra da revisão do turno não terminou de ser conferido dentro do limite",
  pattern_error:
    "o padrão de uma regra da revisão do turno não pôde ser conferido",
};

// The scores as one line an operator reads in the note: the tripped ones first.
export function scoresLine(scores: GuardrailScore[]): string {
  const fmt = (n: number) => n.toFixed(2);
  return [...scores]
    .sort(
      (a, b) =>
        Number((b.probability ?? -1) >= b.threshold) -
        Number((a.probability ?? -1) >= a.threshold),
    )
    .map(
      (s) =>
        `${s.category} ${s.probability === null ? "?" : fmt(s.probability)} (threshold ${fmt(s.threshold)})`,
    )
    .join(", ");
}

// Where a screening gets announced to a human. The gate decides WHEN (one place, below); this decides
// WHERE: a conversation the operator can open, or a transcript in a surface that is not a
// conversation. Errors are the sink's to swallow: a failed announcement must not fail the turn.
export type GuardrailAnnounce = (r: GuardrailReport) => void | Promise<void>;

// The external check's failure causes in the note reader's words.
const EXTERNAL_CAUSE: Record<NonNullable<ExternalReport["cause"]>, string> = {
  timeout: "não respondeu dentro de 15 s",
  http_status: "respondeu com erro HTTP",
  network: "não pôde ser alcançado",
  malformed: "respondeu algo que não é uma decisão válida",
  unverifiable: "respondeu sem o candidateId do pedido",
  unsafe_url: "tem um endereço que as chamadas de saída recusam",
  secret_not_found: "tem um segredo de assinatura que não está no cofre",
};

// What the external check decided, as the first line of its note. The reason is the endpoint's own
// text, escaped with the rest of the note by the sink.
function externalNoteHead(r: GuardrailReport): string {
  const x = r.external as ExternalReport;
  const ms = `${x.latencyMs} ms`;
  if (x.decision === "failed") {
    const cause = x.cause
      ? `${EXTERNAL_CAUSE[x.cause]}${x.status ? ` (${x.status})` : ""}`
      : "falhou";
    return `Verificação externa (${r.direction}): o endpoint ${cause}, e a mensagem foi segurada. (${ms})`;
  }
  const what =
    x.decision === "replace"
      ? "substituiu a resposta pelo texto do endpoint"
      : `bloqueou a resposta (ação: ${r.action})`;
  return `Verificação externa (${r.direction}): ${what}. (${ms})${x.reason ? `\nMotivo: ${x.reason}` : ""}`;
}

// The inbox announcement, shared by the reactive and proactive paths so the two cannot drift. Only
// a trip is posted: a private note per clean screening would bury the conversation in notes about
// nothing having happened, and `unavailable` already pages through the warn the gate emits.
export function chatwootNoteSink(
  client: Pick<ChatwootClient, "sendPrivateNote">,
  conversationId: number,
): GuardrailAnnounce {
  return async (r) => {
    if (
      r.outcome !== "replaced" &&
      r.outcome !== "suppressed" &&
      r.outcome !== "handed-off"
    )
      return;
    const head = r.external
      ? externalNoteHead(r)
      : r.held
        ? `Guardrail (${r.direction}): a checagem não pôde ser feita${r.cause ? ` (${HELD_CAUSE[r.cause]}${r.rule ? `: regra "${r.rule}"` : ""})` : ""}, e a mensagem foi segurada.${r.scores?.length ? ` ${scoresLine(r.scores)}` : ""}`
        : r.scores
          ? `Guardrail (${r.direction}): ${r.categories?.join(", ") || "policy"} — ${r.action}. ${scoresLine(r.scores)}`
          : `Guardrail (${r.direction}): ${r.categories?.join(", ") || "policy"} — ${r.action}. ${r.rationale ?? ""}`;
    await client
      // The rationale and the refused reply are model text, escaped for Chatwoot's Liquid.
      .sendPrivateNote(
        conversationId,
        literalForChatwoot(handedOffNote(head, r)),
      )
      .catch(() => {});
  };
}

// What a hand-over note adds to the line every trip writes: that the case is now the reader's, and,
// on the output side, the reply that was not sent, bounded so a long draft cannot make the note
// unpostable. The input side has nothing to quote that the conversation does not already show: the
// refused text there is the customer's own message.
export const REFUSED_REPLY_NOTE_MAX = 3000;
export function handedOffNote(head: string, r: GuardrailReport): string {
  if (r.outcome !== "handed-off") return head;
  // "Asked for", not "done": this is posted during the screening, before the caller's gates and
  // the transfer itself. A transfer that fails writes its own note saying so.
  const lines = [head, "O guardrail pediu que o caso fosse para a equipe."];
  if (r.direction === "output" && r.refused)
    lines.push(
      `Resposta reprovada (não enviada ao cliente):\n${clipText(r.refused, REFUSED_REPLY_NOTE_MAX)}`,
    );
  return lines.join("\n\n");
}

export interface GuardrailGateParams {
  cfg: GuardrailsConfig;
  // The guardrails agent's OWN resolved credential (never the agent's).
  apiKey: string;
  credentialBaseUrl?: string | null;
  // Absent means nothing is announced anywhere. The gate still emits its flow lines.
  announce?: GuardrailAnnounce;
  flow: FlowContext;
  // The agent's resolved system prompt, for the promptAdherence check on the output direction.
  systemPrompt?: string;
  // The customer's own message, for the answer_relevance check on the output direction. ABSENT on
  // proactive turns, and that absence is load-bearing rather than incidental: a follow-up answers
  // no question, so the check has nothing to judge. `splitAnalyses` already skips the relevance CALL
  // with no message, but the policy would still be listed in the other call's prompt, where a model
  // asked to score relevance against silence has only wrong answers available. So the gate drops the
  // check itself, structurally, the same way the input direction drops the replacement.
  customerMessage?: string;
  // `observability.logToolValues`: an observed trip's rationale, model text that may quote the customer,
  // reaches the flow line only with it on. An observed trip posts no note, so the line is the one
  // place an operator can read why it tripped.
  // A getter for a value the turn decides as it goes (a reply that read a sensitive tool's result).
  logValues?: boolean | (() => boolean);
  // Whether the turn has read a sensitive tool's call or result (sensitive.ts, TurnValueLog): a
  // judge's error, which a provider can write by quoting the prompt, is then recorded as its class.
  sensitiveRead?: () => boolean;
  // The turn's sensitive tool names: an input context read from a thread that holds one's call or
  // result (or a call marked sensitive) is judged on a trace sent without content.
  sensitiveTools?: ReadonlySet<string>;
  // The thread the agent answers from, as it stood BEFORE this turn, for the input direction's context
  // window. Read only when the window is on and a screening runs; absent screens the message alone.
  inputContext?: () => Promise<readonly BaseMessage[]>;
  // The part of that thread the window is cut from (the open attendance, on the inbox). Sensitivity is
  // read from the WHOLE thread first: a reply in the window can quote a result that only an earlier
  // attendance or the memory head carries the mark of. Absent, the window is cut from all of it.
  contextScope?: (thread: readonly BaseMessage[]) => readonly BaseMessage[];
  makeModel?: typeof createChatModel;
  // Overrides the ledger sink. Tests inject; production takes the default, which writes the row.
  persistUsage?: UsagePersist;
  // The decisions provider's fetch, under the decisions classifier. Tests inject.
  decisionFetch?: typeof fetch;
  // The tenant's Langfuse, for the other book: the gate runs outside the graph, so the turn's trace
  // handler never sees its calls, and the dollar ceiling (which sums Langfuse's generations) would miss
  // them. Required so no call site can forget it; null when the tenant has none.
  langfuseCfg: LangfuseConfig | null;
  // A follow-up the agent starts on its own. A screening that cannot judge lets it through whatever
  // `onFailure` says: there is no customer message waiting, and a hand-over would open a case nobody asked for.
  proactive?: true;
}

// An observed trip's rationale on its flow line: bounded like the trace's, since the line is kept as
// long as the Logs are.
const OBSERVED_RATIONALE_MAX = 2000;

export function buildGuardrailGate(p: GuardrailGateParams): GuardrailGate {
  const gr = p.cfg;
  // The analysis runs on the guardrails agent's OWN model, so the row has to name THAT model and
  // not the agent's: a shared name would attribute this spend to the customer turn beside it. The
  // rest of the attribution comes from the flow context, which is the only thing this gate holds
  // that knows which conversation it is screening.
  const usage = () =>
    new UsageCapture({
      ...usageAttribution(p.flow),
      provider: gr.provider,
      model: gr.model,
      node: "guardrail",
      persist: p.persistUsage,
    });
  // The same trace as the turn (id = turnId), as a secondary run under it: `updateRoot: false`
  // keeps the guardrail's own input and verdict from becoming the trace's headline.
  const trace = () =>
    buildLangfuseHandler(p.langfuseCfg, {
      tenantId: p.flow.tenantId,
      threadId: p.flow.threadId ?? "",
      conversationId: p.flow.conversationId,
      agentId: p.flow.agentId,
      userId: p.langfuseCfg?.tenantSlug,
      turnId: p.flow.turnId,
      source: p.flow.source,
      updateRoot: false,
      ...(contextSensitive ? { redactAll: true } : {}),
    });
  // Set by `loadContext` when the thread the window was cut from carries a sensitive call or result:
  // the window is flattened text by then, and an earlier reply may quote what the tool answered.
  let contextSensitive = false;
  const callbacks = () => {
    const t = trace();
    return t ? [usage(), t] : [usage()];
  };
  // Spread into the detail of a line for a screening that could not judge. `classifier` names the
  // judge that failed, and `unchecked` says whether the message continued anyway: true whenever the
  // gate fails open, false only when another check that did answer still tripped (`judgedPartly`).
  // A direction set to only record does not hold either: holding is acting.
  const holds = gr.onFailure === "hold" && !p.proactive;
  const holdsOn = (direction: "input" | "output") =>
    holds && gr[direction].action !== "observe";
  const couldNotJudge = (direction: "input" | "output") =>
    holdsOn(direction)
      ? { classifier: gr.classifier, unchecked: false, held: true }
      : { classifier: gr.classifier, unchecked: true };
  // A trip stops the message only on a direction that acts: an observed one lets it through, so a
  // partial failure there went on unchecked like any other.
  const judgedPartly = (direction: "input" | "output", violated: boolean) =>
    violated && gr[direction].action !== "observe"
      ? { classifier: gr.classifier, unchecked: false }
      : couldNotJudge(direction);
  // Built on FIRST CALL, not here, and never twice: a gate is constructed for every turn and every
  // follow-up, while a direction that is switched off never reaches the model. `createChatModel`
  // throws synchronously on a configuration it cannot satisfy (an `openai-compatible` provider with
  // no base URL reaches it as one), so building eagerly made that configuration fail turns whose
  // moderation was off — and on the proactive path the throw landed in the caller's catch, which
  // reports the follow-up as delivered. `undefined` is "not attempted yet"; `null` is "attempted
  // and unavailable", which is the same fail-open answer an analysis that could not run gives.
  let model: BaseChatModel | null | undefined;
  let buildFailure:
    | {
        outcome: "credential_not_found" | "model_unavailable";
        message?: string;
      }
    | undefined;
  const reportedBuildFailure = new Set<"input" | "output">();
  const resolveModel = (
    direction: "input" | "output",
  ): BaseChatModel | null => {
    if (model === undefined) {
      // A key that never resolved is a gate configured to run that cannot, the same answer as a model
      // that refuses to build. Kept apart from "the operator switched this off", or a deleted vault
      // entry would read as "no guardrail ran" and stay invisible. `credential_not_found` is the
      // fleet's name for this, used by the speech normalizer, vision, STT, TTS and memory compaction.
      const chat = resolveGuardrailsChatModel(
        gr,
        p.apiKey,
        p.credentialBaseUrl ?? null,
      );
      if (!chat.runnable) {
        model = null;
        buildFailure =
          chat.reason === "credential_not_found"
            ? { outcome: "credential_not_found" }
            : {
                outcome: "model_unavailable",
                message:
                  "the guardrails model's base URL is missing or is not an http(s) URL",
              };
      } else {
        try {
          model = (p.makeModel ?? createChatModel)({
            provider: chat.provider,
            model: chat.model,
            baseURL: chat.baseURL ?? undefined,
            apiKey: chat.apiKey,
            temperature: 0,
          });
        } catch (e) {
          model = null;
          buildFailure = {
            outcome: "model_unavailable",
            message: e instanceof Error ? e.message : String(e),
          };
        }
      }
    }
    // NOTE: one line per direction, not per gate: each direction that goes on unchecked is its own
    // message the operator has to be able to find.
    if (buildFailure && !reportedBuildFailure.has(direction)) {
      reportedBuildFailure.add(direction);
      emitFlowEvent(p.flow, {
        stage: "guardrail",
        status: "error",
        level: "warn",
        detail: {
          direction,
          outcome: buildFailure.outcome,
          ...couldNotJudge(direction),
        },
        errorMessage: buildFailure.message,
      });
    }
    return model;
    // NOTE: The warn above is what makes this "unavailable" and not "not-run" to the caller: a
    // configuration this gate cannot use is indistinguishable from a working one until it is tried,
    // and by then the operator has been told.
  };

  // The trip, from a verdict to what the caller does and what the operator reads. One place for both
  // classifiers, so a new action cannot reach one of them only.
  const tripped = (
    direction: "input" | "output",
    subject: string,
    categories: string[],
    replacement: string | null,
    extra: Pick<GuardrailReport, "rationale" | "scores">,
    logged: Record<string, unknown>,
  ): { d: GuardrailDecision; r: GuardrailReport } => {
    const dir = gr[direction];
    // A classifier hands no replacement in, so its `generated` lands on the template below.
    const action = dir.action;
    // Recorded and nothing else: the caller reads `clean` and sends the subject, and no note is posted
    // (the sink posts only for the outcomes that acted).
    if (action === "observe") {
      emitFlowEvent(p.flow, {
        stage: "guardrail",
        status: "ok",
        level: "warn",
        detail: {
          direction,
          action,
          ...logged,
          ...(extra.rationale
            ? valuesLogged(p.logValues) && !contextSensitive
              ? {
                  rationale: scrubbedClip(
                    extra.rationale,
                    OBSERVED_RATIONALE_MAX,
                  ),
                }
              : { rationaleChars: extra.rationale.length }
            : {}),
        },
      });
      return {
        d: { kind: "clean" },
        r: { direction, outcome: "observed", action, categories, ...extra },
      };
    }
    // The turn trail and the operator note report what the guardrail DID, not what it was
    // configured to do. `generated` with no replacement in hand sends the template — when the model
    // returns none, and on the input direction every time (see ./analyze.ts) — and an operator
    // reading "generated" on a line where the template went out is reading the config back, not the
    // event.
    const effectiveAction =
      action === "generated" && replacement === null ? "template" : action;
    emitFlowEvent(p.flow, {
      stage: "guardrail",
      status: "ok",
      level: "warn",
      detail: { direction, action: effectiveAction, ...logged },
    });
    const r: GuardrailReport = {
      direction,
      outcome:
        action === "silent"
          ? "suppressed"
          : action === "handoff"
            ? "handed-off"
            : "replaced",
      action: effectiveAction,
      categories,
      ...extra,
      ...(action === "handoff" ? { refused: subject } : {}),
    };
    if (action === "silent") return { d: { kind: "suppressed" }, r };
    if (action === "handoff")
      return {
        d: { kind: "handed-off", reply: dir.handoffMessage || null },
        r,
      };
    return {
      d:
        effectiveAction === "generated" && replacement !== null
          ? { kind: "replaced", reply: replacement, generated: true }
          : { kind: "replaced", reply: dir.templateMessage },
      r,
    };
  };

  // The screening under a decisions provider (./classify). Same outcomes and the same lines as the
  // chat verdict, with the scores in place of a rationale.
  const screenByClassifier = async (
    direction: "input" | "output",
    subject: string,
    checks: GuardrailsConfig["input"]["checks"],
    context: readonly GuardrailContextMessage[],
  ): Promise<{ d: GuardrailDecision; r: GuardrailReport | null }> => {
    const params = {
      direction,
      text: subject,
      checks,
      competitors: gr.competitors,
      customPolicy: gr.customPolicy,
      systemPrompt: direction === "output" ? p.systemPrompt : undefined,
      customerMessage: p.customerMessage,
      context,
    };
    // Nothing to ask (competitor mentions with no names) is the same answer with or without a key:
    // checked first, so a missing credential cannot turn an empty screening into a failed one,
    // which under `hold` would hand the conversation over for a question nobody asked.
    if (guardrailAsks(params, gr.decisions.thresholds).length === 0)
      return { d: { kind: "not-run" }, r: null };
    if (!p.apiKey) {
      emitFlowEvent(p.flow, {
        stage: "guardrail",
        status: "error",
        level: "warn",
        detail: {
          direction,
          outcome: "credential_not_found",
          ...couldNotJudge(direction),
        },
      });
      return {
        d: { kind: "unavailable", modelRan: false },
        r: { direction, outcome: "unavailable", cause: "credential_not_found" },
      };
    }
    const verdict = await classifyGuardrail(
      gr.decisions,
      params,
      p.apiKey,
      p.credentialBaseUrl ?? null,
      p.decisionFetch,
    );
    // Recorded per call that came back: a failed one bills nothing either provider documents. A
    // ledger write never breaks the screening it records.
    for (const c of verdict.calls) {
      await recordDirectUsage(p.flow, {
        provider: gr.decisions.provider,
        model: gr.decisions.model,
        node: "guardrail",
        promptTokens: c.inputTokens,
        completionTokens: 0,
        durationMs: c.durationMs,
      }).catch(() => {});
    }
    // Numbers and our own question keys: nothing in a score is text the provider wrote.
    const logged = {
      categories: verdict.categories,
      scores: verdict.scores,
    };
    if (analysisFailed(verdict)) {
      emitFlowEvent(p.flow, {
        stage: "guardrail",
        status: "error",
        level: "warn",
        detail: {
          direction,
          outcome: "analysis_failed",
          ...logged,
          ...judgedPartly(direction, verdict.violated),
        },
        errorMessage:
          contextSensitive || p.sensitiveRead?.()
            ? sensitiveFailureCause(verdict.error)
            : verdict.error,
      });
    }
    // Nothing was asked: the only enabled check had nothing to judge with (competitor mentions
    // with no names). Same answer as a direction with nothing left to ask.
    if (verdict.scores.length === 0) return { d: { kind: "not-run" }, r: null };
    if (!verdict.violated) {
      // A provider was asked, however it came back, so the caller's reads are a round trip old.
      const d: GuardrailDecision = analysisFailed(verdict)
        ? { kind: "unavailable", modelRan: true }
        : { kind: "clean" };
      return {
        d,
        r: {
          direction,
          outcome: d.kind,
          scores: verdict.scores,
          ...(analysisFailed(verdict)
            ? { cause: "analysis_failed" as const }
            : {}),
        },
      };
    }
    return tripped(
      direction,
      subject,
      verdict.categories,
      null,
      { scores: verdict.scores },
      logged,
    );
  };

  // The window's messages, or none: a thread that cannot be read leaves the message to be judged alone,
  // which is what the screening did before the window existed, rather than leaving it unjudged.
  const loadContext = async (
    limit: number,
  ): Promise<GuardrailContextMessage[]> => {
    if (limit <= 0 || !p.inputContext) return [];
    try {
      const thread = await p.inputContext();
      contextSensitive = carriesSensitiveTool(
        thread,
        p.sensitiveTools ?? new Set<string>(),
      );
      return guardrailContext(
        p.contextScope ? p.contextScope(thread) : thread,
        limit,
      );
    } catch (err) {
      logger.warn(
        { err },
        "guardrails: could not read the conversation for context; screening the message alone",
      );
      return [];
    }
  };

  // The screening itself. It returns the report alongside the decision so the ANNOUNCEMENT has a
  // single call site (below), instead of one per outcome: an outcome added later would otherwise
  // reach the operator on whichever paths someone remembered.
  const screen = async (
    direction: "input" | "output",
    subject: string,
  ): Promise<{ d: GuardrailDecision; r: GuardrailReport | null }> => {
    const dir = gr[direction];
    // Only what the operator SWITCHED OFF reads as not-run. Whether the gate can actually run is a
    // different question, answered by `resolveModel`.
    if (!gr.enabled || !dir.enabled) return { d: { kind: "not-run" }, r: null };
    const judgesRelevance = direction === "output" && !!p.customerMessage;
    const checks = judgesRelevance
      ? dir.checks
      : { ...dir.checks, answerRelevance: false };
    // Nothing left to ask about, so nothing is asked: the line above can empty the list on its own
    // (an agent whose only output check is `answer_relevance`, screening a proactive message that
    // answers no question), and so can a direction that never carries the check the operator
    // enabled. An empty prompt is not a cheap screening — the model answers it anyway, and a
    // `violated: true` with no policy behind it would replace or suppress a message that broke no
    // rule, having cost a model call and, on the proactive path, an ownership probe to do it.
    if (!judgesAnything({ direction, checks, customPolicy: gr.customPolicy })) {
      return { d: { kind: "not-run" }, r: null };
    }
    const context =
      direction === "input" ? await loadContext(gr.input.contextMessages) : [];
    if (gr.classifier === "decisions")
      return screenByClassifier(direction, subject, checks, context);
    const model = resolveModel(direction);
    if (!model)
      return {
        d: { kind: "unavailable", modelRan: false },
        r: { direction, outcome: "unavailable", cause: buildFailure?.outcome },
      };
    const verdict = await analyzeGuardrail(
      model,
      {
        direction,
        text: subject,
        checks,
        competitors: gr.competitors,
        customPolicy: gr.customPolicy,
        systemPrompt: direction === "output" ? p.systemPrompt : undefined,
        // Passed as-is: `customerMessageForReview` refuses to let it travel unless the direction is
        // output AND the relevance check is on, and the line above is what decides the second half.
        // Repeating the condition here was tested by removing it, and nothing failed — one decision
        // written twice, two lines apart, where only one of the two can ever be reached first.
        customerMessage: p.customerMessage,
        generationPrompt:
          dir.action === "generated" ? dir.generationPrompt : undefined,
        context,
      },
      // NOTE: constrained where the endpoint implements it, asked for in the prompt elsewhere. The
      // provider decides, not the model id: one adapter serves OpenAI and whatever `openai-compatible`
      // points at.
      verdictAskMode(gr.provider),
      callbacks(),
    );
    // A guardrail that could not run reads exactly like one that ran and approved, so without this
    // line an expired credential is silent moderation for as long as nobody notices. The turn is
    // NOT blocked (fail-open stays), only recorded.
    if (analysisFailed(verdict)) {
      emitFlowEvent(p.flow, {
        stage: "guardrail",
        status: "error",
        level: "warn",
        detail: {
          direction,
          outcome: "analysis_failed",
          ...judgedPartly(direction, verdict.violated),
        },
        errorMessage:
          contextSensitive || p.sensitiveRead?.()
            ? sensitiveFailureCause(verdict.error)
            : verdict.error,
      });
    }
    if (!verdict.violated) {
      // The call went out and came back, however it came back, so both answers here are downstream
      // of a round trip the caller's earlier reads did not survive.
      const d: GuardrailDecision = analysisFailed(verdict)
        ? { kind: "unavailable", modelRan: true }
        : { kind: "clean" };
      return {
        d,
        r: {
          direction,
          outcome: d.kind,
          ...(analysisFailed(verdict)
            ? { cause: "analysis_failed" as const }
            : {}),
        },
      };
    }
    // NOTE: `categories` and `rationale` are both model-written, so neither can be copied into
    // the log row as it stands: `rationale` explains what in the message violated the policy, so it
    // quotes the message, and `categories` is asked for as policy keys but arrives as whatever
    // the model wrote. What goes in is the part with a known vocabulary, plus a COUNT of what did
    // not match it, which is how "it violated something we cannot name here" stays visible. The
    // announcement carries both in full, wherever the caller puts it.
    return tripped(
      direction,
      subject,
      verdict.categories,
      dir.action === "generated" ? verdict.suggestedReply : null,
      { rationale: verdict.rationale },
      loggableCategories(verdict.categories),
    );
  };

  // `hold`: a screening that could not judge stops the message as a hand-over does, with the
  // direction's own customer line, and the note says why there is no verdict. The scores of the
  // checks that did answer stay, so the note and the trace still say which ones failed.
  const held = (
    direction: "input" | "output",
    subject: string,
    from: GuardrailReport | null,
  ): { d: GuardrailDecision; r: GuardrailReport } => ({
    d: { kind: "handed-off", reply: gr[direction].handoffMessage || null },
    r: {
      direction,
      outcome: "handed-off",
      held: true,
      refused: subject,
      ...(from?.scores?.length ? { scores: from.scores } : {}),
      ...(from?.cause ? { cause: from.cause } : {}),
    },
  });

  return async (direction, subject) => {
    // An error the process log writes during the screening keeps no text once its context or the turn
    // read a sensitive call or result (src/lib/sensitive-scope.ts).
    const screened = await withSensitiveScope(
      () => contextSensitive || p.sensitiveRead?.() === true,
      () => screen(direction, subject),
    );
    const { d, r } =
      holdsOn(direction) && screened.d.kind === "unavailable"
        ? held(direction, subject, screened.r)
        : screened;
    // The one announcement point. `not-run` is the only outcome with no report, and it is the only
    // one where nothing happened for anyone to read.
    if (r) await p.announce?.(r);
    return d;
  };
}
