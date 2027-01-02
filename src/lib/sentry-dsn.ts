// Where an error event goes, read out of a DSN (`https://<key>@<host>/<project id>`), which is how
// every service that speaks the Sentry protocol names a project (docs/error-reporting.md).
export interface ErrorDestination {
  // `https://<host>/<optional path>/api/<project id>/envelope/`.
  url: string;
  publicKey: string;
}

const HOW_TO_FIX =
  "Copy the DSN from the project settings of the error service, or leave SENTRY_DSN empty to turn error reporting off.";

// Null when there is no DSN. Anything else that is not one throws, which stops the boot: a typo would
// otherwise leave reporting silently off. The value is never repeated, since it can hold a secret.
export function parseSentryDsn(
  raw: string | undefined,
): ErrorDestination | null {
  const dsn = (raw ?? "").trim();
  if (!dsn) return null;
  const url = URL.canParse(dsn) ? new URL(dsn) : null;
  if (url?.password) {
    throw new Error(
      `SENTRY_DSN carries a secret key (https://<key>:<secret>@<host>/<project id>). Remove the second key: only the public one is needed. ${HOW_TO_FIX}`,
    );
  }
  const project = url?.pathname.match(/^(\/(?:.+\/)?)(\d+)$/);
  if (
    !url ||
    !project ||
    !/^https?:$/.test(url.protocol) ||
    !/^\w+$/.test(url.username)
  ) {
    throw new Error(
      `SENTRY_DSN is not a DSN. It looks like https://<key>@<host>/<project id>. ${HOW_TO_FIX}`,
    );
  }
  return {
    url: `${url.origin}${project[1]}api/${project[2]}/envelope/`,
    publicKey: url.username,
  };
}

// The DSN again, out of what it was read into: it is what the page is handed.
export function dsnOf({ url, publicKey }: ErrorDestination): string {
  const dsn = new URL(url);
  dsn.username = publicKey;
  dsn.pathname = dsn.pathname.replace(/api\/(\d+)\/envelope\/$/, "$1");
  return dsn.href;
}
