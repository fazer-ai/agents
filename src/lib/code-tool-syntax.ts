// Static check of a code tool's body, shared by the console (while the operator types) and by the
// service (on save). It WARNS and never refuses: invalid code is stored as written and fails at call
// time, so a half-typed body can be saved and a wrong warning locks nobody out. The parser is acorn
// (pure JS) because the console's CSP allows neither 'unsafe-eval' nor 'wasm-unsafe-eval': a
// `new Function(body)` check throws EvalError in production, and QuickJS over WebAssembly cannot load.

// The body is parsed as the sandbox runs it, as the body of `function (input, context)`: a top-level
// `return` is fine, and a reported line is the body's own line minus the wrapper's one line above it
// (code-sandbox.worker.ts keeps the same offset for the engine's errors).

export type CodeSyntaxWarning =
  | { kind: "syntax"; line: number; column: number; message: string }
  // No `return` anywhere in the body itself (nested functions do not count): the tool would answer
  // `undefined` on every call, which is the mistake a first-time author makes most.
  | { kind: "noReturn" }
  // A read of `context.proactive` whose field the source does not name (./code-tool-proactive.ts): the
  // body would not be handed it.
  | { kind: "proactiveRead"; line: number };

const WRAPPER_HEAD = "(function (input, context) {\n";
const WRAPPER_TAIL = "\n})";

// ES2023 is what QuickJS 2024-01 implements; a construct acorn accepts at a later level (decorators,
// `using`) would parse clean here and fail in the engine, which the call-time error still reports.
const ECMA_VERSION = 2023;

export async function checkCodeToolSyntax(
  code: string,
): Promise<CodeSyntaxWarning[]> {
  let program: AcornNode;
  try {
    program = await parseCodeToolBody(code);
  } catch (e) {
    return [syntaxWarning(e, code.split("\n"))];
  }
  const { proactiveReadsOf } = await import("./code-tool-proactive");
  const { unnamed } = await proactiveReadsOf(code);
  return [
    ...(hasReturn(program) ? [] : [{ kind: "noReturn" as const }]),
    ...(unnamed ? [{ kind: "proactiveRead" as const, ...unnamed }] : []),
  ];
}

// The body's tree, parsed as the sandbox runs it. Throws acorn's own error for a body that does not parse.
export async function parseCodeToolBody(code: string): Promise<AcornNode> {
  const { parse } = await import("acorn");
  return parse(`${WRAPPER_HEAD}${code}${WRAPPER_TAIL}`, {
    ecmaVersion: ECMA_VERSION,
    sourceType: "script",
    locations: true,
  }) as unknown as AcornNode;
}

export interface AcornNode {
  type: string;
  [key: string]: unknown;
}

function syntaxWarning(e: unknown, lines: string[]): CodeSyntaxWarning {
  const err = e as {
    message?: unknown;
    loc?: { line?: unknown; column?: unknown };
  };
  const rawLine = typeof err.loc?.line === "number" ? err.loc.line : 1;
  const rawColumn = typeof err.loc?.column === "number" ? err.loc.column : 0;
  // One wrapper line above the body. An error at the END of the body (an unfinished
  // `input.cpf.`, an unclosed brace) is reported on the wrapper's closing line, past the body, and
  // lands at the end of the body's last line instead — the same clamp the sandbox applies to the
  // engine's line (code-sandbox.worker.ts withSourceLine).
  const past = rawLine - 1 > lines.length;
  const line = past ? lines.length : Math.max(rawLine - 1, 1);
  const column = past ? (lines[lines.length - 1]?.length ?? 0) : rawColumn;
  const message = String(err.message ?? "invalid code").replace(
    /\s*\(\d+:\d+\)$/,
    "",
  );
  return { kind: "syntax", line, column, message };
}

// The wrapper is the one function in the program; a `return` that belongs to a function nested in
// it answers that function, not the tool.
function hasReturn(program: AcornNode): boolean {
  const wrapper = firstFunction(program);
  if (!wrapper) return false;
  return containsReturn(wrapper.body as AcornNode);
}

function firstFunction(node: AcornNode): AcornNode | undefined {
  if (node.type === "FunctionExpression") return node;
  for (const child of childNodes(node)) {
    const found = firstFunction(child);
    if (found) return found;
  }
  return undefined;
}

function containsReturn(node: AcornNode): boolean {
  if (node.type === "ReturnStatement") return true;
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return false;
  }
  return childNodes(node).some(containsReturn);
}

export function childNodes(node: AcornNode): AcornNode[] {
  const out: AcornNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "loc" || key === "start" || key === "end")
      continue;
    if (Array.isArray(value)) {
      for (const v of value) if (isNode(v)) out.push(v);
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out;
}

function isNode(v: unknown): v is AcornNode {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { type?: unknown }).type === "string"
  );
}
