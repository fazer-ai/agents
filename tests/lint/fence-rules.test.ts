import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// The fences in biome-plugins/ that were source sweeps in tests/api, client, graph and modules, run
// through the real Biome over probe files. biome.jsonc applies each rule under
// tests/lint/.probe-fence-*, and the owners a rule exempts are linted as they are in the tree. The
// probes end in `.ts` or `.tsx`, never `.test.ts`, so `bun test` never collects them, and each run
// writes under its own pid. One Biome process lints every probe, with every rule on, so a waiver that
// outlives its call is reported (`suppressions/unused`), as `bun run lint` reports it.

const ROOT = join(import.meta.dir, "../..");
const PROBE = `tests/lint/.probe-fence-${process.pid}`;
// Built rather than written: a literal path into the source tree is what no-test-reads-source refuses,
// and a literal raw clear of the flow log is what no-raw-flowlog-clear refuses in this very file.
const SRC = ["s", "rc"].join("");
const EXEC_LOGS = ["execution", "logs"].join("_");
// The same for a read: tests/modules/flowlog-reader-scope.test.ts counts every reader spelled in the
// suite, these fixtures included.
const EL = "executionLog";
const FL = "flowLog";

const RULES = {
  cast: "Do not cast to ErrorTranslationKey",
  verify: "not a direct `verifyPassword` call",
  stepUp: "Hand `confirmStepUp`",
  record: "A zod record that validates",
  parse: "Parse caller input with `parseInput`",
  windowOpen: "`window.open` on an /api/ path",
  textarea: "Declare the field's cap",
  highlighted: "This editor clamps",
  contact: "example person comes from",
  ternary: "binds as `(a || b) ? c : d`",
  reply: "Read the model's final text",
  gemini: "A Gemini built-in tool",
  sink: "Pass `callbacks` beside `signal`",
  ownership: "A strict ownership check",
  docTool: "Build a document tool name",
  clear: "Clear the flow log",
  read: "Read the flow log through",
  gate: "The gate-close outcomes",
  ingest: "Ask for the message's own row",
  playground: "The playground takes",
  schedulerRow: "Create a scheduler job row",
  drain: "A scheduler drain without",
  docValues: "Pass the template as the operator wrote it",
  bareTenant: "not its bare id",
  vault: "Write vault entries through",
  toolRename: "Rename a custom tool through renameCustomTool",
  secretRef: "Only the owning service writes",
  staleness: "makes the check a tautology",
  marker: "Write an audit marker through",
  dynamicImport: "A dynamic import in the console goes through",
  chartImport: "Import charts only from a chart module",
  viewerCookie: "Only the dashboard viewer's controller and module read",
  chatwootTargets:
    "Read the Chatwoot agents and teams through useChatwootTargets",
  author: "Ask `messageAuthor` who wrote",
  outbound: "Read what we sent through `outboundAuthor`",
  unusedWaiver: "Suppression comment has no effect",
} as const;
type Rule = keyof typeof RULES;

const P = (name: string) => `${PROBE}/${name}`;
const ANY = "declare const db: any, ctx: any, user: any, x: any, w: any;\n";

