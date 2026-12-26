// The single retry of a request whose token the API refused (docs/integrations.md, "Credentials that
// obtain their own token"). Wrapped around a caller's own `fetch`, so its timeout, body cap and
// redirect rule hold over both requests together.

export type FetchCall = (
  ...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

export interface RenewableToken {
  // The token the request was built with.
  token: string;
  // A token other than `rejected`, or null when there is none to be had.
  renew: (rejected: string) => Promise<string | null>;
  // Where a caller that keeps the fetch for long (an MCP client) puts a token it learned elsewhere.
  live?: { token: string };
}

export interface RenewingFetchOptions {
  // Asked after the renewal and before the second request: the guards the first one passed, which a
  // renewal may have outlived. False leaves the 401 as the answer, a throw is the caller's error.
  beforeResend?: (url: string) => Promise<boolean>;
}

// Below this a token could be ordinary text of a body, and is replaced in the headers alone.
const MIN_TEXT_TOKEN_CHARS = 8;

type Spell = (v: string) => string;
const asIs: Spell = (v) => v;
const inJson: Spell = (v) => JSON.stringify(v).slice(1, -1);
const inForm: Spell = (v) => new URLSearchParams([["", v]]).toString().slice(1);

// How a token is written in this body. It depends on where it sits, not on how the old one reads:
// `abc` is spelled the same everywhere, and the `a+b/=` that replaces it is not.
function bodySpelling(headers: Headers): Spell {
  const type = headers.get("content-type") ?? "";
  if (/json/i.test(type)) return inJson;
  return /x-www-form-urlencoded/i.test(type) ? inForm : asIs;
}

function underSignal<T>(
  p: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    p.then(resolve, reject).finally(() =>
      signal.removeEventListener("abort", abort),
    );
  });
}

// A renewal that fails THROWS, as a token that could not be obtained for the first request does: the
// 401 only says the token was refused, and handed on it reads as "this customer is not allowed" to
// contact authorization and as a permanent refusal to a webhook.
export function renewingFetch(
  fetchImpl: FetchCall,
  tokens: RenewableToken[],
  opts: RenewingFetchOptions = {},
): typeof fetch {
  if (tokens.length === 0) return fetchImpl as typeof fetch;
  // What each token is now. A long-lived caller (an MCP client) goes on building requests with the
  // one it was opened with.
  const current = tokens.map((t) => t.live ?? { token: t.token });
  const withCurrent = (
    url: string,
    init: RequestInit | undefined,
    from: string[],
    to: string[],
  ): [string, RequestInit | undefined] => {
    if (from.every((f, i) => f === to[i])) return [url, init];
    const swap = (text: string, read: Spell, write = read, minChars = 0) =>
      from.reduce(
        (acc, f, i) =>
          f.length < minChars
            ? acc
            : acc.replaceAll(read(f), () => write(to[i] as string)),
        text,
      );
    const sent = new Headers(init?.headers);
    // A path is written with encodeURIComponent and a query with `searchParams.set`.
    const inPath = swap(
      url,
      encodeURIComponent,
      undefined,
      MIN_TEXT_TOKEN_CHARS,
    );
    return [
      swap(inPath, inForm, encodeURIComponent, MIN_TEXT_TOKEN_CHARS),
      {
        ...init,
        ...(init?.headers
          ? {
              headers: Object.fromEntries(
                [...sent.entries()].map(([k, v]) => [k, swap(v, asIs)]),
              ),
            }
          : {}),
        ...(typeof init?.body === "string"
          ? {
              body: swap(
                init.body,
                bodySpelling(sent),
                undefined,
                MIN_TEXT_TOKEN_CHARS,
              ),
            }
          : {}),
      },
    ];
  };
  const original = tokens.map((t) => t.token);

  return (async (input: string | URL | Request, init?: RequestInit) => {
    // A Request carries a body that can be read once, so it is never sent twice.
    if (input instanceof Request) return fetchImpl(input, init);
    const used = current.map((c) => c.token);
    const [url, sent] = withCurrent(String(input), init, original, used);
    const res = await fetchImpl(url, sent);
    const replayable = init?.body == null || typeof init.body === "string";
    if (res.status !== 401 || !replayable) return res;
    const fresh = await underSignal(
      Promise.all(
        tokens.map(
          async (t, i) =>
            (await t.renew(used[i] as string)) ?? (used[i] as string),
        ),
      ),
      init?.signal,
    );
    if (fresh.every((f, i) => f === used[i])) return res;
    for (const [i, c] of current.entries()) c.token = fresh[i] as string;
    const [againUrl, again] = withCurrent(String(input), init, original, fresh);
    if (opts.beforeResend && !(await opts.beforeResend(againUrl))) return res;
    await res.body?.cancel().catch(() => undefined);
    return fetchImpl(againUrl, again);
  }) as typeof fetch;
}
