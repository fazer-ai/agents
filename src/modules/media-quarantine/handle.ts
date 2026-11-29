// What a child-safety signal on a vision read sets off (docs/media-quarantine.md): the contact enters
// media quarantine, and a MEDIA_QUARANTINE_RESPONSE job, armed with the row, hands the conversation to
// a person, posts a neutral private note and raises the critical alert, from the row's own context.
//
// Nothing here carries content: the note and the alert say a suspicion was raised, never what the
// provider answered or what the file shows.

import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import {
  chatwootMessageListLength,
  parseChatwootMessages,
} from "@/modules/chatwoot/messages";
import {
  CRITICAL_CAUSE_PREFIX,
  dispatchAlertsForEvent,
} from "@/modules/flowlog/alerts";
import {
  emitFlowEvent,
  type FlowContext,
  writeFlowEvent,
} from "@/modules/flowlog/service";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import { readHandoffConfig } from "@/modules/handoff/settings";
import type { ClaimedJob } from "@/modules/scheduler/service";
import { type JobResult, registerJobHandler } from "@/modules/scheduler/worker";
import {
  beginFallback,
  endFallback,
  type FallbackProgress,
  fallbackProgressOf,
  joinFallback,
  type QuarantineSource,
  quarantineMedia,
  RESPONSE_JOB_KIND,
  settleHold,
} from "./service";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// The private note the team reads. A suspicion, in the words of one: it names no content, tells the
// reader not to open the file, and says how the contact is released.
export const CHILD_SAFETY_NOTE =
  "Aviso de segurança: a leitura de um arquivo deste contato levantou suspeita de conteúdo envolvendo menor. O arquivo não foi descrito, os próximos arquivos do contato não serão enviados à leitura de imagens, e a conversa precisa ser assumida pela equipe. Não abra nem encaminhe o arquivo. Um administrador pode liberar o contato em Componentes > Avançado > Quarentena de mídia, se a suspeita não proceder.";

// The same note when the quarantine could not be written: the team is told the next files may be
// read again, instead of being promised a hold that is not there.
export const CHILD_SAFETY_NOTE_UNRECORDED =
  "Aviso de segurança: a leitura de um arquivo deste contato levantou suspeita de conteúdo envolvendo menor. O arquivo não foi descrito e a conversa precisa ser assumida pela equipe, mas a quarentena do contato não pôde ser gravada: os próximos arquivos dele podem voltar a ser lidos. Não abra nem encaminhe o arquivo, e avise um administrador.";

export type ChildSafetyClient = Pick<
  ChatwootClient,
  | "toggleStatus"
  | "sendMessageAsAdmin"
  | "assignToAgent"
  | "assignTeam"
  | "getMessages"
  | "getConversation"
>;

export interface ChildSafetyHandling {
  quarantineId: bigint | null;
  created: boolean;
}

const WRITE_ATTEMPTS = 3;

export interface ChildSafetyParams {
  source: QuarantineSource;
  client: ChildSafetyClient;
  flow?: FlowContext;
  // The agent whose handoff settings route the conversation, when the flow names none (a recovery
  // pass bills no agent, but reads with one).
  handoffAgentId?: bigint | null;
  base?: PrismaClient;
  sleep?: (ms: number) => Promise<void>;
}

