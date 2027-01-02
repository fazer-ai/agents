import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CODE_TOOL_CONTEXT_NAMES } from "@/lib/code-tool-vocabulary";
import { BEHAVIOR_PATCH_SHAPE } from "@/modules/agents/settings-schema";
import { documentStarters } from "@/modules/documents/starters";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { buildMcpServer } from "@/modules/mcp/server";

// A tool description is paid for by every client on every session, before it knows whether the
// tool will be used at all; the norm these tests hold is in docs/mcp.md ("What a tool description
// is for"). The ceilings are RATCHETS: raising one is a legitimate decision, not noticing is not.
// The assertions on content pin what must SURVIVE a trim, because a ceiling alone invites cutting
// whatever is easiest rather than whatever is cheapest.

async function listed(): Promise<
  Map<string, { description: string; schema: string }>
> {
  const principal: VerifiedToken = {
    userId: 1n,
    tenantId: 1n,
    role: "TENANT_ADMIN",
    scopes: ["mcp:read", "mcp:write"],
    clientId: "c",
    jti: "j",
  };
  const server = buildMcpServer(principal);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "desc-check", version: "0" });
  await client.connect(clientT);
  const { tools } = await client.listTools();
  await client.close();
  return new Map(
    tools.map((t) => [
      t.name,
      {
        description: t.description ?? "",
        schema: JSON.stringify(t.inputSchema),
      },
    ]),
  );
}

async function descriptions(): Promise<Map<string, string>> {
  return new Map([...(await listed())].map(([n, t]) => [n, t.description]));
}

async function listedFor(scopes: string[]): Promise<Set<string>> {
  const principal: VerifiedToken = {
    userId: 1n,
    tenantId: 1n,
    role: "TENANT_ADMIN",
    scopes,
    clientId: "c",
    jti: "j",
  };
  const server = buildMcpServer(principal);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "scope-check", version: "0" });
  await client.connect(clientT);
  const { tools } = await client.listTools();
  await client.close();
  return new Set(tools.map((t) => t.name));
}

// The scope contract from docs/mcp.md, as a sweep rather than a list of names: everything that only
// READS is visible to a read-only token. As a sweep it also catches a read tool registered in the
// write block by being pasted next to its siblings.
describe("scope contract", () => {
  test("every *_list / *_get / *_schema tool is visible to mcp:read alone", async () => {
    const all = await listedFor(["mcp:read", "mcp:write"]);
    const readOnly = await listedFor(["mcp:read"]);
    const reads = [...all].filter((n) => /(_list|_get|_schema)$/.test(n));
    expect(reads.length).toBeGreaterThan(5);
    expect(reads.filter((n) => !readOnly.has(n))).toEqual([]);
  });

  // `filterScopes` grants exactly the scopes a client asked for, so `mcp:write` without `mcp:read`
  // is a real token. Its write tools point at the two authoring contracts instead of restating the
  // vocabulary and the limits, so those two have to be LISTED for it: a description naming a tool the
  // caller cannot see is worse than the duplication.
  test("a write-only token lists the tools its writes point at", async () => {
    const writeOnly = await listedFor(["mcp:write"]);
    for (const named of ["code_tool_schema", "document_template_schema"]) {
      expect([named, writeOnly.has(named)]).toEqual([named, true]);
    }
    // They stay visible to a reader too, which the sweep above assumes.
    const readOnly = await listedFor(["mcp:read"]);
    for (const named of ["code_tool_schema", "document_template_schema"]) {
      expect([named, readOnly.has(named)]).toEqual([named, true]);
    }
  });

  test("a read-only token sees no write tool", async () => {
    const readOnly = await listedFor(["mcp:read"]);
    expect(
      [...readOnly].filter((n) => /(_set|_create|_update|_delete)$/.test(n)),
    ).toEqual([]);
  });
});

// Headroom is small on purpose, so the next append is a decision. What stays in the prose is only
// what a caller cannot read off the schema or docs/: the rules that REFUSE a call, and the settings
// the write accepts and the runtime then never acts on.
const SETTINGS_DESC_CEILING = 2_000;

