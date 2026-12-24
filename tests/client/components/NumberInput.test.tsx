/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/client/components/Button";
import { Modal, useModalController } from "@/client/components/Modal";
import {
  NumberInput,
  RangeHolds,
  RangeHoldsSuspended,
} from "@/client/components/NumberInput";
import { intRange, numberRange } from "@/lib/number-range";

// The real instance, so the message is interpolated as the console shows it.
await import("@/client/lib/i18n");

// The field draws the range the server refuses outside of and holds the nearest Save while its value
// is out of it, so a typed -10 never reaches the server.

const WINDOW = intRange(3, 120);

function Form({
  initial,
  optional = false,
  disabled = false,
  range = WINDOW,
}: {
  initial: string;
  optional?: boolean;
  disabled?: boolean;
  range?: ReturnType<typeof intRange>;
}) {
  const [value, setValue] = useState(initial);
  const [shown, setShown] = useState(true);
  return (
    <RangeHolds>
      {shown && (
        <NumberInput
          aria-label="window"
          range={range}
          value={value}
          optional={optional}
          disabled={disabled}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <Button onClick={() => setShown(false)}>hide</Button>
      <Button holdOnRange>Save</Button>
      <Button>Other</Button>
    </RangeHolds>
  );
}

const save = () => screen.getByRole("button", { name: "Save" });
const type = (v: string) =>
  fireEvent.change(screen.getByLabelText("window"), { target: { value: v } });
// What a browser dispatches on every edit, also when the reported value does not change.
const edit = (v: string) =>
  fireEvent.input(screen.getByLabelText("window"), { target: { value: v } });

describe("NumberInput", () => {
  afterEach(() => cleanup());

  test("a value below the range holds Save and says the range; fixing it releases Save", () => {
    render(<Form initial="10" />);
    expect(save()).not.toBeDisabled();
    type("-10");
    expect(save()).toBeDisabled();
    expect(screen.getByText("Between 3 and 120.")).toBeInTheDocument();
    type("3");
    expect(save()).not.toBeDisabled();
  });

  test("a value above the range holds Save", () => {
    render(<Form initial="10" />);
    type("121");
    expect(save()).toBeDisabled();
  });

  test("a fraction where the range counts whole units holds Save and says so", () => {
    render(<Form initial="10" />);
    type("2.5e1");
    expect(save()).not.toBeDisabled();
    type("10.5");
    expect(save()).toBeDisabled();
    expect(screen.getByText("Use a whole number.")).toBeInTheDocument();
  });

  test("a fraction inside a decimal range passes", () => {
    render(<Form initial="0.5" range={numberRange(0, 1)} />);
    type("0.75");
    expect(save()).not.toBeDisabled();
  });

  test("empty holds a required field and passes an optional one", () => {
    render(<Form initial="10" />);
    type("");
    expect(save()).toBeDisabled();
    cleanup();
    render(<Form initial="10" optional />);
    type("");
    expect(save()).not.toBeDisabled();
  });

  test("a disabled field holds nothing, since the operator cannot change it", () => {
    render(<Form initial="-10" disabled />);
    expect(save()).not.toBeDisabled();
  });

  test("a field taken off screen releases its hold", () => {
    render(<Form initial="-10" />);
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    expect(save()).not.toBeDisabled();
  });

  // A Behavior section hidden by the agent's mode is drawn but not shown, so its fields stay mounted.
  test("a field in a suspended part of the form holds nothing until it is shown again", () => {
    function Hidden() {
      const [suspended, setSuspended] = useState(true);
      return (
        <RangeHolds>
          <RangeHoldsSuspended suspended={suspended}>
            <NumberInput aria-label="window" range={WINDOW} value="-10" />
          </RangeHoldsSuspended>
          <Button onClick={() => setSuspended(!suspended)}>toggle</Button>
          <Button holdOnRange>Save</Button>
        </RangeHolds>
      );
    }
    render(<Hidden />);
    expect(save()).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(save()).not.toBeDisabled();
  });

  test("text the browser cannot read as a number holds an optional field, though its value is empty", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window") as HTMLInputElement;
    Object.defineProperty(field, "validity", {
      configurable: true,
      get: () => ({ badInput: field.dataset.bad === "1" }),
    });
    edit("5");
    field.dataset.bad = "1";
    edit("");
    expect(save()).toBeDisabled();
    // Deleting the unreadable text leaves the reported value "" as it was.
    field.dataset.bad = "0";
    edit("");
    expect(save()).not.toBeDisabled();
  });

  test("unreadable text replaced by a value set from outside holds nothing", () => {
    function Reset() {
      const [value, setValue] = useState("5");
      return (
        <RangeHolds>
          <NumberInput
            aria-label="window"
            range={WINDOW}
            value={value}
            optional
            onChange={(e) => setValue(e.target.value)}
          />
          <Button onClick={() => setValue("7")}>discard</Button>
          <Button holdOnRange>Save</Button>
        </RangeHolds>
      );
    }
    render(<Reset />);
    const field = screen.getByLabelText("window") as HTMLInputElement;
    Object.defineProperty(field, "validity", {
      configurable: true,
      get: () => ({ badInput: field.value === "" }),
    });
    edit("");
    expect(save()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "discard" }));
    expect(field.value).toBe("7");
    expect(save()).not.toBeDisabled();
  });

  test("a consumer that turns unreadable text into a fallback number holds nothing", () => {
    function Fallback() {
      const [value, setValue] = useState("5");
      return (
        <RangeHolds>
          <NumberInput
            aria-label="window"
            range={WINDOW}
            value={value}
            onChange={(e) => setValue(String(Number(e.target.value) || 4))}
          />
          <Button holdOnRange>Save</Button>
        </RangeHolds>
      );
    }
    render(<Fallback />);
    const field = screen.getByLabelText("window") as HTMLInputElement;
    Object.defineProperty(field, "validity", {
      configurable: true,
      get: () => ({ badInput: field.value === "" }),
    });
    edit("");
    expect(field.value).toBe("4");
    expect(save()).not.toBeDisabled();
  });

  test("a keystroke the browser drops holds Save, though the field did not change", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window");
    fireEvent.keyDown(field, { key: "a" });
    expect(save()).toBeDisabled();
    expect(screen.getByText("Between 3 and 120.")).toBeInTheDocument();
    // Clearing a field that is already empty is "not set" again.
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(save()).not.toBeDisabled();
  });

  test("a dropped keystroke holds until a real edit, and characters of a number do not hold", () => {
    render(<Form initial="10" optional />);
    const field = screen.getByLabelText("window");
    for (const key of ["5", "e", "-", ".", "Enter", "ArrowUp"]) {
      fireEvent.keyDown(field, { key });
      expect(save()).not.toBeDisabled();
    }
    fireEvent.keyDown(field, { key: "x" });
    expect(save()).toBeDisabled();
    // A non-empty field cleared with Backspace is an edit, not the empty-field release.
    edit("12");
    expect(save()).not.toBeDisabled();
  });

  test("a dropped keystroke is released by an edit that leaves the reported value empty", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window") as HTMLInputElement;
    Object.defineProperty(field, "validity", {
      configurable: true,
      get: () => ({ badInput: field.dataset.bad === "1" }),
    });
    fireEvent.keyDown(field, { key: "a" });
    // "1e" typed, then deleted: two edits, and the reported value stays "" through both.
    field.dataset.bad = "1";
    fireEvent.input(field, {
      target: { value: "" },
      data: "e",
      inputType: "insertText",
    });
    expect(save()).toBeDisabled();
    field.dataset.bad = "0";
    fireEvent.input(field, {
      target: { value: "" },
      inputType: "deleteContentBackward",
    });
    expect(save()).not.toBeDisabled();
  });

  test("deleting unreadable text that a dropped keystroke landed on releases both", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window") as HTMLInputElement;
    Object.defineProperty(field, "validity", {
      configurable: true,
      get: () => ({ badInput: field.dataset.bad === "1" }),
    });
    field.dataset.bad = "1";
    fireEvent.input(field, {
      target: { value: "" },
      data: "e",
      inputType: "insertText",
    });
    fireEvent.keyDown(field, { key: "x" });
    expect(save()).toBeDisabled();
    // "1e" selected and deleted: the reported value stays "".
    field.dataset.bad = "0";
    fireEvent.input(field, {
      target: { value: "" },
      inputType: "deleteContentBackward",
    });
    expect(save()).not.toBeDisabled();
  });

  test("an input event that inserted nothing keeps a dropped keystroke held (Safari, Chrome paste)", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window");
    fireEvent.keyDown(field, { key: "a" });
    fireEvent.input(field, {
      target: { value: "" },
      data: "",
      inputType: "insertText",
    });
    expect(save()).toBeDisabled();
    fireEvent.paste(field, { clipboardData: { getData: () => "abc" } });
    fireEvent.input(field, {
      target: { value: "" },
      data: null,
      inputType: "insertFromPaste",
    });
    expect(save()).toBeDisabled();
  });

  test("an input event for a letter the browser dropped keeps the hold (Safari)", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window");
    fireEvent.keyDown(field, { key: "a" });
    fireEvent.input(field, {
      target: { value: "" },
      data: "a",
      inputType: "insertText",
    });
    expect(save()).toBeDisabled();
    fireEvent.input(field, {
      target: { value: "4" },
      data: "4",
      inputType: "insertText",
    });
    expect(save()).not.toBeDisabled();
  });

  test("a paste of text no number has holds Save even when an input event follows it", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window");
    fireEvent.paste(field, { clipboardData: { getData: () => "abc" } });
    // A paste reports its text on dataTransfer, with data null.
    const pasted = new InputEvent("input", {
      bubbles: true,
      inputType: "insertFromPaste",
    });
    Object.defineProperty(pasted, "dataTransfer", {
      value: { getData: () => "abc" },
    });
    fireEvent(field, pasted);
    expect(save()).toBeDisabled();
  });

  test("a number pasted over a dropped keystroke releases it, though the value is the same", () => {
    render(<Form initial="5" optional />);
    const field = screen.getByLabelText("window");
    fireEvent.keyDown(field, { key: "x" });
    expect(save()).toBeDisabled();
    fireEvent.paste(field, { clipboardData: { getData: () => "5" } });
    fireEvent.input(field, {
      target: { value: "5" },
      data: null,
      inputType: "insertFromPaste",
    });
    expect(save()).not.toBeDisabled();
  });

  test("a value set from outside releases a dropped keystroke", () => {
    function Reset() {
      const [value, setValue] = useState("5");
      return (
        <RangeHolds>
          <NumberInput
            aria-label="window"
            range={WINDOW}
            value={value}
            optional
            onChange={(e) => setValue(e.target.value)}
          />
          <Button onClick={() => setValue("7")}>discard</Button>
          <Button holdOnRange>Save</Button>
        </RangeHolds>
      );
    }
    render(<Reset />);
    const field = screen.getByLabelText("window");
    const discard = () =>
      fireEvent.click(screen.getByRole("button", { name: "discard" }));
    fireEvent.keyDown(field, { key: "a" });
    expect(save()).toBeDisabled();
    discard();
    expect(save()).not.toBeDisabled();
    // The same for a decimal mark.
    fireEvent.keyDown(field, { key: "," });
    fireEvent.input(field, {
      target: { value: "75" },
      data: "5",
      inputType: "insertText",
    });
    expect(save()).toBeDisabled();
    discard();
    expect(save()).not.toBeDisabled();
  });

  test("a paste with text no number has holds Save; a number pasted does not", () => {
    render(<Form initial="" optional />);
    const field = screen.getByLabelText("window");
    const paste = (text: string) =>
      fireEvent.paste(field, { clipboardData: { getData: () => text } });
    paste("42");
    expect(save()).not.toBeDisabled();
    paste("abc");
    expect(save()).toBeDisabled();
  });

  // A browser whose language writes 14.5 drops the comma of "14,5" and goes on: the field says 145.
  // The events are the ones each browser fires, measured in Chromium and WebKit in English.
  describe("a decimal mark the browser dropped", () => {
    const LOST = /dropped the point or comma/;
    const insert = (value: string, data: string | null, inputType: string) => {
      const el = screen.getByLabelText("window");
      const event = createEvent.input(el, { target: { value }, inputType });
      // happy-dom reports "" for a null data, and browsers tell the two apart.
      Object.defineProperty(event, "data", { value: data });
      fireEvent(el, event);
    };
    const digit = (value: string) =>
      insert(value, value.slice(-1), "insertText");
    const mark = (key: string) =>
      fireEvent.keyDown(screen.getByLabelText("window"), { key });
    const paste = (text: string, value: string) => {
      fireEvent.paste(screen.getByLabelText("window"), {
        clipboardData: { getData: () => text },
      });
      insert(value, null, "insertFromPaste");
    };
    const wide = numberRange(-1000, 100_000);

    test.each([
      ["Chromium, no event for the comma", () => {}],
      ["Safari, an event with no text", () => insert("14", "", "insertText")],
    ])("holds Save until the value is erased (%s)", (_browser, dropped) => {
      render(<Form initial="" optional range={wide} />);
      digit("1");
      digit("14");
      mark(",");
      dropped();
      digit("145");
      expect(save()).toBeDisabled();
      expect(screen.getByText(LOST)).toBeInTheDocument();
      digit("1450");
      expect(save()).toBeDisabled();
      insert("145", null, "deleteContentBackward");
      expect(save()).toBeDisabled();
      insert("14", null, "deleteContentBackward");
      expect(save()).not.toBeDisabled();
    });

    test("a mark the browser took holds nothing", () => {
      render(<Form initial="" optional range={wide} />);
      digit("14");
      mark(",");
      insert("14", ",", "insertText");
      digit("14.5");
      expect(save()).not.toBeDisabled();
    });

    // An Android keyboard may give no key: only the native beforeinput names the mark, and a
    // composition fires an input for it whether the browser took it or not.
    const compose = (data: string, inputType: string) =>
      fireEvent(
        screen.getByLabelText("window"),
        new InputEvent("beforeinput", { bubbles: true, data, inputType }),
      );

    test.each([
      ["insertText", "14", "145", true],
      ["insertCompositionText", "14", "145", true],
      ["insertCompositionText", "14", "14.5", false],
      ["insertCompositionText", "1.5", "1.55", true],
    ])(
      "on Android, %s of a mark after %p and a 5 reads %p: held %p",
      (inputType, before, after, held) => {
        render(<Form initial={before} optional range={wide} />);
        compose(",", inputType);
        // The events Chromium was seen to fire: a dropped mark ends with an input of no text.
        if (inputType !== "insertText") {
          insert(before, ",", inputType);
          compose(",", inputType);
          insert(before, after.includes(`${before}.`) ? "," : "", inputType);
        }
        compose("5", inputType);
        expect(save()).not.toBeDisabled();
        insert(after, "5", inputType);
        expect(save().hasAttribute("disabled")).toBe(held);
      },
    );

    test.each([
      ["insertText", "deleteContentBackward"],
      ["insertCompositionText", "insertCompositionText"],
    ])(
      "a mark written by %s and erased before the next digit holds nothing",
      (writes, erases) => {
        render(<Form initial="14" optional range={wide} />);
        compose(".", writes);
        insert("14", ".", writes);
        insert("14", null, erases);
        compose("5", "insertText");
        digit("145");
        expect(save()).not.toBeDisabled();
      },
    );

    test("typing over the whole value releases it", () => {
      render(<Form initial="" optional range={wide} />);
      digit("14");
      mark(",");
      digit("145");
      digit("7");
      expect(save()).not.toBeDisabled();
    });

    test("in a field of whole numbers too, where 2,5 would pass as 25", () => {
      render(<Form initial="2" />);
      mark(",");
      digit("25");
      expect(save()).toBeDisabled();
    });

    test.each([
      ["14,5", "145", true],
      ["1.234,5", "1.2345", true],
      ["1,234.5", "1234.5", false],
      ["-14,5", "-14.5", false],
      ["14.5", "14.5", false],
      ["42", "42", false],
    ])("pasting %p that reads as %p holds Save: %p", (text, value, held) => {
      render(<Form initial="" optional range={wide} />);
      paste(text, value);
      expect(save().hasAttribute("disabled")).toBe(held);
      paste("7", "7");
      expect(save()).not.toBeDisabled();
    });

    test.each([
      ["1", ".5", "1.5", false],
      ["-", "0.5", "-0.5", false],
      ["1", "4,5", "145", true],
      ["1.5", ",5", "1.55", true],
    ])(
      "after %p, pasting %p that leaves %p holds Save: %p",
      (before, text, value, held) => {
        render(<Form initial={before} optional range={wide} />);
        fireEvent.paste(screen.getByLabelText("window"), {
          clipboardData: { getData: () => text },
        });
        compose(text, "insertFromPaste");
        insert(value, null, "insertFromPaste");
        expect(save().hasAttribute("disabled")).toBe(held);
      },
    );

    test.each(["ctrlKey", "metaKey"])(
      "a shortcut with a comma (%s) is no mark",
      (modifier) => {
        render(<Form initial="14" optional range={wide} />);
        fireEvent.keyDown(screen.getByLabelText("window"), {
          key: ",",
          [modifier]: true,
        });
        digit("145");
        expect(save()).not.toBeDisabled();
      },
    );
  });

  test("only a holdOnRange button is held", () => {
    render(<Form initial="-10" />);
    expect(screen.getByRole("button", { name: "Other" })).not.toBeDisabled();
  });
});

function NumberModal() {
  const modal = useModalController();
  const opened = useRef(false);
  const [value, setValue] = useState("10");
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal
      modal={modal}
      title="Edit"
      footer={<Button holdOnRange>Save</Button>}
    >
      <NumberInput
        aria-label="window"
        range={WINDOW}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
    </Modal>
  );
}

// Every modal is a <RangeHolds>, and the footer sits inside it, so a resource modal's Save holds
// without wiring of its own.
test("a number out of range in a modal's body holds the footer's Save", () => {
  render(<NumberModal />);
  expect(save()).not.toBeDisabled();
  type("-509");
  expect(save()).toBeDisabled();
  cleanup();
});
