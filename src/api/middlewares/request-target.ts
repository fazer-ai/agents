// Refuses a request whose target `new URL` cannot parse (HTTP/1.1 with an empty `Host` is the
// reproducible one) before any other hook reads `request.url`, so the hooks and handlers after it
// can parse the URL without a guard of their own. A malformed target is the client's error: a 400,
// and a warn line that names only the method, since a credential can sit anywhere in a target the
// parser rejected. Registered right after helmet, which reads no URL, so the refusal still carries
// the security headers.
import Elysia from "elysia";
import { getLocaleFromHeader, translateWithLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";

export const requestTargetGuard = new Elysia({
  name: "request-target",
}).onRequest(({ request }) => {
  if (URL.canParse(request.url)) return;
  logger.warn("%s refused: unparsable request target", request.method);
  return Response.json(
    {
      error: translateWithLocale(
        getLocaleFromHeader(request.headers.get("accept-language")),
        "errors.invalidRequest",
        "The request is not valid.",
      ),
    },
    { status: 400 },
  );
});
