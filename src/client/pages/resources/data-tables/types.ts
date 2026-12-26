import type { api } from "@/client/lib/api";

type Tables = Awaited<
  ReturnType<(typeof api.api.v1)["data-tables"]["get"]>
>["data"];
export type DataTable = NonNullable<Tables>["tables"][number];
export type TableColumn = DataTable["columns"][number];

type Preview = Awaited<
  ReturnType<
    ReturnType<(typeof api.api.v1)["data-tables"]>["import"]["preview"]["post"]
  >
>["data"];
export type CsvPreview = NonNullable<Preview>;

type Rows = Awaited<
  ReturnType<ReturnType<(typeof api.api.v1)["data-tables"]>["rows"]["get"]>
>["data"];
export type RowPage = NonNullable<Rows>;
export type TableRow = RowPage["rows"][number];
