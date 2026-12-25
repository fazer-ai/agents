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
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";

// The page of one table: what each control sends, and what the operator is told when the server
// refuses. The rules themselves are the server's.

const { DataTablePage } = await import(
  "@/client/pages/resources/data-tables/DataTablePage"
);
const { ToastProvider } = await import("@/client/components");

const realFetch = globalThis.fetch;

const column = (id: string, name: string, type: string, extra = {}) => ({
  id,
  name,
  type,
  required: false,
  description: null,
  options: [],
  agentVisible: true,
  ...extra,
});

const TABLE = {
  id: "7",
  name: "Prices",
  slug: "prices",
  description: null,
  columns: [
    column("c1", "Product", "text", { required: true }),
    column("c2", "Price", "number"),
    column("c3", "Active", "boolean"),
  ],
  enabled: true,
  sensitive: false,
  schemaVersion: 4,
  revision: 9,
  rowCount: 1,
};
const ROW = {
  id: "31",
  version: 2,
  values: { Product: "Coffee", Price: 7.5, Active: true },
};

interface Call {
  method: string;
  url: URL;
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

// `refuse` answers a write with a refusal, or null to accept it.
type Refuse = (call: Call) => Response | Promise<Response> | null;
async function open(
  refuse: Refuse = () => null,
  read: (call: Call) => Response | null = () => null,
) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: new URL(String(input), "http://localhost"),
      body: JSON.parse(String(init?.body ?? "{}")),
    };
    calls.push(call);
    if (call.method !== "GET") {
      return refuse(call) ?? json({ table: TABLE, row: ROW, rows: [ROW] });
    }
    const own = read(call);
    if (own) return own;
    return call.url.pathname.endsWith("/rows")
      ? json({ rows: [ROW], total: 1, matched: 1, revision: 9 })
      : json({ table: TABLE });
  }) as unknown as typeof fetch;
  render(
    <MemoryRouter initialEntries={["/resources/tables/7"]}>
      <TooltipProvider>
        <ToastProvider>
          <Routes>
            <Route path="/resources/tables/:id" element={<DataTablePage />} />
          </Routes>
        </ToastProvider>
      </TooltipProvider>
    </MemoryRouter>,
  );
  await screen.findByText("Coffee");
}

const writes = () => calls.filter((c) => c.method !== "GET");
const click = (name: string | RegExp, within_: HTMLElement = document.body) =>
  fireEvent.click(within(within_).getByRole("button", { name }));

test("an edit sends only the cell that changed, typed, with the version it was read at", async () => {
  await open();
  click("Edit row 1");
  fireEvent.change(await screen.findByLabelText("Price"), {
    target: { value: "1.234" },
  });
  click("Save");
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.url.pathname).toEndWith("/data-tables/7/rows/31");
  expect(writes()[0]?.body).toEqual({
    version: 2,
    keys: "id",
    values: { c2: 1.234 },
  });
});

test("a refused row stays open with the server's sentence", async () => {
  await open(() => json({ error: "This row changed." }, 409));
  click("Edit row 1");
  fireEvent.change(await screen.findByLabelText("Active"), {
    target: { value: "" },
  });
  click("Save");
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This row changed.",
  );
  expect(writes()[0]?.body).toEqual({
    version: 2,
    keys: "id",
    values: { c3: null },
  });
  expect(screen.getByRole("dialog")).toBeTruthy();
});

test("a new row waits for its required cell", async () => {
  await open();
  click("Add row");
  const product = await screen.findByLabelText(/^Product/);
  const save = screen.getByRole("button", { name: "Save" });
  expect(save.hasAttribute("disabled")).toBe(true);
  fireEvent.change(product, { target: { value: "Tea" } });
  fireEvent.click(save);
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.body).toEqual({ keys: "id", rows: [{ c1: "Tea" }] });
});

test("sorting names the column to the server and goes up, down and off", async () => {
  await open();
  const sorts = () =>
    calls
      .filter((c) => c.url.pathname.endsWith("/rows"))
      .map((c) => [
        c.url.searchParams.get("orderBy"),
        c.url.searchParams.get("descending"),
      ]);
  for (let n = 2; n <= 4; n++) {
    click("Price");
    await waitFor(() => expect(sorts()).toHaveLength(n));
  }
  expect(sorts()).toEqual([
    [null, null],
    ["Price", null],
    ["Price", "true"],
    [null, null],
  ]);
});