// A read raised the signal: write the quarantine, retried. The response is the job's, armed in the
// same transaction. When the row cannot be written at all, the conversation is held in this process
// and the response goes out here, saying the hold is not recorded.
export async function handleChildSafetySignal(
  params: ChildSafetyParams,
): Promise<ChildSafetyHandling> {
  const { source } = params;
  const base = params.base ?? basePrisma;
  const sleep =
    params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const readingAgentId = params.flow?.agentId ?? params.handoffAgentId ?? null;
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    try {
      const progress = fallbackProgressOf(source);
      const q = await quarantineMedia(source, base, {
        readingAgentId,
        ...(progress ? { progress } : {}),
      });
      // The row holds now: this sender's hold in this process, provisional or a fallback's, goes.
      settleHold(source);
      return { quarantineId: q.id, created: q.created };
    } catch (err) {
      if (attempt === WRITE_ATTEMPTS)
        logger.error(
          { err, tenantId: String(source.tenantId) },
          "child safety: the media quarantine could not be recorded",
        );
      else await sleep(250 * 4 ** (attempt - 1));
    }
  }
  // Another read of this conversation is already the fallback's responder: this one keeps its own
  // sender's hold on that response and joins it. Asked and taken with no await in between.
  if (joinFallback(source, readingAgentId, base))
    return { quarantineId: null, created: false };
  const progress: FallbackProgress = {};
  // Held at once, armed for the retry timer only after the open and the routing below: `progress`
  // is shared by every hold of the conversation, and what lands here reaches their rows. The open
  // is stamped as attempted first, so a response lost on the way is read back, not replayed.
  beginFallback(source, readingAgentId, base, progress);
  try {
    progress.openAttemptedAt = new Date();
    if (await openConversation(params.client, source.chatwootConversationId)) {
      progress.openedAt = new Date();
      if (
        (await routeConversation(
          params.client,
          source.tenantId,
          source.instanceId,
          source.chatwootConversationId,
          readingAgentId,
          base,
        )) === true
      )
        progress.handedOffAt = new Date();
    }
  } finally {
    endFallback(source, base);
  }
  const handedOff = progress.handedOffAt !== undefined;
  await params.client
    .sendMessageAsAdmin(
      source.chatwootConversationId,
      CHILD_SAFETY_NOTE_UNRECORDED,
      { private: true },
    )
    .catch(() => undefined);
  emitFlowEvent(
    params.flow ?? {
      tenantId: source.tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
    },
    // THE ALERT, for a hold that lives only in this process: `quarantine: not_recorded`, keyed by
    // its conversation and message (flowlog/alerts.ts `causeKeyOf`).
    {
      stage: "vision",
      level: "error",
      status: "error",
      provider: source.provider,
      detail: {
        reason: "child_safety",
        signal: source.signal,
        quarantine: "not_recorded",
        tenantId: ids(source.tenantId),
        instanceId: ids(source.instanceId),
        conversation: ids(source.chatwootConversationId),
        messageId: ids(source.messageId),
        attachmentId: ids(source.attachmentId),
        handedOff,
      },
    },
  );
  return { quarantineId: null, created: true };
}

// The conversation's status as Chatwoot has it, or null when it could not be read.
async function conversationStatus(
  client: ChildSafetyClient,
  conversationId: number,
): Promise<string | null> {
  try {
    const conv = (await client.getConversation(conversationId)) as {
      status?: unknown;
    } | null;
    return typeof conv?.status === "string" ? conv.status : null;
  } catch {
    return null;
  }
}

// Whether a person holds the conversation now (settled it, or a human is assigned), or nobody does
// yet; null when it could not be read.
async function conversationOwner(
  client: ChildSafetyClient,
  conversationId: number,
): Promise<"person" | "nobody" | null> {
  try {
    const conv = (await client.getConversation(conversationId)) as {
      status?: unknown;
      meta?: { assignee?: { id?: unknown } | null; assignee_type?: unknown };
    } | null;
    if (typeof conv?.status !== "string") return null;
    if (conv.status !== "open") return "person";
    const assignee = conv.meta?.assignee;
    const human =
      assignee != null &&
      assignee.id != null &&
      conv.meta?.assignee_type !== "AgentBot";
    return human ? "person" : "nobody";
  } catch {
    return null;
  }
}

async function openConversation(
  client: ChildSafetyClient,
  conversationId: number,
  expectedStatus?: string,
): Promise<boolean> {
  try {
    await client.toggleStatus(conversationId, "open", {
      asAdmin: true,
      ...(expectedStatus === undefined ? {} : { expectedStatus }),
    });
    return true;
  } catch (err) {
    logger.warn(
      { err, conversationId: String(conversationId) },
      "child safety: could not open the conversation",
    );
    return false;
  }
}

// True only when the conversation was routed as the settings say: a pinned assignment Chatwoot
// refused, or settings that could not be read, is a routing to retry, not a default one.
async function routeConversation(
  client: ChildSafetyClient,
  tenantId: bigint,
  instanceId: bigint,
  conversationId: number,
  agentId: bigint | null,
  base: PrismaClient,
  stillWanted?: () => Promise<boolean>,
): Promise<boolean | "withdrawn"> {
  let settings: unknown = null;
  if (agentId != null) {
    try {
      const agent = await runScopedOn(base, sysCtx(tenantId), (db) =>
        db.agent.findUnique({
          where: { id: agentId },
          select: { settings: true },
        }),
      );
      settings = agent?.settings ?? null;
    } catch {
      return false;
    }
  }
  const assigned = await assignPinnedTarget({
    client: {
      assignToAgent: (c, id) => client.assignToAgent(c, id, { asAdmin: true }),
      assignTeam: (c, id) => client.assignTeam(c, id, { asAdmin: true }),
    },
    conversationId,
    instanceId,
    handoff: readHandoffConfig(settings),
    logLabel: "child safety handoff",
    stillWanted,
  }).catch(() => "failed" as const);
  // Withdrawn: the episode stopped being eligible (or the check could not run) before the assignment,
  // so nothing was assigned and nothing is stamped.
  if (assigned === "withdrawn") return "withdrawn";
  return assigned !== "failed";
}

