// What a child-safety signal on a vision read sets off (docs/media-quarantine.md): the contact enters
// media quarantine, the conversation goes to a person with a neutral private note, and a critical
// alert names where it happened. One read sends that response, under a claim on the row; a response
// a crash cut short is finished by the next read that meets the quarantine.
//
// Nothing here carries content: the note and the alert say a suspicion was raised, never what the
// provider answered or what the file shows. Never throws.

import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import { readHandoffConfig } from "@/modules/handoff/settings";
import {
  claimQuarantineResponse,
  dropUnrecorded,
  holdUnrecorded,
  markQuarantineResponded,
  type QuarantineSource,
  type QuarantineState,
  quarantineMedia,
} from "./service";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// The private note the team reads. A suspicion, in the words of one: it names no content, tells the
// reader not to open the file, and says how the contact is released.
export const CHILD_SAFETY_NOTE =
  "Aviso de segurança: a leitura de um arquivo deste contato levantou suspeita de conteúdo envolvendo menor. O arquivo não foi descrito, os próximos arquivos do contato não serão enviados à leitura de imagens, e a conversa passou para a equipe. Não abra nem encaminhe o arquivo. Um administrador pode liberar o contato em Componentes > Avançado > Quarentena de mídia, se a suspeita não proceder.";

// The same note when the quarantine could not be written: the team is told the next files may be
// read again, instead of being promised a hold that is not there.
export const CHILD_SAFETY_NOTE_UNRECORDED =
  "Aviso de segurança: a leitura de um arquivo deste contato levantou suspeita de conteúdo envolvendo menor. O arquivo não foi descrito e a conversa passou para a equipe, mas a quarentena do contato não pôde ser gravada: os próximos arquivos dele podem voltar a ser lidos. Não abra nem encaminhe o arquivo, e avise um administrador.";

export type ChildSafetyClient = Pick<
  ChatwootClient,
  "toggleStatus" | "sendMessageAsAdmin" | "assignToAgent" | "assignTeam"
>;

export interface ChildSafetyHandling {
  quarantineId: bigint | null;
  created: boolean;
  handedOff: boolean;
}

const WRITE_ATTEMPTS = 3;

async function writeQuarantine(
  source: QuarantineSource,
  base: PrismaClient,
  sleep: (ms: number) => Promise<void>,
  opts: { responded?: boolean } = {},
): Promise<Awaited<ReturnType<typeof quarantineMedia>> | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await quarantineMedia(source, base, opts);
    } catch (err) {
      if (attempt >= WRITE_ATTEMPTS) {
        logger.error(
          { err, tenantId: String(source.tenantId) },
          "child safety: the media quarantine could not be recorded",
        );
        return null;
      }
      await sleep(250 * 4 ** (attempt - 1));
    }
  }
}

export interface ChildSafetyParams {
  source: QuarantineSource;
  client: ChildSafetyClient;
  flow?: FlowContext;
  // The agent whose handoff settings route the conversation, when the flow does not name it (a
  // recovery pass bills no agent, but reads with one).
  handoffAgentId?: bigint | null;
  base?: PrismaClient;
  sleep?: (ms: number) => Promise<void>;
}

// A read raised the signal: write the quarantine (retried), then send the response it owes. Only
// the read that opens the quarantine, or one that finds its response still owed and unclaimed,
// sends it. When the row cannot be written, the conversation is held in this process and the team
// is told the hold is not recorded.
export async function handleChildSafetySignal(
  params: ChildSafetyParams,
): Promise<ChildSafetyHandling> {
  const { source } = params;
  const base = params.base ?? basePrisma;
  const sleep =
    params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const q = await writeQuarantine(source, base, sleep);
  if (q === null) {
    holdUnrecorded(source);
    const handedOff = await respond(params, base, {
      quarantineId: null,
      chatwootInboxId: null,
      chatwootContactId: null,
      recorded: false,
    });
    return { quarantineId: null, created: true, handedOff };
  }
  const claimed = await claimQuarantineResponse(
    source.tenantId,
    q.id,
    base,
  ).catch(() => false);
  if (!claimed) return { quarantineId: q.id, created: false, handedOff: false };
  const handedOff = await respond(params, base, {
    quarantineId: q.id,
    chatwootInboxId: q.chatwootInboxId,
    chatwootContactId: q.chatwootContactId,
    recorded: true,
  });
  await markQuarantineResponded(source.tenantId, q.id, base).catch((err) =>
    logger.warn(
      { err, quarantine: String(q.id) },
      "child safety: the response was sent but not marked; a later read may send it again",
    ),
  );
  return { quarantineId: q.id, created: q.created, handedOff };
}

