import { describe, expect, test } from "bun:test";
import { createBody, updateBody } from "@/api/v1/data-tables.controller";
import {
  dataTableCreateSchema,
  dataTableUpdateSchema,
} from "@/modules/data-tables/service";
import { columnInputSchema } from "@/modules/data-tables/structure";

// The drift guard tools-controller.test.ts holds: Elysia strips a body field the route does not
// declare, so each field the service accepts has to be declared or it is dropped in silence.
describe("data-tables controller bodies vs service schemas (drift guard)", () => {
  const keys = (o: object) => Object.keys(o).sort();

  test("create, update and each column declare what the service accepts", () => {
    expect(keys(createBody.properties)).toEqual(
      keys(dataTableCreateSchema.shape),
    );
    expect(keys(updateBody.properties)).toEqual(
      keys(dataTableUpdateSchema.shape),
    );
    expect(keys(createBody.properties.columns.items.properties)).toEqual(
      keys(columnInputSchema.shape),
    );
  });
});
