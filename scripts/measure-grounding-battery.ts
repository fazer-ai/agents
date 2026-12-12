// Battery for the factual-grounding reviewer: drives the production `reviewGrounding` with a real
// model over tests/fixtures/grounding/false-positive-patterns.ts and prints false positives and
// misses per pattern; a review that fails counts apart, never as clean. The reviewer is not
// deterministic (the model factory drops temperature 0 for a reasoning model such as gpt-5.6-luna),
// so compare runs of the same model and repetitions, and read one or two reviews as noise. --only
// ch1,on3 runs a subset; --json prints each review as a JSON line and the summary on stderr.
//
//   OPENAI_API_KEY=... bun scripts/measure-grounding-battery.ts --model gpt-5.6-luna --reps 3

import { verdictAskMode } from "@/graph/model-config";
import { createChatModel } from "@/graph/models";
import { reviewGrounding } from "@/modules/guardrails/grounding";
import {
  GROUNDING_BATTERY,
  type GroundingBatteryCase,
} from "../tests/fixtures/grounding/false-positive-patterns";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1]
    ? (process.argv[i + 1] as string)
    : fallback;
}

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  console.error("OPENAI_API_KEY is required");
  process.exit(2);
}
const modelId = arg("model", "gpt-5.6-luna");
const reps = Number(arg("reps", "3"));
const only = arg("only", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const asJson = process.argv.includes("--json");
const cases = only.length
  ? GROUNDING_BATTERY.filter((c) => only.includes(c.id))
  : GROUNDING_BATTERY;

const model = createChatModel({
  provider: "openai",
  model: modelId,
  apiKey,
  temperature: 0,
});
const mode = verdictAskMode("openai");

interface Run {
  c: GroundingBatteryCase;
  violated: boolean;
  error?: string;
}

const runs: Run[] = [];
const jobs = cases.flatMap((c) =>
  Array.from({ length: reps }, (_, rep) => async () => {
    const v = await reviewGrounding(model, c.input, mode);
    runs.push({ c, violated: v.violated, error: v.error });
    if (asJson)
      console.log(
        JSON.stringify({
          id: c.id,
          rep: rep + 1,
          expected: c.expected,
          violated: v.violated,
          error: v.error,
          claims: v.claims,
        }),
      );
  }),
);
let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < jobs.length) await jobs[next++]?.();
  }),
);

// With --json, stdout is JSON lines only.
const say = asJson ? console.error : console.log;
const ok = runs.filter((r) => !r.error);
const fp = (rs: Run[]) =>
  rs.filter((r) => r.c.expected === "clean" && r.violated).length;
const missed = (rs: Run[]) =>
  rs.filter((r) => r.c.expected === "violated" && !r.violated).length;
const count = (rs: Run[], e: "clean" | "violated") =>
  rs.filter((r) => r.c.expected === e).length;

say(
  `model ${modelId}, ${reps} repetitions, ${runs.length} reviews, ${runs.length - ok.length} failed`,
);
say("pattern\tfalse positives\tmissed");
for (const p of [...new Set(cases.map((c) => c.pattern))]) {
  const rs = ok.filter((r) => r.c.pattern === p);
  say(
    `${p}\t${fp(rs)}/${count(rs, "clean")}\t${missed(rs)}/${count(rs, "violated")}`,
  );
}
say(
  `total\t${fp(ok)}/${count(ok, "clean")}\t${missed(ok)}/${count(ok, "violated")}`,
);
for (const c of cases) {
  const rs = ok.filter((r) => r.c.id === c.id);
  const wrong = rs.filter((r) => r.violated !== (c.expected === "violated"));
  if (wrong.length)
    say(`  ${c.id} (${c.expected}): wrong in ${wrong.length}/${rs.length}`);
}
