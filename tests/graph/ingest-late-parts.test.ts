// WHAT OF A CUSTOMER MESSAGE CAN STILL ARRIVE AFTER IT WAS FIRST READ, AND WHETHER THE THREAD ALREADY
// HOLDS IT. A voice note's words, an image's description and a document's text can come
// on a later delivery of the same message id; the caption, the subject and a pin never do. The pure
// half: the renderer names what is still pending and the blocks a delivery carries, and the thread
// answers which of them some message already holds.
import { describe, expect, test } from "bun:test";
import { HumanMessage } from "@langchain/core/messages";
import {
  afterCompletion,
  heldParts,
  threadHoldsWords,
} from "@/graph/ingest-dedup";
import { lacksPart, messageIdsStamp, pendingPartsStamp } from "@/graph/markers";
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

describe("one part per file of a message with several named files", () => {
  const twoFiles = {
    text: "",
    attachmentTypes: ["file", "file"],
    fileNames: ["a.pdf", "b.pdf"],
  };

  test("each file is its own part, cut at its label, and the unread one is pending", () => {
    const parts = lateParts({
      ...twoFiles,
      extractedText: "[a.pdf] um\n\ncomum",
      attachmentsUnread: 0,
    });
    expect(parts.pending).toHaveLength(1);
    expect(Object.values(parts.blocks)).toEqual([
      "<documento>[a.pdf] um\n\ncomum</documento>",
    ]);
    const both = lateParts({
      ...twoFiles,
      extractedText: "[a.pdf] um\n\ncomum\n\n[b.pdf] dois\n\ncomum",
    });
    expect(both.pending).toEqual([]);
    expect(Object.keys(both.blocks)).toEqual([
      ...Object.keys(parts.blocks),
      ...parts.pending,
    ]);
    expect(Object.values(both.blocks)).toContain(
      "<documento>[b.pdf] dois\n\ncomum</documento>",
    );
  });

  test("the parts carry no file name", () => {
    const parts = lateParts({ ...twoFiles, extractedText: "[a.pdf] um" });
    expect(JSON.stringify(parts.pending)).not.toContain("pdf");
    expect(JSON.stringify(Object.keys(parts.blocks))).not.toContain("pdf");
  });

  test("an extraction with no label falls back to the one files part", () => {
    expect(
      lateParts({ ...twoFiles, extractedText: "sem rotulo" }).blocks,
    ).toEqual({ files: "<documento>sem rotulo</documento>" });
  });

  test("a message with an image in the email body keeps the one files part", () => {
    expect(
      Object.keys(
        lateParts({
          ...twoFiles,
          bodyImages: 1,
          extractedText: "[a.pdf] um\n\n[b.pdf] dois",
        }).blocks,
      ),
    ).toEqual(["files"]);
  });

  test("a part the thread holds per file is not lacking because another mention used the one files part", () => {
    const [a, b] = Object.keys(
      lateParts({ ...twoFiles, extractedText: "[a.pdf] um\n\n[b.pdf] dois" })
        .blocks,
    );
    const legacy = new HumanMessage({
      content: "x",
      additional_kwargs: {
        ...messageIdsStamp([7]),
        ...pendingPartsStamp({ 7: ["files"] }),
      },
    });
    const perFile = new HumanMessage({
      id: "ingest:7:a",
      content: "y",
      additional_kwargs: pendingPartsStamp({ 7: [b as never] }),
    });
    expect(heldParts([legacy], 7).pending).toEqual(["files"]);
    expect(heldParts([legacy, perFile], 7).pending).toEqual([b as never]);
    expect(heldParts([legacy, perFile], 7).pending).not.toContain(a as never);
  });
});

describe("lacksPart", () => {
  test("the one files part and the per-file parts each stand for the other", () => {
    expect(lacksPart(["file:x"], "files")).toBe(true);
    expect(lacksPart(["audio"], "files")).toBe(false);
    expect(lacksPart(["files"], "file:x")).toBe(true);
    expect(lacksPart(["file:y"], "file:x")).toBe(false);
  });
});

describe("two files with the same name", () => {
  test("are told apart by their order", () => {
    const parts = lateParts({
      text: "",
      attachmentTypes: ["file", "file"],
      fileNames: ["a.pdf", "a.pdf"],
      extractedText: "[a.pdf] primeiro\n\n[a.pdf] segundo",
    });
    expect(Object.values(parts.blocks)).toEqual([
      "<documento>[a.pdf] primeiro</documento>",
      "<documento>[a.pdf] segundo</documento>",
    ]);
    const one = lateParts({
      text: "",
      attachmentTypes: ["file", "file"],
      fileNames: ["a.pdf", "a.pdf"],
      extractedText: "[a.pdf] primeiro",
    });
    expect(Object.keys(one.blocks)).toEqual(
      Object.keys(parts.blocks).slice(0, 1),
    );
    expect(one.pending as string[]).toEqual(Object.keys(parts.blocks).slice(1));
  });
});

describe("afterCompletion", () => {
  test("a completion of a file leaves pending only the files this delivery has not read", () => {
    expect(afterCompletion(["files", "audio"], ["file:a"], ["file:c"])).toEqual(
      ["file:c", "audio"],
    );
    expect(afterCompletion(["file:a", "file:b"], ["file:a"], [])).toEqual([
      "file:b",
    ]);
  });
});
