/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { RangeHolds } from "@/client/components";
import {
  SheetsConfigEditor,
  type SheetsLoaders,
  spreadsheetIdFrom,
  spreadsheetUrl,
} from "@/client/pages/resources/SheetsConfigEditor";

afterEach(cleanup);

const SID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

const PRECOS = "2ZzZzZzZzZzZzZzZzZ";
const PASTED = `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`;

function loaders(over: Partial<SheetsLoaders> = {}) {
  const calls: string[] = [];
  const l: SheetsLoaders = {
    spreadsheets: async (_ref, search) => {
      calls.push(`list:${search}`);
      const all = [
        { id: SID, name: "CRM", modifiedTime: "2026-12-20T15:00:00Z" },
        { id: PRECOS, name: "Preços", modifiedTime: "2025-03-05T15:00:00Z" },
      ];
      // An old one the first listing does not carry.
      if (search === "orç")
        return [{ id: "old", name: "Orçamento 2019", modifiedTime: null }];
      return search ? [] : all;
    },
    tabs: async (_ref, id) => {
      calls.push(`tabs:${id}`);
      return {
        title: id === SID ? "CRM" : "Preços",
        tabs: [
          { sheetId: 0, title: "Leads", columns: ["Nome", "Telefone"] },
          { sheetId: 42, title: "Vazia", columns: [] },
        ],
      };
    },
    ...over,
  };
  return { l, calls };
}

// The editor owns no state of its own about the config: it lives in the modal's form, so the harness
// holds it the same way and exposes what was last stored.
function Harness({
  initial,
  l,
  onCfg,
  credentialRef = "vault:3",
}: {
  initial: Record<string, unknown>;
  l: SheetsLoaders;
  onCfg: (c: Record<string, unknown>) => void;
  credentialRef?: string;
}) {
  const [cfg, setCfgState] = useState(initial);
  return (
    <SheetsConfigEditor
      credentialRef={credentialRef}
      cfg={cfg}
      setCfg={(patch) =>
        setCfgState((c) => {
          const next = { ...c, ...patch };
          onCfg(next);
          return next;
        })
      }
      loaders={l}
    />
  );
}

// The closed spreadsheet field: what it shows is its text and its accessible name.
// `hidden` because an open menu takes the page behind it out of the accessibility tree.
const field = () =>
  within(
    screen.getByRole("group", { name: "Spreadsheet", hidden: true }),
  ).getByRole("button", { hidden: true });

// The spreadsheet field's menu, opened as the keyboard does, and its search box.
async function openList() {
  fireEvent.keyDown(field(), { key: "Enter" });
  return await screen.findByRole("textbox", {
    name: "Search by name, or paste a URL or id",
  });
}