const ids = (v: bigint | number | null | undefined) =>
  v === null || v === undefined ? undefined : String(v);

// The note of one episode: the shared text, then the quarantine's number, which the console lists,
// and which tells this episode's note apart from an earlier one in the same conversation.
export function childSafetyNoteFor(id: bigint): string {
  return `${CHILD_SAFETY_NOTE} Referência: quarentena ${id}.`;
}

// Whether this episode's note is already in the conversation, read from the flagged message on,
// page by page, so newer traffic cannot push it out of view. Bounded, and the bound is not an
// answer: past the last page read it says `unknown`, and the caller does not post on that.
const NOTE_LOOKUP_PAGES = 20;
export const NOTE_LOOKUP_NEXT_MS = 5_000;
async function noteLanded(
  client: ChildSafetyClient,
  conversationId: number,
  afterMessageId: number,
  note: string,
): Promise<"yes" | "no" | { unknown: number; advanced: boolean }> {
  let after = afterMessageId;
  for (let page = 0; page < NOTE_LOOKUP_PAGES; page++) {
    const got = await client.getMessages(conversationId, { after });
    // Read with the shared parser, which takes both shapes Chatwoot answers in. Absence is concluded
    // only at a verified end of history (an empty page): a reply in neither shape, a page with rows
    // the parser dropped, or a cursor that does not move is no proof, and the caller does not post.
    const listed = chatwootMessageListLength(got);
    const rows = listed === null ? [] : parseChatwootMessages(got);
    if (rows.some((m) => m.private && m.content === note)) return "yes";
    if (listed === 0) return "no";
    const last = rows[rows.length - 1]?.id ?? after;
    if (listed === null || rows.length !== listed || last <= after)
      return { unknown: after, advanced: after > afterMessageId };
    after = last;
  }
  return { unknown: after, advanced: true };
}

async function alertQueued(
  base: PrismaClient,
  tenantId: bigint,
  id: bigint,
): Promise<boolean> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.alertDelivery.findFirst({
      where: { tenantId, causeKey: `${CRITICAL_CAUSE_PREFIX}${id}` },
      select: { id: true },
    }),
  );
  return row !== null;
}

export interface ResponseDeps {
  makeClient?: Parameters<typeof loadChatwootClient>[2] extends infer D
    ? D extends { makeClient?: infer M }
      ? M
      : never
    : never;
}