// A read met a quarantine: finish what it still owes. The response a crash cut short (the row was
// written, the handoff or the alert never went) goes out here, once, under the claim; a hold that
// lived only in this process is written now.
export async function settleOwedQuarantine(
  state: QuarantineState,
  params: Omit<ChildSafetyParams, "source">,
): Promise<void> {
  if (!state.held) return;
  const base = params.base ?? basePrisma;
  if (state.unrecorded) {
    const pending = state.unrecorded;
    const sleep =
      params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const q = await writeQuarantine(pending, base, sleep, { responded: true });
    if (q) dropUnrecorded(pending);
  }
  const owed = state.owed;
  if (!owed) return;
  const claimed = await claimQuarantineResponse(
    owed.source.tenantId,
    owed.id,
    base,
  ).catch(() => false);
  if (!claimed) return;
  const ref = await runScopedOn(base, sysCtx(owed.source.tenantId), (db) =>
    db.mediaQuarantine.findFirst({
      where: { id: owed.id, tenantId: owed.source.tenantId },
      select: { chatwootInboxId: true, chatwootContactId: true },
    }),
  ).catch(() => null);
  await respond({ ...params, source: owed.source }, base, {
    quarantineId: owed.id,
    chatwootInboxId: ref?.chatwootInboxId ?? null,
    chatwootContactId: ref?.chatwootContactId ?? null,
    recorded: true,
  });
  await markQuarantineResponded(owed.source.tenantId, owed.id, base).catch(
    () => undefined,
  );
}

// The handoff, the private note and the critical alert. Never throws.
async function respond(
  params: ChildSafetyParams,
  base: PrismaClient,
  q: {
    quarantineId: bigint | null;
    chatwootInboxId: number | null;
    chatwootContactId: number | null;
    recorded: boolean;
  },
): Promise<boolean> {
  const { source, client, flow } = params;
  const conversationId = source.chatwootConversationId;
  let handedOff = false;
  try {
    await client.toggleStatus(conversationId, "open", { asAdmin: true });
    handedOff = true;
  } catch (err) {
    logger.warn(
      { err, conversationId: String(conversationId) },
      "child safety: could not open the conversation",
    );
  }
  if (handedOff) {
    const agentId = flow?.agentId ?? params.handoffAgentId ?? null;
    const agent =
      agentId != null
        ? await runScopedOn(base, sysCtx(source.tenantId), (db) =>
            db.agent.findUnique({
              where: { id: agentId },
              select: { settings: true },
            }),
          ).catch(() => null)
        : null;
    await assignPinnedTarget({
      client: {
        assignToAgent: (c, id) =>
          client.assignToAgent(c, id, { asAdmin: true }),
        assignTeam: (c, id) => client.assignTeam(c, id, { asAdmin: true }),
      },
      conversationId,
      instanceId: source.instanceId,
      handoff: readHandoffConfig(agent?.settings ?? null),
      logLabel: "child safety handoff",
    }).catch(() => undefined);
  }
  await client
    .sendMessageAsAdmin(
      conversationId,
      q.recorded ? CHILD_SAFETY_NOTE : CHILD_SAFETY_NOTE_UNRECORDED,
      { private: true },
    )
    .catch((err) =>
      logger.warn(
        { err, conversationId: String(conversationId) },
        "child safety: the private note was not posted",
      ),
    );

  // THE ALERT: an `error` on the vision stage whose cause is this quarantine, so every channel gets
  // it once (flowlog/alerts.ts `causeKeyOf`, `CRITICAL_CAUSE_PREFIX`), whatever its stage list.
  // Ids only, as strings, so the alert body can print them (flowlog/alerts.ts LABELED_KEYS).
  const ids = (v: bigint | number | null | undefined) =>
    v === null || v === undefined ? undefined : String(v);
  // A read with no flow context (a recovery pass) still alerts, on a line of its own.
  emitFlowEvent(
    flow ?? {
      tenantId: source.tenantId,
      turnId: crypto.randomUUID(),
      source: "inbox",
    },
    {
      stage: "vision",
      level: "error",
      status: "error",
      provider: source.provider,
      detail: {
        reason: "child_safety",
        signal: source.signal,
        // `not_recorded`: the hold lives only in this process (see CHILD_SAFETY_NOTE_UNRECORDED).
        quarantine: q.recorded ? ids(q.quarantineId) : "not_recorded",
        tenantId: ids(source.tenantId),
        inboxId: ids(q.chatwootInboxId),
        conversation: ids(source.chatwootConversationId),
        contactId: ids(q.chatwootContactId),
        messageId: ids(source.messageId),
        attachmentId: ids(source.attachmentId),
        handedOff,
      },
    },
  );
  return handedOff;
}
