// WHAT OF A CUSTOMER MESSAGE CAN STILL ARRIVE AFTER IT WAS FIRST READ, AND WHETHER THE THREAD ALREADY
// HOLDS IT. A voice note's words, an image's description and a document's text can come
// on a later delivery of the same message id; the caption, the subject and a pin never do. The pure
// half: the renderer names what is still pending and the blocks a delivery carries, and the thread
// answers which of them some message already holds.
import { describe, expect, test } from "bun:test";
import { HumanMessage } from "@langchain/core/messages";
import {
  heldParts,
  heldVoiceNote,
  threadHoldsWords,
  voiceNoteHeld,
} from "@/graph/ingest-dedup";
import {
  heardAudioStamp,
  messageIdsStamp,
  pendingPartsStamp,
} from "@/graph/markers";
import { lateParts, renderInboundMessage } from "@/modules/chatwoot/render";

const PIN = {
  latitude: -23.55,
  longitude: -46.63,
  title: "Ponto",
} as never;

describe("lateParts", () => {
  test("a voice note with no transcript yet is pending its words, and a pin beside it is not a part", () => {
    const parts = lateParts({
      text: "",
      attachmentTypes: ["audio", "location"],
      location: PIN,
    });
    expect(parts).toEqual({ pending: ["audio"], blocks: {} });
  });

  test("a caption does not stand in for the transcript", () => {
    expect(
      lateParts({ text: "ouve isso", attachmentTypes: ["audio"] }).pending,
    ).toEqual(["audio"]);
  });

  test("a subtitle-credit transcript is still pending", () => {
    expect(
      lateParts({
        text: "",
        transcribedText: "Legendas pela comunidade Amara.org",
        attachmentTypes: ["audio"],
      }).pending,
    ).toEqual(["audio"]);
  });

  test("a transcribed note carries its block, exactly as the renderer writes it", () => {
    const m = {
      text: "",
      transcribedText: "quero remarcar",
      attachmentTypes: ["audio", "location"],
      location: PIN,
    };
    const parts = lateParts(m);
    expect(parts.pending).toEqual([]);
    expect(parts.blocks.audio).toBe(
      "<mensagem-de-audio>quero remarcar</mensagem-de-audio>",
    );
    expect(renderInboundMessage(m)).toContain(parts.blocks.audio ?? "∅");
  });

  test("a file that could not be read is pending, and its text is the block once it is", () => {
    expect(
      lateParts({ text: "segue", attachmentTypes: ["file"] }).pending,
    ).toEqual(["files"]);
    const read = {
      text: "segue",
      attachmentTypes: ["file"],
      extractedText: "conteudo do pdf",
    };
    const parts = lateParts(read);
    expect(parts).toEqual({
      pending: [],
      blocks: { files: "<documento>conteudo do pdf</documento>" },
    });
    expect(renderInboundMessage(read)).toContain(parts.blocks.files ?? "∅");
  });

  test("one file read and one still unread stays pending, and the block carries what was read", () => {
    const m = {
      text: "",
      attachmentTypes: ["file", "file"],
      extractedText: "primeiro pdf",
      attachmentsUnread: 1,
    };
    expect(lateParts(m)).toEqual({
      pending: ["files"],
      blocks: { files: "<documento>primeiro pdf</documento>" },
    });
  });

  test("an image and a document read together are one block, as the renderer writes them", () => {
    const m = {
      text: "olha",
      attachmentTypes: ["image", "file"],
      imageDescription: "uma nota fiscal",
      extractedText: "valor total",
    };
    const parts = lateParts(m);
    expect(parts.pending).toEqual([]);
    expect(renderInboundMessage(m)).toContain(parts.blocks.files ?? "∅");
    expect(parts.blocks.files).toContain("<imagem>uma nota fiscal</imagem>");
    expect(parts.blocks.files).toContain("<documento>valor total</documento>");
  });

  test("an image with no description is pending, and plain text has nothing to wait for", () => {
    expect(lateParts({ text: "", attachmentTypes: ["image"] }).pending).toEqual(
      ["files"],
    );
    expect(lateParts({ text: "oi", attachmentTypes: [] })).toEqual({
      pending: [],
      blocks: {},
    });
  });
});

describe("heldParts", () => {
  test("a turn input stamped with the message holds it whole", () => {
    const input = new HumanMessage({
      content: "oi",
      additional_kwargs: messageIdsStamp([7]),
    });
    expect(heldParts([input], 7)).toEqual({
      mentioned: true,
      pending: [],
    });
    expect(heldParts([input], 8)).toEqual({ mentioned: false, pending: [] });
  });

  test("a turn input that read a voice note's placeholder holds it pending its words", () => {
    const input = new HumanMessage({
      content: "<mensagem de áudio não audível>",
      additional_kwargs: {
        ...messageIdsStamp([]),
        ...pendingPartsStamp({ 7: ["audio"] }),
      },
    });
    expect(heldParts([input], 7)).toEqual({
      mentioned: true,
      pending: ["audio"],
    });
  });

  test("an ingestion append, then its completion: the part held anywhere is held", () => {
    const base = new HumanMessage({
      id: "ingest:7",
      content: "placeholder + pin",
      additional_kwargs: pendingPartsStamp({ 7: ["audio"] }),
    });
    expect(heldParts([base], 7).pending).toEqual(["audio"]);
    const completion = new HumanMessage({
      id: "ingest:7:audio",
      content: "<mensagem-de-audio>x</mensagem-de-audio>",
    });
    expect(heldParts([base, completion], 7)).toEqual({
      mentioned: true,
      pending: [],
    });
  });

  test("a later mention that lacks a part an earlier one held does not make it pending again", () => {
    const turn = new HumanMessage({
      content: "documento lido, áudio sem palavras",
      additional_kwargs: pendingPartsStamp({ 7: ["audio"] }),
    });
    const append = new HumanMessage({
      id: "ingest:7",
      content: "nada lido",
      additional_kwargs: pendingPartsStamp({ 7: ["audio", "files"] }),
    });
    expect(heldParts([turn, append], 7).pending).toEqual(["audio"]);
  });

  test("an append written before the stamp existed reads as whole, as it always did", () => {
    const legacy = new HumanMessage({ id: "ingest:7", content: "x" });
    expect(heldParts([legacy], 7)).toEqual({ mentioned: true, pending: [] });
  });
});

