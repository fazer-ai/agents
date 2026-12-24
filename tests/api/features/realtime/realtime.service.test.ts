import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  broadcastAgentActivity,
  broadcastConversationEvent,
  detachEvents,
  resolveEventsTenant,
  setPublisher,
  TOPICS,
  tryAttachEvents,
} from "@/api/features/realtime/realtime.service";
import logger from "@/api/lib/logger";
import { realtimeConfig } from "@/api/lib/realtime";

interface PublishCall {
  topic: string;
  data: string;
}

function newRecorder() {
  const calls: PublishCall[] = [];
  const fn = mock((topic: string, data: string) => {
    calls.push({ topic, data });
  });
  return { fn, calls };
}

describe("realtime.service", () => {
  let recorder: ReturnType<typeof newRecorder>;

  beforeEach(() => {
    recorder = newRecorder();
    setPublisher(recorder.fn);
  });

  afterEach(() => {
    // Reset publisher so cross-test side effects can't leak through it.
    setPublisher(() => undefined);
  });

  describe("publishing", () => {
    test("a throwing publisher does not propagate the error to callers", () => {
      // If the underlying server.publish ever throws (future runtime change,
      // partially-bound server, etc.), the webhook or the turn that emitted
      // the event must not fail with it.
      const attempted: string[] = [];
      setPublisher((topic) => {
        attempted.push(topic);
        throw new Error("publish blew up");
      });
      const warn = spyOn(logger, "warn").mockImplementation(() => logger);

      try {
        expect(() =>
          broadcastConversationEvent(BigInt(7), {
            conversationId: "42",
            status: "open",
            assigneeId: null,
            assigneeType: null,
            lastEventAt: null,
          }),
        ).not.toThrow();
        // NOTE: the publish was attempted and the dropped event was logged with its topic.
        expect(attempted).toEqual([TOPICS.tenant(BigInt(7))]);
        expect(
          warn.mock.calls.map((c) => (c[0] as { topic: string }).topic),
        ).toEqual(attempted);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("tenant events channel", () => {
    afterEach(() => {
      // Drain any leftover events-channel connections so tests stay independent.
      for (let id = 1; id <= 10; id++) {
        for (let i = 0; i < realtimeConfig.maxConnectionsPerUser; i++) {
          detachEvents(BigInt(id));
        }
      }
    });

    test("broadcastConversationEvent publishes a metadata-only event to the tenant topic", () => {
      broadcastConversationEvent(BigInt(7), {
        conversationId: "42",
        status: "open",
        assigneeId: 5,
        assigneeType: "User",
        lastEventAt: "2026-06-02T10:00:00.000Z",
      });

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.tenant(BigInt(7)));
      expect(call?.topic).toBe("tenant:7");
      const decoded = JSON.parse(call?.data ?? "{}");
      expect(decoded).toEqual({
        type: "conversation",
        at: expect.any(Number),
        tenantId: "7",
        conversationId: "42",
        status: "open",
        assigneeId: 5,
        assigneeType: "User",
        lastEventAt: "2026-06-02T10:00:00.000Z",
      });
    });

    test("broadcastAgentActivity publishes a transient metadata-only event to the tenant topic", () => {
      broadcastAgentActivity(BigInt(7), {
        conversationId: "42",
        phase: "step",
        stage: "tool",
        tool: "search_knowledge",
      });

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.tenant(BigInt(7)));
      expect(call?.topic).toBe("tenant:7");
      const decoded = JSON.parse(call?.data ?? "{}");
      expect(decoded).toEqual({
        type: "agent-activity",
        at: expect.any(Number),
        tenantId: "7",
        conversationId: "42",
        phase: "step",
        stage: "tool",
        tool: "search_knowledge",
      });
    });

    test("agent-activity rides the SAME per-tenant topic as conversation events", () => {
      // Both metadata-only event kinds fan out on the tenant channel, so a single
      // subscription drives the list merge AND the working indicator.
      broadcastConversationEvent(BigInt(3), {
        conversationId: "1",
        status: "pending",
        assigneeId: null,
        assigneeType: null,
        lastEventAt: null,
      });
      broadcastAgentActivity(BigInt(3), {
        conversationId: "1",
        phase: "finished",
        stage: null,
        tool: null,
      });
      expect(recorder.calls.map((c) => c.topic)).toEqual([
        TOPICS.tenant(BigInt(3)),
        TOPICS.tenant(BigInt(3)),
      ]);
    });

    test("tryAttachEvents refuses past the per-user cap", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) {
        expect(tryAttachEvents(BigInt(1))).toBe(true);
      }
      expect(tryAttachEvents(BigInt(1))).toBe(false);
      // Freeing a slot lets the user reconnect.
      detachEvents(BigInt(1));
      expect(tryAttachEvents(BigInt(1))).toBe(true);
      // Another user is unaffected by the first hitting the cap.
      expect(tryAttachEvents(BigInt(2))).toBe(true);
    });

    test("detachEvents is a no-op for unknown ids", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) tryAttachEvents(BigInt(1));
      detachEvents(BigInt(999));
      // NOTE: the full user stays full, and the unknown id still has its whole cap.
      expect(tryAttachEvents(BigInt(1))).toBe(false);
      for (let i = 0; i < cap; i++) {
        expect(tryAttachEvents(BigInt(999))).toBe(true);
      }
      expect(tryAttachEvents(BigInt(999))).toBe(false);
      for (let i = 0; i < cap; i++) detachEvents(BigInt(999));
    });
  });

  describe("resolveEventsTenant (cross-tenant subscribe gate)", () => {
    const superAdmin = {
      id: BigInt(1),
      tenantId: null,
      role: "SUPER_ADMIN" as const,
    };
    const tenantUser = {
      id: BigInt(2),
      tenantId: BigInt(7),
      role: "AGENT" as const,
    };

    // A person with several memberships picks the stream the same way the REST header
    // picks the request's tenant. The upgrade carries no header, so the session arrives resolved to
    // the person's default, and the socket's own selector decides among ALL their memberships.
    const member = {
      id: BigInt(3),
      tenantId: BigInt(7),
      role: "AGENT" as const,
      memberships: [
        { tenantId: BigInt(7), role: "AGENT" as const, createdAt: new Date(0) },
        {
          tenantId: BigInt(8),
          role: "TENANT_ADMIN" as const,
          createdAt: new Date(1),
        },
      ],
    };

    test("a member streams the membership the selector names", () => {
      expect(resolveEventsTenant(member, "8")).toEqual({
        status: "subscribe",
        tenantId: BigInt(8),
        anomaly: false,
      });
    });

    test("a member naming a tenant outside their memberships is denied, not given another", () => {
      expect(resolveEventsTenant(member, "9")).toEqual({
        status: "denied",
        anomaly: false,
      });
    });

    test("a member without a selector streams their default membership", () => {
      expect(resolveEventsTenant(member, undefined)).toEqual({
        status: "subscribe",
        tenantId: BigInt(7),
        anomaly: false,
      });
    });

    test("SUPER_ADMIN follows the selected active tenant", () => {
      const r = resolveEventsTenant(superAdmin, "9");
      expect(r).toEqual({
        status: "subscribe",
        tenantId: BigInt(9),
        anomaly: false,
      });
    });

    test("SUPER_ADMIN without a selector resolves to no-tenant (nothing to stream)", () => {
      expect(resolveEventsTenant(superAdmin, undefined)).toEqual({
        status: "no-tenant",
        anomaly: false,
      });
    });

    test("SUPER_ADMIN with a malformed selector resolves to no-tenant, not an error", () => {
      expect(resolveEventsTenant(superAdmin, "not-a-bigint")).toEqual({
        status: "no-tenant",
        anomaly: false,
      });
    });

    test("a tenant-bound user is locked to their own tenant (no selector)", () => {
      expect(resolveEventsTenant(tenantUser, undefined)).toEqual({
        status: "subscribe",
        tenantId: BigInt(7),
        anomaly: false,
      });
    });

    test("a tenant-bound user passing their own tenant is not an anomaly", () => {
      expect(resolveEventsTenant(tenantUser, "7")).toEqual({
        status: "subscribe",
        tenantId: BigInt(7),
        anomaly: false,
      });
    });

    test("a tenant-bound user's FOREIGN selector is ignored (locked to own) and flagged", () => {
      // The load-bearing isolation check: a non-super cannot follow another
      // tenant's channel by passing ?tenantId=. The selector is dropped, they
      // stay on their own tenant, and the mismatch is flagged as an anomaly.
      const r = resolveEventsTenant(tenantUser, "9");
      expect(r).toEqual({
        status: "subscribe",
        tenantId: BigInt(7),
        anomaly: true,
      });
    });
  });
});
