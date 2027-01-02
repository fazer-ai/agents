import "@/api/lib/error-reporting-start";
import { markOutsideFailure } from "@/lib/outside-failure";

// A process that fails with nobody catching it, with a server holding it alive.
Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
const error = new TypeError(`crash ${process.env.PLANTED}`);
setTimeout(() => {
  if (process.argv[2] === "rejection") Promise.reject(error);
  else if (process.argv[2] === "twice") {
    setTimeout(() => {
      throw new RangeError("the second");
    }, 10);
    throw error;
  } else if (process.argv[2] === "string") throw `crash ${process.env.PLANTED}`;
  else if (process.argv[2] === "outside") throw markOutsideFailure(error);
  else throw error;
}, 10);
