import { refusedCovers } from "@/modules/contact-auth/media-refusal";

// THE LATE NOTE FACT RULE. Every write that moves a late voice note's row carries its own fact in the
// same transaction, and without the fact the write does not happen: the claim names the message, the
// put-back records the debt only for a reader the election confirmed and carries a refusal still
// unwritten, the close carries its proof, and a recovery reads `superseded` off the row. Asked here:
// whether the reader is confirmed, and whether a refusal is written. docs/chatwoot.md has the rest.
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
