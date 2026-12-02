/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CredentialForm } from "@/client/components/CredentialForm";
import { ToastProvider } from "@/client/components/Toast";
import { credentialSecretNames } from "@/client/pages/resources/ToolEditModal";

// A `multi_field` credential: the operator names each field, every value is masked, and what the
// form sends is the object of name to value the server stores. On an edit, the saved names come back
// with blank values, and blank keeps the stored secret.

describe("the multi_field credential form", () => {
  const realFetch = globalThis.fetch;
  const writes: {
    method: string;
    url: string;
    body: Record<string, unknown>;
  }[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : String((input as Request).url ?? input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    writes.push({ method: init?.method ?? "GET", url, body });
    return new Response(JSON.stringify({ id: "9", ref: "vault:9" }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  beforeEach(() => {
    writes.length = 0;
  });
  afterEach(cleanup);
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  const names = () => screen.getAllByLabelText("Field name");
  const values = () => screen.getAllByLabelText("Value");

  test("three named, masked fields are sent as one object", async () => {
    render(
      <ToastProvider>
        <CredentialForm
          mode="create"
          initialName="partner"
          initialKind="multi_field"
          onSaved={() => {}}
          onCancel={() => {}}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText("Add field"));
    fireEvent.click(screen.getByText("Add field"));
    const typed = [
      ["cf_client_id", "client-id-one"],
      ["cf_client_secret", "client-secret-two"],
      ["api_token", "api-token-three"],
    ];
    typed.forEach(([n, v], i) => {
      fireEvent.change(names()[i] as HTMLElement, { target: { value: n } });
      fireEvent.change(values()[i] as HTMLElement, { target: { value: v } });
    });
    for (const input of values()) {
      expect((input as HTMLInputElement).type).toBe("password");
    }
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(writes.some((w) => w.method === "POST")).toBe(true),
    );
    const post = writes.find((w) => w.method === "POST");
    expect(post?.body.kind).toBe("multi_field");
    expect(post?.body.value).toEqual(Object.fromEntries(typed));
  });

  test("a field name a placeholder cannot carry blocks the save", async () => {
    render(
      <ToastProvider>
        <CredentialForm
          mode="create"
          initialName="partner"
          initialKind="multi_field"
          onSaved={() => {}}
          onCancel={() => {}}
        />
      </ToastProvider>,
    );
    fireEvent.change(names()[0] as HTMLElement, {
      target: { value: "has-dash" },
    });
    fireEvent.change(values()[0] as HTMLElement, {
      target: { value: "long-enough-value" },
    });
    expect(
      screen.getByText("Letters, digits and _ only (up to 64)."),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("Save"));
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.some((w) => w.method === "POST")).toBe(false);
  });

  test("a value shorter than 8 characters blocks the save", async () => {
    render(
      <ToastProvider>
        <CredentialForm
          mode="create"
          initialName="partner"
          initialKind="multi_field"
          onSaved={() => {}}
          onCancel={() => {}}
        />
      </ToastProvider>,
    );
    fireEvent.change(names()[0] as HTMLElement, { target: { value: "pin" } });
    fireEvent.change(values()[0] as HTMLElement, { target: { value: "1234" } });
    expect(
      screen.getByText(
        "At least 8 characters, so tool responses can be cleaned of it.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("Save"));
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.some((w) => w.method === "POST")).toBe(false);
  });

  test("an edit opens with the saved names, and blank values keep the stored secret", async () => {
    render(
      <ToastProvider>
        <CredentialForm
          mode="update"
          initialId="9"
          initialName="partner"
          initialKind="multi_field"
          initialFieldNames={["cf_client_id", "api_token"]}
          onSaved={() => {}}
          onCancel={() => {}}
        />
      </ToastProvider>,
    );
    expect(names().map((n) => (n as HTMLInputElement).value)).toEqual([
      "cf_client_id",
      "api_token",
    ]);
    fireEvent.change(screen.getByDisplayValue("partner"), {
      target: { value: "partner-renamed" },
    });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(writes.some((w) => w.method === "PUT")).toBe(true),
    );
    const put = writes.find((w) => w.method === "PUT");
    expect(put?.body.name).toBe("partner-renamed");
    expect(put?.body.value).toBeUndefined();
  });
});

describe("the multi_field credential form, partial edits", () => {
  afterEach(cleanup);
  test("on an edit, one value typed and the others blank cannot be saved", async () => {
    const realFetch = globalThis.fetch;
    let puts = 0;
    globalThis.fetch = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") puts += 1;
      return new Response(JSON.stringify({ id: "9", ref: "vault:9" }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      render(
        <ToastProvider>
          <CredentialForm
            mode="update"
            initialId="9"
            initialName="partner"
            initialKind="multi_field"
            initialFieldNames={["cf_client_id", "api_token"]}
            onSaved={() => {}}
            onCancel={() => {}}
          />
        </ToastProvider>,
      );
      fireEvent.change(screen.getAllByLabelText("Value")[0] as HTMLElement, {
        target: { value: "only-one-value" },
      });
      expect(
        screen.getByText("Fill in all fields to update the credential."),
      ).toBeTruthy();
      fireEvent.click(screen.getByText("Save"));
      await new Promise((r) => setTimeout(r, 20));
      expect(puts).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("the multi_field credential form, a refusal about a field named like the form's own inputs", () => {
  afterEach(cleanup);
  test("a refusal about the field `name` lands on that field's row, not on the credential's name", async () => {
    const realFetch = globalThis.fetch;
    const message = "value.name must not begin or end with whitespace";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: message, field: "value.name" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      render(
        <ToastProvider>
          <CredentialForm
            mode="create"
            initialName="partner"
            initialKind="multi_field"
            onSaved={() => {}}
            onCancel={() => {}}
          />
        </ToastProvider>,
      );
      fireEvent.change(
        screen.getAllByLabelText("Field name")[0] as HTMLElement,
        {
          target: { value: "name" },
        },
      );
      fireEvent.change(screen.getAllByLabelText("Value")[0] as HTMLElement, {
        target: { value: "long-enough-value" },
      });
      fireEvent.click(screen.getByText("Save"));
      const shown = await screen.findByText(message);
      expect(screen.getByTestId("operator-fields").contains(shown)).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("what the tool editor offers for the selected credential", () => {
  test("a multi_field credential offers one token per field, a single-value one {{secret}}", () => {
    expect(
      credentialSecretNames("vault:9", {
        kind: "multi_field",
        fieldNames: ["cf_client_id", "api_token"],
      }),
    ).toEqual(["secret.cf_client_id", "secret.api_token"]);
    expect(
      credentialSecretNames("vault:3", { kind: "generic", fieldNames: null }),
    ).toEqual(["secret"]);
    expect(credentialSecretNames("", null)).toEqual([]);
  });
});
