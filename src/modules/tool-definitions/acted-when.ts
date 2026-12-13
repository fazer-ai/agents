// What an operator-authored HTTP tool declares about telling, from its response, that a call acted:
// the condition a turn review rule takes as proof (docs/turn-review.md, "What excuses a rule").
// Pure: no I/O.
//
// Null is the switch off: the tool never excuses a rule, whatever it answers. On, it needs a path in
// the response, unless the tool also declares an appointment, whose id in the response is proof
// enough. A path with no expected value asks only that the path be there.

import {
  type AppointmentDeclaration,
  readPath,
} from "@/modules/tool-definitions/appointment";
import { isUsablePath, walkPath } from "@/modules/tool-definitions/json-path";

export interface ActedWhen {
  path?: string;
  // Compared with the value at the path as its JSON text: `true`, `42`, `confirmed`.
  equals?: string;
}

export const ACTED_WHEN_EQUALS_MAX = 200;

// Why a declaration may not be stored, or null. `appointment` is the declaration the tool will carry
// beside it, which is what lets a switch on with no path stand.
export type ActedWhenProblem = "shape" | "path_required" | "equals_needs_path";

export function actedWhenProblem(
  raw: unknown,
  appointment: AppointmentDeclaration | null,
): ActedWhenProblem | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return "shape";
  const bag = raw as Record<string, unknown>;
  if (Object.keys(bag).some((k) => k !== "path" && k !== "equals"))
    return "shape";
  const path = bag.path;
  const equals = bag.equals;
  if (path !== undefined && path !== "" && !isUsablePath(path)) return "shape";
  if (
    equals !== undefined &&
    (typeof equals !== "string" || equals.length > ACTED_WHEN_EQUALS_MAX)
  )
    return "shape";
  const hasPath = isUsablePath(path);
  if (!hasPath && typeof equals === "string" && equals !== "")
    return "equals_needs_path";
  if (!hasPath && !appointment) return "path_required";
  return null;
}

// The stored shape, trimmed of empty fields. Null for anything `actedWhenProblem` refuses, so a row
// written past the check (straight to the database) excuses nothing.
export function readActedWhen(
  raw: unknown,
  appointment: AppointmentDeclaration | null,
): ActedWhen | null {
  if (raw === null || raw === undefined) return null;
  if (actedWhenProblem(raw, appointment) !== null) return null;
  const bag = raw as Record<string, unknown>;
  return {
    ...(isUsablePath(bag.path) ? { path: bag.path } : {}),
    ...(typeof bag.equals === "string" && bag.equals !== ""
      ? { equals: bag.equals }
      : {}),
  };
}

function scalarText(node: unknown): string | undefined {
  if (typeof node === "string") return node;
  // NOTE: an integer past 2^53 was rounded by the parse, so its text is not the response's.
  if (
    typeof node === "number" &&
    Number.isFinite(node) &&
    (!Number.isInteger(node) || Number.isSafeInteger(node))
  )
    return String(node);
  if (typeof node === "boolean") return String(node);
  return undefined;
}

// Whether a parsed 2xx body proves the call acted. A value that is null or an empty string is not
// there: an API that answers `"id": null` created nothing.
export function bodyShowsActed(
  when: ActedWhen,
  appointment: AppointmentDeclaration | null,
  body: unknown,
): boolean {
  if (appointment && readPath(body, appointment.idPath) === undefined)
    return false;
  if (when.path === undefined) return appointment !== null;
  const node = walkPath(body, when.path);
  if (node === undefined || node === null || node === "") return false;
  if (when.equals === undefined) return true;
  return scalarText(node) === when.equals;
}
