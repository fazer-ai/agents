/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";

// A CSV in and out of the console: how the file is decoded, what each choice sends, and that the
// import only ever carries what the preview on screen was made with.

const { DataTablePage } = await import(
  "@/client/pages/resources/data-tables/DataTablePage"
);
const { DataTablesPanel } = await import(
  "@/client/pages/resources/data-tables/DataTablesPanel"
);
const { decodeCsv } = await import(
  "@/client/pages/resources/data-tables/useCsvFile"
);
const { ToastProvider } = await import("@/client/components");

const realFetch = globalThis.fetch;
const column = (id: string, name: string, type: string) => ({
  id,
  name,
  type,
  required: false,
  description: null,
  options: [],
  agentVisible: true,
});
const TABLE = {
  id: "7",
  name: "Prices",
  slug: "prices",
  description: null,
  columns: [column("c1", "Product", "text"), column("c2", "Price", "number")],
  enabled: true,
  sensitive: false,
  schemaVersion: 1,
  revision: 9,
  rowCount: 1,
};
const PREVIEW = {
  revision: 9,
  delimiter: ";",
  decimal: ",",
  dates: null,
  headers: [
    { header: "Product", column: "Product", ignored: false },
    { header: "Cost", column: null, ignored: false },
  ],
  lines: 1,
  created: 1,
  updated: 0,
  unchanged: 0,
  removed: 0,
  unguarded: 0,
  sample: [{ line: 2, values: { Product: "Tea", Price: null } }],
  problems: [],
  columns: TABLE.columns,
  problemCount: 0,
};

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
}
let calls: Call[] = [];

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  calls = [];
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type Answer = (call: Call) => Response | Promise<Response> | null;

