// Backend client for Google's hosted Workspace MCP servers (Calendar, Drive, Sheets), which the
// Workspace AI Tools Addendum requires an AI agent to use instead of the REST APIs. The toolpacks keep
// their own tools in front of the model and call Google's here, one stateless `tools/call` per
// request: `list_events` on the whole calendar in front of the model would let any customer read
// every other customer's bookings. Failures come back as a classified `GoogleMcpFailure`, not a
// throw, so each toolpack can say what the operator has to fix instead of echoing a JSON-RPC error.

import {
  fetchBounded,
  OutboundTimeoutError,
  RequestNotSentError,
} from "@/lib/outbound";
import { assertSafeOutboundUrl } from "@/lib/ssrf";

export type GoogleMcpProduct = "calendar" | "drive" | "sheets";

// `v1self` omits the tools that always need a human approval and is the endpoint Google names for an
// unattended agent. `v1` is only for a caller that can relay an approval, which no customer
// conversation can.
export type GoogleMcpEndpoint = "v1" | "v1self";

export const GOOGLE_MCP_HOSTS: Record<GoogleMcpProduct, string> = {
  calendar: "calendarmcp.googleapis.com",
  drive: "drivemcp.googleapis.com",
  sheets: "sheetsmcp.googleapis.com",
};

export const GOOGLE_MCP_PROTOCOL_VERSION = "2026-07-28";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_CAP = 2_000_000;

export type GoogleMcpFailureKind =
  // No usable bearer: missing, expired, revoked, or an OAuth client Google does not accept here
  // (its "invalid token" answer does not say which).
  | "unauthorized"
  // The token is valid but not for this call: a scope that was not granted, or the MCP service or
  // the product API not enabled in the Google Cloud project that owns the OAuth client.
  | "forbidden"
  // The call needs a human approval this caller cannot give (form elicitation).
  | "approval_required"
  // A Workspace administrator policy blocks third-party agents from this action.
  | "admin_blocked"
  // A person declined the approval.
  | "user_denied"
  // Google ran the tool and it reported an error (bad argument, event not found, ...).
  | "tool_error"
  | "rate_limited"
  // Google's side is down or did not answer in time. Retrying later may work.
  | "unavailable"
  // An answer this client cannot read: not JSON-RPC, a protocol error, a body over the cap.
  | "protocol";

// Google's own question to a person, returned only to a caller that said it can put one to a person
// (`person`). `requestState` is opaque, binds the question to the exact arguments, and must reach
// neither the database nor a log.
export interface GoogleApprovalPrompt {
  title: string;
  // Google's text, in Markdown.
  message: string;
  choices: string[];
  requestState: string;
}

export interface GoogleMcpFailure {
  ok: false;
  kind: GoogleMcpFailureKind;
  // Google's own text when it sent one, so the operator sees what Google said.
  message: string;
  httpStatus: number | null;
  // The `reason` from `_meta["google.com/error"]`, when Google sends the structured form.
  reason?: string;
  // Set on `approval_required` when the caller can show the question to a person.
  prompt?: GoogleApprovalPrompt;
  // Set when the request never left, so Google cannot have run it. Absent, an `unavailable` or an
  // unreadable answer says nothing about whether it did.
  unsent?: true;
}

export interface GoogleMcpSuccess {
  ok: true;
  // `structuredContent` when present, else the first text block parsed as JSON, else that text.
  data: unknown;
}

export type GoogleMcpResult = GoogleMcpSuccess | GoogleMcpFailure;

// One line per request, for the per-credential call counter. Failed calls count against Google's
// daily quota too, so every attempt that reached the network is reported, whatever its outcome.
export interface GoogleMcpCallRecord {
  product: GoogleMcpProduct;
  endpoint: GoogleMcpEndpoint;
  tool: string;
  // "approval_requested": Google answered with a question for a person, to a caller that shows it.
  outcome: "ok" | "approval_requested" | GoogleMcpFailureKind;
  // Google's structured reason for a failure, when it sent one (`SERVICE_DISABLED`, ...).
  reason?: string;
}

