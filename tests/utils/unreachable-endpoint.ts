import net from "node:net";

// The three ways a provider gives no HTTP response at all, each produced for real: a TCP server that
// resets every connection it accepts, a port nothing listens on, and a host that cannot resolve.
export interface UnreachableEndpoints {
  reset: string;
  refused: string;
  dns: string;
  close: () => Promise<void>;
}

export async function startUnreachableEndpoints(): Promise<UnreachableEndpoints> {
  const server = net.createServer((socket) => socket.resetAndDestroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    reset: `http://127.0.0.1:${port}`,
    refused: "http://127.0.0.1:1",
    dns: "http://unreachable-provider.invalid",
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const native = globalThis as unknown as {
  BunFetch: typeof fetch;
  BunHeaders: typeof Headers;
  BunAbortController: typeof AbortController;
};

// Sends every request for one of `hosts` to `target`, path and query kept, so a client built for a
// vendor's fixed host dials the endpoint under test. Patched on `globalThis.fetch`, which the three
// provider SDKs read, and sent through Bun's own fetch (tests/dom-setup.ts keeps it): happy-dom's
// fetch, the global under test, raises errors of another shape than production does. Returns the restore.
export function redirectHosts(hosts: readonly string[], target: string) {
  const original = globalThis.fetch;
  const redirected = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (!hosts.includes(url.hostname)) return original(input, init);
    const to = new URL(target);
    url.protocol = to.protocol;
    url.host = to.host;
    // Bun's fetch refuses happy-dom's AbortSignal and Headers, so both are carried over.
    const abort = new native.BunAbortController();
    const signal = init?.signal;
    if (signal?.aborted) abort.abort(signal.reason);
    signal?.addEventListener("abort", () => abort.abort(signal.reason));
    const headers = new native.BunHeaders();
    for (const [k, v] of new Headers(init?.headers)) headers.set(k, v);
    return native.BunFetch(url.href, {
      method: init?.method,
      body: init?.body,
      headers,
      signal: abort.signal,
    });
  };
  globalThis.fetch = Object.assign(redirected, original) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}
