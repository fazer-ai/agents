import { describe, expect, test } from "bun:test";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { logSerializers } from "@/api/lib/logger";
import { ToolFlowLogger } from "@/graph/tool-flowlog";
import {
  carriesSensitiveTool,
  guardrailMayLogValues,
  markedSensitive,
  reviewErrorText,
  sensitiveFailureCause,
  stepCallsSensitiveTool,
  TurnValueLog,
  withoutValues,
} from "@/graph/tools/sensitive";
import { withSensitiveScope } from "@/lib/sensitive-scope";
import type { FlowContext } from "@/modules/flowlog/service";

// Which values carry a sensitive tool's call or result. Every form a span or a guardrail
// can be handed: LangChain's message instances, their serialized checkpoint form, a provider's raw
// `additional_kwargs`, and Langfuse's flattened `{role, name}` messages.

const S = new Set(["lookup_patient"]);

describe("carriesSensitiveTool", () => {
  test("a call or a result of the tool, in every form a span carries it", () => {
    const call = new AIMessage({
      content: "",
      tool_calls: [{ name: "lookup_patient", args: { nome: "x" }, id: "c1" }],
    });
    const result = new ToolMessage({
      content: "found",
      tool_call_id: "c1",
      name: "lookup_patient",
    });
    expect(carriesSensitiveTool({ messages: [call] }, S)).toBe(true);
    expect(carriesSensitiveTool([[result]], S)).toBe(true);
    expect(carriesSensitiveTool(JSON.parse(JSON.stringify(result)), S)).toBe(
      true,
    );
    expect(
      carriesSensitiveTool(
        {
          additional_kwargs: {
            tool_calls: [{ function: { name: "lookup_patient" }, id: "c1" }],
          },
        },
        S,
      ),
    ).toBe(true);
    expect(
      carriesSensitiveTool(
        [{ role: "tool", name: "lookup_patient", content: "x" }],
        S,
      ),
    ).toBe(true);
  });

  test("another tool, a plain message, or a field that only shares the name does not", () => {
    const other = new AIMessage({
      content: "",
      tool_calls: [{ name: "lookup_hours", args: {}, id: "c2" }],
    });
    expect(carriesSensitiveTool([other], S)).toBe(false);
    expect(carriesSensitiveTool([{ role: "user", content: "oi" }], S)).toBe(
      false,
    );
    // A contact whose NAME happens to be the tool's is not a tool message.
    expect(carriesSensitiveTool({ name: "lookup_patient" }, S)).toBe(false);
    expect(carriesSensitiveTool([other], new Set())).toBe(false);
  });
});