function open(at: string, answer: Answer = () => null) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname.replace(/^.*\/data-tables/, ""),
      query: url.searchParams,
      body: JSON.parse(String(init?.body ?? "{}")),
    };
    calls.push(call);
    const own = await answer(call);
    if (own) return own;
    if (call.path.endsWith("/import/preview")) return json(PREVIEW);
    if (call.path.endsWith("/rows")) {
      return json({ rows: [], total: 0, matched: 0, revision: 9 });
    }
    return call.method === "GET" && call.path.replace("/", "") === ""
      ? json({ tables: [] })
      : json({ table: TABLE });
  }) as unknown as typeof fetch;
  render(
    <MemoryRouter initialEntries={[at]}>
      <TooltipProvider>
        <ToastProvider>
          <Routes>
            <Route path="/resources/tables" element={<DataTablesPanel />} />
            <Route path="/resources/tables/:id" element={<DataTablePage />} />
          </Routes>
        </ToastProvider>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

const sent = (end: string) => calls.filter((c) => c.path.endsWith(end));
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const enabled = (name: string | RegExp) =>
  !button(name).hasAttribute("disabled");

async function pick(text: string | Uint8Array<ArrayBuffer>, name = "a.csv") {
  const input = await screen.findByLabelText("CSV file");
  await act(async () => {
    fireEvent.change(input, { target: { files: [new File([text], name)] } });
  });
}

async function openImport(answer?: Answer) {
  open("/resources/tables/7", answer);
  await screen.findByText("No rows yet");
  fireEvent.click(button("Import CSV"));
  await pick("Product;Cost\nTea;1\n");
}

test("a file is decoded by its bytes: UTF-8, the Windows-1252 of Excel, UTF-16", () => {
  const latin = new Uint8Array([0x50, 0xe3, 0x6f, 0x3b, 0x80]);
  expect(decodeCsv(latin)).toBe("Pão;€");
  expect(decodeCsv(new TextEncoder().encode("Pão;€"))).toBe("Pão;€");
  expect(decodeCsv(new Uint8Array([0xff, 0xfe, 0x50, 0, 0xe3, 0]))).toBe("Pã");
});

test("the import sends the choices and the revision of the preview on screen", async () => {
  await openImport();
  await waitFor(() => expect(enabled("Import")).toBe(true));
  fireEvent.change(screen.getByLabelText("Column that Cost fills"), {
    target: { value: "Price" },
  });
  // The preview of the earlier choice is gone with it.
  expect(enabled("Import")).toBe(false);
  await waitFor(() => expect(enabled("Import")).toBe(true));
  fireEvent.click(button("Import"));
  await waitFor(() => expect(sent("/7/import")).toHaveLength(1));
  expect(sent("/7/import")[0]?.body).toEqual({
    csv: "Product;Cost\nTea;1\n",
    mode: "append",
    mapping: [{ header: "Cost", column: "Price" }],
    revision: 9,
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("a header nobody decided about can be left out", async () => {
  await openImport();
  const select = (await screen.findByLabelText(
    "Column that Cost fills",
  )) as HTMLSelectElement;
  expect(select.selectedOptions[0]?.textContent).toBe("Choose a column");
  fireEvent.change(select, { target: { value: "" } });
  await waitFor(() => expect(sent("/import/preview")).toHaveLength(2));
  expect(sent("/import/preview")[1]?.body.mapping).toEqual([
    { header: "Cost", column: null },
  ]);
});

test("a file with a repeated column makes no table", async () => {
  open("/resources/tables");
  await screen.findByText("No tables yet");
  await pick("Product;Cost;cost\nTea;1;2\n");
  await screen.findByText(/two columns called/);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("an answer about an earlier choice never replaces the one on screen", async () => {
  let release: (r: Response) => void = () => {};
  const slow = new Promise<Response>((resolve) => {
    release = resolve;
  });
  await openImport((c) => {
    if (!c.path.endsWith("/import/preview")) return null;
    return c.body.mode === "append"
      ? slow
      : json({ ...PREVIEW, created: 2, removed: 5 });
  });
  fireEvent.change(await screen.findByLabelText("What to do"), {
    target: { value: "replace" },
  });
  await screen.findByRole("button", { name: "Erase 5 and import 2" });
  await act(async () => release(json(PREVIEW)));
  expect(enabled("Erase 5 and import 2")).toBe(true);
});

test("a file with problems lists them and cannot be imported", async () => {
  await openImport((c) =>
    c.path.endsWith("/import/preview")
      ? json({
          ...PREVIEW,
          problems: [
            { line: 3, column: "Price", reason: "it is not a number" },
            { line: 4, column: null, reason: "it has too many values" },
          ],
          problemCount: 60,
        })
      : null,
  );
  const told = (await screen.findByRole("alert")).textContent;
  expect(told).toContain("Problems to fix before importing: 60");
  expect(told).toContain("Line 3, “Price”: it is not a number");
  expect(told).toContain("Line 4: it has too many values");
  expect(told).toContain("Only the first 2 are listed.");
  expect(enabled("Import")).toBe(false);
});

test("a table that moved since the preview is previewed again before it is imported", async () => {
  await openImport((c) =>
    c.path.endsWith("/import")
      ? json({ error: "The table changed.", field: "revision" }, 409)
      : null,
  );
  await waitFor(() => expect(enabled("Import")).toBe(true));
  fireEvent.click(button("Import"));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The table changed.",
  );
  expect(screen.queryByRole("button", { name: "Import" })).toBeNull();
  fireEvent.click(button("Preview again"));
  await waitFor(() => expect(enabled("Import")).toBe(true));
  expect(sent("/import/preview")).toHaveLength(2);
});

test("an import whose answer was lost is never offered again as a new one", async () => {
  let stored = false;
  await openImport((c) => {
    if (c.path.endsWith("/import/preview"))
      return json({ ...PREVIEW, revision: stored ? 10 : 9 });
    if (!c.path.endsWith("/import")) return null;
    stored = true;
    return new Response("Bad gateway", { status: 502 });
  });
  await waitFor(() => expect(enabled("Import")).toBe(true));
  fireEvent.click(button("Import"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "it is not known whether the file was imported",
  );
  fireEvent.click(button("Preview again"));
  await waitFor(() => expect(enabled("Import")).toBe(true));
  expect(screen.getByRole("alert").textContent).toContain(
    "this file may already be in it",
  );
});

test("the choices are the columns the file was read against, not the ones the page loaded", async () => {
  await openImport((c) =>
    c.path.endsWith("/import/preview")
      ? json({
          ...PREVIEW,
          columns: [...TABLE.columns, column("c3", "Cost", "number")],
          headers: [{ header: "Cost", column: "Cost", ignored: false }],
        })
      : null,
  );
  const select = (await screen.findByLabelText(
    "Column that Cost fills",
  )) as HTMLSelectElement;
  expect(select.selectedOptions[0]?.textContent).toBe("Cost");
});

test("an empty file keeps the one on screen", async () => {
  await openImport();
  await waitFor(() => expect(enabled("Import")).toBe(true));
  await pick("");
  await screen.findByText("The file is empty.");
  expect(enabled("Import")).toBe(true);
});

test("a file with a quote left open names its line", async () => {
  open("/resources/tables");
  await screen.findByText("No tables yet");
  await pick('Product;Size\nPipe;"3/4\nB;1');
  await screen.findByText(/quote opened on line 2/);
});

test("a new table from a file starts with its columns and goes on to its rows", async () => {
  open("/resources/tables");
  await screen.findByText("No tables yet");
  await pick("Product;Cost;Note\nTea;1,5;x\n", "My prices.csv");
  const name = await screen.findByLabelText(/^Name/);
  expect((name as HTMLInputElement).value).toBe("My prices");
  const names = screen.getAllByLabelText("Column name") as HTMLInputElement[];
  expect(names.map((i) => i.value)).toEqual(["Product", "Cost", "Note"]);
  fireEvent.change(names[1] as HTMLInputElement, {
    target: { value: "Price" },
  });
  fireEvent.click(button("Remove Note"));
  fireEvent.click(button("Save"));

  await waitFor(() => expect(sent("/7/import/preview")).toHaveLength(1));
  const created = calls.find((c) => c.method === "POST");
  expect(created?.body.columns).toMatchObject([
    { name: "Product", type: "text" },
    { name: "Price", type: "number" },
  ]);
  expect(sent("/7/import/preview")[0]?.body).toMatchObject({
    csv: "Product;Cost;Note\nTea;1,5;x\n",
    mapping: [
      { header: "Product", column: "Product" },
      { header: "Cost", column: "Price" },
      { header: "Note", column: null },
    ],
  });
  await waitFor(() => expect(enabled("Import")).toBe(true));
  fireEvent.click(button("Import"));
  // On to the table's own page.
  await screen.findByText("No rows yet");
});

test("a file still being read does not take over the table opened meanwhile", async () => {
  open("/resources/tables");
  await screen.findByText("No tables yet");
  const slow = new File(["Product;Cost\nTea;1\n"], "slow.csv");
  let read = () => {};
  const bytes = slow.arrayBuffer();
  slow.arrayBuffer = async () => {
    await new Promise<void>((resolve) => {
      read = resolve;
    });
    return bytes;
  };
  fireEvent.change(await screen.findByLabelText("CSV file"), {
    target: { files: [slow] },
  });
  fireEvent.click(button("New table"));
  await screen.findByLabelText(/^Name/);
  await act(async () => read());
  const name = screen.getByLabelText(/^Name/) as HTMLInputElement;
  expect(name.value).toBe("");
  fireEvent.change(name, { target: { value: "Fees" } });
  fireEvent.change(screen.getByLabelText("Column name"), {
    target: { value: "Area" },
  });
  fireEvent.click(button("Save"));
  await screen.findByText("No rows yet");
  expect(sent("/import/preview")).toHaveLength(0);
});

test("the last file picked is the one kept, however long the first takes", async () => {
  await openImport();
  const slow = new File(["Old;Cost\nTea;1\n"], "slow.csv");
  let read = () => {};
  const bytes = slow.arrayBuffer();
  slow.arrayBuffer = async () => {
    await new Promise<void>((resolve) => {
      read = resolve;
    });
    return bytes;
  };
  fireEvent.change(await screen.findByLabelText("CSV file"), {
    target: { files: [slow] },
  });
  await pick("New;Cost\nTea;1\n");
  await act(async () => read());
  await waitFor(() => expect(enabled("Import")).toBe(true));
  const last = sent("/import/preview").at(-1);
  expect(last?.body.csv).toBe("New;Cost\nTea;1\n");
});

test("the export asks for the marks of the reader's language and says when it fails", async () => {
  open("/resources/tables/7", (c) =>
    c.path.endsWith("/export") ? json({ error: "Not now." }, 409) : null,
  );
  await screen.findByText("No rows yet");
  fireEvent.click(button("Export CSV"));
  await screen.findByText("Not now.");
  expect(Object.fromEntries(sent("/export")[0]?.query ?? [])).toEqual({
    delimiter: ",",
    decimal: ".",
  });
});

test("a table in use names its agents before it is deleted, and only then confirms it", async () => {
  open("/resources/tables", (c) => {
    if (c.path.endsWith("/references"))
      return json({
        references: {
          agents: [{ id: "1", name: "Front desk" }],
          mentions: [{ id: "2", name: "Night shift" }],
        },
      });
    return c.method === "GET" && c.path === ""
      ? json({ tables: [TABLE] })
      : null;
  });
  fireEvent.click(await screen.findByRole("button", { name: "Delete Prices" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("will stop: Front desk.");
  expect(dialog.textContent).toContain("settings of: Night shift.");
  fireEvent.click(button("Delete"));
  await waitFor(() =>
    expect(
      calls.find((c) => c.method === "DELETE")?.query.get("confirmInUse"),
    ).toBe("1"),
  );
});

test("a late answer about one table does not change which one the dialog deletes", async () => {
  let late = (_: Response) => {};
  const none = { references: { agents: [], mentions: [] } };
  open("/resources/tables", (c) => {
    if (c.path === "/7/references") {
      return new Promise<Response>((resolve) => {
        late = resolve;
      });
    }
    if (c.path === "/8/references") return json(none);
    return c.method === "GET" && c.path === ""
      ? json({ tables: [TABLE, { ...TABLE, id: "8", name: "Fees" }] })
      : null;
  });
  fireEvent.click(await screen.findByRole("button", { name: "Delete Prices" }));
  expect(enabled("Delete Prices")).toBe(false);
  fireEvent.click(button("Delete Fees"));
  const dialog = await screen.findByRole("dialog");
  await act(async () => late(json(none)));
  expect(dialog.textContent).toContain('Delete "Fees"');
  fireEvent.click(button("Delete"));
  await waitFor(() =>
    expect(
      calls.filter((c) => c.method === "DELETE").map((c) => c.path),
    ).toEqual(["/8"]),
  );
});

test("an agent the dialog did not name is shown before the table is deleted", async () => {
  const front = { id: "1", name: "Front desk" };
  const night = { id: "2", name: "Night shift" };
  const inUse = (agents: { id: string; name: string }[]) =>
    json(
      {
        error: `In use: ${agents.map((a) => a.name).join(", ")}.`,
        field: "confirmInUse",
        agents,
      },
      409,
    );
  open("/resources/tables", (c) => {
    if (c.path.endsWith("/references")) return json({ error: "down" }, 500);
    if (c.method === "DELETE") {
      const ids = c.query.get("confirmInUse");
      return ids === "1,2"
        ? null
        : inUse(ids === null ? [front] : [front, night]);
    }
    return c.method === "GET" && c.path === ""
      ? json({ tables: [TABLE] })
      : null;
  });
  fireEvent.click(await screen.findByRole("button", { name: "Delete Prices" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).not.toContain("will stop");
  for (const names of ["Front desk", "Front desk, Night shift"]) {
    await waitFor(() => expect(enabled("Delete")).toBe(true));
    fireEvent.click(button("Delete"));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toContain(
        `will stop: ${names}.`,
      ),
    );
  }
  await waitFor(() => expect(enabled("Delete")).toBe(true));
  fireEvent.click(button("Delete"));
  await screen.findByText("Table deleted.");
  expect(
    calls
      .filter((c) => c.method === "DELETE")
      .map((c) => c.query.get("confirmInUse")),
  ).toEqual([null, "1", "1,2"]);
});
