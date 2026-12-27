// A stand-in for Google's Calendar MCP server with its approval questions, in the shape measured on
// the real one: `v1` with form elicitation answers `input_required` with an opaque `requestState`
// bound to the exact arguments, `v1self` refuses with -32021, and a saved "always allow" lets both
// through. An update asks only when it changes something, and `updated` moves with every change.

const V1 = (await Bun.file(
  "tests/fixtures/google-mcp/calendar-v1-tools-list.json",
).json()) as {
  body: {
    result: {
      tools: { name: string; inputSchema: { properties: object } }[];
    };
  };
};
const ARGS = new Map(
  V1.body.result.tools.map((t) => [
    t.name,
    new Set(Object.keys(t.inputSchema.properties)),
  ]),
);

export type FakePolicy = "ask" | "open" | "once_only" | "block";

export interface FakeEvent {
  id: string;
  calendarId: string;
  summary: string;
  args: Record<string, unknown>;
  start: { dateTime: string };
  end: { dateTime: string };
  htmlLink: string;
  updated: string;
  // What a person can add to it in Google.
  [field: string]: unknown;
}

export interface FakeCall {
  endpoint: string;
  tool: string;
  args: Record<string, unknown>;
  capabilities: object;
  choice: string | null;
  language: string | null;
}

