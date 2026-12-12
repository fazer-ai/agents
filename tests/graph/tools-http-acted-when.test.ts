import { describe, expect, test } from "bun:test";
import { type CallReport, withFenceReporter } from "@/graph/tools/fence-report";
import { buildHttpTool, type HttpToolDef } from "@/graph/tools/http";
import { MAX_OUTBOUND_BODY_CHARS } from "@/lib/outbound";

// An operator's HTTP tool that declares how to tell that its call acted (`actedWhen`) says so on the
// call's own report, and only when the response proves it: a 2xx whose JSON body meets the declared
// condition, or, for a tool that declares an appointment, a 2xx that carries the appointment's id.
// That report is what lets the call excuse a turn review rule (docs/turn-review.md).

const PUBLIC = "8.8.8.8";

function def(over: Partial<HttpToolDef> = {}): HttpToolDef {
  return {
    name: "registra_pedido",
    method: "POST",
    urlTemplate: `https://${PUBLIC}/pedido`,
    allowedHosts: [PUBLIC],
    headers: {},
    inputSchema: {},
    credentialRef: null,
    actedRef: "http:7",
    ...over,
  };
}

async function reportsOf(
  over: Partial<HttpToolDef>,
  status: number,
  body: string,
  contentType = "application/json",
): Promise<CallReport[]> {
  const tool = buildHttpTool(def(over), {
    resolveCredential: async () => null,
    fetchImpl: (async () =>
      new Response(body, {
        status,
        headers: { "content-type": contentType },
      })) as unknown as typeof fetch,
  });
  const reports: CallReport[] = [];
  await tool
    .invoke(
      {},
      withFenceReporter({}, (r) => {
        reports.push(r);
      }),
    )
    .catch(() => {});
  return reports;
}

const ACTED: CallReport = { declaredActed: "http:7" };
const acted = (reports: CallReport[]) =>
  reports.some((r) => "declaredActed" in r);

describe("an HTTP tool that declares when it acted", () => {
  test("'equals' acts only when the value at the path is the one declared", async () => {
    const when = { actedWhen: { path: "status", equals: "confirmed" } };
    expect(
      await reportsOf(when, 200, JSON.stringify({ status: "confirmed" })),
    ).toContainEqual(ACTED);
    expect(
      acted(await reportsOf(when, 200, JSON.stringify({ status: "rejected" }))),
    ).toBe(false);
    // A boolean or a number compares by its JSON text, as the operator writes it.
    const ok = { actedWhen: { path: "success", equals: "true" } };
    expect(
      acted(await reportsOf(ok, 200, JSON.stringify({ success: true }))),
    ).toBe(true);
    expect(
      acted(await reportsOf(ok, 200, JSON.stringify({ success: false }))),
    ).toBe(false);
  });

  test("'exists' acts when the path is in the response, nested or not", async () => {
    const when = { actedWhen: { path: "data.pedido.id" } };
    expect(
      acted(
        await reportsOf(
          when,
          201,
          JSON.stringify({ data: { pedido: { id: "P-9" } } }),
        ),
      ),
    ).toBe(true);
    expect(
      acted(
        await reportsOf(
          when,
          200,
          JSON.stringify({ data: { erro: "sem estoque" } }),
        ),
      ),
    ).toBe(false);
  });

  test("a path whose value is null or empty is not there: an API that answers no id created nothing", async () => {
    const when = { actedWhen: { path: "pedido.id" } };
    for (const id of [null, ""])
      expect(
        acted(await reportsOf(when, 200, JSON.stringify({ pedido: { id } }))),
      ).toBe(false);
    expect(
      acted(await reportsOf(when, 200, JSON.stringify({ pedido: { id: 0 } }))),
    ).toBe(true);
  });

  test("a status outside 2xx, a declared result status, or a body that is not JSON never acts", async () => {
    const when = { actedWhen: { path: "status", equals: "confirmed" } };
    const body = JSON.stringify({ status: "confirmed" });
    expect(acted(await reportsOf(when, 500, body))).toBe(false);
    expect(
      acted(await reportsOf({ ...when, expectedStatuses: [404] }, 404, body)),
    ).toBe(false);
    expect(
      acted(await reportsOf(when, 200, "status=confirmed", "text/plain")),
    ).toBe(false);
  });

  test("with no declaration the call says nothing about acting, whatever it answers", async () => {
    expect(
      acted(await reportsOf({}, 200, JSON.stringify({ status: "confirmed" }))),
    ).toBe(false);
  });

  test("a tool built without its ref reports nothing, since no rule could name it", async () => {
    const when = {
      actedWhen: { path: "status", equals: "confirmed" },
      actedRef: undefined,
    };
    expect(
      acted(
        await reportsOf(when, 200, JSON.stringify({ status: "confirmed" })),
      ),
    ).toBe(false);
  });

  test("a body cut at the read limit proves nothing, even when what was read parses", async () => {
    const when = { actedWhen: { path: "status", equals: "confirmed" } };
    const head = JSON.stringify({ status: "confirmed" });
    const body = `${head}${" ".repeat(MAX_OUTBOUND_BODY_CHARS)}x`;
    expect(acted(await reportsOf(when, 200, body))).toBe(false);
  });

  test("an integer the parse rounded matches no expected value", async () => {
    const when = { actedWhen: { path: "id", equals: "9007199254740992" } };
    expect(acted(await reportsOf(when, 200, '{"id":9007199254740993}'))).toBe(
      false,
    );
    const small = { actedWhen: { path: "id", equals: "42" } };
    expect(acted(await reportsOf(small, 200, '{"id":42}'))).toBe(true);
  });

  test("a tool that declares an appointment acts when the response carries the appointment's id", async () => {
    const book = {
      appointment: {
        action: "book",
        idPath: "booking.id",
        startPath: "booking.start",
      },
      actedWhen: {},
    };
    const start = "2026-12-20T10:00:00-03:00";
    expect(
      acted(
        await reportsOf(
          book,
          200,
          JSON.stringify({ booking: { id: "AG-1", start } }),
        ),
      ),
    ).toBe(true);
    expect(
      acted(await reportsOf(book, 200, JSON.stringify({ booking: { start } }))),
    ).toBe(false);
    // The appointment alone, with the switch off, excuses nothing.
    expect(
      acted(
        await reportsOf(
          { appointment: book.appointment },
          200,
          JSON.stringify({ booking: { id: "AG-1", start } }),
        ),
      ),
    ).toBe(false);
  });
});