// The quarantine's response, effect by effect, each stamped on the row once it landed, so a retry
// redoes only what did not: the handoff, then the note (looked for in the conversation first when a
// post may have landed unstamped), then the alert, written once per quarantine. Any effect that
// failed fails the job, and the scheduler retries it (lanes.ts); its dead letter is an `error` line.
export async function mediaQuarantineResponseHandler(
  job: ClaimedJob,
  base: PrismaClient,
  deps: ResponseDeps = {},
): Promise<JobResult> {
  const raw = job.payload.quarantineId;
  const id = parseDbId(typeof raw === "string" ? raw : null);
  if (id === null) return { outcome: "done" };
  const tenantId = job.tenantId;
  const scoped = <T>(
    fn: (db: Parameters<Parameters<typeof runScopedOn>[2]>[0]) => Promise<T>,
  ) => runScopedOn(base, sysCtx(tenantId), fn);
  const row = await scoped((db) =>
    db.mediaQuarantine.findFirst({ where: { id, tenantId } }),
  );
  if (!row) return { outcome: "done" };
  const stamp = (data: Record<string, Date>) =>
    scoped((db) =>
      db.mediaQuarantine.updateMany({ where: { id, tenantId }, data }),
    );
  const failed: string[] = [];
  const conversationId = row.chatwootConversationId;

  // THE CHATWOOT EFFECTS, only while they still mean something: not for an episode already released
  // (its reads resumed, and the note would promise a block that is gone), not on an account the
  // runtime disconnected, and not when the client cannot even be built. Asked again before each
  // write, since a release or a disconnect can land while one is in flight. None of it holds the
  // alert.
  const eligible = async (): Promise<boolean | null> => {
    try {
      return await scoped(async (db) => {
        const [q, inst] = await Promise.all([
          db.mediaQuarantine.findFirst({
            where: { id, tenantId },
            select: { releasedAt: true },
          }),
          db.chatwootInstance.findFirst({
            where: { id: row.chatwootInstanceId, tenantId },
            select: { disconnectedAt: true },
          }),
        ]);
        return (
          q !== null &&
          q.releasedAt === null &&
          inst !== null &&
          inst.disconnectedAt === null
        );
      });
    } catch {
      return null;
    }
  };
  // One answer per write: `null` (the check could not run) fails the job for a retry.
  const mayWrite = async (): Promise<boolean> => {
    const ok = await eligible();
    if (ok === null && !failed.includes("instance")) failed.push("instance");
    return ok === true;
  };
  const owesChatwoot = row.handedOffAt === null || row.notedAt === null;
  let client: ChatwootClient | null = null;
  if (owesChatwoot && (await mayWrite())) {
    try {
      client = await loadChatwootClient(tenantId, row.chatwootInstanceId, {
        base,
        makeClient: deps.makeClient,
      });
    } catch (err) {
      logger.warn(
        { err, quarantine: String(id) },
        "child safety: the Chatwoot client could not be built",
      );
      failed.push("client");
    }
  }

  let opened = row.openedAt !== null;
  // Whether this pass made the open itself: any other open (stamped earlier, or read back as landed)
  // left time for a person to claim or settle the conversation.
  let openedHere = false;
  let routed = row.handedOffAt !== null;
  if (client && !routed) {
    // A stamp or a read that throws fails the handoff for the retry, never the pass: the note and the
    // alert below are independent of it, and still go.
    try {
      if (!opened && (await mayWrite())) {
        // The live status is read before any open, the first one included: `pending` (the agent's
        // own) is opened, from `pending` only; already `open`, it is left as it is and its owner is
        // asked below; resolved or snoozed, a person settled it (while the read or the job ran, or
        // after an open whose stamp was lost), and it is not reopened.
        const prior = await conversationStatus(client, conversationId);
        if (prior === null) failed.push("handoff");
        else if (prior !== "pending") {
          await stamp({ openedAt: new Date() });
          opened = true;
        } else {
          await stamp({ openAttemptedAt: new Date() });
          // Eligibility asked again after the stamp, right before the Chatwoot call, and a retry that
          // read `pending` opens only from `pending`, so a person's change since that read wins.
          if (await mayWrite()) {
            if (await openConversation(client, conversationId, "pending")) {
              await stamp({ openedAt: new Date() });
              opened = true;
              openedHere = true;
            } else failed.push("handoff");
          }
        }
      }
      // A routing after an open this pass did not make (an earlier pass's, or one read back as landed):
      // a person may have claimed or settled the conversation since, and it stays theirs. The note and
      // the alert still go.
      if (
        opened &&
        !openedHere &&
        !failed.includes("handoff") &&
        (await mayWrite())
      ) {
        const owner = await conversationOwner(client, conversationId);
        if (owner === null) failed.push("handoff");
        else if (owner === "person") {
          await stamp({ handedOffAt: new Date() });
          routed = true;
        }
      }
      if (
        opened &&
        !routed &&
        !failed.includes("handoff") &&
        (await mayWrite())
      ) {
        const route = await routeConversation(
          client,
          tenantId,
          row.chatwootInstanceId,
          conversationId,
          row.readingAgentId,
          base,
          mayWrite,
        );
        if (route === true) {
          await stamp({ handedOffAt: new Date() });
          routed = true;
        } else if (route === false) failed.push("handoff");
      }
    } catch (err) {
      logger.warn(
        { err, quarantine: String(id) },
        "child safety: the handoff step failed",
      );
      if (!failed.includes("handoff")) failed.push("handoff");
    }
  }

  let lookupContinues = false;
  if (client && row.notedAt === null && (await mayWrite())) {
    const note = childSafetyNoteFor(id);
    try {
      const landed =
        row.noteAttemptedAt === null
          ? "no"
          : await noteLanded(
              client,
              conversationId,
              row.noteLookupAfter ?? row.messageId - 1,
              note,
            );
      if (typeof landed === "object") {
        // No answer yet: the next pass reads on from here. Pages that read fine are progress, not a
        // failure, so they reschedule without spending an attempt; one that did not is a failure.
        await scoped((db) =>
          db.mediaQuarantine.updateMany({
            where: { id, tenantId },
            data: { noteLookupAfter: landed.unknown },
          }),
        );
        if (landed.advanced) lookupContinues = true;
        else failed.push("note");
      } else if (landed === "yes") await stamp({ notedAt: new Date() });
      else {
        await stamp({ noteAttemptedAt: new Date() });
        // The last await before the post: a release or a disconnect landing during the lookup or
        // the stamp must not get a note promising a block that is gone.
        if (await mayWrite()) {
          await client.sendMessageAsAdmin(conversationId, note, {
            private: true,
          });
          await stamp({ notedAt: new Date() });
        }
      }
    } catch (err) {
      logger.warn(
        { err, conversationId: String(conversationId) },
        "child safety: the private note was not posted",
      );
      failed.push("note");
    }
  }

  if (row.alertedAt === null) {
    const handedOff = routed;
    const flow: FlowContext = {
      tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
      conversationId: row.conversationId,
      agentId: row.readingAgentId,
      base,
    };
    const written = await writeFlowEvent(
      flow,
      // THE ALERT: an `error` on the vision stage whose cause is this quarantine, so every channel
      // gets it once (flowlog/alerts.ts `causeKeyOf`, `CRITICAL_CAUSE_PREFIX`), whatever its stage
      // list. Ids only, as strings, so the alert body can print them (LABELED_KEYS).
      {
        stage: "vision",
        level: "error",
        status: "error",
        provider: row.provider,
        detail: {
          reason: "child_safety",
          signal: row.signal,
          quarantine: String(id),
          tenantId: ids(tenantId),
          inboxId: ids(row.chatwootInboxId),
          conversation: ids(conversationId),
          contactId: ids(row.chatwootContactId),
          messageId: ids(row.messageId),
          attachmentId: ids(row.attachmentId),
          handedOff,
        },
      },
      {
        // A line that did not land dispatches nothing: the retry writes it, on a new turn, and the
        // alert must link to a line that is there.
        onlyIfWritten: true,
        once: {
          lockKey: `child-safety-alert:${tenantId}:${id}`,
          already: async (db) =>
            (await db.executionLog.findFirst({
              where: {
                tenantId,
                stage: "vision",
                level: "error",
                detail: { path: ["quarantine"], equals: String(id) },
              },
              select: { id: true },
            })) !== null,
        },
      },
    );
    // The line is not the alert: the deliveries are. Stamped only once a delivery of this cause is
    // queued, or a dispatch of its own ran clean (an account with no channel queues none).
    if (written.delivered || written.skipped) {
      try {
        // Dispatched on the line's own turn, so the alert's log link opens the line that is there.
        const line = written.skipped
          ? await scoped((db) =>
              db.executionLog.findFirst({
                where: {
                  tenantId,
                  stage: "vision",
                  level: "error",
                  detail: { path: ["quarantine"], equals: String(id) },
                },
                select: { turnId: true },
                orderBy: { id: "asc" },
              }),
            )
          : null;
        if (!(await alertQueued(base, tenantId, id)))
          await dispatchAlertsForEvent(
            line ? { ...flow, turnId: line.turnId } : flow,
            {
              stage: "vision",
              level: "error",
              status: "error",
              provider: row.provider,
              detail: {
                reason: "child_safety",
                signal: row.signal,
                quarantine: String(id),
                tenantId: ids(tenantId),
                inboxId: ids(row.chatwootInboxId),
                conversation: ids(conversationId),
                contactId: ids(row.chatwootContactId),
                messageId: ids(row.messageId),
                attachmentId: ids(row.attachmentId),
                handedOff,
              },
            },
            base,
          );
        await stamp({ alertedAt: new Date() });
      } catch (err) {
        logger.warn(
          { err, quarantine: String(id) },
          "child safety: the alert deliveries were not queued",
        );
        failed.push("alert");
      }
    } else failed.push("alert");
  }

  if (failed.length > 0)
    return {
      outcome: "fail",
      error: `child safety response: ${failed.join(", ")}`,
    };
  return lookupContinues
    ? {
        outcome: "reschedule",
        runAt: new Date(Date.now() + NOTE_LOOKUP_NEXT_MS),
      }
    : { outcome: "done" };
}

export function registerMediaQuarantineHandler(): void {
  registerJobHandler(RESPONSE_JOB_KIND, (job, base) =>
    mediaQuarantineResponseHandler(job, base),
  );
}
