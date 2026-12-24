/// <reference lib="dom" />

import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ComboBox, type ComboItem } from "@/client/components";
import { until } from "@/tests/utils/poll";

afterEach(cleanup);

const labels = () =>
  screen.queryAllByRole("menuitem").map((el) => el.textContent);

function open() {
  fireEvent.keyDown(screen.getByRole("button", { name: "Pick one" }), {
    key: "Enter",
  });
  return screen.findByRole("textbox", { name: "Search" });
}

describe("a ComboBox driven by the keyboard", () => {
  test("opens on the search box, the arrow reaches the options, and typing there goes back", async () => {
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        items={[{ id: "a", label: "Alfa" }, { id: "b" }]}
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    const focused = () => document.activeElement?.textContent;
    await waitFor(() => expect(document.activeElement === box).toBe(true));
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(focused()).toBe("Alfaa");
    fireEvent.keyDown(document.activeElement as Element, { key: "z" });
    expect(document.activeElement === box).toBe(true);
    for (const paste of [
      { key: "v", metaKey: true },
      { key: "v", ctrlKey: true },
      { key: "Insert", shiftKey: true },
    ]) {
      fireEvent.keyDown(box, { key: "ArrowDown" });
      expect(focused()).toBe("Alfaa");
      fireEvent.keyDown(document.activeElement as Element, paste);
      expect(document.activeElement === box).toBe(true);
    }
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement as Element, {
      key: "c",
      metaKey: true,
    });
    expect(focused()).toBe("Alfaa");
  });
});

describe("a ComboBox whose source is searched", () => {
  test("keeps the source's order, a match by the source's own rules included", async () => {
    const first: ComboItem[] = [
      { id: "1", label: "Orçamento", hint: "" },
      { id: "2", label: "Leads", hint: "" },
      { id: "3", label: "Novo orcamento", hint: "" },
    ];
    let answer: ((items: ComboItem[]) => void) | null = null;
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        searchItems={(term) =>
          term
            ? new Promise((res) => {
                answer = res;
              })
            : Promise.resolve(first)
        }
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    await waitFor(() => expect(labels().length).toBe(3));
    fireEvent.change(box, { target: { value: "orcamento" } });
    expect(labels()).toEqual(["Novo orcamento"]);
    const send = await until("the search", () => answer);
    send([
      { id: "9", label: "Orcamento antigo", hint: "" },
      { id: "1", label: "Orçamento", hint: "" },
    ]);
    await waitFor(() =>
      expect(labels()).toEqual([
        "Orçamento",
        "Novo orcamento",
        "Orcamento antigo",
      ]),
    );
  });

  test("asks once the text settles, not on each pause between keys", async () => {
    const asked: string[] = [];
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        searchItems={async (term) => {
          asked.push(term);
          return [];
        }}
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    await waitFor(() => expect(asked).toEqual([""]));
    jest.useFakeTimers();
    try {
      for (const value of ["l", "le", "lea"]) {
        fireEvent.change(box, { target: { value } });
        await act(async () => {
          jest.advanceTimersByTime(200);
        });
      }
      expect(asked).toEqual([""]);
      await act(async () => {
        jest.advanceTimersByTime(100);
      });
      expect(asked).toEqual(["", "lea"]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a first listing that arrives after typing started still answers for the text", async () => {
    const pending = new Map<string, (items: ComboItem[]) => void>();
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        searchItems={(term) => new Promise((res) => pending.set(term, res))}
        allowCustom={false}
        noMatchLabel="No match"
        placeholder="Pick one"
      />,
    );
    const box = await open();
    await waitFor(() => expect(pending.has("")).toBe(true));
    fireEvent.change(box, { target: { value: "ços" } });
    await waitFor(() => expect(pending.has("ços")).toBe(true));
    pending.get("ços")?.([]);
    await waitFor(() => expect(screen.getByText("No match")).toBeTruthy());
    pending.get("")?.([
      { id: "1", label: "Preços", hint: "" },
      { id: "2", label: "Leads", hint: "" },
    ]);
    await waitFor(() => expect(labels()).toEqual(["Preços"]));
  });

  test("Enter on a text that could be a name waits for its search", async () => {
    const pending = new Map<string, (items: ComboItem[]) => void>();
    const chosen: string[] = [];
    render(
      <ComboBox
        value=""
        onChange={(v) => chosen.push(v)}
        searchItems={(term) => new Promise((res) => pending.set(term, res))}
        readText={(text) => ({ id: text, label: "Use it", maybeName: true })}
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    const enter = async (value: string) => {
      fireEvent.change(box, { target: { value } });
      fireEvent.keyDown(box, { key: "Enter" });
      expect(chosen).toEqual([]);
      await waitFor(() => expect(pending.has(value)).toBe(true));
      expect(chosen).toEqual([]);
    };
    await enter("name");
    pending.get("name")?.([{ id: "1", label: "name", hint: "" }]);
    await waitFor(() => expect(labels()).toEqual(["Use it", "name"]));
    expect(chosen).toEqual([]);
    await enter("id");
    pending.get("id")?.([]);
    await waitFor(() => expect(chosen).toEqual(["id"]));
  });

  test("Tab reaches a link in the error, and goes back to the search box", async () => {
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        searchItems={() => Promise.reject(new Error("off"))}
        errorLabel={() => <a href="https://example.com/">Turn it on</a>}
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    const link = await screen.findByRole("link", { name: "Turn it on" });
    fireEvent.keyDown(box, { key: "Tab" });
    expect(document.activeElement === link).toBe(true);
    fireEvent.keyDown(link, { key: "Tab" });
    expect(document.activeElement === box).toBe(true);
  });

  test("an answer to an earlier text never shows under a later one", async () => {
    const pending = new Map<string, (items: ComboItem[]) => void>();
    render(
      <ComboBox
        value=""
        onChange={() => {}}
        searchItems={(term) => new Promise((res) => pending.set(term, res))}
        allowCustom={false}
        placeholder="Pick one"
      />,
    );
    const box = await open();
    for (const value of ["one", "two"]) {
      fireEvent.change(box, { target: { value } });
      await waitFor(() => expect(pending.has(value)).toBe(true));
    }
    pending.get("two")?.([{ id: "2", label: "Two", hint: "" }]);
    await waitFor(() => expect(labels()).toEqual(["Two"]));
    pending.get("one")?.([{ id: "1", label: "One", hint: "" }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(labels()).toEqual(["Two"]);
  });
});
