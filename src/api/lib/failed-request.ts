import { sessionAccountOf } from "@/api/lib/auth";
import { reportError } from "@/api/lib/error-reporting";
import { AppError } from "@/lib/errors";
import { isOutsideFailure } from "@/lib/outside-failure";

// The report of a request that failed (docs/error-reporting.md), for the handlers of src/app.ts and for
// a response already on its way, whose failure never reaches them. A refusal is no defect, and neither
// is a failure of something outside the app. An error nothing caught does not come through here.
export function reportFailedRequest(
  error: unknown,
  request: Request,
  // As registered, or null when no route matched.
  route: string | null,
): void {
  if (error instanceof AppError && error.statusCode !== 500) return;
  if (isOutsideFailure(error)) return;
  reportError(error, {
    // NOTE: the root of a prefix is registered with a slash at its end.
    route: route?.replace(/(?<=.)\/$/, "") || "unmatched",
    method: request.method,
    account: sessionAccountOf(request),
  });
}
