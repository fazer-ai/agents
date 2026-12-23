import { intRange } from "@/lib/number-range";

// What a table's or a row's version counter can hold: an int4 that starts at 1.
export const DATA_TABLE_VERSION_RANGE = intRange(1, 2_147_483_647);

// What a data table may hold, declared once for the service, the console and the tool descriptions.
export const DATA_TABLE_LIMITS = {
  tablesPerTenant: 50,
  rowsPerTenant: 50_000,
  columns: 30,
  rows: 5_000,
  // Bytes of a row's stored JSON, and of all the rows of a table.
  rowBytes: 4 * 1024,
  tableBytes: 4 * 1024 * 1024,
  cellChars: 1_000,
  options: 50,
  optionChars: 60,
  nameChars: 80,
  descriptionChars: 600,
  columnNameChars: 40,
  columnDescriptionChars: 200,
  // Rows one write may carry, and a page of the console's list.
  rowsPerWrite: 200,
  rowsPerPage: 200,
  // An imported file, as UTF-8. Every table within the limits above exports to less than this.
  csvBytes: 5 * 1024 * 1024,
  // The rows of all the tables an exported agent carries.
  bundleRows: 10_000,
  bundleBytes: 8 * 1024 * 1024,
  // One lookup by an agent: conditions, rows answered, and what it may add to the context.
  lookupFilters: 10,
  lookupRows: 10,
  lookupRowsMax: 50,
  lookupChars: 12_000,
  lookupDescriptionChars: 3_000,
} as const;
