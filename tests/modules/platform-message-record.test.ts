import { describe, expect, test } from "bun:test";
import type { BaseMessage } from "@langchain/core/messages";
import { owesHandbackNote } from "@/graph/handback";
import { type IngestRole, ingestedMessages } from "@/graph/ingest";
import { DATA_FENCE, humanHandbackMessage } from "@/graph/markers";
import { renderTranscript } from "@/modules/memory/summarize";
import { platformMessageRecord } from "@/modules/proactive-messages/record";

const CONV = 7;
const entry = (role: IngestRole, text: string, id: number): BaseMessage[] => {
  const made =
    role === "proactive_record" ? platformMessageRecord(id, text) : { text };
  return ingestedMessages(
    role,
    made.text,
    CONV,
    false,
    id,
    null,
    [],
    "record" in made ? made.record : undefined,
  );
};
const notice = entry("proactive_record", "Pedido em rota", 3);
const person = entry("human_agent", "Aqui é a Ana", 2);

describe("the memory of a message posted under the platform's mark", () => {
  test.each([
    ["the notice alone", notice, false],
    // A thread that holds the attendant's record, of a person or of a notice written before this one.
    ["an attendant's record under it", [...person, ...notice], true],
    [
      "an attendance already announced as over",
      [...person, humanHandbackMessage(CONV), ...notice],
      false,
    ],
  ])("owes a hand-back only for a person: %s", (_name, thread, owed) => {
    expect(owesHandbackNote(thread)).toBe(owed);
  });

  test("the summary reads it as the system's, beside the attendant's", () => {
    const transcript = renderTranscript([...person, ...notice]);
    expect(transcript).toContain("atendente: Aqui é a Ana");
    expect(transcript).toContain("sistema: (Registro do sistema");
    expect(transcript).toContain("| Pedido em rota");
    expect(transcript).not.toContain("cliente: ");
  });

  test("a long text is cut inside its fence, and the id names no dispatch", () => {
    const made = platformMessageRecord(9, `${DATA_FENCE}${"a".repeat(9_000)}`);
    expect(made.text.length).toBeLessThanOrEqual(4_000);
    expect(made.text.split(DATA_FENCE)).toHaveLength(3);
    expect(made.text.endsWith(DATA_FENCE)).toBe(true);
    expect(made.record).toEqual({
      dispatchId: "platform:9",
      answerUntil: null,
    });
  });
});