export interface GoogleMcpCallOptions {
  product: GoogleMcpProduct;
  tool: string;
  args: Record<string, unknown>;
  token: string;
  endpoint?: GoogleMcpEndpoint;
  // BCP 47 tag for the language of Google's error and approval text. Google defaults to en-US.
  language?: string;
  // The call is made for a person at the console, who can read Google's question. Only on `v1`.
  // With `answer`, it carries the choice that person clicked, never one this code picked. An agent's
  // call sets neither.
  person?: { answer?: { requestState: string; choice: string } };
  timeoutMs?: number;
  cap?: number;
  fetchImpl?: typeof fetch;
  assertSafe?: (url: string) => Promise<void>;
  onCall?: (record: GoogleMcpCallRecord) => void;
}

const CLIENT_INFO = { name: "fazer.ai agents", version: "1" };

export function googleMcpUrl(
  product: GoogleMcpProduct,
  endpoint: GoogleMcpEndpoint,
): string {
  return `https://${GOOGLE_MCP_HOSTS[product]}/mcp/${endpoint}`;
}

// The 2026-07-28 wire: the protocol version and the client capabilities ride in `_meta` on every
// request, because a stateless server keeps nothing from a previous one, and the method and tool
// name are repeated in `Mcp-Method` / `Mcp-Name`, which Google checks against the body (a missing
// header is a 400 with JSON-RPC -32020). The capabilities are declared empty on purpose, except for
// `person`: form elicitation makes Google answer with an approval question, which only a person at
// the console can answer (approval.ts).
export function buildToolsCallRequest(opts: {
  product: GoogleMcpProduct;
  endpoint: GoogleMcpEndpoint;
  tool: string;
  args: Record<string, unknown>;
  token: string;
  language?: string;
  person?: GoogleMcpCallOptions["person"];
  id?: number;
}): { url: string; init: RequestInit } {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": GOOGLE_MCP_PROTOCOL_VERSION,
    "Mcp-Method": "tools/call",
    "Mcp-Name": opts.tool,
    "User-Agent": "agents",
  };
  if (opts.person && opts.endpoint !== "v1") {
    throw new Error("a person's approval is only asked for on the v1 endpoint");
  }
  const answer = opts.person?.answer;
  if (opts.language) headers["Accept-Language"] = opts.language;
  const body = {
    jsonrpc: "2.0",
    id: opts.id ?? 1,
    method: "tools/call",
    params: {
      name: opts.tool,
      arguments: opts.args,
      ...(answer
        ? {
            requestState: answer.requestState,
            inputResponses: {
              approval_choice: {
                action: "accept",
                content: { approval_choice: answer.choice },
              },
            },
          }
        : {}),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": GOOGLE_MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        "io.modelcontextprotocol/clientCapabilities": opts.person
          ? { elicitation: { form: {} } }
          : {},
      },
    },
  };
  return {
    url: googleMcpUrl(opts.product, opts.endpoint),
    init: {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
    },
  };
}

// The JSON-RPC message that answers `id`, from a plain JSON body or from an SSE stream. A stream can
// carry notifications before the response, so the response is the message with the request's id,
// not the last `data:` line.
export function extractRpcMessage(
  contentType: string,
  text: string,
  id: number,
): Record<string, unknown> | null {
  if (contentType.includes("text/event-stream")) {
    let found: Record<string, unknown> | null = null;
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      const msg = parseObject(data);
      if (msg && msg.id === id) found = msg;
    }
    return found;
  }
  return parseObject(text);
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function firstText(result: Record<string, unknown>): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  for (const c of content) {
    if (
      c &&
      typeof c === "object" &&
      (c as { type?: unknown }).type === "text" &&
      typeof (c as { text?: unknown }).text === "string"
    )
      return (c as { text: string }).text;
  }
  return undefined;
}