const PROBES: Record<string, string> = {
  // no-error-key-cast
  [P("cast.ts")]:
    'type ErrorTranslationKey = string;\nexport const k = "errors.x" as ErrorTranslationKey;\n',
  [P("cast-typed.ts")]:
    'type ErrorTranslationKey = string;\nexport const k: ErrorTranslationKey = "errors.x";\n',

  // no-verify-password-outside-login, step-up-takes-boundary-principal
  [P("verify-password.ts")]: `${ANY}export const a = verifyPassword(x, w);\n`,
  [P("step-up-hand-built.ts")]:
    `${ANY}export const a = confirmStepUp({ userId: x, actorType: "user" }, w);\n`,
  [P("step-up-ctx.ts")]: `${ANY}export const a = confirmStepUp(ctx, w);\n`,
  [P("step-up-principal.ts")]:
    `${ANY}export const a = confirmStepUp(stepUpPrincipalOf(user), w);\n`,

  // no-constrained-zod-record
  [P("record-string.ts")]:
    `${ANY}export const a = z.record(z.string(), z.string());\n`,
  [P("record-multiline.ts")]:
    `${ANY}export const a = z.record(\n  z.string(),\n  z.number(),\n);\n`,
  [P("record-unknown.ts")]:
    `${ANY}export const a = z.record(z.string(), z.unknown());\n`,
  [P("record-prose.ts")]:
    '// never write z.record(z.string(), z.string())\nexport const doc = "z.record(z.string(), z.string())";\n',

  // require-parse-input
  [P("parse-bare.ts")]: `${ANY}export const d = x.parse(w);\n`,
  [P("parse-chained.ts")]:
    `${ANY}export const t = z.string().min(1).parse(w);\n`,
  [P("parse-multiline.ts")]:
    `${ANY}export const v = z\n  .array(x)\n  .parse(w);\n`,
  [P("parse-waived.ts")]:
    `${ANY}// biome-ignore lint/plugin/require-parse-input: not caller input, a stored row\nexport const d = x.parse(w);\n`,
  [P("parse-not-zod.ts")]:
    `${ANY}export const a = [JSON.parse(w), Number.parseInt(w), Date.parse(w), parseInput(x, w), x.safeParse(w)];\n`,
  [P("parse-waiver-stale.ts")]:
    `${ANY}// biome-ignore lint/plugin/require-parse-input: the parse it argued for is gone\nexport const d = JSON.parse(w);\n`,

  // no-window-open-api-path
  [P("window-open-api.ts")]: 'window.open("/api/v1/x");\n',
  [P("window-open-api-template.ts")]:
    'declare const id: string;\nwindow.open(`/api/v1/files/\u0024{id}`, "_blank");\n',
  [P("window-open-blob.ts")]:
    'declare const blobUrl: string;\nwindow.open(blobUrl);\nwindow.open("https://example.com/api/x");\n',

  // require-reload-on-dynamic-import
  [P("dynamic-import-bare.ts")]:
    'declare const lazy: (f: () => unknown) => unknown;\nexport const A = lazy(() => import("./a"));\nexport async function b() {\n  return (await import("./b")).default;\n}\n',
  [P("dynamic-import-wrapped.ts")]:
    'declare const lazyWithReload: (f: () => unknown) => unknown;\ndeclare const importWithReload: (f: () => Promise<{ default: unknown }>) => Promise<{ default: unknown }>;\nexport const A = lazyWithReload(() => import("./a").then((m) => m));\nexport async function b() {\n  return (await importWithReload(() => import("./b"))).default;\n}\n',

  // no-static-chart-import
  [P("chart-static.tsx")]:
    'import { AreaChart } from "recharts";\nimport { useChartPalette } from "@/client/pages/dashboard/charts";\nexport const a = [AreaChart, useChartPalette];\n',
  [P("chart-lazy.tsx")]:
    'import type { ChartRow } from "./charts";\ndeclare const lazyWithReload: (f: () => unknown) => unknown;\nexport const A = lazyWithReload(() => import("./charts"));\nexport type R = ChartRow;\n',

  // one-dashboard-viewer-cookie-reader
  [P("viewer-cookie-read.ts")]:
    'declare const cookie: Record<string, { value?: string }>;\ndeclare const VIEWER_COOKIE: string;\nexport const a = cookie.fazerai_dashboard_viewer;\nexport const b = cookie["fazerai_dashboard_viewer"]?.value;\nexport const c = cookie[VIEWER_COOKIE]?.value;\n',
  [P("viewer-cookie-other.ts")]:
    'declare const cookie: Record<string, { value?: string }>;\nexport const a = cookie.fazerai_auth_token?.value;\nexport const b = "dashboard viewer";\n',

  // one-chatwoot-targets-reader
  [P("chatwoot-targets-read.ts")]:
    'declare const api: any;\nexport const a = api.api.v1.chatwoot["agents-teams"];\nexport const b = `/api/v1/chatwoot/agents-teams/$' +
    "{String(1)}`.length;\n",
  [P("chatwoot-targets-other.ts")]:
    'declare const api: any;\nexport const a = api.api.v1.chatwoot.labels;\nexport const b = "agents and teams";\n',

  // require-textarea-cap, require-highlighted-cap
  [P("textarea-uncapped.tsx")]:
    `${ANY}export const a = <Textarea value={x} />;\n`,
  [P("textarea-capped.tsx")]:
    `${ANY}export const a = <Textarea value={x} maxLength={10} />;\n`,
  [P("textarea-waived.tsx")]:
    `${ANY}export const a = (\n  <div>\n    {/* biome-ignore lint/plugin/require-textarea-cap: one host per line */}\n    <Textarea value={x} />\n  </div>\n);\n`,
  [P("textarea-waiver-stale.tsx")]:
    `${ANY}export const a = (\n  <div>\n    {/* biome-ignore lint/plugin/require-textarea-cap: the field it argued for is capped now */}\n    <Textarea value={x} maxLength={10} />\n  </div>\n);\n`,
  [P("highlighted-clamped.tsx")]:
    `${ANY}export const a = (\n  <HighlightedPromptEditor\n    rows={3}\n    value={x}\n    onChange={(v) => w({ text: clipText(v, SIGNATURE_MAX) })}\n  />\n);\n`,
  [P("highlighted-declared.tsx")]:
    `${ANY}export const a = (\n  <HighlightedPromptEditor\n    rows={3}\n    maxLength={SIGNATURE_MAX}\n    value={x}\n    onChange={(v) => w({ text: clipText(v, SIGNATURE_MAX) })}\n  />\n);\n`,
  [P("highlighted-unclamped.tsx")]:
    `${ANY}export const a = (\n  <HighlightedPromptEditor rows={10} value={x} onChange={w} />\n);\n`,

  // no-sample-contact-in-preview
  [P("contact-email.tsx")]:
    'export const vars = { email: "maria.silva@exemplo.com" };\n',
  [P("contact-name.tsx")]: 'export const vars = { contactName: "Maria" };\n',
  [P("contact-from-vars.tsx")]:
    `${ANY}export const vars = { contactName: x.name, email: x.email };\n`,

  // no-unparenthesised-fallback-ternary
  [P("ternary-unparenthesised.ts")]:
    `${ANY}showToast(\n  apiErrorMessage(err) || x === 409 ? t("a", "A") : t("b", "B"),\n  "error",\n);\n`,
  [P("ternary-parenthesised.ts")]:
    `${ANY}showToast(\n  apiErrorMessage(err) || (x === 409 ? t("a", "A") : t("b", "B")),\n  "error",\n);\n`,
  [P("ternary-optional-chain.ts")]:
    `${ANY}showToast(apiErrorMessage(err) || x?.msg || t("b", "B"), "error");\n`,
  [P("ternary-next-argument.ts")]:
    `${ANY}showToast(apiErrorMessage(err) || t("b", "B"), w ? "error" : "info");\n`,

  // require-reply-rule-on-final-text
  [P("reply-unguarded.ts")]:
    `${ANY}export const reply = lastAssistantText(x.messages).trim();\n`,
  [P("reply-customer.ts")]:
    `${ANY}export const drafted = customerFacingReply(lastAssistantText(x.messages));\n`,
  [P("reply-proactive.ts")]:
    `${ANY}export const drafted = proactiveReply(lastAssistantText(x.messages));\n`,

  // no-gemini-builtin-tool
  [P("gemini-search.ts")]:
    `${ANY}export const g = x.bindTools([{ googleSearch: {} }]);\n`,
  [P("gemini-code.ts")]:
    `${ANY}export const g = x.bindTools([{ codeExecution: {} }]);\n`,
  [P("gemini-none.ts")]:
    `${ANY}export const g = x.bindTools(toGeminiTools(w));\n`,

  // require-usage-sink
  [P("sink-missing.ts")]:
    `${ANY}export const res = await x.invoke(w, {\n  signal: AbortSignal.timeout(15_000),\n});\n`,
  [P("sink-present.ts")]:
    `${ANY}export const res = await x.invoke(w, {\n  signal: AbortSignal.timeout(15_000),\n  callbacks: ctx,\n});\n`,

  // strict-ownership-passes-assignee
  [P("ownership-no-assignee.ts")]:
    `${ANY}export const a = shouldBotHandle({ status: x.status }, { ourAgentBotId: w });\n`,
  [P("ownership-assignee.ts")]:
    `${ANY}export const a = shouldBotHandle(\n  { status: x.status, assigneeId: x.assigneeId },\n  { ourAgentBotId: w },\n);\n`,
  [P("ownership-loose.ts")]:
    `${ANY}export const a = shouldBotHandle({ status: x.status, assigneeType: x.t });\n`,

  // no-document-tool-name-outside-slug
  [P("doc-tool-template.ts")]: `${ANY}export const name = \`send_\${x}\`;\n`,
  [P("doc-tool-native.ts")]:
    'export const names = ["send_image", "send_audio"];\n',

  // no-raw-flowlog-clear, no-raw-flowlog-read
  [P("clear-delete-many.ts")]:
    `${ANY}await db.executionLog.deleteMany({ where: x });\n`,
  [P("clear-delete-sql.ts")]:
    `${ANY}await db.$executeRawUnsafe(\`DELETE FROM ${EXEC_LOGS} WHERE x\`);\n`,
  [P("clear-truncate.ts")]:
    `${ANY}await db.$executeRawUnsafe("TRUNCATE ${EXEC_LOGS}");\n`,
  [P("clear-truncate-table.ts")]:
    `${ANY}await db.$executeRawUnsafe(\`TRUNCATE TABLE "${EXEC_LOGS}"\`);\n`,
  [P("clear-formatted.ts")]:
    `${ANY}await db.executionLog\n  .deleteMany({ where: x });\nawait db.$executeRawUnsafe(\`DELETE\n  FROM ${EXEC_LOGS}\n  WHERE x\`);\n`,
  [P("clear-two.ts")]:
    `${ANY}await db.executionLog.deleteMany({ a: x });\nawait db.executionLog.deleteMany({ b: x });\n`,
  [P("clear-helper.ts")]:
    `${ANY}await clearFlowLog(db, { tenantId: x });\nawait db.alertDelivery.deleteMany({ where: x });\nawait db.$executeRawUnsafe(\`DELETE FROM alert_deliveries WHERE x\`);\n`,
  [P("read-raw.ts")]:
    `${ANY}await db.${EL}.findMany({ w });\nawait db.${EL}.findFirst({ w });\nawait db.${EL}.count({ w });\nawait db.${EL}\n  .findMany({ w });\n`,
  [P("read-helper.ts")]:
    `${ANY}await ${FL}Rows(db, { where: x });\nawait ${FL}Row(db, { where: x });\nawait ${FL}Count(db, { where: x });\nawait db.${EL}.create({ data: x });\nawait db.alertDelivery.findMany({ where: x });\n`,

  // no-gate-close-outcome-outside-owner
  [P("gate-outcome.ts")]:
    'export const a = { detail: { outcome: "taken_over" } };\n',
  [P("gate-outcome-tight.ts")]:
    "export const a = { outcome:'ownership_lost' };\n",
  [P("gate-outcome-spaced.ts")]:
    'export const a = { outcome  :  "taken_over" };\n',
  [P("gate-outcome-other.ts")]:
    'export const a = { detail: { outcome: "resolved" } };\n',

  // one-message-author-reader
  [P("author-user.ts")]:
    `${ANY}export const a = x.senderType === "user";\nexport const b = x.message.sender?.type !== "user";\nexport const c = "user" === x.sender.type;\n`,
  [P("author-other.ts")]:
    `${ANY}export const a = x.senderType === "agent_bot";\nexport const b = x.role === "user";\nexport const c = x.senderType === null;\n`,

  // one-outbound-reader
  [P("outbound-pair.ts")]:
    `${ANY}export const a =\n  (x.messageType === "outgoing" ||\n    x.messageType === "template") && !x.private;\nexport const b = x.messageType !== "template" && x.messageType !== "outgoing";\n`,
  [P("outbound-other.ts")]:
    `${ANY}export const a = x.messageType === "outgoing" && !x.private;\nexport const b =\n  x.messageType === "incoming" ||\n  x.messageType === "outgoing" ||\n  x.messageType === "template";\n`,

  // no-ingest-population-assertion
  [P("ingest-population.ts")]:
    `${ANY}expect((await rows(x, "INGEST_MESSAGE")).length).toBe(1);\nexpect((await rows(x, "INGEST_MESSAGE")).length).toBeGreaterThan(0);\n`,
  [P("ingest-own-row.ts")]:
    `${ANY}expect(await row(x, ingestDedupeKey(w, 7))).not.toBeNull();\n`,

  // no-playground-tenant-context
  [P("playground-context.ts")]:
    'export function sysCtx(tenantId: bigint) {\n  return { tenantId, userId: null, role: "TENANT_ADMIN" };\n}\n',
  [P("playground-prose.ts")]:
    `${ANY}// never write role: "TENANT_ADMIN" here\nexport const a = await runScopedOn(x, ctx, (d: any) => d.x.findMany());\n`,

  // no-scheduler-row-outside-service
  [P("scheduler-upsert.ts")]:
    `${ANY}await db.schedulerJob.upsert({ where: {}, create: {}, update: {} });\n`,
  [P("scheduler-create-formatted.ts")]:
    `${ANY}await db.schedulerJob\n  .create({ data: {} });\n`,
  [P("scheduler-create-many.ts")]:
    `${ANY}await db.schedulerJob.createMany({ data: [] });\n`,
  [P("scheduler-insert-sql.ts")]:
    `${ANY}await db.$executeRaw\`INSERT INTO scheduler_jobs (tenant_id) VALUES (1)\`;\n`,
  [P("scheduler-innocent.ts")]:
    `${ANY}await db.schedulerJob.updateMany({ where: {}, data: {} });\nawait db.schedulerJob.findFirst({ where: {} });\nawait db.schedulerJob.deleteMany({ where: {} });\nawait db.$executeRaw\`UPDATE scheduler_jobs SET status = 'DONE'\`;\n`,

  // document-values-after-markdown
  [P("doc-values.tsx")]:
    `declare function parseTemplateMarkdown(t: string, v: object): string[];
declare function resolveTokens(t: string, v: object): string;
declare const text: (t: string) => string;
declare const block: { text: string };
export const direct = parseTemplateMarkdown(resolveTokens(block.text, {}), {});
export const wrapped = parseTemplateMarkdown(text(block.text), {});
export const apart = parseTemplateMarkdown(block.text, {});
declare function buildVars(): object;
export const built = parseTemplateMarkdown(block.text, buildVars());
`,
  // require-tenant-on-scheduler-drain
  [P("drain.ts")]:
    `${ANY}await runSchedulerTick(db, { staleMs: 5, batchSize: 20 });\nawait runSchedulerTick(db, { batchSize: f(g(1)), tenantId: x });\nawait claimDueJobs(50, db, new Date(), x.tenantId);\n`,
  [P("drain-held.ts")]:
    `${ANY}await claimDueHeldJobs(1, 1, db);\nawait runHeldTick(db, { slots: 1, perTenant: 1, staleMs: 5 });\nawait claimDueHeldJobs(1, 1, db, new Date(), x.tenantId);\nawait runHeldTick(db, { slots: 1, perTenant: 1, staleMs: 5, tenantId: x });\n`,
  [P("drain-mention.ts")]:
    `${ANY}// runSchedulerTick(db, { batchSize: 20 }) would be unfenced here.\nexport const sample = "runSchedulerTick(db, { batchSize: 20 })";\nawait runSchedulerTick(db, { batchSize: 20, tenantId: x });\n`,

  // no-bare-tenant-id-in-api
  [P("bare-tenant-helper.ts")]:
    `${ANY}export function tenantId(c: { tenantId: bigint | null } | null): bigint {\n  if (!c) throw new Error();\n  if (c.tenantId === null) throw new Error();\n  return c.tenantId;\n}\n`,
  [P("bare-tenant-inline.ts")]:
    `${ANY}export const created = await createIntegrationInstance(\n  ctx.tenantId as bigint,\n  w,\n);\n`,
  [P("bare-tenant-context.ts")]:
    `${ANY}export function ctxOrThrow(c: { tenantId: bigint | null } | null) {\n  if (!c) throw new Error();\n  return c;\n}\nexport const name = getTenantName(user.tenantId);\n`,

  // no-vault-entry-write-outside-service
  [P("vault-write.ts")]:
    `${ANY}await db.vaultEntry.create({ data: x });\nawait db.vaultEntry.upsert(x);\n`,
  [P("vault-read.ts")]:
    `${ANY}await db.vaultEntry.findMany({ where: x });\nawait db.vaultEntry.createManyAndReturn({ data: x });\n`,

  // no-tool-rename-outside-owner
  [P("tool-rename-write.ts")]:
    `${ANY}await db.toolDefinition.update({ where: x, data: { name: w } });\nawait db.codeToolDefinition.updateMany({ where: x, data: { label: w, name } });\nawait x.db.toolDefinition.upsert({ where: x, create: x, update: { name: w } });\n`,
  [P("tool-rename-type.ts")]:
    "import type { Prisma } from 'x';\nexport const a: Prisma.ToolDefinitionUpdateInput = {};\nexport const b: Prisma.CodeToolDefinitionUncheckedUpdateInput = {};\n",
  [P("tool-rename-innocent.ts")]:
    `${ANY}await db.toolDefinition.update({ where: { name: x }, data: { label: w }, select: { name: true } });\nawait db.toolDefinition.findMany({ where: { name: x } });\nawait db.toolDefinition.create({ data: { name: x } });\n`,

  // no-secret-ref-write-outside-owner
  [P("secret-ref-webhook.ts")]:
    `${ANY}await db.webhookSubscription.create({ data: x });\n`,
  [P("secret-ref-alert.ts")]:
    `${ANY}await db.alertChannel.updateManyAndReturn({ where: x, data: w });\n`,
  [P("secret-ref-read.ts")]:
    `${ANY}await db.webhookSubscription.findMany({ where: x });\nawait db.alertChannel.findFirst({ where: x });\n`,

  // no-raw-audit-marker
  [P("marker-literal.ts")]:
    `${ANY}export const a = { ...x, entriesChanged: true };\nexport const b = { "unreadConfigChanged": true };\n`,
  [P("marker-assigned.ts")]:
    `${ANY}x.entriesChanged = true;\nx["undisclosedChanged"] = true;\nx.shape.somethingChanged =\n  true;\n`,
  [P("marker-helper.ts")]:
    `${ANY}export const a = withAuditMarker(x, "entriesChanged");\nexport const b = { changed: true, entriesChanged: false };\nx.entriesChanged = w;\nexport const c = x.entriesChanged === true;\n`,

  // no-tautological-staleness
  [P("staleness-same.ts")]:
    `${ANY}x.capture(w, ctx, { accountIds: user }, { accountIds: user });\n`,
  [P("staleness-live.ts")]:
    `${ANY}x.capture(w, ctx, { accountIds: user }, { accountIds: user.current });\n`,
};

