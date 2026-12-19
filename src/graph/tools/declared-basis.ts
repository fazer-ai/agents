import { z } from "zod";
import type { NativeToolName } from "./catalog";

// The basis a native write asks the model to declare: one more argument, a closed list, in which the
// model marks what the conversation says about the action. The handler reads the mark and decides:
// it runs on a value that is a reason to act and refuses on one that is not (a question, something
// still pending). The description of the argument lists the values and never says which ones
// refuse. An agent asks for it only where its settings say so (`kanban.requireBasis`), and a tool
// built without it is the tool with no such argument, in schema and in handler.

const BASIS_ARG = "basis";

export interface BasisSpec {
  // In the order the model reads them: the reasons to act first, the others last.
  values: readonly [string, ...string[]];
  describe: string;
  // The values that are no reason to act, each with the sentence its refusal opens with.
  refuses: Readonly<Record<string, string>>;
}

// A native with no list says why. `writes_nothing`: there is nothing to refuse. `no_list`: nobody
// wrote one for it. `list_unproven`: a list on one tool changes what the model declares on another
// tool's, and none has held for this one next to the lists already here.
export type BasisExempt = {
  exempt: "writes_nothing" | "no_list" | "list_unproven";
};

const WRITES_NOTHING: BasisExempt = { exempt: "writes_nothing" };
const NO_LIST: BasisExempt = { exempt: "no_list" };
const LIST_UNPROVEN: BasisExempt = { exempt: "list_unproven" };

// Every native decides here. A name added to the catalog fails the build until it has a list or
// states its exemption.
export const NATIVE_BASIS = {
  kanban_move_card: {
    values: ["happened", "doing", "asking", "pending"],
    describe:
      "What this conversation says about the target step. Pick the one that is true: `happened` (the conversation says the step's event has already happened, including a customer who cancels now), `doing` (your reply in this turn is itself the step's event: an act of yours, not of the customer), `asking` (the customer asks whether it happened, or where the card is), `pending` (it is planned, conditional or still depends on someone else).",
    refuses: {
      asking: "Not moved: a question about the card does not move it.",
      pending: "Not moved: the card moves once that has happened.",
    },
  },
  set_labels: LIST_UNPROVEN,
  handoff_to_human: LIST_UNPROVEN,
  set_conversation_priority: LIST_UNPROVEN,
  resolve_conversation: LIST_UNPROVEN,
  set_custom_attribute: LIST_UNPROVEN,
  update_contact: LIST_UNPROVEN,
  update_kanban_task: LIST_UNPROVEN,
  private_note: NO_LIST,
  set_voice_preference: NO_LIST,
  react_to_message: NO_LIST,
  quote_message: NO_LIST,
  send_image: NO_LIST,
  open_case_in_inbox: NO_LIST,
  skip_reply: NO_LIST,
  calculator: WRITES_NOTHING,
  get_current_time: WRITES_NOTHING,
} as const satisfies Record<NativeToolName, BasisSpec | BasisExempt>;

// The list a native has, or null: an exempt native, or a name that is not a native.
function listOf(name: string): BasisSpec | null {
  if (!Object.hasOwn(NATIVE_BASIS, name)) return null;
  const entry: BasisSpec | BasisExempt = NATIVE_BASIS[name as NativeToolName];
  return "exempt" in entry ? null : entry;
}

// The argument as the tool's schema declares it, spread FIRST so the model marks the basis before it
// writes the action's own arguments. Empty when the agent does not ask for it (`asked`) or the
// native has no list, and the schema is then the one with no such argument. Declared to the
// provider as a required enum and NOT parsed as one: a call without it, or with a value off the
// list, reaches the handler and runs: a call saved in a checkpoint may predate the setting, and a
// provider may not enforce the list.
export function basisShape(
  name: string,
  asked: boolean,
): { basis?: z.ZodType<string> } {
  const spec = asked ? listOf(name) : null;
  if (!spec) return {};
  return {
    [BASIS_ARG]: z
      .string()
      .catch("")
      // NOTE: `default: undefined` takes out the `default: ""` the catch would declare.
      .meta({
        enum: [...spec.values],
        description: spec.describe,
        default: undefined,
      }),
  };
}

// The name of the basis argument on a native that has a list, or null. Where a tool declares it,
// the declaration marks it required and the parser takes it in any form, so a reader of the
// declaration needs to know which argument that is.
export function basisArgOf(name: string): string | null {
  return listOf(name) ? BASIS_ARG : null;
}

export interface BasisRefusal {
  // The value the call declared: one of the list's own words.
  basis: string;
  sentence: string;
}

// The refusal a declared value earns, or null when the call runs: a reason to act, no value, a
// value off the list, or a native with no list. An agent that does not ask for the basis never gets
// here with one: its tool does not declare the argument (basisShape), so the parse drops it.
export function basisRefusal(
  name: string,
  declared: unknown,
): BasisRefusal | null {
  if (typeof declared !== "string") return null;
  const spec = listOf(name);
  if (!spec || !Object.hasOwn(spec.refuses, declared)) return null;
  return { basis: declared, sentence: spec.refuses[declared] as string };
}

// Called by a handler that refused a call on its declared basis, before anything was written.
// prepare.ts binds it to an info `tool` line. The value travels: it is one of the list's fixed words.
export type BasisRefusalReporter = (refusal: {
  tool: NativeToolName;
  basis: string;
}) => void;
