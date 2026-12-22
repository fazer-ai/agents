// Run a code tool's body ONCE, from the editor, unsaved, with arguments the operator typed (the
// `POST /v1/code-tools/test` behind the "Test" button), like n8n's "test step". It adds no capability
// (whoever reaches it can save and call from the playground) and runs through the same
// `runCodeToolDefinition` and zod validation a turn uses, so sandbox, limits, context shape and failure
// sentence are one code path.

import { ToolInputParsingException } from "@langchain/core/tools";
import { z } from "zod";
import type { CodeToolRun } from "@/graph/tools/code";
import { runCodeToolDefinition } from "@/graph/tools/code";
import { SANDBOX_CODE_MAX_CHARS } from "@/graph/tools/code-sandbox-limits";
import { parseToolInputSchema } from "@/graph/tools/http";
import { resolveTimezone } from "@/graph/tools/zone-offset";
import { proactiveReadsOf } from "@/lib/code-tool-proactive";
import {
  type CodeSyntaxWarning,
  checkCodeToolSyntax,
} from "@/lib/code-tool-syntax";
import { AppError } from "@/lib/errors";
import {
  CONTEXT_VAR_NAMES,
  hasReservedFieldName,
} from "@/modules/tool-definitions/normalize";
import {
  carriedProactiveFields,
  PROACTIVE_PREFIX,
} from "@/modules/tool-definitions/proactive-placeholder";
import {
  assertProactiveFilled,
  testProactiveData,
} from "@/modules/tool-definitions/test-run";

export interface CodeToolTestInput {
  definition: {
    name?: string;
    inputSchema?: Record<string, unknown>;
    code: string;
  };
  // Values for the fields, as the model would have supplied them.
  args?: Record<string, unknown>;
  // Values for the conversation/contact variables, which no model supplies and no test has.
  // Filtered to the names the runtime actually exposes.
  // `proactive.<field>` gives a field of `context.proactive` the same way.
  context?: Record<string, string>;
  // The data `context.proactive` holds, for a run with a message behind it (a button's action).
  proactiveData?: Record<string, unknown>;
  // The zone `Date` runs in; an unknown one falls back to UTC, as at run time.
  timezone?: string;
}

export interface CodeToolTestResult extends CodeToolRun {
  warnings: CodeSyntaxWarning[];
}

export async function runCodeToolTest(
  input: CodeToolTestInput,
): Promise<CodeToolTestResult> {
  const def = input.definition;
  if (typeof def?.code !== "string" || def.code.length === 0) {
    throw new AppError("code is required", 400);
  }
  // The same ceiling the row has (codeToolCreateSchema). This endpoint runs an UNSAVED body, so
  // nothing else had asked the question yet, and a body past the limit would be copied into a
  // worker and evaluated — host memory the sandbox's own 32 MB heap cap does not govern.
  if (def.code.length > SANDBOX_CODE_MAX_CHARS) {
    throw new AppError(
      `code is longer than ${SANDBOX_CODE_MAX_CHARS} characters`,
      422,
      "errors.invalidRequestValue",
      { field: "code" },
      "code",
    );
  }
  // Refused BEFORE the schema is parsed, exactly as a save is: `parseToolInputSchema` normalizes
  // and drops a `__proto__` field, so testing a definition create/update would refuse would answer
  // "fine" about a tool whose declared argument the model can never send.
  if (hasReservedFieldName(def.inputSchema)) {
    throw new AppError(
      "input schema field `__proto__` is reserved by JavaScript and cannot be a parameter name",
      422,
      "errors.invalidRequestValue",
      { field: "inputSchema" },
      "inputSchema",
    );
  }
  // NOTE: the shape, before the tolerant parser sees it. `parseToolInputSchema` reads a non-record
  // (null included) as an EMPTY schema, so the body would run without the declared arguments and show
  // green for a call the save then refuses. The endpoint owes the same refusals as a save.
  if (
    def.inputSchema !== undefined &&
    !z.record(z.string(), z.unknown()).safeParse(def.inputSchema).success
  ) {
    throw new AppError(
      "input schema must be an object mapping each argument name to its declaration",
      422,
      "errors.invalidRequestValue",
      { field: "inputSchema" },
      "inputSchema",
    );
  }
  const schema = parseToolInputSchema(def.inputSchema ?? {});
  const parsed = schema.safeParse(input.args ?? {});
  if (!parsed.success) {
    // The same refusal the model gets, in the same words, so the operator's test reads like the
    // agent's call would.
    const e = new ToolInputParsingException(parsed.error.message);
    throw new AppError(
      e.message,
      422,
      "errors.invalidRequestValue",
      { field: "args" },
      "args",
    );
  }
  const context: Record<string, string> = {};
  for (const name of CONTEXT_VAR_NAMES) {
    const v = input.context?.[name];
    if (typeof v === "string") context[name] = v;
  }
  const proactiveData = input.proactiveData ?? testProactiveData(input.context);
  if (!input.proactiveData) {
    const { fields } = await proactiveReadsOf(def.code);
    assertProactiveFilled(
      fields.map((f) => `${PROACTIVE_PREFIX}${f}`),
      proactiveData,
    );
  }
  const [warnings, run] = await Promise.all([
    checkCodeToolSyntax(def.code),
    runCodeToolDefinition(
      {
        name: def.name || "code_tool",
        description: "",
        inputSchema: def.inputSchema ?? {},
        code: def.code,
      },
      parsed.data,
      {
        timezone: resolveTimezone(input.timezone ?? "UTC"),
        context,
        proactiveData: async (fields) =>
          carriedProactiveFields(proactiveData, fields),
      },
    ),
  ]);
  return { ...run, warnings };
}