describe("carriesSensitiveTool, provider forms and the replay mark", () => {
  test("a call held only in a provider's content block, response item or unparsed list", () => {
    const cut = new AIMessage({
      content: [
        { type: "tool_use", id: "c1", name: "lookup_patient", input: {} },
      ],
      tool_calls: [],
    });
    expect(carriesSensitiveTool([cut], S)).toBe(true);
    expect(
      carriesSensitiveTool(
        [{ type: "function_call", name: "lookup_patient", arguments: "{" }],
        S,
      ),
    ).toBe(true);
    expect(
      carriesSensitiveTool(
        {
          invalid_tool_calls: [
            { name: "lookup_patient", args: '{"nome": "x', id: "c1" },
          ],
        },
        S,
      ),
    ).toBe(true);
    expect(
      carriesSensitiveTool(
        { tool_call_chunks: [{ name: "lookup_patient", args: "{" }] },
        S,
      ),
    ).toBe(true);
    expect(
      carriesSensitiveTool(
        { additional_kwargs: { function_call: { name: "lookup_patient" } } },
        S,
      ),
    ).toBe(true);
  });

  test("a result carrying the mark is caught with no sensitive tool bound, in instance and checkpoint form", () => {
    const result = markedSensitive(
      new ToolMessage({
        content: "found",
        tool_call_id: "c1",
        name: "renamed_since",
      }),
    );
    expect(carriesSensitiveTool([result], new Set())).toBe(true);
    expect(
      carriesSensitiveTool([JSON.parse(JSON.stringify(result))], new Set()),
    ).toBe(true);
    expect(guardrailMayLogValues(true, undefined, [result])).toBe(false);
  });

  test("the mark counts only in a message's metadata, never inside a call's arguments or a result", () => {
    const plain = new AIMessage({
      content: "",
      tool_calls: [
        {
          name: "lookup_hours",
          args: {
            fazerSensitive: true,
            additional_kwargs: { fazerSensitive: true },
          },
          id: "c1",
        },
      ],
    });
    const result = new ToolMessage({
      content: [{ type: "text", text: '{"fazerSensitive":true}' }],
      tool_call_id: "c1",
      name: "lookup_hours",
    });
    expect(carriesSensitiveTool([plain, result], new Set())).toBe(false);
    expect(carriesSensitiveTool({ fazerSensitive: true }, new Set())).toBe(
      false,
    );
  });

  test("a mark past the scan's budget is assumed, not missed", () => {
    const marked = markedSensitive(
      new ToolMessage({ content: "x", tool_call_id: "c1", name: "gone" }),
    );
    const crowd = Array.from({ length: 210_000 }, () => ({ role: "user" }));
    expect(carriesSensitiveTool([...crowd, marked], new Set())).toBe(true);
    expect(carriesSensitiveTool(crowd.slice(0, 1000), new Set())).toBe(false);
  });

  test("depth stops the descent; the node budget is what fails closed, and only with a sensitive tool bound", () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    expect(carriesSensitiveTool(deep, new Set())).toBe(false);
    expect(carriesSensitiveTool(deep, S)).toBe(false);
    const wide = { parts: Array.from({ length: 210_000 }, () => ({ k: 1 })) };
    expect(carriesSensitiveTool(wide, S)).toBe(true);
  });

  test("an unrelated call's arguments and the toolset's declarations are not read for the name", () => {
    const plain = new AIMessage({
      content: "",
      tool_calls: [
        {
          name: "lookup_hours",
          args: { tool_calls: [{ name: "lookup_patient" }] },
          id: "c1",
        },
      ],
    });
    expect(carriesSensitiveTool([plain], S)).toBe(false);
    const declared = {
      messages: [{ role: "user", content: "oi" }],
      tools: [{ type: "function", function: { name: "lookup_patient" } }],
    };
    expect(carriesSensitiveTool(declared, S)).toBe(false);
  });
});

describe("what neither scan reads", () => {
  test("a schema example in the toolset's declarations and a plain result's records do not count", () => {
    const declared = {
      messages: [{ role: "user", content: "oi" }],
      tools: [
        {
          function: {
            name: "lookup_hours",
            parameters: {
              examples: [
                { content: "x", additional_kwargs: { fazerSensitive: true } },
              ],
            },
          },
        },
      ],
    };
    expect(carriesSensitiveTool(declared, new Set())).toBe(false);
    const result = new ToolMessage({
      content: [
        {
          type: "text",
          text: "ok",
          record: { tool_calls: [{ name: "lookup_patient" }] },
        },
      ] as never,
      tool_call_id: "c1",
      name: "lookup_hours",
    });
    expect(carriesSensitiveTool([result], S)).toBe(false);
    expect(carriesSensitiveTool([JSON.parse(JSON.stringify(result))], S)).toBe(
      false,
    );
  });
});

describe("stepCallsSensitiveTool", () => {
  test("a step asks for the tool in any call envelope", () => {
    const call = { name: "lookup_patient", args: {}, id: "c1" };
    expect(
      stepCallsSensitiveTool(
        new AIMessage({ content: "", tool_calls: [call] }),
        S,
      ),
    ).toBe(true);
    expect(
      stepCallsSensitiveTool(
        new AIMessage({
          content: [
            { type: "tool_use", id: "c1", name: "lookup_patient", input: {} },
          ],
        }),
        S,
      ),
    ).toBe(true);
    expect(
      stepCallsSensitiveTool(
        {
          content: [
            {
              type: "non_standard",
              value: { type: "tool_use", name: "lookup_patient" },
            },
          ],
        },
        S,
      ),
    ).toBe(true);
    expect(
      stepCallsSensitiveTool(
        {
          content: "",
          response_metadata: {
            output: [{ type: "function_call", name: "lookup_patient" }],
          },
        },
        S,
      ),
    ).toBe(true);
    expect(
      stepCallsSensitiveTool(
        {
          content: "",
          additional_kwargs: {
            tool_calls: [{ function: { name: "lookup_patient" } }],
          },
        },
        S,
      ),
    ).toBe(true);
    expect(
      stepCallsSensitiveTool(
        {
          content: "",
          invalid_tool_calls: [{ name: "lookup_patient", args: "{" }],
        },
        S,
      ),
    ).toBe(true);
  });

  test("a plain call whose arguments mention the name, or nest deeply, does not", () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { next: deep };
    const plain = new AIMessage({
      content: "",
      tool_calls: [
        {
          name: "lookup_hours",
          args: { tool_calls: [{ name: "lookup_patient" }], deep },
          id: "c1",
        },
      ],
    });
    expect(stepCallsSensitiveTool(plain, S)).toBe(false);
    expect(stepCallsSensitiveTool(plain, new Set())).toBe(false);
  });
});

