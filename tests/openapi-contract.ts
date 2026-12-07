import { Elysia } from "elysia";
import spec from "../openapi.json";
import { contractChecker } from "./utils/openapi-contract";

// Preloaded for the whole suite (bunfig.toml): every request a test drives through `app.handle()`
// is checked against the published spec, and a 2xx it does not describe fails the test with what
// broke it (tests/utils/openapi-contract.ts). Elysia assigns `handle` per instance in its
// constructor, so a setter on the prototype wraps each app's own as it is created.
const check = contractChecker(spec);

function isJson(contentType: string | null): boolean {
  return (
    !!contentType && /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)
  );
}

type Handle = (request: Request) => Promise<Response>;

function checked(handle: Handle): Handle {
  return async (request) => {
    const response = await handle(request);
    if (response.status < 200 || response.status > 299) return response;
    const contentType = response.headers.get("content-type");
    // only a JSON body is read: a stream (a file, an event stream) is left to the test
    let body: unknown;
    if (isJson(contentType)) {
      const text = await response.clone().text();
      body = text === "" ? undefined : JSON.parse(text);
    } else if (response.body === null) {
      body = undefined;
    }
    const problem = check(
      { method: request.method, pathname: new URL(request.url).pathname },
      {
        status: response.status,
        contentType:
          response.body === null && !contentType ? null : contentType,
        body,
      },
    );
    if (problem)
      throw new Error(
        `openapi contract: ${problem}. Fix the route or its type, or the test's fixture when it is the fixture that is not a real body (then regenerate with \`bun openapi:generate\`).`,
      );
    return response;
  };
}

Object.defineProperty(Elysia.prototype, "handle", {
  configurable: true,
  set(this: Elysia, handle: Handle) {
    Object.defineProperty(this, "handle", {
      value: checked(handle),
      writable: true,
      configurable: true,
    });
  },
});