test("removing a filled column is saved only after the loss the server counted is accepted, at the revision it was counted at", async () => {
  const loss = (cells: number, revision: number) =>
    json(
      {
        error: `This erases "Price" (${cells}).`,
        field: "confirmDataLoss",
        revision,
      },
      409,
    );
  await open((call) =>
    call.body.revision === undefined
      ? loss(1, 9)
      : call.body.revision === 9
        ? loss(2, 10)
        : null,
  );
  click("Edit table");
  click("Remove Price", await screen.findByRole("dialog"));
  click("Save");
  await screen.findByText('This erases "Price" (1).');
  click("Erase and save");
  // A cell filled meanwhile was not in the warning, so it is shown again and waits for another yes.
  await screen.findByText('This erases "Price" (2).');
  expect(writes()).toHaveLength(2);
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Erase and save" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  click("Erase and save");
  await waitFor(() => expect(writes()).toHaveLength(3));
  const [first, second, third] = writes().map((c) => c.body);
  expect(first).toMatchObject({ schemaVersion: 4 });
  expect(first?.confirmDataLoss).toBeUndefined();
  expect(second).toMatchObject({ confirmDataLoss: true, revision: 9 });
  expect(third).toMatchObject({ confirmDataLoss: true, revision: 10 });
  expect(third?.columns).toMatchObject([{ id: "c1" }, { id: "c3" }]);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("a column removed and added again under its name goes out as a new one", async () => {
  await open();
  click("Edit table");
  const dialog = await screen.findByRole("dialog");
  click("Remove Price", dialog);
  click("Add column", dialog);
  const names = within(dialog).getAllByLabelText(/^Column name/);
  fireEvent.change(names.at(-1) as HTMLElement, { target: { value: "Price" } });
  click("Save");
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.body.columns).toMatchObject([
    { id: "c1" },
    { id: "c3" },
    { id: null, name: "Price" },
  ]);
});

test("a type change the server refuses keeps the form open with its sentence, and offers no loss to accept", async () => {
  const error =
    'Column "Product" cannot change type: "1.234" can be read two ways. Write 1234 or 1.2340.';
  await open(() => json({ error, field: "columns" }, 422));
  click("Edit table");
  const dialog = await screen.findByRole("dialog");
  const [type] = within(dialog).getAllByLabelText("Type");
  fireEvent.change(type as HTMLSelectElement, { target: { value: "number" } });
  click("Save");
  await screen.findByText(error);
  expect(writes()[0]?.body.columns).toMatchObject([
    { id: "c1", type: "number" },
    { id: "c2" },
    { id: "c3" },
  ]);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Erase and save" })).toBeNull();
});

test("an edit of the switches alone sends nothing else", async () => {
  await open();
  click("Edit table");
  fireEvent.click(await screen.findByLabelText("Sensitive content"));
  click("Save");
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.body).toEqual({ sensitive: true });
});

test("the selected rows are deleted together, after a confirmation", async () => {
  await open();
  fireEvent.click(screen.getByLabelText("Select every row on this page"));
  click("Delete selected (1)");
  click("Delete", await screen.findByRole("dialog"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]?.url.pathname).toEndWith("/rows/delete");
  expect(writes()[0]?.body).toEqual({ ids: ["31"] });
});

test("a lookup is tested with the agent's columns and shows the text it reads", async () => {
  await open((c) =>
    c.url.pathname.endsWith("/query")
      ? json({
          matched: 40,
          rows: [{}, {}],
          nextOffset: 2,
          revision: 9,
          text: '{"matched":40}',
        })
      : null,
  );
  click("Test a lookup");
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Value of condition 1"), {
    target: { value: "coffee" },
  });
  click("Add condition", dialog);
  fireEvent.change(screen.getByLabelText("Comparison of condition 2"), {
    target: { value: "is_empty" },
  });
  click("Look up", dialog);
  await screen.findByText('{"matched":40}');
  const column = TABLE.columns[0]?.name;
  expect(writes()[0]?.body).toEqual({
    filters: [
      { column, op: "eq", value: "coffee" },
      { column, op: "is_empty" },
    ],
  });
  expect(dialog.textContent).toContain(
    "Rows that match: 40. The agent reads 2 of them:",
  );
});

test("a number condition is the browser's number field, and goes out as a JSON number", async () => {
  await open((c) =>
    c.url.pathname.endsWith("/query")
      ? json({ matched: 0, rows: [], nextOffset: null, revision: 9, text: "" })
      : null,
  );
  click("Test a lookup");
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Column of condition 1"), {
    target: { value: "Price" },
  });
  const field = screen.getByLabelText("Value of condition 1");
  expect(field.getAttribute("type")).toBe("number");
  expect(field.getAttribute("step")).toBe("any");
  expect(within(dialog).queryByRole("alert")).toBeNull();

  // No value: the way out is the option as this screen names it.
  click("Look up", dialog);
  expect(screen.getByRole("alert").textContent).toContain("is empty");
  expect(writes()).toHaveLength(0);

  for (const [n, typed, sent] of [
    [1, "1.234", 1.234],
    [2, "-14.5", -14.5],
  ] as const) {
    fireEvent.change(field, { target: { value: typed } });
    click("Look up", dialog);
    await waitFor(() => expect(writes()).toHaveLength(n));
    expect(writes()[n - 1]?.body).toEqual({
      filters: [{ column: "Price", op: "eq", value: sent }],
    });
  }
});

