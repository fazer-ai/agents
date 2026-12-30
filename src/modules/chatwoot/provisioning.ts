import type { PrismaClient } from "@/../generated/prisma/client";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { AppError } from "@/lib/errors";
import { isUniqueViolation } from "@/lib/pg-error";
import { asSuperAdminOn, runScopedOn, type TenantContext } from "@/lib/tenancy";
import { loadChatwootClient } from "@/modules/chatwoot/instance";
import {
  generateRouteToken,
  hashRouteToken,
} from "@/modules/webhooks/inbound/route-token";
import type { AgentBotConfig, ChatwootClient } from "./client";
import { invalidateRouteTokenCache } from "./route-token-cache";
import { CHATWOOT_WEBHOOK_MOUNT, chatwootOutgoingUrl } from "./webhook-mount";

// Agent Bot provisioning: ONE Chatwoot Agent Bot per (instance, our Agent persona) — the bot is the
// message sender shown in Chatwoot, so each persona gets its own visible identity (name = the
// persona's name). Provisioning is LAZY — ensureAgentBot runs the first time an operator binds a
// persona to an inbox of the instance (see bindInbox); connecting the bot to specific inboxes is the
// binder's job. The bot's `secret` IS the HMAC key the receiver verifies (fork-confirmed); the route
// token is embedded in the outgoing_url and only its SHA-256 hash is stored. All network I/O happens
// OUTSIDE any transaction; the persist is a short scoped tx.

function sysCtx(tenantId: bigint): TenantContext {
  return { tenantId, userId: null, role: "TENANT_ADMIN" };
}

export interface EnsuredAgentBot {
  chatwootAgentBotId: number;
  accessToken: string; // decrypted
}

interface CreatedAgentBot {
  id: number;
  accessToken: string;
  secret: string;
}

function parseCreatedAgentBot(raw: unknown): CreatedAgentBot {
  if (typeof raw !== "object" || raw === null) {
    throw new AppError("Chatwoot agent_bot create: unexpected response", 502);
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "number" ? r.id : Number(r.id);
  const accessToken = r.access_token;
  const secret = r.secret;
  if (
    !Number.isFinite(id) ||
    typeof accessToken !== "string" ||
    typeof secret !== "string"
  ) {
    throw new AppError(
      "Chatwoot agent_bot create: missing id/access_token/secret",
      502,
    );
  }
  return { id, accessToken, secret };
}

export interface EnsureAgentBotDeps {
  base?: PrismaClient;
  // The base Chatwoot calls back on; default the deployment's webhook base, else PUBLIC_URL.
  webhookBaseUrl?: string;
  // The console's address the bot carries; default `consoleAddress()`, null for none.
  consoleUrl?: string | null;
}

// The base a deployment's Chatwoot calls the agents on: the connection's own setting, or PUBLIC_URL
// when it has none (a Chatwoot that reaches the agents on the public address).
export async function deploymentWebhookBase(
  base: PrismaClient,
  tenantId: bigint,
  instanceId: bigint,
): Promise<string> {
  const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootInstance.findUnique({
      where: { id: instanceId },
      select: { deployment: { select: { webhookBaseUrl: true } } },
    }),
  );
  return row?.deployment.webhookBaseUrl ?? config.publicUrl;
}

// Whether a bot's outgoing_url is the one this row expects: the configured webhook base followed by
// the mount, and a route token whose hash is the stored one. The base is compared as a prefix of the
// whole mount, so `http://10.0.0.6:3000` does not accept `http://10.0.0.6:30001/...`; the token check
// catches a URL Chatwoot holds with a token the row no longer has (a repoint whose PATCH reached
// Chatwoot but whose answer did not), which the next bind then repairs.
function callsThisRow(
  outgoingUrl: string,
  webhookBaseUrl: string,
  routeTokenHash: string,
) {
  const prefix = `${webhookBaseUrl.replace(/\/+$/, "")}${CHATWOOT_WEBHOOK_MOUNT}/`;
  if (!outgoingUrl.startsWith(prefix)) return false;
  return hashRouteToken(outgoingUrl.slice(prefix.length)) === routeTokenHash;
}