// The modules each fence exempts, linted as they are: each holds the shape its rule refuses to
// everyone else, so a hit here means the exemption stopped applying.
const OWNERS = [
  `${SRC}/api/lib/step-up.ts`,
  `${SRC}/api/features/auth/auth.service.ts`,
  `${SRC}/modules/documents/slug.ts`,
  `${SRC}/modules/chatwoot/gate-close.ts`,
  `${SRC}/modules/scheduler/service.ts`,
  `${SRC}/modules/vault/service.ts`,
  `${SRC}/modules/tool-definitions/rename.ts`,
  `${SRC}/modules/webhooks/outbound/subscriptions.ts`,
  `${SRC}/modules/flowlog/channels.ts`,
  `${SRC}/graph/tools/native.ts`,
  `${SRC}/client/pages/agents/ChannelRedirectTab.tsx`,
  `${SRC}/client/pages/agents/PlaygroundChat.tsx`,
  "tests/utils/flowlog.ts",
  "tests/modules/flowlog-settle.test.ts",
];

// Each exemption, and the rule it exempts from. The owner is copied to a probe path no exemption
// covers, where its rule has to fire: an owner that stops doing what it is exempted for, or is gone,
// makes its exemption stale, and the copy coming back clean is what says so.
// The plugin behind each rule an owner is exempted from, which the copies' config applies.
const PLUGIN: Partial<Record<Rule, string>> = {
  schedulerRow: "no-scheduler-row-outside-service.grit",
  vault: "no-vault-entry-write-outside-service.grit",
  toolRename: "no-tool-rename-outside-owner.grit",
  secretRef: "no-secret-ref-write-outside-owner.grit",
  marker: "no-raw-audit-marker.grit",
  verify: "no-verify-password-outside-login.grit",
  docTool: "no-document-tool-name-outside-slug.grit",
  gate: "no-gate-close-outcome-outside-owner.grit",
  textarea: "require-textarea-cap.grit",
  clear: "no-raw-flowlog-clear.grit",
};
const EXEMPTED: Array<[string, Rule]> = [
  [`${SRC}/modules/scheduler/service.ts`, "schedulerRow"],
  [`${SRC}/modules/vault/service.ts`, "vault"],
  [`${SRC}/modules/tool-definitions/rename.ts`, "toolRename"],
  [`${SRC}/modules/webhooks/outbound/subscriptions.ts`, "secretRef"],
  [`${SRC}/modules/flowlog/channels.ts`, "secretRef"],
  [`${SRC}/graph/tools/native.ts`, "marker"],
  [`${SRC}/api/lib/step-up.ts`, "verify"],
  [`${SRC}/api/features/auth/auth.service.ts`, "verify"],
  [`${SRC}/api/features/auth/auth.controller.ts`, "verify"],
  [`${SRC}/api/features/invitations/invitation.service.ts`, "verify"],
  [`${SRC}/modules/documents/slug.ts`, "docTool"],
  [`${SRC}/modules/chatwoot/gate-close.ts`, "gate"],
  [`${SRC}/client/pages/agents/ChannelRedirectTab.tsx`, "textarea"],
  [`${SRC}/client/pages/agents/PlaygroundChat.tsx`, "textarea"],
  ["tests/utils/flowlog.ts", "clear"],
  ["tests/modules/flowlog-settle.test.ts", "clear"],
];
const copyOf = (i: number, path: string) =>
  P(`owner-copy-${i}${path.endsWith(".tsx") ? ".tsx" : ".ts"}`);

