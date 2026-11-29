import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { AppError, NotFoundError } from "@/lib/errors";
import { shareAbortableInFlight } from "@/lib/locks";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { clipText } from "@/lib/text";
import {
  audioSettled,
  mediaAnnotationFor,
  stashMediaAnnotation,
} from "@/modules/chatwoot/annotations";
import {
  ChatwootApiError,
  type ChatwootClient,
  isTransientAttachmentFailure,
} from "@/modules/chatwoot/client";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import { cleanTranscription } from "@/modules/chatwoot/render";
import { readDebugModes } from "@/modules/flowlog/debug-mode";
import {
  emitFlowEvent,
  type FlowContext,
  withFlowStage,
} from "@/modules/flowlog/service";
import {
  authorScope,
  type InboundAuthor,
} from "@/modules/media-quarantine/author";
import {
  acquireUploadTurn,
  mediaQuarantineCheck,
} from "@/modules/media-quarantine/service";
import { assertClientSpendCeiling } from "@/modules/spend-ceiling/service";
import { tryResolveApiKeyEntry } from "@/modules/vault/service";
import { getSttProvider, type SttResult } from "./providers";
import { readSttConfig, type SttConfig } from "./settings";

// Speech-to-text orchestration: download the voice note, transcribe via the configured provider
// (key from the vault), and write the transcription back onto the Chatwoot attachment meta so the
// debounce re-fetch reads it (and human agents see it too). The meta write-back is a FORK route that
// 404s on upstream Chatwoot, so every transcription is also stashed in the in-process annotation store
// (chatwoot/annotations.ts) that the flush overlays. Never stored in our own DB (anti-PII
// no-body-mirror rule). All network I/O is outside transactions; deps are injectable.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export type MakeClient = (
  cfg: ConstructorParameters<typeof ChatwootClient>[0],
) => Promise<ChatwootClient>;

// Resolves the STT config for the inbox's agent. Returns null when unbound, disabled, or STT off —
// the caller then leaves audio untranscribed (rendered as a "send text" marker).
export async function resolveSttConfig(
  tenantId: bigint,
  instanceId: bigint,
  chatwootInboxId: number,
  base: PrismaClient = basePrisma,
  // The agent whose settings answer, when the caller knows it: an observer's route is read by the
  // observer's runtime, not by the inbox's responder (`Inbox.agentId`, possibly nobody).
  opts: { agentId?: bigint | null } = {},
): Promise<SttConfig | null> {
  const cfg = await runScopedOn(base, sysCtx(tenantId), async (db) => {
    const agentId =
      opts.agentId ??
      (
        await db.inbox.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootInboxId: {
              tenantId,
              chatwootInstanceId: instanceId,
              chatwootInboxId,
            },
          },
          select: { agentId: true },
        })
      )?.agentId;
    if (!agentId) return null;
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { enabled: true, settings: true },
    });
    if (!agent?.enabled) return null;
    return readSttConfig(agent.settings);
  });
  if (!cfg?.enabled) return null;
  return cfg;
}

export interface TranscribeInboundParams {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  messageId: number;
  attachmentId: number;
  dataUrl: string;
  cfg: SttConfig;
  base?: PrismaClient;
  deps?: { makeClient?: MakeClient; fetchImpl?: typeof fetch };
  // Optional execution-flow context: when present, the transcription is logged as an `stt` stage.
  flow?: FlowContext;
  // The caller's deadline: it aborts the download and the provider call in flight.
  signal?: AbortSignal;
  // Bounds the download's retries only (`AttachmentDownloadOptions.retryUntil`), never the provider.
  downloadRetryUntil?: number;
  // The message's author, from the media quarantine's one resolver (media-quarantine/author.ts).
  // Omitted or unknown, the note is held whenever any quarantine is in force on the instance.
  author?: InboundAuthor;
  // The caller's media admission, asked again once the note has its upload turn and before each
  // upload: a newer message may have refused the contact's media while it waited.
  stillAllowed?: () => Promise<boolean>;
}

