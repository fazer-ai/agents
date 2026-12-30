import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import {
  assertBindTargetNotObserving,
  assertDeploymentConnectable,
  assertDeploymentNotSwitching,
  assertInboxBindable,
  assertInboxReconnectable,
  bindInbox,
  chatwootDeploymentUpdateSchema,
  connectChatwootDeployment,
  getChatwootInstance,
  type InboxBotReading,
  type ListAccountsDeps,
  listChatwootAccounts,
  listDeploymentAccounts,
  listInboxes,
  observeInbox,
  planAccountClaims,
  previewChatwootDeploymentUpdate,
  previewInboxRemoval,
  readInboxBotForBind,
  readObserveTarget,
  reconcileInboxBots,
  reconnectInbox,
  removeInbox,
  rotateChatwootDeploymentToken,
  setConnectedAccounts,
  softDisconnectChatwootInstance,
  syncInboxes,
  unobserveInbox,
  updateChatwootDeployment,
} from "@/modules/chatwoot/management";
import {
  heldForApply,
  previewInboxChange,
} from "@/modules/conversations/held-preview";
import {
  bindInboxVoiceAgent,
  checkVoiceBinding,
} from "@/modules/voice-call/inboxes";
import type { VerifiedToken } from "./oauth/tokens";
import {
  adminGate,
  err,
  gate,
  ok,
  parseMcpId,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP channel + instance write tools: provision/edit/delete Chatwoot instances, probe remote
// accounts, sync inboxes, bind an inbox to an agent, reconnect/reconcile bots. The Chatwoot admin token
// is an infra secret the caller already holds (extracted during provisioning or entered by the user):
// it is passed RAW to deployment_connect/rotate/list_accounts, used in-band, and kept out of the audit
// (which records metadata only). Per-agent credentials still travel by vault reference elsewhere.

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

// ── Chatwoot deployment + accounts ──

export interface DeploymentConnectArgs {
  base_url: string;
  // The Chatwoot admin token, raw. The caller already holds it (the agent extracted it via SSH during
  // provisioning, or the user has it). Used in-band but kept out of the audit (metadata only). REST
  // parity: POST /v1/chatwoot/deployment also takes the token inline.
  admin_token: string;
  // The base this Chatwoot calls the agents on, and the address people open it on. Optional; null or
  // empty means the default (PUBLIC_URL, and base_url). REST parity: the same fields on the POST.
  webhook_base_url?: string | null;
  public_url?: string | null;
  dry_run?: boolean;
}

// Register the tenant's Chatwoot deployment (base URL + admin token, entered once). Validates the
// credentials by probing /profile and returns the reachable accounts. A different base URL is rejected
// (one deployment per tenant).
export async function deploymentConnect(
  principal: VerifiedToken,
  args: DeploymentConnectArgs,
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  if (!args.admin_token) return err("admin_token is required");
  try {
    if (args.dry_run !== false) {
      // The core's own question, asked INSIDE the branch because the apply reaches the core,
      // which asks it again; above the branch it would be a second lookup that can disagree.
      const data = await assertDeploymentConnectable({
        baseUrl: args.base_url,
        adminToken: args.admin_token,
        webhookBaseUrl: args.webhook_base_url,
        publicUrl: args.public_url,
      });
      // NOTE: ADVISORY, since this one READS. It takes the base URL the line above NORMALIZED,
      // which is what the write compares and stores; the raw string would call a reconnect a
      // switch.
      await assertDeploymentNotSwitching(ctx, data.baseUrl, base);
      return ok({
        dryRun: true,
        action: "connect",
        resource: "chatwoot_deployment",
        // The raw token is never echoed back, not even in the preview.
        preview: {
          baseUrl: args.base_url,
          adminToken: "(redacted)",
          // Only what the call sends: an omitted field keeps the stored value, null resets it.
          ...(data.webhookBaseUrl !== undefined
            ? { webhookBaseUrl: data.webhookBaseUrl }
            : {}),
          ...(data.publicUrl !== undefined
            ? { publicUrl: data.publicUrl }
            : {}),
        },
      });
    }
    const result = await connectChatwootDeployment(
      ctx,
      {
        baseUrl: args.base_url,
        adminToken: args.admin_token,
        webhookBaseUrl: args.webhook_base_url,
        publicUrl: args.public_url,
      },
      {},
      base,
    );
    return ok({ dryRun: false, applied: true, ...result });
  } catch (e) {
    return failOf(e);
  }
}

// Rotate the deployment's shared admin token. admin_token is the new token, raw (the caller holds it);
// used in-band and kept out of the audit. Validated against the live deployment.
export async function deploymentRotateToken(
  principal: VerifiedToken,
  args: { admin_token: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  if (!args.admin_token) return err("admin_token is required");
  const target = "chatwoot_deployment";
  if (args.dry_run !== false) {
    return ok({
      dryRun: true,
      action: "rotate_token",
      target,
      adminTokenRotated: true,
    });
  }
  try {
    const updated = await rotateChatwootDeploymentToken(
      ctx,
      args.admin_token,
      {},
      base,
    );
    return ok({ dryRun: false, applied: true, deployment: updated });
  } catch (e) {
    return failOf(e);
  }
}

// Edit the connection (REST parity: PATCH /v1/chatwoot/deployment): a new base URL of the same
// Chatwoot, the admin token and the two optional addresses. The preview asks what the apply asks; a
// new webhook base moves the live bots on apply.
export async function deploymentUpdate(
  principal: VerifiedToken,
  args: {
    base_url?: string;
    admin_token?: string;
    webhook_base_url?: string | null;
    public_url?: string | null;
    dry_run?: boolean;
  },
  deps: WriteDeps & ListAccountsDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  if (
    args.base_url === undefined &&
    args.admin_token === undefined &&
    args.webhook_base_url === undefined &&
    args.public_url === undefined
  ) {
    return err(
      "send base_url, admin_token, webhook_base_url and/or public_url",
    );
  }
  try {
    const input = {
      ...(args.base_url !== undefined ? { baseUrl: args.base_url } : {}),
      ...(args.admin_token !== undefined
        ? { adminToken: args.admin_token }
        : {}),
      webhookBaseUrl: args.webhook_base_url,
      publicUrl: args.public_url,
    };
    if (args.dry_run !== false) {
      const data = parseInput(chatwootDeploymentUpdateSchema, input);
      // The same refusals the apply makes (no connection, an unchanged address with nothing else, a
      // refused address or token), asked read-only.
      const { baseUrl: movedTo } = await previewChatwootDeploymentUpdate(
        ctx,
        data,
        deps,
        base,
      );
      return ok({
        dryRun: true,
        action: "update",
        resource: "chatwoot_deployment",
        // The raw token is never echoed back, not even in the preview.
        preview: {
          ...(movedTo !== null ? { baseUrl: movedTo } : {}),
          ...(data.adminToken !== undefined
            ? { adminToken: "(redacted)" }
            : {}),
          ...(data.webhookBaseUrl !== undefined
            ? { webhookBaseUrl: data.webhookBaseUrl }
            : {}),
          ...(data.publicUrl !== undefined
            ? { publicUrl: data.publicUrl }
            : {}),
        },
      });
    }
    const deployment = await updateChatwootDeployment(ctx, input, deps, base);
    return ok({ dryRun: false, applied: true, deployment });
  } catch (e) {
    return failOf(e);
  }
}

// List the accounts the deployment's STORED token can reach (no token re-entry).
export async function deploymentListAccounts(
  principal: VerifiedToken,
  _args: { dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  try {
    const accounts = await listDeploymentAccounts(ctx, {}, base);
    return ok({ accounts });
  } catch (e) {
    return failOf(e);
  }
}

// Apply the selected accounts as a diff: newly-selected are connected (+ inboxes synced), de-selected
// active ones are soft-disconnected (history kept).
export async function deploymentSetAccounts(
  principal: VerifiedToken,
  args: { account_ids: number[]; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  const target = "chatwoot_deployment:accounts";
  try {
    if (args.dry_run !== false) {
      // NOTE: the core's own question, asked INSIDE the branch because the apply reaches the core,
      // which asks it again; above the branch it would be a second lookup that can disagree.
      // ADVISORY: the account list and the claims can move before the apply, which asks again.
      await planAccountClaims(
        ctx,
        args.account_ids,
        { fetchProfile: deps.fetchProfile, fetchAccount: deps.fetchAccount },
        base,
      );
      return ok({
        dryRun: true,
        action: "set_accounts",
        target,
        accountIds: args.account_ids,
        note: "Connects newly-selected accounts (syncs their inboxes) and soft-disconnects de-selected ones (history kept). Calls Chatwoot.",
      });
    }
    const accounts = await setConnectedAccounts(
      ctx,
      args.account_ids,
      {
        fetchProfile: deps.fetchProfile,
        fetchAccount: deps.fetchAccount,
        makeClient: deps.makeClient,
      },
      base,
    );
    return ok({ dryRun: false, applied: true, accounts });
  } catch (e) {
    return failOf(e);
  }
}

// Soft-disconnect ONE account: unbind its inboxes' agents and stop handling its traffic, keeping the
// conversation/analytics rows for history. Reconnect by re-selecting it in deployment_set_accounts.
export async function instanceDisconnect(
  principal: VerifiedToken,
  args: { instance_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.instance_id, "instance_id");
  if (typeof id !== "bigint") return id;
  try {
    const current = await getChatwootInstance(ctx, id, base);
    const target = `chatwoot_instance:${id}`;
    const beforeProj = { id: current.id, accountId: current.accountId };
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "disconnect",
        target,
        current: beforeProj,
      });
    }
    await softDisconnectChatwootInstance(ctx, id, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

// Probe a Chatwoot base URL for the accounts a token can see (helps discover account_id before
// deployment_connect). Stateless: admin_token is the raw token, used for the probe and never persisted.
export async function instanceListAccounts(
  principal: VerifiedToken,
  args: { base_url: string; admin_token: string },
  _deps: WriteDeps = {},
): Promise<WriteResult> {
  const ctx = adminGate(principal);
  if ("ok" in ctx) return ctx;
  if (!args.admin_token) return err("admin_token is required");
  try {
    const accounts = await listChatwootAccounts({
      baseUrl: args.base_url,
      token: args.admin_token,
    });
    return ok({ accounts });
  } catch (e) {
    return failOf(e);
  }
}

export async function instanceSyncInboxes(
  principal: VerifiedToken,
  args: { instance_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.instance_id, "instance_id");
  if (typeof id !== "bigint") return id;
  try {
    const current = await getChatwootInstance(ctx, id, base);
    const target = `chatwoot_instance:${id}`;
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "sync_inboxes",
        target,
        note: "Reconciles the local inbox mirror with the Chatwoot account (calls Chatwoot).",
        accountId: current.accountId,
      });
    }
    const result = await syncInboxes(ctx, id, {}, base);
    return ok({ dryRun: false, applied: true, target, result });
  } catch (e) {
    return failOf(e);
  }
}

// ── inboxes ──

export async function inboxBind(
  principal: VerifiedToken,
  args: {
    inbox_id: string;
    agent_id?: string | null;
    replace_foreign_bot?: boolean;
    dry_run?: boolean;
  },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const inboxId = parseMcpId(args.inbox_id, "inbox_id");
  if (typeof inboxId !== "bigint") return inboxId;
  let agentId: bigint | null = null;
  if (args.agent_id !== undefined && args.agent_id !== null) {
    const parsed = parseMcpId(args.agent_id, "agent_id");
    if (typeof parsed !== "bigint") return parsed;
    agentId = parsed;
  }
  try {
    const inboxes = await listInboxes(ctx, base);
    const current = inboxes.find((i) => i.id === String(inboxId));
    if (!current) return err("inbox not found");
    const target = `inbox:${inboxId}`;
    if (args.dry_run !== false) {
      // The core's own two questions past existence: the account is still connected, and the
      // agent being bound exists. `listInboxes` above answers neither.
      const { inbox } = await assertInboxBindable(ctx, inboxId, agentId, base);
      // NOTE: the apply refuses an agent that already OBSERVES this inbox, so the preview asks too.
      if (agentId !== null) {
        await assertBindTargetNotObserving(ctx, inboxId, agentId, base);
      }
      // The apply replaces whatever bot answers the inbox, so the preview names it: a bot this
      // instance does not own is dropped, and unbinding later does not bring it back.
      const replaces =
        agentId !== null && String(agentId) !== current.agentId
          ? await readInboxBotForBind(
              ctx,
              inbox,
              { makeClient: deps.makeClient },
              base,
            )
          : null;
      return ok({
        dryRun: true,
        action: "bind",
        target,
        currentAgentId: current.agentId,
        newAgentId: agentId === null ? null : String(agentId),
        ...(replaces ? { currentAgentBot: replaces } : {}),
        ...replacementWarning(replaces),
        heldConversations: await previewInboxChange(
          ctx,
          inboxId,
          agentId,
          base,
        ),
        note: "Binding provisions/connects the agent's bot on the inbox (calls Chatwoot). heldConversations is how many conversations in progress move, and where: to the new agent, or opened for the team.",
      });
    }
    // The bind's own refusals first, so none of them is reported as the count's; and the count before
    // the bind, which is what starts moving them.
    await assertInboxBindable(ctx, inboxId, agentId, base);
    const held = await heldForApply(
      previewInboxChange(ctx, inboxId, agentId, base),
    );
    const updated = await bindInbox(
      ctx,
      inboxId,
      agentId,
      { makeClient: deps.makeClient },
      base,
      { replaceForeignBot: args.replace_foreign_bot === true },
    );
    return ok({
      dryRun: false,
      applied: true,
      target,
      inbox: updated,
      ...held,
    });
  } catch (e) {
    return failOf(e);
  }
}

// What the preview adds when the apply would drop a bot this instance does not own, or one it could
// not read: the apply refuses without `replace_foreign_bot`, so the preview says so up front.
function replacementWarning(reading: InboxBotReading | null) {
  if (reading?.kind === "foreign") {
    const bot = reading.botName ?? `#${reading.botId}`;
    return {
      requiresReplaceForeignBot: true,
      warning: `This inbox is answered by the Agent Bot "${bot}", which is not from this instance. Applying replaces it, and unbinding later does not bring it back; apply with replace_foreign_bot true to confirm.`,
    };
  }
  if (reading?.kind === "unreadable") {
    return {
      requiresReplaceForeignBot: true,
      warning:
        "Could not read which Agent Bot answers this inbox. If another one is attached, applying replaces it, and unbinding later does not bring it back; apply with replace_foreign_bot true to confirm.",
    };
  }
  return {};
}

// The CALLS binding: which voice agent answers an inbox's WhatsApp calls, beside its text agent. The
// preview asks the core's refusals without its locks (`checkVoiceBinding`).
export async function inboxBindVoice(
  principal: VerifiedToken,
  args: { inbox_id: string; agent_id?: string | null; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const inboxId = parseMcpId(args.inbox_id, "inbox_id");
  if (typeof inboxId !== "bigint") return inboxId;
  let agentId: bigint | null = null;
  if (args.agent_id !== undefined && args.agent_id !== null) {
    const parsed = parseMcpId(args.agent_id, "agent_id");
    if (typeof parsed !== "bigint") return parsed;
    agentId = parsed;
  }
  try {
    const inboxes = await listInboxes(ctx, base);
    const current = inboxes.find((i) => i.id === String(inboxId));
    if (!current) return err("inbox not found");
    const target = `inbox:${inboxId}`;
    if (args.dry_run !== false) {
      await checkVoiceBinding(ctx, inboxId, agentId, base);
      return ok({
        dryRun: true,
        action: "bind_voice",
        target,
        currentVoiceAgentId: current.voiceAgentId,
        newVoiceAgentId: agentId === null ? null : String(agentId),
        note: "Binding writes the inbox's calls to Chatwoot.",
      });
    }
    const bound = await bindInboxVoiceAgent(ctx, inboxId, agentId, {}, base);
    return ok({ dryRun: false, applied: true, target, ...bound });
  } catch (e) {
    return failOf(e);
  }
}

// The OBSERVER binding: attach a monitoring agent to an inbox as an observer, or detach it. Same
// preview shape as `inboxBind`; the apply provisions/attaches the agent's bot on Chatwoot (or
// detaches it) and records the observer list before and after.
export async function inboxObserve(
  principal: VerifiedToken,
  args: { inbox_id: string; agent_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  return observerWrite(principal, args, "observe", deps);
}

export async function inboxUnobserve(
  principal: VerifiedToken,
  args: { inbox_id: string; agent_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  return observerWrite(principal, args, "unobserve", deps);
}

async function observerWrite(
  principal: VerifiedToken,
  args: { inbox_id: string; agent_id: string; dry_run?: boolean },
  action: "observe" | "unobserve",
  deps: WriteDeps,
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const inboxId = parseMcpId(args.inbox_id, "inbox_id");
  if (typeof inboxId !== "bigint") return inboxId;
  const agentId = parseMcpId(args.agent_id, "agent_id");
  if (typeof agentId !== "bigint") return agentId;
  try {
    const inboxes = await listInboxes(ctx, base);
    const current = inboxes.find((i) => i.id === String(inboxId));
    if (!current) return err("inbox not found");
    const target = `inbox:${inboxId}`;
    if (args.dry_run !== false) {
      // Only `observe` has preconditions; `unobserve` is idempotent on both sides and refuses
      // nothing, so there is nothing for its preview to re-ask.
      if (action === "observe") {
        await readObserveTarget(ctx, inboxId, agentId, base);
      }
      return ok({
        dryRun: true,
        action,
        target,
        currentObserverAgentIds: current.observerAgentIds,
        agentId: String(agentId),
        note:
          action === "observe"
            ? "Observing provisions the agent's bot and attaches it to the inbox as an observer (calls Chatwoot). Only a monitoring agent can observe."
            : "Detaches the agent's bot as an observer of the inbox (calls Chatwoot).",
      });
    }
    const updated =
      action === "observe"
        ? await observeInbox(ctx, inboxId, agentId, {}, base)
        : await unobserveInbox(ctx, inboxId, agentId, {}, base);
    return ok({ dryRun: false, applied: true, target, inbox: updated });
  } catch (e) {
    return failOf(e);
  }
}

// Remove the LOCAL mirror of an inbox that was deleted in Chatwoot. The dry run calls Chatwoot too,
// which is the difference that matters: the write refuses a live inbox, so a preview answering from
// its arguments alone would approve exactly what the apply then rejects.
export async function inboxRemove(
  principal: VerifiedToken,
  args: { inbox_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const inboxId = parseMcpId(args.inbox_id, "inbox_id");
  if (typeof inboxId !== "bigint") return inboxId;
  try {
    const cw = { makeClient: deps.makeClient };
    const { inbox, gone } = await previewInboxRemoval(ctx, inboxId, cw, base);
    const target = `inbox:${inboxId}`;
    const beforeProj = {
      id: inbox.id,
      name: inbox.name,
      chatwootInboxId: inbox.chatwootInboxId,
      // biome-ignore lint/plugin/one-conversation-responder: what an inbox being removed is bound to.
      agentId: inbox.agentId,
      // NOTE: the watchers the cascade will take. `InboxObserver` cascades on the inbox's foreign
      // key, and those bindings are what refuse the agent's mode change and deletion elsewhere, so
      // a preview without them shows a smaller removal than the one it approves.
      observerAgentIds: inbox.observerAgentIds,
    };
    if (args.dry_run !== false) {
      return ok({
        dryRun: true,
        action: "remove",
        target,
        current: beforeProj,
        goneFromChatwoot: gone,
        note: gone
          ? "Removes the LOCAL mirror only. Past conversations are kept and stop naming an inbox; past usage and log lines are kept."
          : "This inbox still exists in Chatwoot, so applying would be refused. Delete it in Chatwoot first.",
      });
    }
    await removeInbox(ctx, inboxId, cw, base);
    return ok({ dryRun: false, applied: true, target });
  } catch (e) {
    return failOf(e);
  }
}

export async function inboxReconnect(
  principal: VerifiedToken,
  args: { inbox_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const inboxId = parseMcpId(args.inbox_id, "inbox_id");
  if (typeof inboxId !== "bigint") return inboxId;
  const target = `inbox:${inboxId}`;
  try {
    if (args.dry_run !== false) {
      // NOTE: the core's own question, asked INSIDE the branch because the apply reaches the core,
      // which asks it again; above the branch it would be a second lookup that can disagree.
      await assertInboxReconnectable(ctx, inboxId, base);
      return ok({
        dryRun: true,
        action: "reconnect",
        target,
        note: "Re-provisions the inbox's bot on Chatwoot (calls Chatwoot).",
      });
    }
    const updated = await reconnectInbox(ctx, inboxId, {}, base);
    return ok({ dryRun: false, applied: true, target, inbox: updated });
  } catch (e) {
    return failOf(e);
  }
}

export async function inboxReconcile(
  principal: VerifiedToken,
  args: { dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const target = "inbox:all";
  if (args.dry_run !== false) {
    return ok({
      dryRun: true,
      action: "reconcile",
      target,
      note: "Reads every bound inbox's bot status from Chatwoot (calls Chatwoot). Changes nothing: repairing one is inbox_reconnect.",
    });
  }
  try {
    const reconciled = await reconcileInboxBots(ctx, {}, base);
    // NOTE: `status` stays the flat responder map; observers arrive beside it under their own key,
    // so a caller reading `status[inboxId]` is not broken.
    return ok({
      dryRun: false,
      applied: true,
      target,
      status: reconciled.inboxes,
      observerStatus: reconciled.observers,
    });
  } catch (e) {
    return failOf(e);
  }
}