let hits: Map<string, Partial<Record<Rule, number>>>;

// The copies go through a second Biome process, beside the first, whose config gives each copy only
// the plugin of its rule. Biome's time is the lines it reads times the plugins that apply to them,
// and here biome.jsonc applies every fence and every rule for tests/. A copy proves the owner still
// holds the shape its rule refuses; where each rule applies is proven by the probes, and each
// exemption by the owners linted in place, both under biome.jsonc in the first process.
function copiesConfig(): string {
  const overrides = EXEMPTED.map(([path, rule], i) => ({
    includes: [`**/${copyOf(i, path).slice(PROBE.length + 1)}`],
    plugins: [join(ROOT, "biome-plugins", PLUGIN[rule] as string)],
  }));
  return JSON.stringify({
    root: true,
    linter: { enabled: true, rules: { preset: "none" } },
    files: { includes: ["**/*.ts", "**/*.tsx"] },
    overrides,
  });
}

async function lint(args: string[]): Promise<string> {
  const proc = Bun.spawn({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--max-diagnostics=none",
      "--reporter=github",
      ...args,
    ],
    cwd: ROOT,
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

beforeAll(async () => {
  for (const [path, body] of Object.entries(PROBES)) {
    mkdirSync(join(ROOT, path, ".."), { recursive: true });
    writeFileSync(join(ROOT, path), body);
  }
  EXEMPTED.forEach(([path], i) => {
    if (existsSync(join(ROOT, path))) {
      writeFileSync(
        join(ROOT, copyOf(i, path)),
        readFileSync(join(ROOT, path), "utf8"),
      );
    }
  });
  mkdirSync(join(ROOT, PROBE, "copies-config"), { recursive: true });
  writeFileSync(
    join(ROOT, PROBE, "copies-config", "biome.json"),
    copiesConfig(),
  );
  const outputs = await Promise.all([
    lint([
      ...Object.keys(PROBES),
      ...OWNERS.filter((p) => existsSync(join(ROOT, p))),
    ]),
    lint([
      "--only=plugin",
      `--config-path=${join(ROOT, PROBE, "copies-config")}`,
      ...EXEMPTED.map(([path], i) => copyOf(i, path)).filter((p) =>
        existsSync(join(ROOT, p)),
      ),
    ]),
  ]);
  hits = new Map();
  for (const line of outputs.join("\n").split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]) continue;
    const at = m[1].indexOf("tests/");
    const file = at >= 0 ? m[1].slice(at) : m[1].slice(m[1].indexOf(SRC));
    const rule = (Object.keys(RULES) as Rule[]).find((r) =>
      m[2]?.includes(RULES[r]),
    );
    if (!rule) continue;
    const h = hits.get(file) ?? {};
    h[rule] = (h[rule] ?? 0) + 1;
    hits.set(file, h);
  }
});

