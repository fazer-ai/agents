// Run in a process of its own by tests/modules/observe-note-trigger.test.ts, with the note turn's
// ceilings set in its environment: the module reads them once, when it loads.
import type { ChatwootMessageRow } from "@/modules/chatwoot/messages";
import {
  NOTE_TURN_CEILINGS,
  notesFromRows,
  teamNotesFromRows,
} from "@/modules/observe/job";

const row = (id: number, content: string) =>
  ({
    id,
    content,
    messageType: "outgoing",
    private: true,
    isReaction: false,
    attachmentTypes: [],
    visuals: [],
  }) as unknown as ChatwootMessageRow;

const other = notesFromRows(
  [row(1, "a".repeat(900)), row(2, "b".repeat(900))],
  20,
  NOTE_TURN_CEILINGS,
);
const [asked] = teamNotesFromRows([row(3, "c".repeat(900))]);
console.log(
  JSON.stringify({
    lengths: other.map((n) => n.length),
    asked: asked?.length ?? -1,
  }),
);