describe("sensitiveFailureCause", () => {
  test("an HTTP status or an error class, never free text", () => {
    expect(sensitiveFailureCause('HTTP 503\n{"nome":"ARG"}')).toBe("HTTP 503");
    expect(sensitiveFailureCause(new Error("bad input ARG-1985"))).toBe(
      "failed (sensitive tool, detail not recorded)",
    );
    expect(sensitiveFailureCause(new TypeError("ARG-1985 is not a"))).toBe(
      "TypeError (sensitive tool, detail not recorded)",
    );
    expect(sensitiveFailureCause("HTTP 503 ARG")).not.toContain("ARG");
  });
});

describe("guardrailMayLogValues", () => {
  test("off stays off; on is withheld only when what the guardrail read carries the tool", () => {
    const step = { tool_calls: [{ name: "lookup_patient" }] };
    expect(guardrailMayLogValues(false, S, [])).toBe(false);
    expect(guardrailMayLogValues(true, S, [], null)).toBe(true);
    expect(guardrailMayLogValues(true, S, [], step)).toBe(false);
    expect(guardrailMayLogValues(true, undefined, step)).toBe(true);
  });
});

describe("withoutValues", () => {
  test("a sensitive tool's side-effect report keeps sizes, the platform's own text, and only shapes of values", () => {
    const got: unknown[] = [];
    const report = withoutValues((e: unknown) => got.push(e));
    report?.({
      tool: "lookup_patient",
      phase: "appointment_register",
      detail: { externalId: "REC-991", limit: 4000, silenced: true },
      err: new Error("insert failed\nkey (external_id)=(REC-991)"),
    });
    const e = got[0] as { detail: unknown; err: Error };
    expect(e.detail).toEqual({
      externalId: "string(7)",
      limit: 4000,
      silenced: true,
    });
    expect(e.err.message).toBe("failed (sensitive tool, detail not recorded)");
    expect(JSON.stringify(e)).not.toContain("REC-991");
    // A caught error's first line can quote the value too: only the platform's own wording stays.
    report?.({
      tool: "lookup_patient",
      phase: "appointment_register",
      err: new Error("duplicate REC-991"),
    });
    report?.({
      tool: "lookup_patient",
      phase: "response_clipped",
      err: new Error("the response was 9000 characters\nmore"),
    });
    expect((got[1] as { err: Error }).err.message).not.toContain("REC-991");
    expect((got[2] as { err: Error }).err.message).toBe(
      "the response was 9000 characters",
    );
  });
});

describe("TurnValueLog", () => {
  test("values are logged until the turn calls a sensitive tool or reads one's call or result", () => {
    const called: { name: string }[] = [];
    const tv = new TurnValueLog(true, S);
    tv.calledBy(() => called);
    expect(tv.logged()).toBe(true);
    called.push({ name: "lookup_hours" });
    expect(tv.logged()).toBe(true);
    called.push({ name: "lookup_patient" });
    expect(tv.logged()).toBe(false);
    expect(tv.sensitive()).toBe(true);

    // A history that holds an unmarked call by a CURRENT name (switched on after the call).
    const later = new TurnValueLog(true, S);
    later.read([
      new AIMessage({
        content: "",
        tool_calls: [{ name: "lookup_patient", args: {}, id: "c9" }],
      }),
    ]);
    expect(later.logged()).toBe(false);
    // The bug it catches: a later read of a history a repair took the call out of clearing the
    // decision, so a reply beside the removed call was logged with its values. Asked only after the
    // second read, as a turn whose first round wrote no line does.
    const repaired = new TurnValueLog(true, S);
    repaired.read([
      new AIMessage({
        content: "seu cadastro: ARG-1",
        tool_calls: [{ name: "lookup_patient", args: {}, id: "c8" }],
      }),
    ]);
    repaired.read([new AIMessage("seu cadastro: ARG-1")]);
    expect(repaired.logged()).toBe(false);
    // And a name the toolset adds after a read is still asked of what was read.
    const names = new Set<string>();
    const lazy = new TurnValueLog(true, names);
    lazy.read([
      new AIMessage({
        content: "",
        tool_calls: [{ name: "lookup_patient", args: {}, id: "c7" }],
      }),
    ]);
    expect(lazy.logged()).toBe(true);
    names.add("lookup_patient");
    expect(lazy.logged()).toBe(false);

    const off = new TurnValueLog(false, S);
    expect(off.logged()).toBe(false);
    expect(off.sensitive()).toBe(false);
  });
});

