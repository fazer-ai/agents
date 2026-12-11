// WHAT OF A CUSTOMER MESSAGE CAN STILL ARRIVE AFTER IT WAS FIRST READ, AND WHETHER THE THREAD ALREADY
// HOLDS IT. A voice note's words, an image's description and a document's text can come
// on a later delivery of the same message id; the caption, the subject and a pin never do. The pure
// half: the renderer names what is still pending and the blocks a delivery carries, and the thread
// answers which of them some message already holds.
import { describe, expect, test } from "bun:test";
import { HumanMessage } from "@langchain/core/messages";
import {
  filesHeld,
  heldParts,
  readingsNotYetHeld,
  threadHoldsWords,
} from "@/graph/ingest-dedup";
import {
  heldFilesStamp,
  messageIdsStamp,
  pendingPartsStamp,
} from "@/graph/markers";
import {
  parseChatwootMessages,
  toRenderable,
} from "@/modules/chatwoot/messages";
import {
  filesBlock,
  lateParts,
  renderInboundMessage,
} from "@/modules/chatwoot/render";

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

  test("a file that could not be read is pending, and its reading is the block once it is", () => {
    expect(
      lateParts({ text: "segue", attachmentTypes: ["file"] }).pending,
    ).toEqual(["files"]);
    const reading = {
      key: "701",
      kind: "document" as const,
      text: "conteudo do pdf",
    };
    const read = {
      text: "segue",
      attachmentTypes: ["file"],
      extractedText: "conteudo do pdf",
      fileReadings: [reading],
      fileKeys: ["701"],
    };
    const parts = lateParts(read);
    expect(parts).toEqual({ pending: [], blocks: { files: [reading] } });
    expect(renderInboundMessage(read)).toContain(
      filesBlock(parts.blocks.files ?? []),
    );
  });

  test("one file read and one still unread stays pending, and the block carries what was read", () => {
    const reading = {
      key: "701",
      kind: "document" as const,
      text: "primeiro pdf",
    };
    const m = {
      text: "",
      attachmentTypes: ["file", "file"],
      extractedText: "primeiro pdf",
      fileReadings: [reading],
      attachmentsUnread: 1,
    };
    expect(lateParts(m)).toEqual({
      pending: ["files"],
      blocks: { files: [reading] },
    });
  });

  test("a file of the message with no reading keeps the files pending though nothing counted it unread", () => {
    const reading = {
      key: "701",
      kind: "document" as const,
      text: "primeiro pdf",
    };
    const m = {
      text: "",
      attachmentTypes: ["file", "file"],
      extractedText: "primeiro pdf",
      fileReadings: [reading],
      fileKeys: ["701", "702"],
    };
    expect(lateParts(m).pending).toEqual(["files"]);
    expect(lateParts({ ...m, fileKeys: ["701"] }).pending).toEqual([]);
  });

  test("an image and a document read together are written as the renderer writes them", () => {
    const fileReadings = [
      { key: "1", kind: "image" as const, text: "uma nota fiscal" },
      { key: "2", kind: "document" as const, text: "valor total" },
    ];
    const m = {
      text: "olha",
      attachmentTypes: ["image", "file"],
      imageDescription: "uma nota fiscal",
      extractedText: "valor total",
      fileReadings,
      fileKeys: ["1", "2"],
    };
    const parts = lateParts(m);
    expect(parts.pending).toEqual([]);
    const block = filesBlock(parts.blocks.files ?? []);
    expect(renderInboundMessage(m)).toContain(block);
    expect(block).toContain("<imagem>uma nota fiscal</imagem>");
    expect(block).toContain("<documento>valor total</documento>");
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

describe("files a re-fetched page expects", () => {
  test("a file the page gives no url for yet still keeps the files pending", () => {
    const [row] = parseChatwootMessages([
      {
        id: 9,
        content: "",
        message_type: 0,
        attachments: [
          {
            id: 1,
            file_type: "file",
            data_url: "https://chat.example/1.pdf",
            meta: { extracted_text: "lido" },
          },
          { id: 2, file_type: "file" },
        ],
      },
    ]);
    expect(lateParts(toRenderable(row as never)).pending).toEqual(["files"]);
  });
});

describe("filesHeld", () => {
  const a = {
    key: "1",
    kind: "document" as const,
    text: "[a.pdf] Validade: 30 dias",
  };
  const b = {
    key: "2",
    kind: "document" as const,
    text: "[b.pdf] Validade: 30 dias",
  };

  test("a reading is held by its attachment, whatever text the thread holds", () => {
    const input = new HumanMessage({
      content: "<documento>[a.pdf] Validade: 30 dias</documento>",
      additional_kwargs: {
        ...messageIdsStamp([7]),
        ...pendingPartsStamp({ 7: ["files"] }),
        ...heldFilesStamp({ 7: ["1"] }),
      },
    });
    const held = filesHeld([input], 7);
    expect(readingsNotYetHeld([a, b], held)).toEqual([b]);
    expect(
      readingsNotYetHeld([{ ...a, text: "[a.pdf] outra redação" }], held),
    ).toEqual([]);
  });

  test("a message stamped before readings had keys holds a reading that appears in it whole", () => {
    const legacy = new HumanMessage({
      id: "ingest:7",
      content: "<documento>[a.pdf] Validade: 30 dias</documento>",
      additional_kwargs: pendingPartsStamp({ 7: ["files"] }),
    });
    expect(readingsNotYetHeld([a, b], filesHeld([legacy], 7))).toEqual([b]);
  });
});