function googleErrorReason(
  result: Record<string, unknown>,
): string | undefined {
  const meta = result._meta as Record<string, unknown> | undefined;
  const err = meta?.["google.com/error"] as
    | { details?: Array<{ reason?: unknown }> }
    | undefined;
  const reason = err?.details?.find(
    (d) => typeof d?.reason === "string",
  )?.reason;
  return typeof reason === "string" ? reason : undefined;
}

function fail(
  kind: GoogleMcpFailureKind,
  message: string,
  httpStatus: number | null,
  reason?: string,
): GoogleMcpFailure {
  return {
    ok: false,
    kind,
    message,
    httpStatus,
    ...(reason ? { reason } : {}),
  };
}

// MissingRequiredClientCapability: the call needs an approval and the request declared no form
// elicitation.
const RPC_MISSING_CAPABILITY = -32021;

function kindForHttp(status: number): GoogleMcpFailureKind | null {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  return null;
}

// The `reason` of a plain Google API error body (`{"error":{"details":[{"reason":…}]}}`, or the
// older `errors[].reason`), which is how Google answers before the MCP layer runs: a disabled
// service (`SERVICE_DISABLED`, `accessNotConfigured`) is refused that way.
function googleApiErrorReason(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const err = (parsed as { error?: unknown } | null)?.error as
    | {
        details?: Array<{ reason?: unknown }>;
        errors?: Array<{ reason?: unknown }>;
      }
    | undefined;
  if (!err || typeof err !== "object") return undefined;
  const all = [...(err.details ?? []), ...(err.errors ?? [])];
  const reason = all.find((d) => typeof d?.reason === "string")?.reason;
  return typeof reason === "string" ? reason : undefined;
}

// How the MCP layer words a disabled service: an HTTP 403 tool error whose only clue is this
// sentence, with no `reason` in the body.
const SERVICE_DISABLED_TEXT =
  /has not been used in project \S+ before or it is disabled/;

// The question of an `input_required` answer, or null when it is not one this client can show.
export function approvalPromptOf(
  result: Record<string, unknown>,
): GoogleApprovalPrompt | null {
  const requests = result.inputRequests as Record<string, unknown> | undefined;
  const params = (requests?.approval_choice as { params?: unknown } | undefined)
    ?.params as
    | {
        message?: unknown;
        requestedSchema?: { properties?: Record<string, unknown> };
      }
    | undefined;
  const field = params?.requestedSchema?.properties?.approval_choice as
    | { title?: unknown; enum?: unknown }
    | undefined;
  if (
    typeof result.requestState !== "string" ||
    !result.requestState ||
    !Array.isArray(field?.enum)
  )
    return null;
  return {
    title: typeof field.title === "string" ? field.title : "",
    message: typeof params?.message === "string" ? params.message : "",
    choices: field.enum.filter((c): c is string => typeof c === "string"),
    requestState: result.requestState,
  };
}