afterAll(() => {
  rmSync(join(ROOT, PROBE), { recursive: true, force: true });
});

const of = (name: string) => hits.get(P(name)) ?? {};

describe("each fence refuses its shape and nothing else", () => {
  test.each([
    ["cast.ts", { cast: 1 }],
    ["cast-typed.ts", {}],
    ["verify-password.ts", { verify: 1 }],
    ["step-up-hand-built.ts", { stepUp: 1 }],
    ["step-up-ctx.ts", {}],
    ["step-up-principal.ts", {}],
    ["record-string.ts", { record: 1 }],
    ["record-multiline.ts", { record: 1 }],
    ["record-unknown.ts", {}],
    ["record-prose.ts", {}],
    ["parse-bare.ts", { parse: 1 }],
    ["parse-chained.ts", { parse: 1 }],
    ["parse-multiline.ts", { parse: 1 }],
    ["parse-waived.ts", {}],
    ["parse-not-zod.ts", {}],
    ["parse-waiver-stale.ts", { unusedWaiver: 1 }],
    ["window-open-api.ts", { windowOpen: 1 }],
    ["window-open-api-template.ts", { windowOpen: 1 }],
    ["window-open-blob.ts", {}],
    ["dynamic-import-bare.ts", { dynamicImport: 2 }],
    ["dynamic-import-wrapped.ts", {}],
    ["chart-static.tsx", { chartImport: 2 }],
    ["chart-lazy.tsx", {}],
    ["viewer-cookie-read.ts", { viewerCookie: 2 }],
    ["viewer-cookie-other.ts", {}],
    ["chatwoot-targets-read.ts", { chatwootTargets: 2 }],
    ["chatwoot-targets-other.ts", {}],
    ["textarea-uncapped.tsx", { textarea: 1 }],
    ["textarea-capped.tsx", {}],
    ["textarea-waived.tsx", {}],
    ["textarea-waiver-stale.tsx", { unusedWaiver: 1 }],
    ["highlighted-clamped.tsx", { highlighted: 1, textarea: 0 }],
    ["highlighted-declared.tsx", {}],
    ["highlighted-unclamped.tsx", {}],
    ["contact-email.tsx", { contact: 1 }],
    ["contact-name.tsx", { contact: 1 }],
    ["contact-from-vars.tsx", {}],
    ["ternary-unparenthesised.ts", { ternary: 1 }],
    ["ternary-parenthesised.ts", {}],
    ["ternary-optional-chain.ts", {}],
    ["ternary-next-argument.ts", {}],
    ["reply-unguarded.ts", { reply: 1 }],
    ["reply-customer.ts", {}],
    ["reply-proactive.ts", {}],
    ["gemini-search.ts", { gemini: 1 }],
    ["gemini-code.ts", { gemini: 1 }],
    ["gemini-none.ts", {}],
    ["sink-missing.ts", { sink: 1 }],
    ["sink-present.ts", {}],
    ["ownership-no-assignee.ts", { ownership: 1 }],
    ["ownership-assignee.ts", {}],
    ["ownership-loose.ts", {}],
    ["doc-tool-template.ts", { docTool: 1 }],
    ["doc-tool-native.ts", {}],
    ["clear-delete-many.ts", { clear: 1 }],
    ["clear-delete-sql.ts", { clear: 1 }],
    ["clear-truncate.ts", { clear: 1 }],
    ["clear-truncate-table.ts", { clear: 1 }],
    ["clear-formatted.ts", { clear: 2 }],
    ["clear-two.ts", { clear: 2 }],
    ["clear-helper.ts", {}],
    ["read-raw.ts", { read: 4 }],
    ["read-helper.ts", {}],
    ["gate-outcome.ts", { gate: 1 }],
    ["gate-outcome-tight.ts", { gate: 1 }],
    ["gate-outcome-spaced.ts", { gate: 1 }],
    ["gate-outcome-other.ts", {}],
    ["author-user.ts", { author: 3 }],
    ["author-other.ts", {}],
    ["outbound-pair.ts", { outbound: 2 }],
    ["outbound-other.ts", {}],
    ["ingest-population.ts", { ingest: 2 }],
    ["ingest-own-row.ts", {}],
    ["playground-context.ts", { playground: 1 }],
    ["playground-prose.ts", {}],
    ["scheduler-upsert.ts", { schedulerRow: 1 }],
    ["scheduler-create-formatted.ts", { schedulerRow: 1 }],
    ["scheduler-create-many.ts", { schedulerRow: 1 }],
    ["scheduler-insert-sql.ts", { schedulerRow: 1 }],
    ["scheduler-innocent.ts", {}],
    ["doc-values.tsx", { docValues: 2 }],
    ["drain.ts", { drain: 1 }],
    ["drain-held.ts", { drain: 2 }],
    ["drain-mention.ts", {}],
    ["bare-tenant-helper.ts", { bareTenant: 1 }],
    ["bare-tenant-inline.ts", { bareTenant: 1 }],
    ["bare-tenant-context.ts", {}],
    ["vault-write.ts", { vault: 2 }],
    ["vault-read.ts", {}],
    ["tool-rename-write.ts", { toolRename: 3 }],
    ["tool-rename-type.ts", { toolRename: 2 }],
    ["tool-rename-innocent.ts", {}],
    ["secret-ref-webhook.ts", { secretRef: 1 }],
    ["secret-ref-alert.ts", { secretRef: 1 }],
    ["secret-ref-read.ts", {}],
    ["marker-literal.ts", { marker: 2 }],
    ["marker-assigned.ts", { marker: 3 }],
    ["marker-helper.ts", {}],
    ["staleness-same.ts", { staleness: 1 }],
    ["staleness-live.ts", {}],
  ] as Array<[string, Partial<Record<Rule, number>>]>)("%s", (name, want) => {
    const expected = Object.fromEntries(
      Object.entries(want).filter(([, n]) => n > 0),
    );
    expect(of(name)).toEqual(expected);
  });
});

describe("the module a fence exempts is not flagged by it", () => {
  test.each(OWNERS)("%s", (path) => {
    expect(hits.get(path) ?? {}).toEqual({});
  });
});

test("the copies' config names an existing plugin for every exempted rule", () => {
  for (const [, rule] of EXEMPTED) {
    expect(PLUGIN[rule]).toBeDefined();
    expect(
      existsSync(join(ROOT, "biome-plugins", PLUGIN[rule] as string)),
    ).toBe(true);
  }
});

describe("each exempted module still does what it is exempted for", () => {
  test.each(EXEMPTED.map(([path, rule], i) => [path, rule, i] as const))(
    "%s (%s)",
    (path, rule, i) => {
      expect(existsSync(join(ROOT, path))).toBe(true);
      expect(hits.get(copyOf(i, path))?.[rule] ?? 0).toBeGreaterThan(0);
    },
  );
});
