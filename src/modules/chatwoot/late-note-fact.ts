import { refusedCovers } from "@/modules/contact-auth/media-refusal";

// THE LATE NOTE FACT RULE. A late voice note's row comes to owe the note, or closes, only on a fact
// read and recorded: the reader confirmed by the election (an election that cannot be read confirms
// nobody), a refusal whose mark is written on the conversation, and a payload that carries the audio
// or its words. Without the fact the row stays retryable, with no right to read and nothing closed.
// The first two are asked here. The third is the recovery's: a replay that remembers nothing goes
// back to `DEAD` (./recover-delivery.ts).
export const lateNoteFact = {
  // Whether this route may record the debt as its own, which lets a later replay read without asking.
  readerConfirmed(isReader: boolean, electionUnreadable: boolean): boolean {
    return isReader && !electionUnreadable;
  },
  // What a refusal decides about a late note: refused only once its mark is on the column. One kept
  // only in this process, or one whose write failed, decides nothing.
  refusal(
    messageId: number | null | undefined,
    recordedThrough: number | null,
  ): "refused" | "undecided" {
    return refusedCovers(recordedThrough, messageId) ? "refused" : "undecided";
  },
};