// Downloads, transcribes, and writes the transcription back to Chatwoot. Returns the transcription
// (also persisted in the attachment meta) or null when STT is not runnable (no key / misconfigured)
// or yields nothing. Throws only on a hard download/provider error so the caller can decide; the
// webhook treats STT as best-effort and never strands the delivery on it.
// One transcription per voice note: Chatwoot delivers it as a `message_created` and two
// `message_updated` almost at once, and each delivery asks. A delivery that finds the transcription
// already stashed reuses it; one that finds it running waits for that run.
export async function transcribeInboundAudio(
  params: TranscribeInboundParams,
): Promise<string | null> {
  // NOTE: a route whose own STT cannot run takes nothing another route transcribed: the memory owner's
  // settings decide what memory holds (docs/chatwoot.md, "Observer binding"). Run directly so the
  // skip still reaches the turn trail.
  if (!(await sttRunnable(params))) return transcribeOnce(params);
  const stashed = mediaAnnotationFor(
    params.tenantId,
    params.instanceId,
    params.messageId,
  );
  if (audioSettled(stashed)) return stashed?.transcribedText ?? null;
  return shareAbortableInFlight(
    `stt:${params.tenantId}:${params.instanceId}:${params.messageId}:${params.attachmentId}`,
    (signal) => transcribeOnce({ ...params, signal }),
    params.signal,
  );
}

// The config checks `transcribeOnce` makes before any network call, asked without reporting: whether
// this route could transcribe at all.
async function sttRunnable(params: TranscribeInboundParams): Promise<boolean> {
  const { cfg } = params;
  const provider = getSttProvider(cfg.provider);
  if (!provider || !cfg.credentialRef) return false;
  const entry = await runScopedOn(
    params.base ?? basePrisma,
    sysCtx(params.tenantId),
    (db) => tryResolveApiKeyEntry(db, cfg.credentialRef as string),
  );
  if (entry.state !== "ok") return false;
  return !provider.requiresBaseURL || Boolean(entry.baseUrl ?? cfg.baseURL);
}

