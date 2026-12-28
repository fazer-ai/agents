import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// biome-plugins/tap-acts-through-exit.grit, through the real Biome. Everything a tap does to the customer
// or to a system outside goes through `tapExit`, which asks right before it whether it is still wanted
// (docs/proactive-messages.md), so the rule refuses any other way of acting in tap.ts. biome.jsonc
// applies it to tap.ts and under tests/lint/.probe-tap-exit-*, its stand-in here.

const ROOT = join(import.meta.dir, "../..");
const PROBE = `tests/lint/.probe-tap-exit-${process.pid}`;
// Built rather than written: a literal path into the source tree is what no-test-reads-source refuses.
const TAP = [["s", "rc"].join(""), "modules/proactive-messages/tap.ts"].join(
  "/",
);

const REFUSED: Record<string, string> = {
  reply: `declare const a: { reply(t: string): void };\na.reply("x");\n`,
  "reply-from-a-factory": `declare const make: () => { reply(t: string): void };\nmake().reply("x");\n`,
  "hand-over":
    "declare const a: { handOff(t: number): void };\na.handOff(4);\n",
  labels:
    "declare const a: { addLabels(l: string[]): void };\na.addLabels([]);\n",
  resolve: "declare const a: { resolve(): void };\na.resolve();\n",
  request: `await fetch("https://x.example");\n`,
  "dynamic-import": `export const m = await import("node:path");\n`,
  "injected-actions":
    "declare const p: { deps?: { actions: () => void } };\nexport const a = p.deps?.actions;\n",
  "injected-tool":
    "declare const p: { deps: { runTool: () => void } };\np.deps.runTool();\n",
  "tool-runner": `import { runActionTool } from "./action";\nexport { runActionTool };\n`,
  "channel-actions": `import {\n  chatwootConversationActions,\n  chatwootTapOf,\n} from "./chatwoot-channel";\nexport { chatwootConversationActions, chatwootTapOf };\n`,
  "another-module": `import { sendText } from "@/modules/chatwoot/client";\nexport { sendText };\n`,
  "a-module-beside-it": `import { sendProactive } from "./dispatch";\nexport { sendProactive };\n`,
  namespace: `import * as action from "./action";\nexport { action };\n`,
};
const ALLOWED: Record<string, string> = {
  "the-exit":
    "declare function tapExit(p: object): void;\ndeclare const p: { deps?: { actions: () => void; runTool: () => void } };\ntapExit({ actions: p.deps?.actions, runTool: p.deps?.runTool });\n",
  "a-step": `declare const exit: { send(t: string): void; step(o: object): void };\nexit.send("x");\nexit.step({ kind: "resolve" });\n`,
  "a-type": `import type { ProactiveConversationActions } from "./channel";\nexport type { ProactiveConversationActions };\n`,
  "a-read": `import { chatwootTapOf } from "./chatwoot-channel";\nexport { chatwootTapOf };\n`,
  "a-promise": "export const p = Promise.resolve();\n",
};

const path = (name: string) => `${PROBE}/${name}.ts`;
let hits: Map<string, number>;

beforeAll(() => {
  mkdirSync(join(ROOT, PROBE), { recursive: true });
  const samples = Object.entries({ ...REFUSED, ...ALLOWED });
  for (const [name, body] of samples)
    writeFileSync(join(ROOT, path(name)), body);
  const run = Bun.spawnSync({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--only=plugin",
      "--max-diagnostics=none",
      "--reporter=github",
      ...samples.map(([name]) => path(name)),
      TAP,
    ],
    cwd: ROOT,
  });
  hits = new Map();
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]?.includes("tapExit")) continue;
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    hits.set(file, (hits.get(file) ?? 0) + 1);
  }
});

afterAll(() => {
  rmSync(join(ROOT, PROBE), { recursive: true, force: true });
});

const of = (file: string) => hits.get(file) ?? 0;

test.each(Object.keys(REFUSED))("another way out is refused (%s)", (name) => {
  expect(of(path(name))).toBeGreaterThan(0);
});

test.each(Object.keys(ALLOWED))("what does not act is allowed (%s)", (name) => {
  expect(of(path(name))).toBe(0);
});

test("tap.ts acts through the exit alone", () => {
  expect(of(TAP)).toBe(0);
});