// The ratchet follows the content: `tools/list` ships the schema too, so a ceiling on the
// description alone would watch the half that shrank while the shape grew unwatched. Headroom stays
// tighter than one settings block; how a raise is decided (trim first, keep what a caller cannot
// learn by trying, re-measure instead of summing) is in docs/mcp.md, "Full admin surface".
// Includes `monitoring.engine` and the `decisions` block (questions, rules): they are configured only
// through REST and MCP until the console has a screen for them, so their shape has to be in
// tools/list, and `snoozedFollowUp` too (the step shape it shares with `followUp`). Measured at 38_550
// with `calls`, `setLabels.removal`, the writable list, per-kind templates, `customer_choice`, `choiceCheck`; 38_660 with `conversationNotes`; 38_752 with `conversationNotes.errors` and both kinds on one format enum; 36_958 with the dialect and the empty `additionalProperties` left out of every listed schema (src/modules/mcp/tool-listing.ts); 37_891 with `guardrails.factualGrounding`, its descriptions cut to what the schema does not say; 38_005 with its reference bases, published with no description; 38_193 with the rewrite's `reviseWithTools` and `reviseMaxToolCalls`; 38_253 with the cap's range up to the agent's `limits.maxToolCalls`; 38_435 with `observability.fullDetailRetentionDays`; 38_738 with the contact gate rule's `effect`, declared on each top-level shape because the argument parse drops an undeclared key.; 39_231 with `guardrails.turnReview` 40_074 with the turn review's `judge` and `rules` (a rule's four fields); 40_169 with `limits.allowJsonReply`. 40_513 with a follow-up step's own `template`, in both ladders. 40_653 with the grounding reviewer's `scopeGuidance`. 40_981 with `set_conversation_priority` (its guidance key and `setConversationPriority.allowed`). 41_863 with `handoff.destinations`, the closed list of `agent_choice`, and its own `destinationsInstanceId`. 42_104 with the observer's note trigger (`monitoring.notes` and `analysis: notes_only`). 42_111 with the transfer's own template kind, `handoff`, in the per-kind list. 42_255 with `monitoring.attendedBy`. 42_984 with a turn rule's `unlessTools`, the product's tools a rule may name, and the single-tool `unlessTool` kept beside it. 43_153 re-measured on the tree that carries both `monitoring.transcript` and `followUpModel` (the follow-up turns' own model, the four fields of `choiceCheck` with no description): each fit the headroom alone, together they did not, and neither restates the schema. 43_231 with the `quote_message` native in the tool-name enums. 43_496 with `kanban.requireBasis`. 43_930 with `availability.outOfHoursAction` and `outOfHoursUnconfirmed`. 44_107 with `readReceipt`.
const SETTINGS_SCHEMA_CEILING = 44_107;