// The route token at the end of a bot's outgoing_url, whatever base precedes the mount.
function routeTokenOf(outgoingUrl: string): string | null {
  const mount = `${CHATWOOT_WEBHOOK_MOUNT}/`;
  const at = outgoingUrl.lastIndexOf(mount);
  if (at < 0) return null;
  const token = outgoingUrl.slice(at + mount.length);
  return token && !/[/?#]/.test(token) ? token : null;
}

// The console's address as the fork's contact panel reads it from the bot (`bot_config.console_url`):
// PUBLIC_URL, the address people open, never the webhook base Chatwoot calls, which may be private.
// Only the origin and path are published: every connected Chatwoot stores the value, so credentials,
// a query or a fragment PUBLIC_URL may carry stay here. Null for a scheme other than http(s) and on a
// loopback host, which is also what an unset PUBLIC_URL defaults to: the fork's own fallback, the
// webhook origin, is never worse than an address only this machine can open.
export function consoleAddress(
  publicUrl: string = config.publicUrl,
): string | null {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (isLoopbackHost(url.hostname)) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// The hostname as `URL` gives it: lowercased, IPv4 in dotted quad, IPv6 in brackets and compressed,
// an IPv4-mapped address in hex (`[::ffff:7f00:1]`). A trailing dot is the fully qualified spelling of
// the same name, and 127/8 is loopback only as an address literal, plain or mapped.
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host)
  );
}

// The bot_config that makes a bot carry the console's address, or null when it already does or when
// Chatwoot's answer did not show the object: an update replaces it whole, so writing over keys this
// side could not see would erase them.
function botConfigWithConsoleUrl(
  live: AgentBotConfig | undefined,
  consoleUrl: string,
): AgentBotConfig | null {
  if (live === undefined) return null;
  if (live.console_url === consoleUrl) return null;
  return { ...live, console_url: consoleUrl };
}

// Best-effort: a bot left without the address links to its webhook origin, which is what the fork
// does without one, so a refusal here never fails a bind.
async function syncConsoleUrl(
  client: ChatwootClient,
  bot: { id: number; botConfig?: AgentBotConfig },
  consoleUrl: string,
): Promise<void> {
  const botConfig = botConfigWithConsoleUrl(bot.botConfig, consoleUrl);
  if (!botConfig) return;
  try {
    await client.updateAgentBot(bot.id, { botConfig });
  } catch (err) {
    logger.warn(
      "chatwoot: could not give agent bot %d the console's address: %s",
      bot.id,
      err instanceof Error ? err.message : String(err),
    );
  }
}

