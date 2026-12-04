import { createHmac } from "node:crypto";
import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import config from "@/config";
import { runScopedOn } from "@/lib/tenancy";

// The opaque id of the end user behind a vision call, sent in the field each provider reads for abuse
// attribution (see providers.ts). Without it, one end user uploading prohibited content is the whole
// workspace to the provider, and the account is what gets restricted.
//
// An HMAC, never the id itself: the provider must not be able to read a contact id, a phone or an
// email out of it, nor match the same contact across two installs. The key is derived from
// ENCRYPTION_KEY under its own label, so it is per install and as stable as the vault (rotating that
// key already means re-encrypting every secret), and it never doubles as the key of anything else.

function key(): Buffer {
  return createHmac("sha256", config.encryptionKey)
    .update("vision-end-user-id/v1")
    .digest();
}

function opaque(...parts: string[]): string {
  return createHmac("sha256", key())
    .update(parts.join("\u0000"))
    .digest("base64url");
}

// One id per contact (the agents' own Contact row, which is already scoped to the tenant and the
// Chatwoot account). A conversation whose contact is not known yet gets one per conversation: still
// opaque and stable, never nothing, and never a raw attribute. A lookup that fails falls back the
// same way, because the id must never cost the read.
export async function visionEndUserId(p: {
  tenantId: bigint;
  instanceId: bigint;
  conversationId: number;
  base: PrismaClient;
}): Promise<string> {
  let contactId: bigint | null = null;
  try {
    const row = await runScopedOn(
      p.base,
      { tenantId: p.tenantId, userId: null, role: "TENANT_ADMIN" },
      (db) =>
        db.conversation.findUnique({
          where: {
            tenantId_chatwootInstanceId_chatwootConversationId: {
              tenantId: p.tenantId,
              chatwootInstanceId: p.instanceId,
              chatwootConversationId: p.conversationId,
            },
          },
          select: { contactId: true },
        }),
    );
    contactId = row?.contactId ?? null;
  } catch (err) {
    logger.warn(
      "vision: the contact behind conversation %s was not read, the end-user id falls back to the conversation: %s",
      String(p.conversationId),
      err instanceof Error ? err.message : String(err),
    );
  }
  return contactId !== null
    ? opaque("contact", String(p.tenantId), String(contactId))
    : opaque(
        "conversation",
        String(p.tenantId),
        String(p.instanceId),
        String(p.conversationId),
      );
}

// A file a person of the team sent: one id per sender, never the customer's, so a staff upload is not
// attributed to the conversation's contact. A reply typed on the paired phone names no sender, and
// gets one id per account.
export function staffEndUserId(
  tenantId: bigint,
  instanceId: bigint,
  senderId: number | null,
): string {
  return senderId === null
    ? opaque("staff-device", String(tenantId), String(instanceId))
    : opaque("staff", String(tenantId), String(instanceId), String(senderId));
}

// The playground has no end user: the operator testing the agent is one fixed id per workspace.
export function playgroundEndUserId(tenantId: bigint): string {
  return opaque("playground", String(tenantId));
}