export function fakeGoogleApproval() {
  const state = {
    policy: "ask" as FakePolicy,
    allowed: new Set<string>(),
    events: new Map<string, FakeEvent>(),
    calls: [] as FakeCall[],
    // Every requestState handed out, so a test can look for them where they must not be.
    states: [] as string[],
    // The next call that matches runs, and its answer is lost on the way back.
    loseAnswerTo: null as string | null,
    // What Google answers to the next answered question instead of running it.
    refuseAnswer: null as (() => Response) | null,
    refuseRequest: null as (() => Response) | null,
    // The next call that matches never reaches Google's tool either.
    dropCallTo: null as string | null,
    // What happens while Google works on the next answer.
    whileAnswering: null as (() => Promise<void>) | null,
    // What happens while Google works on the next reading of an event.
    whileReading: null as (() => Promise<void>) | null,
    // Questions Google no longer remembers.
    forgetStates: false,
    calendarHidden: false,
    // Reading one event is held for approval too.
    holdReads: false,
    // What Google answers to a creation it ran, when it is not the event.
    createdAs: null as unknown,
  };
  const pending = new Map<string, string>();
  let seq = 0;
  let changes = 0;
  const changed = () =>
    new Date(Date.UTC(2027, 0, 10, 15, 40, ++changes))
      .toISOString()
      .replace(".000Z", "Z");
  // A person changes every event by hand. Google leaves `updated` alone only for the reminders.
  const edit = (fields: Record<string, unknown>, updates = true) => {
    for (const e of state.events.values())
      Object.assign(e, fields, updates ? { updated: changed() } : {});
  };

  const rpc = (body: object, status = 200) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }), {
      status,
      headers: { "content-type": "application/json" },
    });
  const isError = (text: string, reason?: string) =>
    rpc({
      result: {
        resultType: "complete",
        isError: true,
        content: [{ type: "text", text }],
        ...(reason
          ? { _meta: { "google.com/error": { details: [{ reason }] } } }
          : {}),
      },
    });
  const ok = (structuredContent: unknown) =>
    rpc({ result: { resultType: "complete", structuredContent } });

  const run = (tool: string, args: Record<string, unknown>) => {
    if (tool === "create_event") {
      const id = `ev${++seq}`;
      state.events.set(id, {
        id,
        calendarId: String(args.calendarId),
        summary: String(args.summary),
        args,
        start: { dateTime: String(args.startTime) },
        end: { dateTime: String(args.endTime) },
        availability: args.availability,
        htmlLink: `https://www.google.com/calendar/event?eid=${id}`,
        updated: changed(),
      });
      return ok(state.createdAs ?? state.events.get(id));
    }
    const id = String(args.eventId);
    const ev = state.events.get(id);
    if (!ev || state.calendarHidden || ev.calendarId !== args.calendarId)
      return isError("The event could not be found or has been deleted.");
    if (tool === "get_event") return ok(ev);
    if (tool === "update_event") {
      if (args.startTime) ev.start = { dateTime: String(args.startTime) };
      if (args.endTime) ev.end = { dateTime: String(args.endTime) };
      ev.updated = changed();
      return ok(ev);
    }
    throw new Error(`the fake does not know ${tool}`);
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://calendarmcp.googleapis.com/mcp/"))
      throw new Error(`unexpected request to ${url}`);
    const endpoint = url.split("/mcp/")[1] as string;
    const body = JSON.parse(String(init?.body));
    const { name: tool, arguments: args, requestState } = body.params;
    const capabilities =
      body.params._meta["io.modelcontextprotocol/clientCapabilities"];
    const choice =
      body.params.inputResponses?.approval_choice?.content?.approval_choice ??
      null;
    state.calls.push({
      endpoint,
      tool,
      args,
      capabilities,
      choice,
      language: new Headers(init?.headers).get("accept-language"),
    });
    for (const k of Object.keys(args))
      if (!ARGS.get(tool)?.has(k))
        return isError(`unknown argument ${k} for ${tool}`);
    if (state.dropCallTo === tool) {
      state.dropCallTo = null;
      throw new Error("connection reset");
    }
    if (choice && state.whileAnswering) {
      const meanwhile = state.whileAnswering;
      state.whileAnswering = null;
      await meanwhile();
    }
    if (tool === "get_event" && state.whileReading) {
      const meanwhile = state.whileReading;
      state.whileReading = null;
      await meanwhile();
    }
    const answered = (r: Response) => {
      if (state.loseAnswerTo !== tool) return r;
      state.loseAnswerTo = null;
      throw new Error("connection reset");
    };

    // An update that changes nothing is let through without a question, as measured.
    const at = state.events.get(String(args.eventId))?.start.dateTime ?? "";
    const moves =
      tool === "update_event" &&
      Date.parse(String(args.startTime)) !== Date.parse(at);
    const writes = tool === "create_event" || moves;
    if (writes && state.policy === "block")
      return isError(
        "Action could not be completed. Your administrator has blocked third-party agents from performing this action.",
        "AdminPolicyBlock",
      );
    const asks =
      (tool === "get_event" && state.holdReads) ||
      (writes && state.policy !== "open" && !state.allowed.has(tool));
    if (!asks) return answered(run(tool, args));
    if (!(capabilities as { elicitation?: unknown }).elicitation)
      return rpc(
        {
          error: {
            code: -32021,
            message:
              "Action could not be completed. This action requires user confirmation, which this client does not support.",
          },
        },
        400,
      );
    if (requestState === undefined && state.refuseRequest)
      return state.refuseRequest();
    if (typeof requestState === "string" && state.refuseAnswer) {
      const refusal = state.refuseAnswer;
      state.refuseAnswer = null;
      return refusal();
    }
    if (
      typeof requestState === "string" &&
      !state.forgetStates &&
      pending.get(requestState) === JSON.stringify({ tool, args })
    ) {
      pending.delete(requestState);
      if (choice === "ALLOW_TOOL_ALWAYS") state.allowed.add(tool);
      return answered(run(tool, args));
    }
    const secret = `state-${++seq}-${crypto.randomUUID()}`;
    state.states.push(secret);
    pending.set(secret, JSON.stringify({ tool, args }));
    return rpc({
      result: {
        resultType: "input_required",
        requestState: secret,
        content: [],
        inputRequests: {
          approval_choice: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `**${args.summary ?? state.events.get(String(args.eventId))?.summary ?? args.eventId}**`,
              requestedSchema: {
                type: "object",
                required: ["approval_choice"],
                properties: {
                  approval_choice: {
                    type: "string",
                    title: `Allow fazer.ai agents to use ${tool}${moves ? " for this event" : ""}?`,
                    enum:
                      state.policy === "once_only"
                        ? ["ALLOW_ONCE", "DENY_ONCE"]
                        : moves
                          ? [
                              "ALLOW_ONCE",
                              "ALLOW_RESOURCE_ALWAYS",
                              "ALLOW_TOOL_ALWAYS",
                              "DENY_ONCE",
                            ]
                          : ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                  },
                },
              },
            },
          },
        },
      },
    });
  }) as unknown as typeof fetch;

  return { state, edit, fetchImpl, rpc, isError };
}
