import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/lib/tenancy";
import { runScopedOn } from "@/lib/tenancy";
import { exportAgent, importAgent } from "@/modules/agents/transfer";
import {
  codeToolReferences,
  createCodeTool,
  deleteCodeTool,
  getCodeTool,
  LIST_SELECT,
  listCodeTools,
  updateCodeTool,
} from "@/modules/code-tools/service";
import { documentStarter } from "@/modules/documents/starters";
import {
  createDocumentTemplate,
  documentTemplateWriteProblem,
  updateDocumentTemplate,
} from "@/modules/documents/templates";
import { lockToolNames } from "@/modules/tool-definitions/namespace";
import { createToolDefinition } from "@/modules/tool-definitions/service";
import { dbProbeFailed } from "@/tests/db-gate";
import { blockedByChain, waitUntilBlocked } from "@/tests/utils/pg-waits";
import { until } from "@/tests/utils/poll";

// The operator-authored code tool's service: the row is the operator's, invalid code SAVES with a
// warning, one name namespace with HTTP tools and natives, and the audit trail carries the shape
// without the body.

const appUrl = process.env.TEST_APP_DATABASE_URL;
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
let app: PrismaClient | undefined;
if (appUrl && suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    await app.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const appDb = app as PrismaClient;
const suDb = su as PrismaClient;

let tenantId = 0n;
let otherTenantId = 0n;
const ctx = (t = tenantId): TenantContext => ({
  tenantId: t,
  userId: null,
  role: "TENANT_ADMIN",
});

const VALID = {
  name: "validar_cpf",
  label: "Validar CPF",
  description: "Valida um CPF informado pelo cliente.",
  inputSchema: { cpf: { type: "string", required: true } },
  code: "return validateCpf(input.cpf)",
};

async function refusal(p: Promise<unknown>): Promise<AppError | null> {
  return p.then(
    () => null,
    (e: unknown) => (e instanceof AppError ? e : null),
  );
}

describe.skipIf(!dbUp)("code tools service", () => {
  beforeAll(async () => {
    const t = await suDb.tenant.create({
      data: { name: "code-tools", slug: `code-tools-${process.pid}` },
    });
    tenantId = t.id;
    const o = await suDb.tenant.create({
      data: { name: "code-tools-b", slug: `code-tools-b-${process.pid}` },
    });
    otherTenantId = o.id;
  });

  afterAll(async () => {
    if (dbUp && tenantId) {
      for (const id of [tenantId, otherTenantId]) {
        await suDb.$executeRaw`DELETE FROM audit_logs WHERE tenant_id = ${id}`;
        await suDb.$executeRaw`DELETE FROM tenants WHERE id = ${id}`;
      }
    }
    await su?.$disconnect();
    await app?.$disconnect();
  });

  test("create, list, get, update and delete round-trip, with no warning for a body that parses", async () => {
    const { tool, warnings } = await createCodeTool(ctx(), VALID, appDb);
    expect(warnings).toEqual([]);
    expect(tool).toMatchObject({
      name: "validar_cpf",
      label: "Validar CPF",
      enabled: true,
      inputSchema: { cpf: { type: "string", required: true } },
      code: VALID.code,
    });
    expect((await listCodeTools(ctx(), appDb)).map((t) => t.name)).toEqual([
      "validar_cpf",
    ]);
    expect((await getCodeTool(ctx(), BigInt(tool.id), appDb)).id).toBe(tool.id);
    const updated = await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { label: "Validar CPF v2", enabled: false },
      appDb,
    );
    expect(updated.tool).toMatchObject({
      label: "Validar CPF v2",
      enabled: false,
    });
    expect(updated.warnings).toEqual([]);
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
    expect(await listCodeTools(ctx(), appDb)).toEqual([]);
    expect(
      (await refusal(getCodeTool(ctx(), BigInt(tool.id), appDb)))
        ?.translationKey,
    ).toBe("errors.codeToolNotFound");
  });

  test("invalid code SAVES, and the warning names the line; a body with no return is warned too", async () => {
    const { tool, warnings } = await createCodeTool(
      ctx(),
      { ...VALID, name: "quebrado", code: "const a = 1;\nreturn input.cpf." },
      appDb,
    );
    expect(warnings).toEqual([
      { kind: "syntax", line: 2, column: 17, message: expect.any(String) },
    ]);
    expect(tool.code).toBe("const a = 1;\nreturn input.cpf.");
    const patched = await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { code: "const x = validateCpf(input.cpf);" },
      appDb,
    );
    expect(patched.warnings).toEqual([{ kind: "noReturn" }]);
    // A patch that leaves the code alone answers no warning about it.
    const relabeled = await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { label: "Ainda quebrado" },
      appDb,
    );
    expect(relabeled.warnings).toEqual([]);
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
  });

  test("the namespace is four kinds: RAG's names and a document's send_<slug> are taken too, both ways", async () => {
    // `dropDuplicateToolNames` decides by ASSEMBLY ORDER, and both of these are built before either
    // tool table — so the tool under the shared name exists in the console, is granted, and never
    // reaches the model. Knowable when it is written, so refused there.
    const rag = await refusal(
      createCodeTool(ctx(), { ...VALID, name: "search_knowledge" }, appDb),
    );
    expect(rag?.translationKey).toBe("errors.toolNameReserved");
    const ragHttp = await refusal(
      createToolDefinition(
        ctx(),
        {
          name: "suggest_kb_entry",
          label: "Sugerir",
          urlTemplate: "https://example.com/x",
          allowedHosts: ["example.com"],
        } as never,
        appDb,
      ),
    );
    expect(ragHttp?.translationKey).toBe("errors.toolNameReserved");

    await suDb.documentTemplate.create({
      data: {
        tenantId,
        name: "Orçamento",
        slug: "orcamento",
        blocks: [],
        fields: [],
        style: {},
      },
    });
    const onDocument = await refusal(
      createCodeTool(ctx(), { ...VALID, name: "send_orcamento" }, appDb),
    );
    expect(onDocument?.translationKey).toBe("errors.codeToolNameTaken");
    await suDb.documentTemplate.deleteMany({ where: { tenantId } });

    // ...and the reverse: a template whose slug would produce a name a code tool holds.
    const { tool } = await createCodeTool(
      ctx(),
      { ...VALID, name: "send_recibo" },
      appDb,
    );
    const starter = documentStarter("quote", "pt-BR");
    if (!starter) throw new Error("no starter");
    const reverse = await refusal(
      createDocumentTemplate(
        ctx(),
        {
          name: "Recibo",
          slug: "recibo",
          blocks: starter.blocks,
          fields: starter.fields,
          style: starter.style,
        } as never,
        appDb,
      ),
    );
    expect(reverse?.translationKey).toBe("errors.documentToolNameTaken");

    // The same question on the UPDATE door: a rename onto a slug whose tool name is taken. The
    // create and the update reach the row through different code, so each has to ask.
    const free = await createDocumentTemplate(
      ctx(),
      {
        name: "Livre",
        slug: "livre",
        blocks: starter.blocks,
        fields: starter.fields,
        style: starter.style,
      } as never,
      appDb,
    );
    const renamed = await refusal(
      updateDocumentTemplate(ctx(), BigInt(free.id), { slug: "recibo" }, appDb),
    );
    expect(renamed?.translationKey).toBe("errors.documentToolNameTaken");
    await suDb.documentTemplate.deleteMany({ where: { tenantId } });
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
  });

  test("one namespace: a native name, an HTTP tool's name, and the reverse, are refused on the name", async () => {
    const native = await refusal(
      createCodeTool(ctx(), { ...VALID, name: "calculator" }, appDb),
    );
    expect(native?.translationKey).toBe("errors.toolNameReserved");
    expect(native?.field).toBe("name");

    await createToolDefinition(
      ctx(),
      {
        name: "consultar_pedido",
        label: "Consultar pedido",
        urlTemplate: "https://example.com/x",
        allowedHosts: ["example.com"],
      } as never,
      appDb,
    );
    const taken = await refusal(
      createCodeTool(ctx(), { ...VALID, name: "consultar_pedido" }, appDb),
    );
    expect(taken?.translationKey).toBe("errors.codeToolNameTaken");
    expect(taken?.statusCode).toBe(409);

    const { tool } = await createCodeTool(ctx(), VALID, appDb);
    const reverse = await refusal(
      createToolDefinition(
        ctx(),
        {
          name: "validar_cpf",
          label: "Validar CPF",
          urlTemplate: "https://example.com/x",
          allowedHosts: ["example.com"],
        } as never,
        appDb,
      ),
    );
    expect(reverse?.translationKey).toBe("errors.toolNameTaken");
    // Renaming onto itself is fine; onto the HTTP tool is not.
    await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { name: "validar_cpf" },
      appDb,
    );
    const rename = await refusal(
      updateCodeTool(
        ctx(),
        BigInt(tool.id),
        { name: "consultar_pedido" },
        appDb,
      ),
    );
    expect(rename?.translationKey).toBe("errors.codeToolNameTaken");
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
    await suDb.toolDefinition.deleteMany({ where: { tenantId } });
  });

  test("every writer of a tool name queues behind one lock, the import included", async () => {
    // The namespace spans two tables, so no unique index covers it: under READ COMMITTED both writes
    // can read a free name and insert, and `dropDuplicateToolNames` then picks the tool at assembly with a
    // flow-log line as the only trace. Both `assertNameFree`s take the same transaction lock first
    // (src/modules/tool-definitions/namespace.ts). Held rather than raced, because two concurrent
    // creates usually serialize on the pool and would pass with no lock: the first transaction holds the
    // lock, and the second create showing up parked behind it, not done, is the proof.
    const name = "corrida_de_nome";
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = runScopedOn(suDb, ctx(), async (db) => {
      await lockToolNames(db);
      const [me] = await db.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid`;
      locked.resolve(me?.pid ?? -1);
      await release.promise;
    });
    let created = false;
    try {
      const holderPid = await locked.promise;
      // Started after the holder has the lock: it has to park behind it, not finish beside it.
      const creating = createCodeTool(ctx(), { ...VALID, name }, appDb).finally(
        () => {
          created = true;
        },
      );
      creating.catch(() => {});
      await until(
        "the create parked behind the names lock, or done without it",
        async () => created || (await blockedByChain(suDb, holderPid)) >= 1,
      );
      expect(created).toBe(false);
      release.resolve();
      await creating;
    } finally {
      release.resolve();
      await holder;
    }
    // Once it is the owner, the other table's write is refused on the name.
    const taken = await refusal(
      createToolDefinition(
        ctx(),
        {
          name,
          label: "Corrida",
          urlTemplate: "https://example.com/x",
          allowedHosts: ["example.com"],
        } as never,
        appDb,
      ),
    );
    expect(taken?.translationKey).toBe("errors.toolNameTaken");
    await suDb.codeToolDefinition.deleteMany({ where: { tenantId } });
  });

  // The import writes past both services, so it is asked the same question: it takes the lock
  // before its own pre-check, and cannot be inside one while a create is. Proved by holding the lock
  // and asking Postgres whether the import is parked behind it.
  test("an agent import queues behind the same tool-name lock", async () => {
    const agent = await suDb.agent.create({
      data: { tenantId, name: "Importada", systemPrompt: "x" },
      select: { id: true },
    });
    const doc = await exportAgent(ctx(), agent.id, appDb, {
      includeComponents: true,
    });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let announce!: (pid: number) => void;
    const gotIt = new Promise<number>((r) => {
      announce = r;
    });
    // The holder stays open until the import is seen parked, so its lifetime is the rendezvous, not
    // a request's: on the default 5 s budget an import slow to reach the lock expires the HOLDER,
    // and the test fails on its commit instead of saying whether the import queued. Its budget is
    // the wait's own, which `waitUntilBlocked` bounds well inside it.
    const holding = runScopedOn(
      suDb,
      ctx(),
      async (db) => {
        await lockToolNames(db);
        const [me] = await db.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid()::int AS pid`;
        announce(me?.pid as number);
        await held;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    const holder = await gotIt;
    const importing = importAgent(ctx(), doc, appDb);
    let blockedAt = -1;
    try {
      blockedAt = await waitUntilBlocked(suDb, holder, 1);
    } finally {
      release();
      // Both settle before anything is asserted, so a failure names its cause and no import is still
      // writing when the file's cleanup deletes the tenant.
      const [holderResult, imported] = await Promise.allSettled([
        holding,
        importing,
      ]);
      expect(holderResult.status).toBe("fulfilled");
      expect(imported.status).toBe("fulfilled");
    }
    expect(blockedAt).toBeGreaterThanOrEqual(0);
  });

  test("blank metadata and a reserved field name are refused where they are typed", async () => {
    // NOTE: `min(1)` counts characters, so a label of spaces would store a row with no visible name and a
    // description of spaces a tool with no instruction, and the description is the only thing that tells
    // the model when to call it.
    for (const [field, patch] of [
      ["label", { label: "   " }],
      ["description", { description: "  " }],
    ] as const) {
      const blank = await refusal(
        createCodeTool(ctx(), { ...VALID, name: "em_branco", ...patch }, appDb),
      );
      expect([field, blank?.statusCode]).toEqual([field, 422]);
    }
    // `__proto__` has to be refused BEFORE zod: `z.record` builds its result by assignment, so the
    // key is gone by the time anything downstream could report it, and the tool would be saved
    // offering a parameter it never declares.
    const reserved = await refusal(
      createCodeTool(
        ctx(),
        {
          ...VALID,
          name: "reservado",
          inputSchema: JSON.parse(
            '{"__proto__":{"type":"string"},"cpf":{"type":"string"}}',
          ),
        },
        appDb,
      ),
    );
    expect(reserved?.statusCode).toBe(422);
    expect(reserved?.field).toBe("inputSchema");
    // The same request written as standard JSON Schema, where the field sits under `properties`:
    // one spelling refused and the other quietly converted into a map without the field is the
    // shape of the defect, not a fix for it.
    const nested = await refusal(
      createCodeTool(
        ctx(),
        {
          ...VALID,
          name: "reservado_json",
          inputSchema: JSON.parse(
            '{"type":"object","properties":{"__proto__":{"type":"string"},"cpf":{"type":"string"}},"required":["cpf"]}',
          ),
        },
        appDb,
      ),
    );
    expect(nested?.statusCode).toBe(422);
    expect(nested?.field).toBe("inputSchema");
    expect(await listCodeTools(ctx(), appDb)).toEqual([]);
  });

  test("the list carries every column but the body, which get returns", async () => {
    // A body is up to 20k characters and a tenant's tools are not counted: a list that read them
    // would be most of a megabyte of source that neither consumer uses.
    const { tool } = await createCodeTool(ctx(), VALID, appDb);
    // The COLUMN, not just the DTO: a projection that drops `code` on the way out would still have
    // loaded every body from Postgres, which is the cost this is about — and the DTO cannot see the
    // difference, so the select the query carries is asserted directly.
    expect(LIST_SELECT.code).toBe(false);
    const [listed] = await listCodeTools(ctx(), appDb);
    expect(listed).toMatchObject({ name: "validar_cpf", label: "Validar CPF" });
    expect("code" in (listed as object)).toBe(false);
    expect((await getCodeTool(ctx(), BigInt(tool.id), appDb)).code).toBe(
      VALID.code,
    );
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
  });

  test("a name that was legal before the newer rules can still be saved, as long as it does not move", async () => {
    // The console sends the whole row on every save, and rows may predate these rules: refusing an
    // unchanged name would lock an operator out of editing a tool that was legal when they created it.
    // Only a name that MOVES is asked the question.
    const legacy = await suDb.codeToolDefinition.create({
      data: {
        tenantId,
        name: "search_knowledge",
        label: "Busca antiga",
        description: "d",
        inputSchema: {},
        code: "return 1",
      },
    });
    const patched = await updateCodeTool(
      ctx(),
      legacy.id,
      { name: "search_knowledge", description: "outra descrição" },
      appDb,
    );
    expect(patched.tool.description).toBe("outra descrição");
    // The document side asks the same question the same way: a legacy HTTP row spelled `Send_Nota`
    // answers to `send_nota`, which is the name a template with slug `nota` would publish.
    const legacyHttp = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "Send_Nota",
        label: "Send nota",
        urlTemplate: "https://example.com/x",
        allowedHosts: ["example.com"],
      },
    });
    const starterDoc = documentStarter("quote", "pt-BR");
    if (!starterDoc) throw new Error("no starter");
    const onLegacy = await refusal(
      createDocumentTemplate(
        ctx(),
        {
          name: "Nota",
          slug: "nota",
          blocks: starterDoc.blocks,
          fields: starterDoc.fields,
          style: starterDoc.style,
        } as never,
        appDb,
      ),
    );
    expect(onLegacy?.translationKey).toBe("errors.documentToolNameTaken");
    await suDb.toolDefinition.delete({ where: { id: legacyHttp.id } });

    // ...and the PREVIEW answers the same way the apply does, on both sides of that rule: a legacy
    // collision left alone is previewable, a move onto a taken name is refused.
    const legacyPair = await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "send_antigo",
        label: "Send antigo",
        urlTemplate: "https://example.com/x",
        allowedHosts: ["example.com"],
      },
    });
    const collided = await suDb.documentTemplate.create({
      data: {
        tenantId,
        name: "Antigo",
        slug: "antigo",
        blocks: starterDoc.blocks as never,
        fields: starterDoc.fields as never,
        style: starterDoc.style as never,
      },
    });
    expect(
      await documentTemplateWriteProblem(
        ctx(),
        { name: "Antigo", slug: "antigo" },
        appDb,
        { deriveSlugFromName: false, excludeId: collided.id },
      ),
    ).toBeNull();
    await suDb.documentTemplate.delete({ where: { id: collided.id } });
    await suDb.toolDefinition.delete({ where: { id: legacyPair.id } });

    // Moving it onto another reserved name is still refused.
    const moved = await refusal(
      updateCodeTool(ctx(), legacy.id, { name: "suggest_kb_entry" }, appDb),
    );
    expect(moved?.translationKey).toBe("errors.toolNameReserved");
    await suDb.codeToolDefinition.delete({ where: { id: legacy.id } });
  });

  test("the name is the one the model sees: canonicalized on write, and compared that way", async () => {
    // `buildHttpTool` offers `sanitizeToolName(name)` and the console derives names the same way,
    // so a row spelled otherwise is a row whose name is not the name the agent calls. Stored
    // canonical, and the namespace compared on that spelling — otherwise `Foo` (HTTP) and `foo`
    // (code) pass every check here and arrive at the model as ONE tool, the second one dropped.
    const { tool } = await createCodeTool(
      ctx(),
      { ...VALID, name: "Checar_CPF" },
      appDb,
    );
    expect(tool.name).toBe("checar_cpf");

    // NOTE: A row stored in another spelling (legacy, or written past the service) still counts, by the
    // name it reaches the model under.
    await suDb.toolDefinition.create({
      data: {
        tenantId,
        name: "Consulta_Legada",
        label: "Consulta legada",
        urlTemplate: "https://example.com/x",
        allowedHosts: ["example.com"],
      },
    });
    const shadowed = await refusal(
      createCodeTool(ctx(), { ...VALID, name: "consulta_legada" }, appDb),
    );
    expect(shadowed?.translationKey).toBe("errors.codeToolNameTaken");
    await suDb.toolDefinition.deleteMany({ where: { tenantId } });
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
  });

  test("a JSON-Schema-shaped input schema is stored as the compact map the runtime reads", async () => {
    const { tool } = await createCodeTool(
      ctx(),
      {
        ...VALID,
        name: "json_schema",
        inputSchema: {
          type: "object",
          properties: { cpf: { type: "string", description: "o CPF" } },
          required: ["cpf"],
        },
      },
      appDb,
    );
    expect(tool.inputSchema).toEqual({
      cpf: { type: "string", required: true, description: "o CPF" },
    });
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
  });

  test("the audit trail carries the shape and never the body, and a code-only edit still writes a row", async () => {
    const { tool } = await createCodeTool(ctx(), VALID, appDb);
    const target = `code_tool:${tool.id}`;
    await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { code: "return { valid: validateCpf(input.cpf).valid }" },
      appDb,
    );
    // The same save again: nothing moved, no row.
    await updateCodeTool(
      ctx(),
      BigInt(tool.id),
      { code: "return { valid: validateCpf(input.cpf).valid }" },
      appDb,
    );
    await deleteCodeTool(ctx(), BigInt(tool.id), appDb);
    const rows = await suDb.auditLog.findMany({
      where: { tenantId, target },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "code_tool.create",
      "code_tool.update",
      "code_tool.delete",
    ]);
    expect(rows[0]?.after).toEqual({
      name: "validar_cpf",
      label: "Validar CPF",
      enabled: true,
      silenceTruncationAlert: false,
      sensitive: false,
      inputFieldCount: 1,
    });
    expect(rows[1]?.before).toMatchObject({ undisclosedChanged: true });
    expect(rows[1]?.after).toMatchObject({ undisclosedChanged: true });
    for (const r of rows) {
      expect(JSON.stringify(r.before ?? {})).not.toContain("validateCpf");
      expect(JSON.stringify(r.after ?? {})).not.toContain("validateCpf");
    }
  });

  test("RLS: another tenant cannot read, patch or delete it, and the grant CHECK holds both ways", async () => {
    const { tool } = await createCodeTool(ctx(), VALID, appDb);
    const id = BigInt(tool.id);
    expect(
      (await refusal(getCodeTool(ctx(otherTenantId), id, appDb)))
        ?.translationKey,
    ).toBe("errors.codeToolNotFound");
    expect(
      (
        await refusal(
          updateCodeTool(ctx(otherTenantId), id, { label: "x" }, appDb),
        )
      )?.translationKey,
    ).toBe("errors.codeToolNotFound");
    expect(
      (await refusal(deleteCodeTool(ctx(otherTenantId), id, appDb)))
        ?.translationKey,
    ).toBe("errors.codeToolNotFound");

    const agent = await suDb.agent.create({
      data: {
        tenantId,
        name: "granted",
        systemPrompt: "p",
        modelConfig: {},
        settings: {},
      },
    });
    // A CODE grant needs its id; an HTTP grant may not carry one.
    const refusedBy = async (p: Promise<unknown>) =>
      p.then(
        () => "",
        (e: unknown) => String(e),
      );
    expect(
      await refusedBy(
        suDb.$executeRaw`INSERT INTO agent_tool_selections (tenant_id, agent_id, source, knowledge_base_ids, enabled_tools, updated_at) VALUES (${tenantId}, ${agent.id}, 'CODE', '{}', '{}', NOW())`,
      ),
    ).toContain("agent_tool_selection_source_target_check");
    expect(
      await refusedBy(
        suDb.$executeRaw`INSERT INTO agent_tool_selections (tenant_id, agent_id, source, tool_definition_id, code_tool_definition_id, knowledge_base_ids, enabled_tools, updated_at) VALUES (${tenantId}, ${agent.id}, 'HTTP', 1, ${id}, '{}', '{}', NOW())`,
      ),
    ).toContain("agent_tool_selection_source_target_check");
    await suDb.$executeRaw`INSERT INTO agent_tool_selections (tenant_id, agent_id, source, code_tool_definition_id, knowledge_base_ids, enabled_tools, updated_at) VALUES (${tenantId}, ${agent.id}, 'CODE', ${id}, '{}', '{}', NOW())`;
    expect(await codeToolReferences(ctx(), id, appDb)).toEqual({
      agents: [{ id: String(agent.id), name: "granted" }],
    });
    // The grant follows the row out.
    await deleteCodeTool(ctx(), id, appDb);
    expect(
      await suDb.agentToolSelection.count({
        where: { agentId: agent.id, source: "CODE" },
      }),
    ).toBe(0);
  });
});