// Lazy, idempotent per-persona provisioning: ensure (instance, agentId) has its own Chatwoot Agent
// Bot, creating it on the first bind and reusing it after. Returns the bot's numeric id + decrypted
// access token (the binder connects it to the inbox; the runtime posts with the token). The CALLER
// supplies an admin-capable ChatwootClient. Network (createAgentBot) is outside the tx; persist is a
// short scoped tx. The bot is named after the persona (kept in sync on rename via renameAgentBots).
export async function ensureAgentBot(
  tenantId: bigint,
  instanceId: bigint,
  agentId: bigint,
  agentName: string,
  client: ChatwootClient,
  deps: EnsureAgentBotDeps = {},
): Promise<EnsuredAgentBot> {
  const base = deps.base ?? basePrisma;
  const consoleUrl =
    deps.consoleUrl === undefined ? consoleAddress() : deps.consoleUrl;
  const webhookBaseUrl =
    deps.webhookBaseUrl ??
    (await deploymentWebhookBase(base, tenantId, instanceId));
  const key = {
    tenantId_chatwootInstanceId_agentId: {
      tenantId,
      chatwootInstanceId: instanceId,
      agentId,
    },
  };

  const existing = await runScopedOn(base, sysCtx(tenantId), (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: provisioning the agent's bot on the account.
    db.chatwootAgentBot.findUnique({
      where: key,
      select: {
        chatwootAgentBotId: true,
        accessToken: true,
        webhookRouteTokenHash: true,
      },
    }),
  );
  if (existing) {
    // Self-heal: only reuse the stored bot if it STILL exists on Chatwoot. An operator can delete the
    // bot out-of-band; reusing its dead id/token would 401 every reply. If it's gone, fall through to
    // re-provision and refresh THIS row in place (so re-binding the inbox repairs it).
    const live = await client.listAgentBots();
    const liveBot = live.find((b) => b.id === existing.chatwootAgentBotId);
    if (liveBot) {
      if (
        liveBot.outgoingUrl !== undefined &&
        !callsThisRow(
          liveBot.outgoingUrl,
          webhookBaseUrl,
          existing.webhookRouteTokenHash,
        )
      ) {
        await repointAgentBot(
          base,
          tenantId,
          key,
          existing.chatwootAgentBotId,
          async () =>
            deps.webhookBaseUrl ??
            (await deploymentWebhookBase(base, tenantId, instanceId)),
          client,
        );
      }
      if (consoleUrl) await syncConsoleUrl(client, liveBot, consoleUrl);
      return {
        chatwootAgentBotId: existing.chatwootAgentBotId,
        accessToken: decryptJson<string>(existing.accessToken),
      };
    }
    logger.warn(
      "chatwoot: stored bot %d gone on Chatwoot (instance %s, agent %s) — re-provisioning",
      existing.chatwootAgentBotId,
      String(instanceId),
      String(agentId),
    );
  }

  const { token: routeToken, hash: routeTokenHash } = generateRouteToken();
  const outgoingUrl = chatwootOutgoingUrl(webhookBaseUrl, routeToken);
  // A connection edit saved while Chatwoot was creating the bot moved every bot it found, and this
  // row did not exist yet. Read the base again once the row is stored: a change seen here goes
  // through the queue; one saved after this read finds the row in its own pass.
  const reconcileNew = async (chatwootAgentBotId: number) => {
    if (deps.webhookBaseUrl !== undefined) return;
    try {
      const now = await deploymentWebhookBase(base, tenantId, instanceId);
      if (now === webhookBaseUrl) return;
      await repointAgentBot(
        base,
        tenantId,
        key,
        chatwootAgentBotId,
        () => deploymentWebhookBase(base, tenantId, instanceId),
        client,
      );
    } catch (err) {
      logger.warn(
        { err },
        "chatwoot: agent bot %d was created on a webhook base the connection no longer has; the next bind moves it",
        chatwootAgentBotId,
      );
    }
  };
  const created = parseCreatedAgentBot(
    await client.createAgentBot({
      name: agentName,
      outgoingUrl,
      ...(consoleUrl && { botConfig: { console_url: consoleUrl } }),
    }),
  );

  // Re-provision path: the row exists but its Chatwoot bot was deleted — refresh it in place (the
  // (tenant, instance, agent) unique key is unchanged, so no insert/race).
  if (existing) {
    await runScopedOn(base, sysCtx(tenantId), async (db) => {
      // Chatwoot sends no event for the conversations a deleted bot had, so the mirror goes on naming
      // it: remembered as ours, they are still the agent's. The account row first, as a bind does.
      await db.chatwootInstance.update({
        where: { id: instanceId },
        data: { retiredBotIds: { push: existing.chatwootAgentBotId } },
      });
      await db.chatwootAgentBot.update({
        where: key,
        data: {
          chatwootAgentBotId: created.id,
          accessToken: encryptJson(created.accessToken),
          webhookSecret: encryptJson(created.secret),
          webhookRouteTokenHash: routeTokenHash,
          name: agentName,
        },
      });
    });
    // The row's route-token hash just changed, so the PREVIOUS hash is now orphaned. The receiver
    // caches resolutions by hash, and a stale entry would keep accepting the retired token for the
    // length of its TTL. The old hash is not in hand here, so drop the whole cache: re-provisioning
    // is rare and the cache refills on the next event.
    invalidateRouteTokenCache();
    logger.info(
      "chatwoot: re-provisioned agent bot %d for instance %s / agent %s (old bot was deleted)",
      created.id,
      String(instanceId),
      String(agentId),
    );
    await reconcileNew(created.id);
    return { chatwootAgentBotId: created.id, accessToken: created.accessToken };
  }

  try {
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.chatwootAgentBot.create({
        data: {
          tenantId,
          chatwootInstanceId: instanceId,
          agentId,
          chatwootAgentBotId: created.id,
          accessToken: encryptJson(created.accessToken),
          webhookSecret: encryptJson(created.secret),
          webhookRouteTokenHash: routeTokenHash,
          name: agentName,
        },
      }),
    );
    logger.info(
      "chatwoot: provisioned agent bot %d for instance %s / agent %s (lazy, on first bind)",
      created.id,
      String(instanceId),
      String(agentId),
    );
    await reconcileNew(created.id);
    return { chatwootAgentBotId: created.id, accessToken: created.accessToken };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Lost a concurrent first-bind race (unique on tenant+instance+agent). Our freshly-created bot is
    // orphaned on Chatwoot (rare — admin-only); adopt the winner's row to keep our DB consistent.
    logger.warn(
      "chatwoot: ensureAgentBot lost the race for instance %s / agent %s; bot %d orphaned",
      String(instanceId),
      String(agentId),
      created.id,
    );
    const winner = await runScopedOn(base, sysCtx(tenantId), (db) =>
      // biome-ignore lint/plugin/one-conversation-responder: provisioning the agent's bot on the account.
      db.chatwootAgentBot.findUniqueOrThrow({
        where: key,
        select: { chatwootAgentBotId: true, accessToken: true },
      }),
    );
    return {
      chatwootAgentBotId: winner.chatwootAgentBotId,
      accessToken: decryptJson<string>(winner.accessToken),
    };
  }
}

