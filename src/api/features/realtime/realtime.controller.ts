import { Elysia, t } from "elysia";
import {
  detachEvents,
  resolveEventsTenant,
  TOPICS,
  tryAttachEvents,
  untrackSocket,
} from "@/api/features/realtime/realtime.service";
import { registerAndRecheck } from "@/api/features/realtime/socket-session";
import { authPlugin } from "@/api/lib/auth";
import logger from "@/api/lib/logger";
import { doc } from "@/api/lib/openapi";
import { originPlugin } from "@/api/lib/origin";
import { realtimeConfig, WS_CLOSE } from "@/api/lib/realtime";

// `ws.id` strings (not `ws` wrappers) that reserved a slot via `tryAttachEvents`: Elysia 1.4.x
// rewraps `ws` per lifecycle hook, so the wrapper is not a stable key (see `realtime.service.ts`).
const eventsAttached = new Set<string>();

// `ws.id` strings of /events sockets whose `open` has started and whose `close` has not run. `open`
// awaits the session re-check, and a socket closed during it must not reserve a slot afterwards,
// since no later close would release it.
const eventsLive = new Set<string>();

// WS upgrades are double-gated for CSRF: the auth cookie is
// `SameSite=Lax` (browser-enforced), and the upgrade itself is also
// rejected here when the `Origin` header doesn't match `CORS_ORIGIN`
// in production. Some browsers historically did not honor SameSite for
// WebSocket upgrades, so this server-side check is the load-bearing
// half of the pair.
export const realtimeController = new Elysia({
  prefix: "/realtime",
  tags: ["System"],
})
  .use(authPlugin)
  .use(originPlugin)
  .resolve(async ({ getAuthUser }) => ({ user: await getAuthUser() }))
  // NOTE: Per-tenant operational events channel (conversation metadata). The
  // subscription topic is decided ENTIRELY server-side in `open` from the
  // authenticated user + the `?tenantId=` selector, never from a client
  // message — `resolveEventsTenant` is the cross-tenant gate (super follows the
  // active tenant; everyone else is locked to their own, selector ignored). No
  // `message` handler: this socket is server-push only. On a SUPER_ADMIN tenant
  // switch the header does a full reload, so the hook remounts and reconnects
  // with the new selector — no mid-connection re-subscribe needed.
  .ws("/events", {
    detail: doc(
      "Realtime events socket",
      "Server-push WebSocket for per-tenant operational events.",
    ),
    requireAuth: true,
    requireAllowedOrigin: true,
    idleTimeout: realtimeConfig.idleTimeoutSec,
    query: t.Object({
      tenantId: t.Optional(
        t.String({
          description:
            "Tenant id (BigInt string) selector: any tenant for a SUPER_ADMIN, one of the person's memberships otherwise (refused outside them); ignored for an API key.",
        }),
      ),
    }),
    async open(ws) {
      const { user } = ws.data;
      if (!user) {
        ws.close(WS_CLOSE.UNAUTHORIZED, "unauthorized");
        return;
      }
      const id = String(ws.id);
      eventsLive.add(id);
      if (!(await registerAndRecheck(ws, user)) || !eventsLive.has(id)) {
        return;
      }
      const resolution = resolveEventsTenant(user, ws.data.query.tenantId);
      if (resolution.anomaly) {
        logger.warn(
          { userId: String(user.id) },
          "realtime/events: ignoring tenant selector from a non-super principal",
        );
      }
      if (resolution.status === "denied") {
        ws.close(WS_CLOSE.POLICY_VIOLATION, "forbidden tenant");
        return;
      }
      if (resolution.status === "no-tenant") {
        // NOTE: SUPER_ADMIN with no active tenant selected yet: stay connected but subscribe to
        // nothing. Picking a tenant in the header reloads the page, which reconnects.
        ws.send({ type: "no-tenant" as const });
        return;
      }
      if (!tryAttachEvents(user.id)) {
        ws.close(WS_CLOSE.POLICY_VIOLATION, "too many connections");
        return;
      }
      eventsAttached.add(id);
      ws.subscribe(TOPICS.tenant(resolution.tenantId));
      ws.send({
        type: "subscribed" as const,
        tenantId: String(resolution.tenantId),
      });
    },
    close(ws) {
      const id = String(ws.id);
      const { user } = ws.data;
      eventsLive.delete(id);
      if (user) untrackSocket(user.id, id);
      if (user && eventsAttached.has(id)) {
        detachEvents(user.id);
        eventsAttached.delete(id);
      }
    },
    error({ error }) {
      logger.warn({ error }, "realtime/events ws error");
    },
  });