describe("MCP tool descriptions", () => {
  test("agent_settings_set stays under its ceiling", async () => {
    const d = (await descriptions()).get("agent_settings_set");
    expect(d).toBeDefined();
    expect((d as string).length).toBeLessThanOrEqual(SETTINGS_DESC_CEILING);
  });

  // The half a caller cannot recover from the schema: the rules that REFUSE a call, and the settings
  // the write accepts and the runtime never acts on. Trimming them costs a failure the caller cannot
  // diagnose.
  test("the rules that refuse a call survive the trim", async () => {
    const d = (await descriptions()).get("agent_settings_set") as string;
    // NOTE: the patch is merged, not a replacement, and the difference is the caller's whole mental model.
    expect(d).toContain("PARTIAL patch MERGED");
    // NOTE: nothing is written unless dry_run is turned off.
    expect(d).toContain("dry_run");
    // NOTE: a model id and a key belong to the vendor they were picked from, and this one is NOT a
    // refusal: resolveNormalizeModel decides it at READ time (`override_without_provider`), so the
    // write succeeds and the rewrite silently never runs, which a caller cannot find out by trying.
    expect(d).toContain("stored without complaint and the rewrite NEVER RUNS");
    // NOTE: over-long operator text is refused rather than silently shortened.
    expect(d).toContain("refused, not trimmed");
    // NOTE: a credential travels as a name or a stable ref, never as a secret.
    expect(d).toContain("NAME or a stable vault:<id>");
    // NOTE: the same read-time outcome on the summariser: an attendance ends and nothing is written,
    // so the thread stays raw. Asserted apart from the tts clause it shares a sentence with, because a
    // trim that keeps one and drops the other reads as a smaller edit than it is.
    expect(d).toContain(
      "stops the SUMMARISER instead and the thread stays raw",
    );
  });

  test("agent_settings_set stays under its schema ceiling", async () => {
    const t = (await listed()).get("agent_settings_set");
    expect(t).toBeDefined();
    expect((t as { schema: string }).schema.length).toBeLessThanOrEqual(
      SETTINGS_SCHEMA_CEILING,
    );
  });

  // The two move together, or the maintenance doubles instead of halving: a field the schema
  // declares and the paragraph repeats is a second copy that drifts silently. Only camelCase names
  // are checked: they cannot appear in prose by accident, unlike "mode" or "model".
  test("the description does not restate what the schema declares", async () => {
    const declared = new Set<string>();
    for (const key of Object.keys(BEHAVIOR_PATCH_SHAPE)) {
      const block =
        BEHAVIOR_PATCH_SHAPE[key as keyof typeof BEHAVIOR_PATCH_SHAPE].unwrap();
      for (const field of Object.keys(block.shape)) declared.add(field);
    }
    // The names a REFUSAL rule has to spell out. They are in the description because of what
    // happens to the call, not because of what shape the field has.
    const namedByARule = new Set([
      "credentialRef",
      "normalizeProvider",
      "normalizeModel",
      "normalizeCredentialRef",
      "awayMessage",
      "extractionPrompt",
    ]);
    const d = (await descriptions()).get("agent_settings_set") as string;
    const restated = [...declared]
      .filter((f) => /[a-z][A-Z]/.test(f) && !namedByARule.has(f))
      .filter((f) => d.includes(f));
    expect(restated).toEqual([]);
  });

  // The trade `code_tool_schema` exists to make: `code_tool_create` names the schema tool and
  // enumerates none of the vocabulary, so a session does not pay for two copies that can disagree. A
  // ceiling would not catch a regression (it is an upper bound and the payload has room), so the rule
  // is asserted by name.
  test("code_tool_create points at the schema instead of restating it", async () => {
    const d = (await descriptions()).get("code_tool_create");
    expect(d).toBeDefined();
    const desc = d as string;
    expect(desc).toContain("code_tool_schema");
    // NOTE: the context vocabulary, the limits and the failure semantics are the schema tool's to serve.
    for (const restated of CODE_TOOL_CONTEXT_NAMES) {
      expect([restated, desc.includes(restated)]).toEqual([restated, false]);
    }
    for (const restated of ["TIMEZONE", "NOW_LOCAL", "1000 ms", "32 MB"]) {
      expect([restated, desc.includes(restated)]).toEqual([restated, false]);
    }
  });

  // What a trim of integration_create must keep: the pointer that sends a caller looking for a
  // payment gateway to the GENERIC catalog entry (which carries the config keys), and the rules that
  // refuse or change the call.
  test("integration_create keeps the GENERIC pointer and its rules through a trim", async () => {
    const d = (await descriptions()).get("integration_create") as string;
    for (const kept of [
      "integration_catalog",
      "GENERIC",
      "payment gateways",
      "vault entry NAMES",
      "not returned",
      "dry_run is false",
    ]) {
      expect([kept, d.includes(kept)]).toEqual([kept, true]);
    }
  });

  // The Free tree lists 30 fewer tools than Full and Pro, so a total measured on Full would leave the
  // Free fence thousands of characters loose: each total has its own figure there, measured on that
  // tree with the same principal (34_042 and 72_115; 72_207 with the critical list, `criticalSubjects`,
  // on occurrences_set; 73_140 with `guardrails.factualGrounding`; 73_254 with its reference bases;
  // 73_442 with the rewrite's `reviseWithTools` and `reviseMaxToolCalls`; 73_502 with the cap's range up
  // to `limits.maxToolCalls`; 73_684 with `observability.fullDetailRetentionDays`; 73_987 with the contact gate rule's `effect`;
  // 74_137 with `exclude_events` on the alert channel writes; 74_221 with the tenant's Langfuse 76_889 with the grounding reviewer's `scopeGuidance`.
  // `sample_rate`; 74_270 with `until` and `tz` on metrics_timeseries; plus the 485 of `guardrails.turnReview` measured on Full). Plus the 847 of the turn review's `judge` and `rules`, measured on Full, and 75_701 with `limits.allowJsonReply`. Plus the 704 of `sensitive` on the four HTTP and code tool writes, measured on Full. Plus the 344 of a follow-up step's own `template`, measured on Full. Plus the 328 of `set_conversation_priority`, measured on Full. Plus the 740 of `handoff.destinations`, measured on Full. Plus the 241 of the observer's note trigger, measured on Full. Plus the 7 of the `handoff` template kind. 78_491 with `monitoring.attendedBy`. 79_220 with a turn rule's `unlessTools`. 79_429 with `monitoring.transcript`. Plus the 443 of `followUpModel`, measured on Full. Plus the `quote_message` native in the tool-name enums. 35_050 and 82_190 with the six proactive_message_* tools. Plus the 113 and 1_584 of an option's fixed action (`behavior: "action"` and its `action` settings, on the create and the update) and the taps on the dispatches, measured on Full. Plus the 162 and 434 of `headers` on webhook_create and _update. Plus the 1_158 of an action's `retry` and `on_failure`, measured on Full. 85_617 with `kanban.requireBasis`, measured on the Free tree. Plus webhook_resume and the retry limits of the webhook writes, measured on the Free tree. 37_519 and 89_286 with the nine data_table_* tools. 37_991 and 90_106 with data_table_import and data_table_export. 38_359 and 90_821 with data_table_query, the table grant and confirm_in_use. 91_497 with the `keys` of a row write, a column's null id, the `revision` a data loss is accepted at and the ids in confirm_in_use. 38_489 with what agent_update, agent_delete and inbox_bind do to the conversations in progress. 38_893 and 91_987 with the credential that obtains its own token on credential_create and vault_list. 92_421 with `availability.outOfHoursAction` and `outOfHoursUnconfirmed`, measured on the Free tree. 92_471 with `text` on proactive_message_create and _update. Plus the 400 and 313 of integration_switch and the second calendar type. 92_955 with `readReceipt`. 39_635 and 93_394 with conversation_handover and its options.
  const totals = { desc: 39_635, schema: 93_394 };

  // The whole tools/list payload, description and schema, is published on every session before a
  // client knows whether any of it is used. A ceiling on one tool's schema lets a second heavy schema
  // land anywhere else and pass, so the totals are ratcheted too, with headroom smaller than one
  // substantial tool. How a raise is decided: docs/mcp.md, "Full admin surface".
  test("the whole tools/list payload stays under its ceiling", async () => {
    const all = await listed();
    let desc = 0;
    let schema = 0;
    for (const t of all.values()) {
      desc += t.description.length;
      schema += t.schema.length;
    }
    // Measured at 36_777 on the tree that ships, the dashboard, occurrence, voice and client channel
    // tools included, each cut to the sentence a caller cannot learn by trying (the raises are in git).
    expect(desc).toBeLessThanOrEqual(totals.desc);
    // Measured at 82_062 with the agent_settings_set additions (limits, follow-ups, other inboxes,
    // guardrails, tts), the document, proactive_breaker, voice and dashboard tools, and the client
    // channel SDK's app tools (74_540 on the Free tree before the SDK); 84_599 with the
    // dashboard_embed_link tools and the label settings; 87_056 with the occurrence tools; 88_026
    // with the four occurrence monitor tools and `monitor_id` on the four occurrence tools; 88_157
    // with the hold and how long a theme stays new on occurrences_set, two settings of the monitor;
    // 88_437 with occurrence_flag_episodes_list, the flag history, a read no other tool does;
    // 89_036 with dashboard_theme_conversations and dashboard_embed_link_update, 89_958 alert urls, `customer_choice` and `choiceCheck`; 90_099 with `conversationNotes`; 90_191 with `conversationNotes.errors` and both kinds on one format enum; 79_089 with the dialect and the empty `additionalProperties` left out of every listed schema; 92_037 with `text` on proactive_message_create and _update, the message of an inbox that takes no template.
    expect(schema).toBeLessThanOrEqual(totals.schema);
  });

  // Why the document write tools declare `blocks`/`fields` as loose arrays and put the vocabulary in
  // document_template_schema instead: a six-variant discriminated union publishes as JSON Schema by
  // inlining every variant, about 3.2k characters PER TOOL, on both the create and the update. That
  // trade is part of why the totals above are where they are, so it is asserted here. Measured at
  // 1_040 once next_number and approval_ttl_hours declared their ranges, 910 without the dialect and the
  // empty `additionalProperties`.
  test("the document write tools keep their schemas compact", async () => {
    const all = await listed();
    for (const name of [
      "document_template_create",
      "document_template_update",
    ]) {
      const t = all.get(name);
      expect(t).toBeDefined();
      expect((t as { schema: string }).schema.length).toBeLessThanOrEqual(970);
    }
  });

  // The norm is about WHERE content lives, not about length, so the check that matters for the
  // other tools is that none of them grew a second offender while nobody was counting.
  test("no other description is anywhere near that size", async () => {
    const all = await descriptions();
    const others = [...all]
      .filter(([name]) => name !== "agent_settings_set")
      .map(([name, d]) => ({ name, len: d.length }))
      .sort((a, b) => b.len - a.len);
    expect(others[0]?.len).toBeLessThanOrEqual(1500);
  });
});

// The two tools that name the starters enumerate them, so a starter added to the table has to reach
// both: a model reading an older list never learns the new key exists. Read off the parenthesised
// list itself, since a key can also be an ordinary word elsewhere in the text ("a blank space").
describe("the starter list in tool descriptions", () => {
  test("names every starter key", async () => {
    const all = await descriptions();
    const keys = documentStarters("pt-BR").map((s) => s.key);
    const lists: Record<string, RegExp> = {
      document_starters_list: /templates \(([^)]*)\)/,
      document_template_create: /`starter` \(([^)]*)\)/,
    };
    for (const [tool, shape] of Object.entries(lists)) {
      const list = shape.exec(all.get(tool) ?? "")?.[1] ?? "";
      const named = new Set(list.match(/[a-z_]+/g) ?? []);
      const missing = keys.filter((k) => !named.has(k));
      expect(`${tool}: ${missing.join(",")}`).toBe(`${tool}: `);
    }
  });
});