type AgentBotKey = {
  tenantId_chatwootInstanceId_agentId: {
    tenantId: bigint;
    chatwootInstanceId: bigint;
    agentId: bigint;
  };
};

// Moves a live bot onto the connection's webhook base. A per-bot queue (single replica,
// docs/deploy.md) decides from a fresh read of the row's hash, the connection's base and Chatwoot's
// URL, and reads again after a lost swap or a PATCH, so racing binds and edits end on the base saved
// last. A URL carrying the row's token keeps it; any other gets a new token, stored before Chatwoot
// hears of it (put back if the PATCH is refused; a lost answer is repaired by `callsThisRow`).
// Keyed by the account's instance and the bot's id: bot ids are per Chatwoot installation, so a bare
// id would make two installations wait on each other.
const repointing = new Map<string, Promise<void>>();
const REPOINT_ATTEMPTS = 4;

async function repointAgentBot(
  base: PrismaClient,
  tenantId: bigint,
  key: AgentBotKey,
  chatwootAgentBotId: number,
  resolveBase: () => Promise<string>,
  client: ChatwootClient,
): Promise<void> {
  const queue = `${key.tenantId_chatwootInstanceId_agentId.chatwootInstanceId}:${chatwootAgentBotId}`;
  const previous = repointing.get(queue) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() =>
      repointOnce(base, tenantId, key, chatwootAgentBotId, resolveBase, client),
    );
  const settled = run.catch(() => {});
  repointing.set(queue, settled);
  try {
    await run;
  } finally {
    if (repointing.get(queue) === settled) repointing.delete(queue);
  }
}