// Classifies one HTTP answer. Exported so the contract tests can feed it recorded Google bodies.
export function classifyResponse(
  httpStatus: number,
  contentType: string,
  text: string,
  id: number,
): GoogleMcpResult {
  const msg = extractRpcMessage(contentType, text, id);
  const httpKind = kindForHttp(httpStatus);
  if (!msg) {
    const apiError = googleApiErrorReason(text);
    return fail(
      httpKind ?? "protocol",
      httpKind
        ? `Google answered HTTP ${httpStatus}`
        : `Google answered HTTP ${httpStatus} with a body that is not a JSON-RPC response`,
      httpStatus,
      apiError,
    );
  }
  const rpcError = msg.error as
    | { code?: unknown; message?: unknown }
    | undefined;
  if (rpcError && typeof rpcError === "object") {
    const message =
      typeof rpcError.message === "string"
        ? rpcError.message
        : "JSON-RPC error";
    if (rpcError.code === RPC_MISSING_CAPABILITY)
      return fail("approval_required", message, httpStatus);
    // NOTE: A plain Google API error has the same `error` member, and only its details say why.
    return fail(
      httpKind ?? "protocol",
      message,
      httpStatus,
      googleApiErrorReason(text),
    );
  }
  const result = msg.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== "object")
    return fail(
      httpKind ?? "protocol",
      "Google's response has neither result nor error",
      httpStatus,
    );
  if (result.resultType === "input_required") {
    const prompt = approvalPromptOf(result);
    return {
      ...fail(
        "approval_required",
        "Google asked for a user approval that this client cannot relay",
        httpStatus,
      ),
      ...(prompt ? { prompt } : {}),
    };
  }
  if (result.isError === true) {
    const reason = googleErrorReason(result);
    const message = firstText(result) ?? "Google reported an error";
    if (reason === "AdminPolicyBlock")
      return fail("admin_blocked", message, httpStatus, reason);
    if (reason === "UserDeniedAction")
      return fail("user_denied", message, httpStatus, reason);
    return fail(
      httpKind ?? "tool_error",
      message,
      httpStatus,
      reason ??
        (httpKind === "forbidden" && SERVICE_DISABLED_TEXT.test(message)
          ? "SERVICE_DISABLED"
          : undefined),
    );
  }
  if (httpKind)
    return fail(httpKind, `Google answered HTTP ${httpStatus}`, httpStatus);
  if (result.structuredContent !== undefined)
    return { ok: true, data: result.structuredContent };
  const t = firstText(result);
  if (t === undefined) return { ok: true, data: null };
  const parsed = parseJsonLoose(t);
  return { ok: true, data: parsed };
}

function parseJsonLoose(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export async function callGoogleMcpTool(
  opts: GoogleMcpCallOptions,
): Promise<GoogleMcpResult> {
  const endpoint = opts.endpoint ?? "v1self";
  const id = 1;
  const { url, init } = buildToolsCallRequest({
    product: opts.product,
    endpoint,
    tool: opts.tool,
    args: opts.args,
    token: opts.token,
    language: opts.language,
    person: opts.person,
    id,
  });
  const record = (outcome: GoogleMcpCallRecord["outcome"], reason?: string) =>
    opts.onCall?.({
      product: opts.product,
      endpoint,
      tool: opts.tool,
      outcome,
      ...(reason ? { reason } : {}),
    });
  try {
    await (opts.assertSafe ?? assertSafeOutboundUrl)(url);
  } catch (err) {
    // NOTE: Nothing was sent, so nothing is counted. Returned rather than thrown so a caller in
    // the middle of a sequence (the connection test's cleanup) can still say what it left behind.
    return {
      ...fail(
        "unavailable",
        `could not reach Google: ${(err as Error)?.message ?? String(err)}`,
        null,
      ),
      unsent: true,
    };
  }
  const cap = opts.cap ?? DEFAULT_CAP;
  let res: Response;
  let body: { text: string; chars: number };
  try {
    ({ res, body } = await fetchBounded(url, init, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      cap,
      fetchImpl: opts.fetchImpl,
    }));
  } catch (err) {
    const out = fail(
      "unavailable",
      err instanceof OutboundTimeoutError
        ? err.message
        : `could not reach Google: ${(err as Error)?.message ?? String(err)}`,
      null,
    );
    // Refused before it left: Google never saw it, so its quota did not either. A refusal that
    // came after the timeout ran out arrives as the cause of the timeout.
    const unsent =
      err instanceof RequestNotSentError ||
      (err instanceof OutboundTimeoutError &&
        err.cause instanceof RequestNotSentError);
    if (unsent) return { ...out, unsent: true };
    record(out.kind, out.reason);
    return out;
  }
  if (body.chars > cap) {
    const out = fail(
      "protocol",
      `Google's response has ${body.chars} characters, over the ${cap} this client reads`,
      res.status,
    );
    record(out.kind);
    return out;
  }
  const out = classifyResponse(
    res.status,
    res.headers.get("content-type") ?? "",
    body.text,
    id,
  );
  if (out.ok) {
    record("ok");
    return out;
  }
  if (out.prompt && opts.person) {
    record("approval_requested");
    return out;
  }
  // An unattended caller has no use for the question, and what it does not hold it cannot log.
  delete out.prompt;
  record(out.kind, out.reason);
  return out;
}
