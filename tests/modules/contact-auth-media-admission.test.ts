import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearContactAuthState,
  mediaAdmissionKey,
  mediaAlreadyAdmitted,
  mediaRefusedHereThrough,
  rememberMediaAdmission,
  rememberMediaRefusal,
} from "@/modules/contact-auth/state";

// The per-message memory of a media admission is only a shortcut: it may forget, and
// forgetting costs one more ask to the endpoint. What it must never do is answer past its window.
describe("media admission memory", () => {
  beforeEach(() => clearContactAuthState());
  const reader = { agentId: 5n, settings: {} };

  test("a message is remembered for its window and forgotten after it", () => {
    const key = mediaAdmissionKey(1n, 2n, 3, reader);
    const t0 = 1_000_000;
    rememberMediaAdmission(key, t0);
    expect(mediaAlreadyAdmitted(key, t0 + 14 * 60_000)).toBe(true);
    expect(mediaAlreadyAdmitted(key, t0 + 15 * 60_000)).toBe(false);
    // ...and stays forgotten.
    expect(mediaAlreadyAdmitted(key, t0)).toBe(false);
  });

  test("keyed per tenant, instance and message", () => {
    rememberMediaAdmission(mediaAdmissionKey(1n, 2n, 3, reader), 0);
    expect(mediaAlreadyAdmitted(mediaAdmissionKey(1n, 2n, 4, reader), 0)).toBe(
      false,
    );
    expect(mediaAlreadyAdmitted(mediaAdmissionKey(1n, 9n, 3, reader), 0)).toBe(
      false,
    );
    expect(mediaAlreadyAdmitted(mediaAdmissionKey(9n, 2n, 3, reader), 0)).toBe(
      false,
    );
  });

  test("keyed by the reader and the part of its gate that answered", () => {
    const ruleOnly = {
      agentId: 5n,
      settings: {
        contactAuth: {
          enabled: true,
          rule: { kind: "conversation_type", type: "group" },
        },
      },
    };
    rememberMediaAdmission(mediaAdmissionKey(1n, 2n, 3, ruleOnly), 0);
    expect(
      mediaAlreadyAdmitted(mediaAdmissionKey(1n, 2n, 3, ruleOnly), 0),
    ).toBe(true);
    // Another reader asks its own gate.
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(1n, 2n, 3, { ...ruleOnly, agentId: 6n }),
        0,
      ),
    ).toBe(false);
    // An endpoint switched on since: the rule's yes is no endpoint's yes.
    const withEndpoint = {
      agentId: 5n,
      settings: {
        contactAuth: {
          ...ruleOnly.settings.contactAuth,
          url: "https://203.0.113.9/check",
          askEndpointAfterRule: true,
        },
      },
    };
    expect(
      mediaAlreadyAdmitted(mediaAdmissionKey(1n, 2n, 3, withEndpoint), 0),
    ).toBe(false);
  });

  test("a credential or a rule changed since is a different question", () => {
    const gate = {
      enabled: true,
      url: "https://203.0.113.9/check",
      credentialRef: "vault:1",
    };
    const before = { agentId: 5n, settings: { contactAuth: gate } };
    rememberMediaAdmission(mediaAdmissionKey(1n, 2n, 3, before), 0);
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(1n, 2n, 3, {
          agentId: 5n,
          settings: { contactAuth: { ...gate, credentialRef: "vault:2" } },
        }),
        0,
      ),
    ).toBe(false);
    expect(
      mediaAlreadyAdmitted(
        mediaAdmissionKey(1n, 2n, 3, {
          agentId: 5n,
          settings: {
            contactAuth: {
              ...gate,
              rule: { kind: "conversation_type", type: "group" },
            },
          },
        }),
        0,
      ),
    ).toBe(false);
  });

  test("a refusal kept in process only moves up", () => {
    rememberMediaRefusal("1:2", 50);
    rememberMediaRefusal("1:2", 40);
    expect(mediaRefusedHereThrough("1:2")).toBe(50);
    expect(mediaRefusedHereThrough("1:3")).toBeNull();
  });

  test("a refusal kept in process is never evicted", () => {
    for (let i = 0; i < 10_050; i++) rememberMediaRefusal(`1:${i}`, 7);
    expect(mediaRefusedHereThrough("1:0")).toBe(7);
  });
});
