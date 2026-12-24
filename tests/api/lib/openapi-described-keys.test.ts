import { describe, expect, test } from "bun:test";
import { Elysia, t } from "elysia";
import { describedKeys } from "@/api/lib/openapi";
import { normalizeOpenApiDocument } from "@/api/lib/openapi-document";

const record = () =>
  t.Record(
    t.String(),
    t.Unknown(),
    describedKeys({ mode: "Which one.", raw: "The text." }),
  );

describe("the described keys of an open record", () => {
  test("are published as its properties, and the record stays open", () => {
    const schema = JSON.parse(JSON.stringify(record()));
    const doc = normalizeOpenApiDocument({
      paths: { "/a": { post: { requestBody: { schema } } } },
    }) as unknown as {
      paths: Record<string, { post: { requestBody: { schema: unknown } } }>;
    };
    expect(doc.paths["/a"]?.post.requestBody.schema).toEqual({
      type: "object",
      patternProperties: { "^(.*)$": {} },
      properties: {
        mode: { description: "Which one." },
        raw: { description: "The text." },
      },
    });
  });

  test("change nothing of what reaches the handler, alone, nullable or in a list", async () => {
    const app = new Elysia().post("/", ({ body }) => body, {
      body: t.Object({
        one: record(),
        maybe: t.Union([record(), t.Null()]),
        list: t.Array(record()),
      }),
    });
    const open = { mode: 1, unknown: { deep: true } };
    const send = async (body: unknown) => {
      const response = await app.handle(
        new Request("http://localhost/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return response.json();
    };
    const whole = { one: open, maybe: open, list: [open, {}] };
    expect(await send(whole)).toEqual(whole);
    expect(await send({ ...whole, maybe: null })).toEqual({
      ...whole,
      maybe: null,
    });
  });
});