describe("threadHoldsWords", () => {
  test("a message held only pending its words is not held", () => {
    const base = new HumanMessage({
      id: "ingest:7",
      content: "placeholder",
      additional_kwargs: pendingPartsStamp({ 7: ["audio"] }),
    });
    // The window remembers the append; the channel says it is still owed its words.
    expect(threadHoldsWords([base], [7], [7])).toBe(false);
  });

  test("the window still answers for an append the compaction took out of the channel", () => {
    expect(threadHoldsWords([], [7], [7])).toBe(true);
    expect(threadHoldsWords([], [], [7])).toBe(false);
  });
});

describe("heldVoiceNote", () => {
  const WORDS = "<mensagem-de-audio>sim</mensagem-de-audio>";
  const MARKER =
    "<mensagem de áudio não audível; peça que o cliente reenvie por texto>";

  test("a burst's input that heard another member's identical words does not hold this one's", () => {
    const input = new HumanMessage({
      content: `oi\n${WORDS}`,
      additional_kwargs: {
        ...messageIdsStamp([7, 8]),
        ...heardAudioStamp({ 8: "words" }),
      },
    });
    expect(heldVoiceNote([input], 7, WORDS)).toEqual({
      byId: false,
      ownText: null,
    });
    expect(heldVoiceNote([input], 8, WORDS).byId).toBe(true);
  });

  test("words hold a later marker, and a marker holds only a marker", () => {
    const words = new HumanMessage({
      id: "ingest:7",
      content: WORDS,
      additional_kwargs: heardAudioStamp({ 7: "words" }),
    });
    const marker = new HumanMessage({
      id: "ingest:9",
      content: MARKER,
      additional_kwargs: heardAudioStamp({ 9: "marker" }),
    });
    expect(heldVoiceNote([words], 7, MARKER).byId).toBe(true);
    expect(heldVoiceNote([marker], 9, MARKER).byId).toBe(true);
    expect(heldVoiceNote([marker], 9, WORDS).byId).toBe(false);
  });

  // A writer that rendered the words without knowing them as the note's stamps nothing for it: its
  // text is that message's alone, so the exact block answers. A burst's input silent about the id
  // is never read that way, since another member's identical words would pass for these.
  test("an append silent about its own note is read for the exact block, and a burst's input is not", () => {
    const append = new HumanMessage({
      id: "ingest:7",
      content: WORDS,
      additional_kwargs: {
        ...pendingPartsStamp({ 7: [] }),
        ...heardAudioStamp({}),
      },
    });
    expect(heldVoiceNote([append], 7, WORDS)).toEqual({
      byId: false,
      ownText: WORDS,
    });
    expect(voiceNoteHeld([append], 7, WORDS)).toBe(true);
    expect(
      voiceNoteHeld([append], 7, "<mensagem-de-audio>não</mensagem-de-audio>"),
    ).toBe(false);
    const alone = new HumanMessage({
      content: WORDS,
      additional_kwargs: { ...messageIdsStamp([7]), ...heardAudioStamp({}) },
    });
    expect(voiceNoteHeld([alone], 7, WORDS)).toBe(true);
    const burst = new HumanMessage({
      content: `${WORDS}\n${WORDS}`,
      additional_kwargs: {
        ...messageIdsStamp([7, 8]),
        ...heardAudioStamp({ 8: "words" }),
      },
    });
    expect(voiceNoteHeld([burst], 7, WORDS)).toBe(false);
  });

  // Only a text that names this message alone is read, and only where its stamp is silent: an input
  // that also names a member still pending carries that member's text too, and a stamp that answers
  // for the id is the answer even when the same words sit in its text.
  test("a text is read for the block only where it is this message's alone and its stamp is silent", () => {
    const alsoPending = new HumanMessage({
      content: WORDS,
      additional_kwargs: {
        ...messageIdsStamp([7]),
        ...pendingPartsStamp({ 7: [], 8: ["audio"] }),
        ...heardAudioStamp({}),
      },
    });
    expect(voiceNoteHeld([alsoPending], 7, WORDS)).toBe(false);
    const answered = new HumanMessage({
      id: "ingest:7",
      content: `${WORDS}\n${MARKER}`,
      additional_kwargs: heardAudioStamp({ 7: "marker" }),
    });
    expect(voiceNoteHeld([answered], 7, WORDS)).toBe(false);
  });

  test("a message written before the stamp is left to its text", () => {
    const legacy = new HumanMessage({ id: "ingest:7", content: WORDS });
    expect(heldVoiceNote([legacy], 7, WORDS)).toEqual({
      byId: false,
      ownText: WORDS,
    });
  });
});