async function transcribeOnce(
  params: TranscribeInboundParams,
): Promise<string | null> {
  const { cfg } = params;
  const base = params.base ?? basePrisma;
  const target = {
    tenantId: params.tenantId,
    instanceId: params.instanceId,
    messageId: params.messageId,
  };

  // Surface a misconfig skip on the turn trail / Logs (warn + skipped), so an STT that silently does
  // nothing (voice note left untranscribed) is visible to the operator instead of vanishing.
  const skip = (reason: string): null => {
    // A note no configuration can read is no longer on its way: no flush should wait for it.
    if (
      mediaAnnotationFor(params.tenantId, params.instanceId, params.messageId)
        ?.transcriptionUnavailable
    )
      stashMediaAnnotation(target, { transcriptionUnavailable: false });
    if (params.flow) {
      emitFlowEvent(params.flow, {
        stage: "stt",
        level: "warn",
        status: "skipped",
        provider: cfg.provider,
        detail: { reason },
      });
    }
    return null;
  };

  const provider = getSttProvider(cfg.provider);
  if (!provider) {
    logger.warn("stt: unknown provider %s", cfg.provider);
    return skip("unknown_provider");
  }
  if (!cfg.credentialRef) {
    logger.warn("stt: no credentialRef configured — skipping");
    return skip("no_credential");
  }
  const entry = await runScopedOn(base, sysCtx(params.tenantId), (db) =>
    tryResolveApiKeyEntry(db, cfg.credentialRef as string),
  );
  if (entry.state !== "ok") {
    // NOTE: kept apart because the operator's move differs: gone or unfilled is a credential to re-pick,
    // the wrong KIND belongs on another field.
    if (entry.state === "unusable") {
      logger.warn(
        "stt: credential %s is a %s credential, which cannot be used as an API key — skipping",
        cfg.credentialRef,
        entry.kind,
      );
      return skip("credential_unusable");
    }
    logger.warn(
      "stt: credential %s not found in the vault — skipping",
      cfg.credentialRef,
    );
    return skip("credential_not_found");
  }
  // Credential baseUrl takes precedence over the agent config baseURL (config is a fallback).
  // The requiresBaseURL check uses the effective value so a credential-stored URL satisfies the guard.
  const effectiveBaseURL = entry.baseUrl ?? cfg.baseURL;
  if (provider.requiresBaseURL && !effectiveBaseURL) {
    logger.warn("stt: provider %s requires a baseURL — skipping", cfg.provider);
    return skip("no_base_url");
  }

  // A quarantined contact's voice note is neither downloaded nor sent: asked before the download and
  // again right before the upload, like the vision read (docs/media-quarantine.md).
  const quarantine = async (): Promise<null | "held"> => {
    const held = await mediaQuarantineCheck(
      {
        tenantId: params.tenantId,
        instanceId: params.instanceId,
        chatwootConversationId: params.conversationId,
        ...authorScope(params.author),
      },
      base,
    );
    if (held === "clear") return null;
    if (params.flow)
      emitFlowEvent(params.flow, {
        stage: "stt",
        level: held === "unknown" ? "warn" : "info",
        status: "skipped",
        provider: cfg.provider,
        detail: {
          reason:
            held === "held"
              ? "contact_quarantined"
              : held === "withheld"
                ? "author_unknown"
                : "quarantine_check_failed",
        },
      });
    // A hold, by a quarantine or by the unknown-author policy, is settled (no words are coming); a
    // check that failed may pass next time.
    stashMediaAnnotation(target, {
      transcriptionUnavailable: false,
      ...(held !== "unknown" ? { transcriptionHeld: true } : {}),
    });
    return "held";
  };
  if (await quarantine()) return null;

  const client = await loadChatwootClient(params.tenantId, params.instanceId, {
    base,
    makeClient: params.deps?.makeClient,
  });
  // The download sits OUTSIDE the withFlowStage span below, so without this a failure leaves no
  // `stt` line to explain a turn that answered "não consegui ouvir". Emit the stage line, then re-throw (the caller decides; see the contract
  // above). `retryOnMissing` absorbs Chatwoot's write race on a fresh voice note.
  let bytes: ArrayBuffer;
  let contentType: string | null;
  try {
    ({ bytes, contentType } = await client.downloadAttachment(params.dataUrl, {
      retryOnMissing: true,
      signal: params.signal,
      retryUntil: params.downloadRetryUntil,
      // A flush that stops waiting while this backoff runs still sees the note as on its way, and so
      // does a message that arrives in the conversation meanwhile.
      onMissing: () =>
        stashMediaAnnotation(target, { transcriptionUnavailable: true }),
    }));
  } catch (err) {
    if (params.flow) {
      emitFlowEvent(params.flow, {
        stage: "stt",
        level: "warn",
        status: "error",
        provider: cfg.provider,
        detail: { step: "download" },
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
    // The mark follows the LATEST answer from Chatwoot: a failure that may pass lets the reply try
    // again for free, a refusal ends the wait. A download cut by a timeout or the caller's deadline is
    // no answer, and leaves the mark as it was.
    if (err instanceof ChatwootApiError)
      stashMediaAnnotation(target, {
        transcriptionUnavailable: isTransientAttachmentFailure(err),
      });
    throw err;
  }
  // The file is here: whatever the provider answers next, there is nothing left to wait for.
  if (
    mediaAnnotationFor(params.tenantId, params.instanceId, params.messageId)
      ?.transcriptionUnavailable
  )
    stashMediaAnnotation(target, { transcriptionUnavailable: false });
  // A vision read of this conversation still at its provider may answer with a signal: the note
  // waits for that answer (and the hold it raises) before its own check, and uploads no later file.
  (
    await acquireUploadTurn({
      tenantId: params.tenantId,
      instanceId: params.instanceId,
      chatwootConversationId: params.conversationId,
    })
  )();
  // The admission first and the quarantine last: a hold raised while the admission was read is seen.
  if (params.stillAllowed && !(await params.stillAllowed())) return null;
  if (await quarantine()) return null;
  const result = await withFlowStage(
    params.flow,
    "stt",
    {
      provider: cfg.provider,
      model: cfg.model || provider.defaultModel,
      detailOf: confidenceDetail,
    },
    () =>
      provider.transcribe({
        audio: bytes,
        mimeType: contentType,
        language: cfg.language,
        model: cfg.model || provider.defaultModel,
        apiKey: entry.secret,
        baseURL: effectiveBaseURL,
        fetchImpl: params.deps?.fetchImpl ?? fetch,
        signal: params.signal,
        mayUpload: async () =>
          (!params.stillAllowed || (await params.stillAllowed())) &&
          (await quarantine()) === null,
      }),
  ).catch((err: unknown) => {
    // NOTE: The provider's own time limit cut the call: the note was sent and nobody answered in
    // time, which the reply reports as late and never as inaudible. A caller that ran out of its own
    // budget settles nothing: the next read, with a fresh budget, sends the note.
    if (
      err instanceof Error &&
      err.name === "TimeoutError" &&
      !params.signal?.aborted
    )
      stashMediaAnnotation(target, { transcriptionTimedOut: true });
    throw err;
  });

  // A later upload withheld by a quarantine raised mid-call: the skip line already said why.
  if (result.heldByQuarantine) return null;
  const text = cleanTranscription(result.text);
  if (!text) {
    stashMediaAnnotation(
      {
        tenantId: params.tenantId,
        instanceId: params.instanceId,
        messageId: params.messageId,
      },
      { transcriptionEmpty: true },
    );
    return null;
  }

  // NOTE: stash BEFORE the write-back: on upstream Chatwoot (no fork meta route) the in-process
  // overlay is the only reader that will ever see this transcription.
  stashMediaAnnotation(
    {
      tenantId: params.tenantId,
      instanceId: params.instanceId,
      messageId: params.messageId,
    },
    { transcribedText: text },
  );

  // NOTE: Write back so the debounce re-fetch (and human agents) see it. Best-effort: a write-back
  // failure should not lose the transcription — the direct path uses the returned value and the flush reads
  // the stash above. Surface it on the flow log anyway (a fork operator wants to know the meta is
  // not landing; an upstream operator learns why Chatwoot shows no transcription).
  try {
    await client.updateAttachmentMeta(
      params.conversationId,
      params.messageId,
      params.attachmentId,
      { transcribed_text: text },
    );
  } catch (e) {
    if (params.flow) {
      emitFlowEvent(params.flow, {
        stage: "stt",
        level: "warn",
        status: "error",
        provider: cfg.provider,
        detail: { step: "write_back" },
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }
    logger.warn(
      "stt: write-back failed (conv=%s msg=%d): %s",
      String(params.conversationId),
      params.messageId,
      e instanceof Error ? e.message : String(e),
    );
  }
  return text;
}

// The stt line's record of the confidence the provider reported and what it decided, numbers only:
// the transcription itself is never logged, withheld or not.
// An empty transcription says so too: the provider heard no speech, which is a different answer from
// one withheld for its confidence and from a provider that reports none.
function confidenceDetail(r: SttResult): Record<string, unknown> {
  if (r.heldByQuarantine) return { withheld: "media_quarantine" };
  if (r.withheld) return { ...r.confidence, withheld: "low_confidence" };
  const empty = r.text.trim() === "" ? { empty: true } : {};
  return { ...r.confidence, ...empty };
}

export interface PlaygroundTranscribeParams {
  // The request's context, not a rebuilt one: rebuilding would tell `runScopedOn`'s unknown-tenant
  // check that a stale selector was internal, answering "agent not found" instead of a refusal naming
  // the selection.
  ctx: TenantContext;
  agentId: bigint;
  audio: ArrayBuffer;
  mimeType: string | null;
  // The live-edit draft's full settings bag (if present): its `stt` overrides the saved config so a
  // freshly-set credential can be tested WITHOUT saving first (mirrors the model/prompt override).
  settings?: unknown;
  base?: PrismaClient;
  deps?: { fetchImpl?: typeof fetch };
  // The playground's flow context: the stt line is what tells the operator a withheld transcription
  // from silence.
  flow?: FlowContext;
  // Asked once the configuration is known to run, immediately before the provider call: the place
  // a spend ceiling's gate belongs, so an agent whose speech-to-text never runs is told that instead.
  beforeCall?: () => Promise<unknown>;
}

// Transcribe an uploaded audio file with the agent's configured STT provider, for the playground and
// for the SDK widget's microphone (the page has to tell the visitor why the recording went nowhere).
// Unlike the inbound path (best-effort, silent on misconfig so a real conversation is never stranded),
// this THROWS a clear AppError when STT is not runnable — the operator is explicitly testing the
// configuration and needs to know what is wrong. No Chatwoot, no write-back: the transcription is
// returned to the caller only. The stt.enabled toggle IS respected (a disabled STT reads as
// not-configured): the live draft carries `enabled`, so the operator still tests before saving by
// flipping the toggle on in the editor. The returned string may be empty (silent/inaudible audio).
export async function transcribePlaygroundAudio(
  params: PlaygroundTranscribeParams,
): Promise<string> {
  const base = params.base ?? basePrisma;
  const cfg =
    params.settings !== undefined
      ? readSttConfig(params.settings)
      : await runScopedOn(base, params.ctx, async (db) => {
          const agent = await db.agent.findUnique({
            where: { id: params.agentId },
            select: { settings: true },
          });
          return agent ? readSttConfig(agent.settings) : null;
        });
  if (!cfg) throw new NotFoundError("agent not found", "errors.agentNotFound");

  const provider = getSttProvider(cfg.provider);
  if (!cfg.enabled || !provider || !cfg.credentialRef) {
    throw new AppError(
      "speech-to-text is not configured",
      400,
      "errors.sttNotConfigured",
    );
  }
  const entry = await runScopedOn(base, params.ctx, (db) =>
    tryResolveApiKeyEntry(db, cfg.credentialRef as string),
  );
  if (entry.state !== "ok") {
    if (entry.state === "unusable") {
      throw new AppError(
        `transcription credential is a "${entry.kind}" credential and cannot be used as an API key`,
        400,
        "errors.credentialKindUnusableAsKey",
        { kind: entry.kind },
      );
    }
    throw new AppError(
      "transcription credential not found",
      400,
      "errors.sttCredentialMissing",
    );
  }
  const effectiveBaseURL = entry.baseUrl ?? cfg.baseURL;
  if (provider.requiresBaseURL && !effectiveBaseURL) {
    throw new AppError(
      "A base URL is required for this provider.",
      400,
      "errors.baseUrlRequired",
    );
  }

  await params.beforeCall?.();
  let result: SttResult;
  try {
    result = await withFlowStage(
      params.flow,
      "stt",
      {
        provider: cfg.provider,
        model: cfg.model || provider.defaultModel,
        detailOf: confidenceDetail,
      },
      () =>
        provider.transcribe({
          audio: params.audio,
          mimeType: params.mimeType,
          language: cfg.language,
          model: cfg.model || provider.defaultModel,
          apiKey: entry.secret,
          baseURL: effectiveBaseURL,
          fetchImpl: params.deps?.fetchImpl ?? fetch,
        }),
    );
  } catch (e) {
    const detail = clipText(e instanceof Error ? e.message : String(e), 300);
    throw new AppError(
      `transcription failed: ${detail}`,
      502,
      "errors.sttFailed",
      { detail },
    );
  }
  return cleanTranscription(result.text);
}

export interface ClientTranscribeParams {
  // The app's context (`appCtx`): its tenant, no principal.
  ctx: TenantContext;
  agentId: bigint;
  audio: ArrayBuffer;
  mimeType: string | null;
  // The client channel's turn says this on its lines; the transcription that precedes it does too.
  anonymous: boolean;
  // The stt line's turn id; one of its own when absent, since no thread exists yet.
  turnId?: string;
  // The caller's own gate (the app's ceiling), asked right before the channel's.
  beforeCall?: () => Promise<unknown>;
  base?: PrismaClient;
  deps?: { fetchImpl?: typeof fetch };
}

// The SDK widget's voice message: the app agent's speech-to-text, refusing as the playground's does
// (the page tells the visitor why), behind the client channel's own ceiling, asked once the
// configuration is known to run. The agent is read once,
// for its STT config and its debug mode, and its `stt` line is the client channel's, under a turn id
// of its own since no thread exists yet.
export async function transcribeClientAudio(
  params: ClientTranscribeParams,
): Promise<string> {
  const base = params.base ?? basePrisma;
  const agent = await runScopedOn(base, params.ctx, (db) =>
    db.agent.findUnique({
      where: { id: params.agentId },
      select: { settings: true },
    }),
  );
  if (!agent)
    throw new NotFoundError("agent not found", "errors.agentNotFound");
  const tenantId = params.ctx.tenantId as bigint;
  const flow: FlowContext = {
    tenantId,
    turnId: params.turnId ?? crypto.randomUUID(),
    source: "client",
    anonymous: params.anonymous,
    agentId: params.agentId,
    base,
    fullDetail: readDebugModes(agent.settings, null).fullDetail,
  };
  return transcribePlaygroundAudio({
    ctx: params.ctx,
    agentId: params.agentId,
    audio: params.audio,
    mimeType: params.mimeType,
    settings: agent.settings,
    base,
    deps: params.deps,
    flow,
    beforeCall: async () => {
      await params.beforeCall?.();
      await assertClientSpendCeiling({ tenantId, base, flow });
    },
  });
}