// An answer the test gives when it wants to.
function held() {
  let give = (_: Response) => {};
  const answer = new Promise<Response>((resolve) => {
    give = resolve;
  });
  return { answer, give: (r: Response) => act(async () => give(r)) };
}

test("a form on its way takes no more edits, and a refusal gives it back", async () => {
  for (const [open_, field] of [
    ["Edit row 1", "Price"],
    ["Edit table", /^Name/],
  ] as const) {
    const late = held();
    await open(() => late.answer);
    click(open_);
    const control = (await screen.findByLabelText(field)) as HTMLInputElement;
    fireEvent.change(control, { target: { value: "12" } });
    click("Save");
    const locked = () => control.closest("fieldset")?.disabled;
    await waitFor(() => expect(locked()).toBe(true));
    await late.give(json({ error: "Not now." }, 409));
    await screen.findByText("Not now.");
    expect(locked()).toBe(false);
    expect(control.value).toBe("12");
    cleanup();
    calls = [];
  }
});

test("a lookup's answer leaves with the condition it was asked with", async () => {
  const answer = (text: string) =>
    json({ matched: 1, rows: [{}], nextOffset: null, revision: 9, text });
  const late = held();
  let asked = 0;
  await open(() => (asked++ === 0 ? answer("first") : late.answer));
  click("Test a lookup");
  const dialog = await screen.findByRole("dialog");
  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText("Value of condition 1"), {
      target: { value },
    });
  type("coffee");
  click("Look up", dialog);
  await screen.findByText("first");
  type("tea");
  expect(screen.queryByText("first")).toBeNull();

  click("Look up", dialog);
  await waitFor(() => expect(asked).toBe(2));
  type("milk");
  await late.give(answer("second"));
  expect(screen.queryByText("second")).toBeNull();
  expect(
    within(dialog).getByRole("button", { name: "Look up" }).ariaBusy,
  ).not.toBe("true");
});

test("rows read after the table moved are read again with it", async () => {
  let reads = 0;
  await open(undefined, (c) =>
    c.url.pathname.endsWith("/rows") && reads++ === 0
      ? json({
          rows: [{ ...ROW, values: { Product: "Stale" } }],
          total: 1,
          matched: 1,
          revision: 10,
        })
      : null,
  );
  expect(reads).toBe(2);
  expect(screen.queryByText("Stale")).toBeNull();
});

test("a form opened while the last one closes starts from its own row", async () => {
  await open(undefined, (c) =>
    c.url.pathname.endsWith("/rows")
      ? json({
          rows: [
            ROW,
            { ...ROW, id: "32", values: { ...ROW.values, Product: "Tea" } },
          ],
          total: 2,
          matched: 2,
          revision: 9,
        })
      : null,
  );
  const second = screen.getByRole("button", { name: "Edit row 2" });
  click("Edit row 1");
  await screen.findByRole("dialog");
  // Both in one commit, as when the click lands before the closing one is gone from the page.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(second);
  });
  const product = (await screen.findByLabelText(
    /^Product/,
  )) as HTMLInputElement;
  expect(product.value).toBe("Tea");
});

test("a write refused reads the table again, and the form opens on what it has now", async () => {
  const now = { ...ROW, version: 3, values: { ...ROW.values, Price: 8 } };
  const renamed = { ...TABLE, name: "Prices 2027", schemaVersion: 5 };
  await open(
    () => json({ error: "It changed." }, 409),
    (call) =>
      writes().length === 0
        ? null
        : call.url.pathname.endsWith("/rows")
          ? json({ rows: [now], total: 1, matched: 1, revision: 9 })
          : json({ table: renamed }),
  );
  const price = async () =>
    (await screen.findByLabelText("Price")) as HTMLInputElement;
  const leave = async () => {
    click("Cancel");
    click("Discard");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };
  click("Edit row 1");
  fireEvent.change(await price(), { target: { value: "9" } });
  click("Save");
  await screen.findByText("Prices 2027");
  expect((await price()).value).toBe("9");
  await leave();
  click("Edit row 1");
  expect((await price()).value).toBe("8");
  fireEvent.change(await price(), { target: { value: "9" } });
  click("Save");
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]?.body).toMatchObject({ version: 3 });
});

test("a table or a deletion refused reads the table again too", async () => {
  for (const [act_, sure] of [
    ["Edit table", "Save"],
    ["Delete selected (1)", "Delete"],
  ] as const) {
    await open(() => json({ error: "It changed." }, 409));
    fireEvent.click(screen.getByLabelText("Select every row on this page"));
    click(act_);
    const dialog = await screen.findByRole("dialog");
    if (act_ === "Edit table") {
      fireEvent.change(within(dialog).getByLabelText(/^Name/), {
        target: { value: "Fees" },
      });
    }
    const reads = calls.filter((c) => c.method === "GET").length;
    click(sure, dialog);
    await screen.findByText("It changed.");
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "GET").length).toBe(reads + 2),
    );
    cleanup();
    calls = [];
  }
});
