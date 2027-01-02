import type { ErrorEvent } from "@/api/lib/error-event";

// The DOM the suite installs takes over these globals. `Bun.serve` accepts only the native Response,
// and the DOM's fetch asks a server for permission before it posts, which the app's never does.
const native = globalThis as unknown as {
  BunResponse: typeof Response;
  BunFetch: typeof fetch;
  BunAbortSignal: typeof AbortSignal;
};
export const NativeResponse = native.BunResponse;
// Read once, and not as each collector opens: one opened while another is would put the native pair
// back, and leave it to every test file that runs after.
const installed = { fetch: globalThis.fetch, AbortSignal };

// A service of the Sentry protocol, as far as the app can tell: it keeps what arrives, raw and read.
export interface Received {
  path: string;
  auth: string;
  raw: string;
  event: ErrorEvent;
}

export function errorCollector(
  answer: () => Response | Promise<Response> = () => new NativeResponse("{}"),
) {
  const received: Received[] = [];
  globalThis.fetch = native.BunFetch;
  globalThis.AbortSignal = native.BunAbortSignal;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const [, item = "{}", payload = "{}"] = body.split("\n");
      if (JSON.parse(item).type === "event")
        received.push({
          path: new URL(request.url).pathname,
          auth: request.headers.get("x-sentry-auth") ?? "",
          raw: `${JSON.stringify([...request.headers])}\n${body}`,
          event: JSON.parse(payload),
        });
      return answer();
    },
  });
  return {
    received,
    dsn: `http://pubkey@127.0.0.1:${server.port}/1`,
    destination: {
      url: `http://127.0.0.1:${server.port}/api/1/envelope/`,
      publicKey: "pubkey",
    },
    stop: () => {
      Object.assign(globalThis, installed);
      return server.stop(true);
    },
  };
}

// What no event may hold, each in the shape it has in a conversation or a credential.
export const PLANTED = {
  sentence: "quero cancelar o plano da minha filha",
  person: "Marisa Plantada",
  phone: "5511987654321",
  key: "planted-provider-key",
  webhook: "https://hooks.example.com/t/planted-token",
};
export const PLANTED_TEXT = Object.values(PLANTED).join(" | ");

export function plantedIn(raw: string): string[] {
  return Object.values(PLANTED).filter(
    (one) => raw.includes(one) || raw.includes(encodeURIComponent(one)),
  );
}
