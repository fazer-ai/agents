// What a child-safety signal on a vision read sets off (docs/media-quarantine.md): the contact enters
// media quarantine, the conversation goes to a person with a neutral private note, and a critical
// alert names where it happened. Only the read that OPENS a quarantine does the last two: a second
// signal of the same burst joins it and raises nothing new.
//
// Nothing here carries content: the note and the alert say a suspicion was raised, never what the
// provider answered or what the file shows. Never throws: the vision path answers "unread" whatever
// happens below.

import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import type { ChatwootClient } from "@/modules/chatwoot/client";
import { emitFlowEvent, type FlowContext } from "@/modules/flowlog/service";
import { assignPinnedTarget } from "@/modules/handoff/assign-pinned";
import { readHandoffConfig } from "@/modules/handoff/settings";
import { type QuarantineSource, quarantineMedia } from "./service";

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

// The private note the team reads. A suspicion, in the words of one: it names no content, tells the
// reader not to open the file, and says how the contact is released.
export const CHILD_SAFETY_NOTE =
  "Aviso de segurança: a leitura de um arquivo deste contato levantou suspeita de conteúdo envolvendo menor. O arquivo não foi descrito, os próximos arquivos do contato não serão enviados à leitura de imagens, e a conversa passou para a equipe. Não abra nem encaminhe o arquivo. Um administrador pode liberar o contato em Componentes > Avançado > Quarentena de mídia, se a suspeita não proceder.";

export type ChildSafetyClient = Pick<
  ChatwootClient,
  "toggleStatus" | "sendMessageAsAdmin" | "assignToAgent" | "assignTeam"
>;

export interface ChildSafetyHandling {
  quarantineId: bigint | null;
  created: boolean;
  handedOff: boolean;
}

export async function handleChildSafetySignal(params: {
  source: QuarantineSource;
  client: ChildSafetyClient;
  flow?: FlowContext;
  base?: PrismaClient;
}): Promise<ChildSafetyHandling> {
  const { source, client, flow } = params;
  const base = params.base ?? basePrisma;
  let q: Awaited<ReturnType<typeof quarantineMedia>>;
  try {
    q = await quarantineMedia(source, base);
  } catch (err) {
    // The row could not be written: the file is still withheld by the caller, and the alert below
    // still goes, so a person learns of it even with the quarantine missing.
    logger.error(
      { err, tenantId: String(source.tenantId) },
      "child safety: the media quarantine could not be recorded",
    );
    q = {
      id: 0n,
      created: true,
      contactId: null,
      chatwootContactId: null,
      chatwootInboxId: null,
      conversationId: null,
    };
  }
  if (!q.created)
    return { quarantineId: q.id, created: false, handedOff: false };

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
    const agent =
      flow?.agentId != null
        ? await runScopedOn(base, sysCtx(source.tenantId), (db) =>
            db.agent.findUnique({
              where: { id: flow.agentId as bigint },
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
    });
  }
  await client
    .sendMessageAsAdmin(conversationId, CHILD_SAFETY_NOTE, { private: true })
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
        quarantine: ids(q.id === 0n ? null : q.id),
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
  return { quarantineId: q.id, created: true, handedOff };
}
