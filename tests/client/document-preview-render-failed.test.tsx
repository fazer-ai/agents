/// <reference lib="dom" />

import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { DocumentPreview } from "@/client/pages/resources/documents/DocumentPreview";
import { useDocumentPreview } from "@/client/pages/resources/documents/useDocumentPreview";

// A render the server gave up on answers 503 with the sentence already in the operator's language.
// The editor shows that sentence in place of the document and stops loading, instead of leaving the
// skeleton up.

// Every assertion reduces to a boolean or a string BEFORE expect: a failing expectation that holds a
// DOM node serializes a cyclic happy-dom tree and stalls the runner.

const SENTENCE =
  "Não foi possível gerar o documento agora. Tente de novo em instantes.";

const realFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ error: SENTENCE }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;

afterEach(cleanup);
afterAll(() => {
  globalThis.fetch = realFetch;
});

let loading = true;

function Harness() {
  const preview = useDocumentPreview({ name: "Orçamento" }, 1);
  loading = preview.loading;
  return <DocumentPreview state={preview} />;
}

test("a 503 from the preview shows the server's sentence and stops loading", async () => {
  const view = render(<Harness />);
  await waitFor(
    () => {
      expect(view.container.textContent?.includes(SENTENCE) ?? false).toBe(
        true,
      );
    },
    { timeout: 3000 },
  );
  expect(loading).toBe(false);
  expect(view.queryByRole("status") === null).toBe(true);
});