async function repointOnce(
  base: PrismaClient,
  tenantId: bigint,
  key: AgentBotKey,
  chatwootAgentBotId: number,
  resolveBase: () => Promise<string>,
  client: ChatwootClient,
): Promise<void> {
  const where = {
    ...key.tenantId_chatwootInstanceId_agentId,
    chatwootAgentBotId,
  };
  const swap = (from: string, to: string) =>
    runScopedOn(base, sysCtx(tenantId), (db) =>
      db.chatwootAgentBot.updateMany({
        where: { ...where, webhookRouteTokenHash: from },
        data: { webhookRouteTokenHash: to },
      }),
    );
  for (let attempt = 0; attempt < REPOINT_ATTEMPTS; attempt++) {
    const row = await runScopedOn(base, sysCtx(tenantId), (db) =>
      // biome-ignore lint/plugin/one-conversation-responder: rotating the route of this bot row, whatever it answers.
      db.chatwootAgentBot.findFirst({
        where,
        select: { webhookRouteTokenHash: true },
      }),
    );
    if (!row) return; // unbound or re-provisioned meanwhile
    const webhookBaseUrl = await resolveBase();
    const live = (await client.listAgentBots()).find(
      (b) => b.id === chatwootAgentBotId,
    );
    if (
      live?.outgoingUrl === undefined ||
      callsThisRow(live.outgoingUrl, webhookBaseUrl, row.webhookRouteTokenHash)
    )
      return;
    // Chatwoot holds this row's token: only the base moves, and the token stays, so a delivery it
    // queued with the old URL still resolves when it is sent or retried.
    const liveToken = routeTokenOf(live.outgoingUrl);
    if (liveToken && hashRouteToken(liveToken) === row.webhookRouteTokenHash) {
      try {
        await client.updateAgentBot(chatwootAgentBotId, {
          outgoingUrl: chatwootOutgoingUrl(webhookBaseUrl, liveToken),
        });
      } catch (err) {
        logger.warn(
          { err },
          "chatwoot: could not move agent bot %d to the configured webhook base; it keeps its old URL",
          chatwootAgentBotId,
        );
        return;
      }
      logger.info(
        "chatwoot: moved agent bot %d to the configured webhook base",
        chatwootAgentBotId,
      );
      continue;
    }
    const oldHash = row.webhookRouteTokenHash;
    const { token, hash } = generateRouteToken();
    if ((await swap(oldHash, hash)).count === 0) continue; // the hash moved under us: decide again
    // The generation bump also refuses a lookup that started before the write and would otherwise cache
    // the new token as unknown, or the old one as still valid.
    invalidateRouteTokenCache();
    try {
      await client.updateAgentBot(chatwootAgentBotId, {
        outgoingUrl: chatwootOutgoingUrl(webhookBaseUrl, token),
      });
    } catch (err) {
      await swap(hash, oldHash);
      invalidateRouteTokenCache();
      logger.warn(
        { err },
        "chatwoot: could not move agent bot %d to the configured webhook base; it keeps its old URL",
        chatwootAgentBotId,
      );
      return;
    }
    logger.info(
      "chatwoot: moved agent bot %d to the configured webhook base",
      chatwootAgentBotId,
    );
    // Look once more: an edit saved while this PATCH was out found the bot still on the base it
    // wanted, and skipped the queue; the next pass moves the bot there.
  }
  logger.warn(
    "chatwoot: agent bot %d kept changing while being moved; the next bind retries",
    chatwootAgentBotId,
  );
  return;
}

// Keep each Chatwoot bot's visible name in sync with its persona's name (the bot is the sender shown
// in conversations). Renames every bot the persona owns (one per instance it's bound on). Best-effort
// per bot: a Chatwoot failure logs and is skipped (our row name is still updated as the source of
// truth) so a rename never fails the agent update; the next bind/edit can reconcile.
export async function renameAgentBots(
  tenantId: bigint,
  agentId: bigint,
  name: string,
  deps: { base?: PrismaClient; makeClient?: LoadClientFactory } = {},
): Promise<void> {
  const base = deps.base ?? basePrisma;
  const bots = await runScopedOn(base, sysCtx(tenantId), (db) =>
    // biome-ignore lint/plugin/one-conversation-responder: every bot of the persona being renamed.
    db.chatwootAgentBot.findMany({
      where: { agentId },
      select: { id: true, chatwootInstanceId: true, chatwootAgentBotId: true },
    }),
  );
  for (const bot of bots) {
    try {
      const client = await loadChatwootClient(
        tenantId,
        bot.chatwootInstanceId,
        {
          base,
          makeClient: deps.makeClient,
        },
      );
      await client.updateAgentBot(bot.chatwootAgentBotId, { name });
    } catch (err) {
      logger.warn(
        "chatwoot: renameAgentBot failed (bot %d): %s",
        bot.chatwootAgentBotId,
        err instanceof Error ? err.message : String(err),
      );
    }
    await runScopedOn(base, sysCtx(tenantId), (db) =>
      db.chatwootAgentBot.update({ where: { id: bot.id }, data: { name } }),
    );
  }
}

export interface RepointDeps {
  base?: PrismaClient;
  makeClient?: LoadClientFactory;
}