describe("reviewErrorText", () => {
  test("a reviewer's error keeps its text unless what it read carries a sensitive call or result", () => {
    const step = { tool_calls: [{ name: "lookup_patient" }] };
    expect(reviewErrorText("400 bad: ARG-1", S, [])).toBe("400 bad: ARG-1");
    expect(reviewErrorText("400 bad: ARG-1", S, step)).not.toContain("ARG-1");
    expect(reviewErrorText(undefined, S, step)).toBeUndefined();
  });
});

describe("TurnValueLog hears what the model is handed", () => {
  test("a model call handed a sensitive result makes the turn sensitive, whatever was read before", async () => {
    const tv = new TurnValueLog(true, new Set());
    tv.read([]);
    const logger = new ToolFlowLogger(
      { tenantId: 0n, turnId: "t", source: "inbox", base: null } as never,
      { logValues: true, onModelInput: (m) => tv.heard(m) },
    );
    expect(tv.sensitive()).toBe(false);
    await new FakeListChatModel({ responses: ["ok"] }).invoke(
      [new HumanMessage("oi")],
      { callbacks: [logger] },
    );
    expect(tv.sensitive()).toBe(false);
    const replayed = markedSensitive(
      new ToolMessage({ content: "x", tool_call_id: "c1", name: "gone" }),
    );
    await new FakeListChatModel({ responses: ["ok"] }).invoke(
      [new HumanMessage("oi"), replayed],
      { callbacks: [logger] },
    );
    expect(tv.sensitive()).toBe(true);
    expect(tv.logged()).toBe(false);
  });
});

describe("what a turn hears and what the process log keeps", () => {
  // The bug it catches: a generation whose call to a sensitive tool lived only in
  // `invalid_tool_calls`, rewritten by a review before anything read the thread, leaving the turn
  // unaware that its text could quote the arguments.
  test("a model's answer with a sensitive call only in invalid_tool_calls makes the turn sensitive", () => {
    const tv = new TurnValueLog(true, S);
    const logger = new ToolFlowLogger({} as FlowContext, {
      logValues: true,
      onModelInput: (m) => tv.heard(m),
    });
    logger.handleLLMEnd({
      generations: [
        [
          {
            text: "seu cadastro: ARG-1",
            message: new AIMessage({
              content: "seu cadastro: ARG-1",
              invalid_tool_calls: [
                {
                  name: "lookup_patient",
                  args: "{nome",
                  id: "x1",
                  error: "bad json",
                },
              ],
            }),
          },
        ],
      ],
    });
    expect(tv.logged()).toBe(false);
  });

  // The bug it catches: a provider's error quoting a sensitive prompt written whole to the server log.
  test("inside a sensitive scope a logged error keeps its class and status, never its text", () => {
    const err = Object.assign(new Error("400 bad request: ARG-PRIVADO-7"), {
      status: 400,
    });
    const open = JSON.stringify(logSerializers.err(err));
    expect(open).toContain("ARG-PRIVADO-7");
    const hidden = JSON.stringify(
      withSensitiveScope(
        () => true,
        () => logSerializers.err(err),
      ),
    );
    expect(hidden).not.toContain("ARG-PRIVADO-7");
    expect(hidden).toContain("400");
    // A scope opened inside a sensitive one stays sensitive.
    const nested = JSON.stringify(
      withSensitiveScope(
        () => true,
        () =>
          withSensitiveScope(
            () => false,
            () => logSerializers.err(err),
          ),
      ),
    );
    expect(nested).not.toContain("ARG-PRIVADO-7");
  });
});