async function paste(text: string) {
  const box = await openList();
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

const options = () =>
  screen.queryAllByRole("menuitem").map((el) => el.textContent ?? "");

describe("the id out of what the operator pastes", () => {
  test("a URL, a bare id, and things that are neither", () => {
    expect(
      spreadsheetIdFrom(
        `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`,
      ),
    ).toBe(SID);
    expect(
      spreadsheetIdFrom(
        `https://docs.google.com/spreadsheets/u/1/d/${SID}/edit?gid=0`,
      ),
    ).toBe(SID);
    expect(spreadsheetIdFrom(`  ${SID} `)).toBe(SID);
    expect(spreadsheetIdFrom("Leads")).toBeNull();
    // Names an operator searches for, however long.
    expect(spreadsheetIdFrom("orcamentos")).toBeNull();
    expect(spreadsheetIdFrom("RelatorioVendas2024")).toBeNull();
    expect(spreadsheetIdFrom("relatorio_de_vendas_por_regiao_2024")).toBeNull();
    expect(spreadsheetIdFrom("https://example.com/x")).toBeNull();
  });
});

describe("the Sheets settings", () => {
  test("pasting a URL picks the spreadsheet, lists its tabs with their columns, and a tab is stored by id", async () => {
    const { l } = loaders();
    let cfg: Record<string, unknown> = {};
    render(<Harness initial={{}} l={l} onCfg={(c) => (cfg = c)} />);
    await paste(PASTED);
    await waitFor(() =>
      expect(screen.getByText("Columns: Nome, Telefone")).toBeTruthy(),
    );
    expect(cfg.spreadsheetId).toBe(SID);
    expect(cfg.spreadsheetName).toBe("CRM");
    expect(
      screen.getByText("No header row: row 1 must name the columns"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Leads/ }));
    expect(cfg.sheetId).toBe(0);
    expect(cfg.sheetTitle).toBe("Leads");
    expect(
      screen
        .getByRole("button", { name: /Leads/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  test("reopening shows the saved spreadsheet and tab without any action", async () => {
    const { l, calls } = loaders();
    render(
      <Harness
        initial={{
          spreadsheetId: SID,
          spreadsheetName: "CRM",
          sheetId: 42,
          sheetTitle: "Vazia",
        }}
        l={l}
        onCfg={() => {}}
      />,
    );
    expect(field().textContent).toBe("CRM");
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Vazia/ })
          .getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    expect(calls).toEqual([`tabs:${SID}`]);
  });

  test("a saved tab that no longer exists is said, not silently dropped", async () => {
    const { l } = loaders();
    render(
      <Harness
        initial={{ spreadsheetId: SID, sheetId: 7, sheetTitle: "Antiga" }}
        l={l}
        onCfg={() => {}}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByText(
          'The saved tab "Antiga" is no longer in this spreadsheet. Choose a tab.',
        ),
      ).toBeTruthy(),
    );
  });

  test("choosing another spreadsheet from the account clears the tab", async () => {
    const { l } = loaders();
    let cfg: Record<string, unknown> = {};
    render(
      <Harness
        initial={{ spreadsheetId: SID, sheetId: 0, sheetTitle: "Leads" }}
        l={l}
        onCfg={(c) => (cfg = c)}
      />,
    );
    await openList();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Preços/ }));
    expect(cfg.spreadsheetId).toBe(PRECOS);
    expect(cfg.spreadsheetName).toBe("Preços");
    expect(cfg.sheetId).toBeNull();
    expect(cfg.sheetTitle).toBe("");
    expect(field().textContent).toBe("Preços");
  });

  test("picking the chosen spreadsheet again names it and keeps its tab", async () => {
    const { l } = loaders({
      tabs: async () => {
        throw new Error("network");
      },
    });
    let cfg: Record<string, unknown> = {};
    render(
      <Harness
        initial={{ spreadsheetId: SID, sheetId: 42, sheetTitle: "Vazia" }}
        l={l}
        onCfg={(c) => (cfg = c)}
      />,
    );
    await paste(PASTED);
    expect(field().textContent).toBe(`Selected spreadsheet(${SID})`);
    await openList();
    fireEvent.click(await screen.findByRole("menuitem", { name: /CRM/ }));
    expect(field().textContent).toBe("CRM");
    expect(cfg.sheetId).toBe(42);
    expect(cfg.sheetTitle).toBe("Vazia");
  });

  test("the open list marks the chosen spreadsheet, and nothing when none is", async () => {
    const { l } = loaders();
    const marked = () =>
      screen
        .getAllByRole("menuitem")
        .filter((el) => el.getAttribute("aria-current") === "true")
        .map((el) => [el.textContent, el.querySelectorAll("svg").length]);
    const view = render(
      <Harness
        initial={{ spreadsheetId: SID, spreadsheetName: "CRM" }}
        l={l}
        onCfg={() => {}}
      />,
    );
    await openList();
    await waitFor(() => expect(options().length).toBe(2));
    expect(marked()).toEqual([[expect.stringMatching(/^CRMModified/), 1]]);
    expect(
      screen.getByRole("menuitem", { name: /Preços/ }).querySelectorAll("svg")
        .length,
    ).toBe(0);
    view.unmount();

    render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    await openList();
    await waitFor(() => expect(options().length).toBe(2));
    expect(marked()).toEqual([]);
    // No empty column is kept for the mark either.
    expect(
      screen.getAllByRole("menuitem")[0]?.firstElementChild?.textContent,
    ).toStartWith("CRM");
  });

  test("a list the scope does not allow shows the server's sentence, and pasting still works", async () => {
    const { l } = loaders({
      spreadsheets: async () => {
        throw {
          status: 502,
          value: { error: "Reconnect with the Drive (read-only) scope." },
        };
      },
    });
    let cfg: Record<string, unknown> = {};
    render(<Harness initial={{}} l={l} onCfg={(c) => (cfg = c)} />);
    const box = await openList();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "Reconnect with the Drive (read-only) scope.",
      ),
    );
    fireEvent.change(box, { target: { value: PASTED } });
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Use the pasted spreadsheet" }),
    );
    expect(cfg.spreadsheetId).toBe(SID);
  });

  test("an address in the server's sentence is a link, so the operator opens the console page without copying it", async () => {
    const url =
      "https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=123";
    const { l } = loaders({
      tabs: async () => {
        throw {
          status: 502,
          value: {
            error: `The Google Sheets API is turned off. Enable it in that project and try again: ${url}.`,
          },
        };
      },
    });
    render(<Harness initial={{ spreadsheetId: SID }} l={l} onCfg={() => {}} />);
    const link = await waitFor(() => screen.getByRole("link", { name: url }));
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.parentElement?.textContent).toBe(
      `The Google Sheets API is turned off. Enable it in that project and try again: ${url}.`,
    );
  });

  test("another credential drops the list, including an answer still on its way", async () => {
    let release: (
      v: Array<{ id: string; name: string; modifiedTime: string | null }>,
    ) => void = () => {};
    const { l } = loaders({
      spreadsheets: (ref) =>
        ref === "vault:3"
          ? new Promise((res) => {
              release = res;
            })
          : Promise.resolve([]),
    });
    const view = render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    await openList();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    view.rerender(
      <Harness initial={{}} l={l} onCfg={() => {}} credentialRef="vault:4" />,
    );
    await act(async () => {
      release([{ id: SID, name: "Old account sheet", modifiedTime: null }]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(screen.queryByText("Old account sheet")).toBeNull();
  });

  test("tabs that arrive after the editor closed write nothing into the form", async () => {
    let release: (v: {
      title: string;
      tabs: Array<{ sheetId: number; title: string; columns: string[] }>;
    }) => void = () => {};
    const { l } = loaders({
      tabs: () =>
        new Promise((res) => {
          release = res;
        }),
    });
    const writes: Record<string, unknown>[] = [];
    // The form outlives the editor, as the modal's does.
    function Outer({ show }: { show: boolean }) {
      const [cfg, setCfgState] = useState<Record<string, unknown>>({});
      return show ? (
        <SheetsConfigEditor
          credentialRef="vault:3"
          cfg={cfg}
          setCfg={(patch) => {
            writes.push(patch);
            setCfgState((c) => ({ ...c, ...patch }));
          }}
          loaders={l}
        />
      ) : null;
    }
    const view = render(<Outer show />);
    await paste(SID);
    const before = writes.length;
    view.rerender(<Outer show={false} />);
    await act(async () => {
      release({ title: "Late title", tabs: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(writes.length).toBe(before);
  });

  test("a list already shown goes away when the credential changes", async () => {
    const { l } = loaders();
    const only: SheetsLoaders = {
      ...l,
      spreadsheets: (ref, search) =>
        ref === "vault:3" ? l.spreadsheets(ref, search) : new Promise(() => {}),
    };
    const view = render(<Harness initial={{}} l={only} onCfg={() => {}} />);
    await openList();
    await screen.findByRole("menuitem", { name: /CRM/ });
    view.rerender(
      <Harness
        initial={{}}
        l={only}
        onCfg={() => {}}
        credentialRef="vault:4"
      />,
    );
    expect(options()).toEqual([]);
  });

  test("the modal's Save waits until both the spreadsheet and the tab are picked", async () => {
    const { l } = loaders();
    const held: boolean[] = [];
    render(
      <RangeHolds onHeldChange={(h) => held.push(h)}>
        <Harness initial={{}} l={l} onCfg={() => {}} />
      </RangeHolds>,
    );
    expect(held.at(-1)).toBe(true);
    await paste(SID);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Leads/ })).toBeTruthy(),
    );
    expect(held.at(-1)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Leads/ }));
    expect(held.at(-1)).toBe(false);
    expect(screen.queryByTestId("sheets-unpicked")).toBeNull();
  });

  test("opening the field lists the account's spreadsheets, each with when it was modified", async () => {
    const { l, calls } = loaders();
    render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    expect(calls).toEqual([]);
    await openList();
    await waitFor(() => expect(options().length).toBe(2));
    expect(calls).toEqual(["list:"]);
    expect(options()[0]).toMatch(/^CRMModified Dec 20, 2026/);
    expect(options()[1]).toMatch(/^PreçosModified Mar 5, 2025/);
  });

  test("typing asks Google once it settles, and finds a spreadsheet the first listing does not carry", async () => {
    const { l, calls } = loaders();
    let cfg: Record<string, unknown> = {};
    render(<Harness initial={{}} l={l} onCfg={(c) => (cfg = c)} />);
    const box = await openList();
    await waitFor(() => expect(options().length).toBe(2));
    for (const value of ["o", "or", "orç"])
      fireEvent.change(box, { target: { value } });
    // What the first listing already answers does not wait for Google.
    expect(options()).toEqual([]);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Orçamento 2019" }),
    );
    expect(calls.filter((c) => c.startsWith("list"))).toEqual([
      "list:",
      "list:orç",
    ]);
    expect(cfg.spreadsheetId).toBe("old");
    expect(cfg.spreadsheetName).toBe("Orçamento 2019");
  });

  test("a name with the shape of an id is still searched for, and Enter does not take it as the id", async () => {
    const name = "Relatorio_de_Vendas_por_Regiao_2024";
    const { l, calls } = loaders({
      spreadsheets: async (_ref, search) => {
        calls.push(`list:${search}`);
        return search === name
          ? [{ id: PRECOS, name, modifiedTime: null }]
          : [];
      },
    });
    let cfg: Record<string, unknown> = {};
    render(<Harness initial={{}} l={l} onCfg={(c) => (cfg = c)} />);
    const box = await openList();
    fireEvent.change(box, { target: { value: name } });
    await waitFor(() =>
      expect(options()).toEqual(["Use the pasted spreadsheet", name]),
    );
    fireEvent.keyDown(box, { key: "Enter" });
    expect(cfg.spreadsheetId).toBeUndefined();
    fireEvent.click(screen.getByRole("menuitem", { name }));
    await waitFor(() => expect(cfg.spreadsheetId).toBe(PRECOS));
  });

  test("a bare id is chosen with Enter, and a refused list is not said over it", async () => {
    const { l } = loaders({
      spreadsheets: async () => {
        throw new Error("refused");
      },
    });
    let cfg: Record<string, unknown> = {};
    render(<Harness initial={{}} l={l} onCfg={(c) => (cfg = c)} />);
    const box = await openList();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).not.toBe(""),
    );
    fireEvent.change(box, { target: { value: SID } });
    expect(screen.getByRole("status").textContent).toBe("");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(cfg.spreadsheetId).toBe(SID));
  });

  test("the first listing answers by any part of the name while Google is asked", async () => {
    const { l } = loaders();
    render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    const box = await openList();
    await waitFor(() => expect(options().length).toBe(2));
    fireEvent.change(box, { target: { value: "ços" } });
    expect(options().length).toBe(1);
    expect(options()[0]).toStartWith("Preços");
  });

  test("an empty account, no match, an address that is not a spreadsheet and a failure read differently", async () => {
    const said = async (text: string) =>
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toBe(text),
      );
    const empty = loaders({ spreadsheets: async () => [] });
    const view = render(<Harness initial={{}} l={empty.l} onCfg={() => {}} />);
    await openList();
    await said(
      "No spreadsheets found in this account. Paste the URL of one shared with it.",
    );
    view.unmount();

    let failing = false;
    const calls: string[] = [];
    const { l } = loaders();
    render(
      <Harness
        initial={{}}
        l={{
          ...l,
          spreadsheets: async (ref, search) => {
            calls.push(search);
            if (failing) throw new Error("network");
            return l.spreadsheets(ref, search);
          },
        }}
        onCfg={() => {}}
      />,
    );
    const box = await openList();
    await waitFor(() => expect(options().length).toBe(2));
    fireEvent.change(box, { target: { value: "xyz" } });
    await said("Loading…");
    await said(
      "No spreadsheet with this name. If you have its URL, paste it here.",
    );
    fireEvent.change(box, {
      target: { value: "https://docs.google.com/document/d/1AbCdEfGhIjK" },
    });
    await said("That is not a spreadsheet URL or id.");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(field().textContent).toBe("Choose a spreadsheet");
    failing = true;
    fireEvent.change(box, { target: { value: "abc" } });
    await said(
      "Could not list the account's spreadsheets. Paste the spreadsheet's URL instead.",
    );
    expect(calls).toEqual(["", "xyz", "abc"]);
  });

  test("Open spreadsheet opens the chosen one, on the chosen tab, even when its tabs cannot be read", async () => {
    const { l } = loaders({
      tabs: async () => {
        throw new Error("network");
      },
    });
    render(
      <Harness
        initial={{ spreadsheetId: SID, spreadsheetName: "CRM", sheetId: 42 }}
        l={l}
        onCfg={() => {}}
      />,
    );
    await screen.findByText(/Could not read the spreadsheet's tabs/);
    const link = screen.getByRole("link", {
      name: "Open spreadsheet CRM (opens in a new tab)",
    });
    expect(link.getAttribute("href")).toBe(
      `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=42`,
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(field().textContent).toBe("CRM");
  });

  test("a saved spreadsheet with no name says one is selected, with its id, until its tabs name it", async () => {
    let answer: (v: Awaited<ReturnType<SheetsLoaders["tabs"]>>) => void =
      () => {};
    let refuse: (e: Error) => void = () => {};
    const { l } = loaders({
      tabs: () =>
        new Promise((resolve, reject) => {
          answer = resolve;
          refuse = reject;
        }),
    });
    const saved = { spreadsheetId: ` ${SID} `, sheetId: 0 };
    const view = render(<Harness initial={saved} l={l} onCfg={() => {}} />);
    const link = () =>
      screen.getByRole("link", {
        name: `Open spreadsheet ${SID} (opens in a new tab)`,
      });
    expect(field().textContent).toBe(`Selected spreadsheet(${SID})`);
    expect(link().getAttribute("href")).toBe(
      `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=0`,
    );
    await act(async () => refuse(new Error("network")));
    await screen.findByText(/Could not read the spreadsheet's tabs/);
    expect(field().textContent).toBe(`Selected spreadsheet(${SID})`);
    expect(link()).toBeTruthy();
    view.unmount();

    render(<Harness initial={saved} l={l} onCfg={() => {}} />);
    await act(async () => answer({ title: "CRM", tabs: [] }));
    expect(field().textContent).toBe("CRM");
  });

  test("the link has no tab until one is chosen, the first tab counts, and nothing chosen has no link", () => {
    expect(spreadsheetUrl(SID, null)).toBe(
      `https://docs.google.com/spreadsheets/d/${SID}/edit`,
    );
    expect(spreadsheetUrl(SID, 0)).toEndWith("/edit#gid=0");
    const { l } = loaders();
    render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(field().textContent).toBe("Choose a spreadsheet");
  });

  test("the warning that the agent reads the whole tab is on screen", () => {
    const { l } = loaders();
    render(<Harness initial={{}} l={l} onCfg={() => {}} />);
    expect(screen.getByText(/can read every row of this tab/)).toBeTruthy();
  });
});