// After a connection's webhook base changes, moves every live bot of the tenant's deployment onto it
// (one deployment per tenant), so the operator does not re-bind each inbox. Best-effort per instance:
// a Chatwoot that cannot be read leaves its bots for the next bind, which runs the same check.
export async function repointDeploymentBots(
  tenantId: bigint,
  deps: RepointDeps = {},
): Promise<void> {
  const base = deps.base ?? basePrisma;
  const bots = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootAgentBot.findMany({
      select: {
        chatwootInstanceId: true,
        agentId: true,
        chatwootAgentBotId: true,
        webhookRouteTokenHash: true,
      },
    }),
  );
  const byInstance = new Map<bigint, typeof bots>();
  for (const b of bots) {
    const list = byInstance.get(b.chatwootInstanceId) ?? [];
    list.push(b);
    byInstance.set(b.chatwootInstanceId, list);
  }
  for (const [instanceId, list] of byInstance) {
    try {
      const webhookBaseUrl = await deploymentWebhookBase(
        base,
        tenantId,
        instanceId,
      );
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      const live = new Map(
        (await client.listAgentBots()).map((b) => [b.id, b.outgoingUrl]),
      );
      for (const bot of list) {
        const url = live.get(bot.chatwootAgentBotId);
        if (
          url === undefined ||
          callsThisRow(url, webhookBaseUrl, bot.webhookRouteTokenHash)
        )
          continue;
        await repointAgentBot(
          base,
          tenantId,
          {
            tenantId_chatwootInstanceId_agentId: {
              tenantId,
              chatwootInstanceId: instanceId,
              agentId: bot.agentId,
            },
          },
          bot.chatwootAgentBotId,
          () => deploymentWebhookBase(base, tenantId, instanceId),
          client,
        );
      }
    } catch (err) {
      logger.warn(
        "chatwoot: could not move the bots of instance %s to the new webhook base: %s",
        String(instanceId),
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// Gives every bot of the tenant the console's address. Best-effort per instance, like the repoint: a
// Chatwoot that cannot be read keeps its bots as they are until the next boot or bind.
export async function syncBotConsoleUrls(
  tenantId: bigint,
  deps: RepointDeps & { consoleUrl?: string | null } = {},
): Promise<void> {
  const consoleUrl =
    deps.consoleUrl === undefined ? consoleAddress() : deps.consoleUrl;
  if (!consoleUrl) return;
  const base = deps.base ?? basePrisma;
  // A soft disconnect keeps the bot rows; an account the operator disconnected is not written to.
  const bots = await runScopedOn(base, sysCtx(tenantId), (db) =>
    db.chatwootAgentBot.findMany({
      where: { instance: { disconnectedAt: null } },
      select: { chatwootInstanceId: true, chatwootAgentBotId: true },
    }),
  );
  const byInstance = new Map<bigint, Set<number>>();
  for (const b of bots) {
    const ids = byInstance.get(b.chatwootInstanceId) ?? new Set<number>();
    ids.add(b.chatwootAgentBotId);
    byInstance.set(b.chatwootInstanceId, ids);
  }
  for (const [instanceId, ids] of byInstance) {
    try {
      const client = await loadChatwootClient(tenantId, instanceId, {
        base,
        makeClient: deps.makeClient,
      });
      for (const live of await client.listAgentBots()) {
        if (ids.has(live.id)) await syncConsoleUrl(client, live, consoleUrl);
      }
    } catch (err) {
      logger.warn(
        "chatwoot: could not give the bots of instance %s the console's address: %s",
        String(instanceId),
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// The boot pass of `syncBotConsoleUrls`. PUBLIC_URL changes only with a restart, so a boot is when a
// bot can have gone stale; a bot created or bound later gets the address there. One read of the bots
// per Chatwoot, and a write only for a bot that does not carry the address yet.
export async function syncAllBotConsoleUrls(
  base: PrismaClient = basePrisma,
): Promise<void> {
  if (!consoleAddress()) return;
  const tenants = await asSuperAdminOn(base, (db) =>
    db.tenant.findMany({ select: { id: true } }),
  );
  for (const t of tenants) {
    try {
      await syncBotConsoleUrls(t.id, { base });
    } catch (err) {
      logger.warn(
        { tenantId: String(t.id), err },
        "chatwoot: console address sync failed for tenant; continuing",
      );
    }
  }
}

type LoadClientFactory = (
  cfg: ConstructorParameters<typeof ChatwootClient>[0],
) => Promise<ChatwootClient>;
