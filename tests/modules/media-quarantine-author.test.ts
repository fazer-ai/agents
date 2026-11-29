import { describe, expect, test } from "bun:test";
import {
  authorScope,
  resolveInboundAuthor,
} from "@/modules/media-quarantine/author";

// The inbound author the media quarantine asks about has ONE reader (media-quarantine/author.ts), a
// closed rule over the shapes Chatwoot is known to send. These tests pin the rule; the lint plugin
// no-inbound-author-outside-resolver keeps every other module from reading the author for it.

describe("the inbound author resolver", () => {
  test("reads a contact only from a shape that states it", () => {
    const contact = (id: number) => ({
      kind: "contact" as const,
      chatwootContactId: id,
    });
    // `Message#webhook_data`: a contact author carries no type.
    expect(
      resolveInboundAuthor({ message_type: "incoming", sender: { id: 701 } }),
    ).toEqual(contact(701));
    // REST `push_event_data`: the type is stated.
    expect(
      resolveInboundAuthor({
        message_type: 0,
        sender: { id: 701, type: "contact" },
      }),
    ).toEqual(contact(701));
    // Flat REST fields, the model's class name.
    expect(
      resolveInboundAuthor({
        message_type: 0,
        sender_type: "Contact",
        sender_id: 701,
      }),
    ).toEqual(contact(701));
    // A nested sender with its id, the type flat.
    expect(
      resolveInboundAuthor({ sender: { id: 701 }, sender_type: "Contact" }),
    ).toEqual(contact(701));
    // The REST integer spelled as a string, an untyped nested sender.
    expect(
      resolveInboundAuthor({ message_type: "0", sender: { id: 701 } }),
    ).toEqual(contact(701));
    // A nested type, the id flat.
    expect(
      resolveInboundAuthor({ sender: { type: "contact" }, sender_id: 701 }),
    ).toEqual(contact(701));
  });

  test("an agent or a bot is not a contact", () => {
    expect(resolveInboundAuthor({ sender: { id: 3, type: "user" } })).toEqual({
      kind: "not_contact",
    });
    expect(
      resolveInboundAuthor({ sender_type: "AgentBot", sender_id: 9 }),
    ).toEqual({ kind: "not_contact" });
  });

  test("anything it cannot read with certainty is unknown", () => {
    const unknown = { kind: "unknown" as const };
    // No sender at all.
    expect(resolveInboundAuthor({ message_type: "incoming" })).toEqual(unknown);
    expect(resolveInboundAuthor(null)).toEqual(unknown);
    // A contact with no id.
    expect(resolveInboundAuthor({ sender_type: "Contact" })).toEqual(unknown);
    // A type nobody documented, even on an incoming message.
    expect(
      resolveInboundAuthor({
        message_type: "incoming",
        sender: { id: 701, type: "visitor" },
      }),
    ).toEqual(unknown);
    // The two shapes disagreeing, on the type or on the id.
    expect(
      resolveInboundAuthor({
        sender: { id: 701, type: "contact" },
        sender_type: "User",
      }),
    ).toEqual(unknown);
    expect(
      resolveInboundAuthor({ sender: { id: 701 }, sender_id: 702 }),
    ).toEqual(unknown);
    expect(
      resolveInboundAuthor({
        sender: { id: 701, type: "contact" },
        sender_id: 702,
      }),
    ).toEqual(unknown);
    // A blank message type is not 0.
    expect(
      resolveInboundAuthor({ message_type: " ", sender: { id: 701 } }),
    ).toEqual(unknown);
    // An untyped sender on a message that is not incoming.
    expect(
      resolveInboundAuthor({ message_type: "outgoing", sender: { id: 3 } }),
    ).toEqual(unknown);
  });

  test("an unknown or omitted author asks the fail-closed check", () => {
    expect(authorScope(undefined)).toEqual({
      chatwootContactId: null,
      authorUnknown: true,
    });
    expect(authorScope({ kind: "unknown" })).toEqual({
      chatwootContactId: null,
      authorUnknown: true,
    });
    expect(authorScope({ kind: "contact", chatwootContactId: 701 })).toEqual({
      chatwootContactId: 701,
      authorUnknown: false,
    });
  });
});
