import {
  type AcornNode,
  childNodes,
  parseCodeToolBody,
} from "./code-tool-syntax";

// Which `context.proactive.<field>` values a code tool's body reads, off its syntax tree. A code tool has
// no template, so its own code is what says which fields the message has to carry. A read that names no
// field in the source (a computed key, a spread, the object handed on) is `unnamed`: the save warns about
// it, because the runtime hands the body only the fields it can name.
export interface ProactiveReads {
  fields: string[];
  unnamed: { line: number } | null;
}

export async function proactiveReadsOf(code: string): Promise<ProactiveReads> {
  // A body that does not even hold the word reads none, and is not parsed.
  if (!code.includes("proactive")) return { fields: [], unnamed: null };
  let program: AcornNode;
  try {
    program = await parseCodeToolBody(code);
  } catch {
    // It does not run either; the syntax warning and the call's own failure say so.
    return { fields: [], unnamed: null };
  }
  return collect(program);
}

// What a name stands for where it is read: the `context` argument, its `proactive` object, or neither.
type Meaning = "context" | "bag" | "other";

interface Scope {
  names: Map<string, Meaning>;
  parent: Scope | null;
  // Where a `var` lands.
  isFunction: boolean;
}

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const BLOCKS = new Set([
  "BlockStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
]);
// Nodes whose `key` is a name of their own unless computed.
const KEYED = new Set(["Property", "MethodDefinition", "PropertyDefinition"]);

function collect(program: AcornNode): ProactiveReads {
  const wrapper = (program.body as AcornNode[])[0]?.expression as AcornNode;
  const scopes = declareNames(program);
  // The argument the sandbox hands over, set after the declarations: a `var context` is the same variable.
  scopes.get(wrapper)?.names.set("context", "context");
  const fields = new Set<string>();
  let unnamed: ProactiveReads["unnamed"] = null;
  const noteUnnamed = (node: AcornNode) => {
    const loc = node.loc as { start: { line: number } } | undefined;
    unnamed ??= { line: Math.max((loc?.start.line ?? 2) - 1, 1) };
  };

  const meaningOf = (raw: AcornNode, scope: Scope): Meaning => {
    const n = unwrap(raw);
    if (n.type === "Identifier") {
      return (
        scopeOf(n.name as string, scope)?.names.get(n.name as string) ?? "other"
      );
    }
    return n.type === "MemberExpression" &&
      keyOf(n) === "proactive" &&
      meaningOf(n.object as AcornNode, scope) === "context"
      ? "bag"
      : "other";
  };

  // The names a pattern binds to the context or to the object, so a renamed read is still seen.
  let moved = false;
  const alias = (raw: AcornNode, meaning: Meaning, scope: Scope): void => {
    const target =
      raw.type === "AssignmentPattern" ? (raw.left as AcornNode) : raw;
    if (target.type === "Identifier") {
      const name = target.name as string;
      const names = scopeOf(name, scope)?.names;
      if (names?.get(name) !== "other") return;
      names.set(name, meaning);
      moved = true;
    } else if (target.type === "ObjectPattern" && meaning === "context") {
      for (const prop of target.properties as AcornNode[]) {
        if (prop.type === "RestElement") {
          alias(prop.argument as AcornNode, "context", scope);
        } else if (keyOf(prop) === "proactive") {
          alias(prop.value as AcornNode, "bag", scope);
        }
      }
    }
  };
  const aliases = (node: AcornNode, outer: Scope): void => {
    const scope = scopes.get(node) ?? outer;
    const pair = assignmentOf(node);
    if (pair) {
      const meaning = meaningOf(pair.source, scope);
      if (meaning !== "other") alias(pair.target, meaning, scope);
    }
    for (const child of childNodes(node)) aliases(child, scope);
  };
  const root = scopes.get(program) as Scope;
  // Until nothing moves: a function above a declaration may read the name, and one name leads to another.
  do {
    moved = false;
    aliases(program, root);
  } while (moved);

  // The reads a pattern makes: the fields it takes off the object, and in any pattern its defaults and
  // computed keys. The names it binds are no read.
  const readPattern = (
    node: AcornNode,
    meaning: Meaning,
    scope: Scope,
  ): void => {
    if (node.type === "Identifier") return;
    if (node.type === "AssignmentPattern") {
      readPattern(node.left as AcornNode, meaning, scope);
      readAssignment(node, scope);
    } else if (node.type === "ObjectPattern") {
      for (const prop of node.properties as AcornNode[]) {
        if (prop.type === "RestElement") {
          if (meaning === "bag") noteUnnamed(prop);
          readPattern(prop.argument as AcornNode, "other", scope);
          continue;
        }
        if (prop.computed === true) read(prop.key as AcornNode, scope);
        const key = keyOf(prop);
        if (meaning === "bag") {
          if (key === null) noteUnnamed(prop);
          else fields.add(key);
        }
        readPattern(
          prop.value as AcornNode,
          meaning === "context" && key === "proactive" ? "bag" : "other",
          scope,
        );
      }
    } else if (node.type === "ArrayPattern" || node.type === "RestElement") {
      if (meaning === "bag") noteUnnamed(node);
      for (const child of childNodes(node)) readPattern(child, "other", scope);
    } else {
      // An assignment to a member: storing the object there loses sight of it.
      if (meaning === "bag") noteUnnamed(node);
      read(node, scope);
    }
  };
  const readAssignment = (node: AcornNode, scope: Scope): void => {
    const { target, source } = assignmentOf(node) as Assignment;
    const meaning = meaningOf(source, scope);
    readPattern(target, meaning, scope);
    if (meaning === "bag") readFallbacks(source, scope);
    else read(source, scope);
  };
  // What stands behind the object in `context.proactive ?? other`.
  const readFallbacks = (node: AcornNode, scope: Scope): void => {
    if (node.type === "ChainExpression") {
      readFallbacks(node.expression as AcornNode, scope);
    } else if (node.type === "LogicalExpression") {
      readFallbacks(node.left as AcornNode, scope);
      read(node.right as AcornNode, scope);
    }
  };

  const read = (node: AcornNode, outer: Scope): void => {
    const scope = scopes.get(node) ?? outer;
    if (FUNCTIONS.has(node.type)) {
      for (const p of node.params as AcornNode[]) {
        readPattern(p, "other", scope);
      }
      read(node.body as AcornNode, scope);
      return;
    }
    if (assignmentOf(node)) {
      readAssignment(node, scope);
      return;
    }
    if (node.type === "VariableDeclarator") {
      readPattern(node.id as AcornNode, "other", scope);
      return;
    }
    if (node.type === "CatchClause") {
      if (node.param) readPattern(node.param as AcornNode, "other", scope);
      read(node.body as AcornNode, scope);
      return;
    }
    if (node.type === "MemberExpression") {
      const object = node.object as AcornNode;
      if (meaningOf(object, scope) === "bag") {
        const key = keyOf(node);
        if (key === null) noteUnnamed(node);
        else fields.add(key);
        readFallbacks(object, scope);
      } else if (meaningOf(node, scope) === "bag") {
        noteUnnamed(node);
      } else {
        read(object, scope);
      }
      if (node.computed === true) read(node.property as AcornNode, scope);
      return;
    }
    if (node.type === "Identifier") {
      if (meaningOf(node, scope) === "bag") noteUnnamed(node);
      return;
    }
    if (KEYED.has(node.type)) {
      if (node.computed === true) read(node.key as AcornNode, scope);
      if (node.value) read(node.value as AcornNode, scope);
      return;
    }
    for (const child of childNodes(node)) read(child, scope);
  };
  read(program, root);
  return { fields: [...fields], unnamed };
}

interface Assignment {
  target: AcornNode;
  source: AcornNode;
}

// The three places a value lands in a pattern: a declaration, an assignment and a default.
function assignmentOf(node: AcornNode): Assignment | null {
  if (node.type === "VariableDeclarator" && node.init) {
    return { target: node.id as AcornNode, source: node.init as AcornNode };
  }
  if (
    node.type === "AssignmentPattern" ||
    (node.type === "AssignmentExpression" && node.operator === "=")
  ) {
    return { target: node.left as AcornNode, source: node.right as AcornNode };
  }
  return null;
}

function scopeOf(name: string, from: Scope): Scope | null {
  for (let s: Scope | null = from; s; s = s.parent) {
    if (s.names.has(name)) return s;
  }
  return null;
}

// Every declared name in the scope the language gives it, so an argument or an inner name that repeats an
// outer one is not taken for it.
function declareNames(program: AcornNode): Map<AcornNode, Scope> {
  const scopes = new Map<AcornNode, Scope>();
  const declare = (pattern: AcornNode, scope: Scope): void => {
    if (pattern.type === "Identifier") {
      scope.names.set(pattern.name as string, "other");
    } else if (pattern.type === "AssignmentPattern") {
      declare(pattern.left as AcornNode, scope);
    } else if (pattern.type === "Property") {
      declare(pattern.value as AcornNode, scope);
    } else {
      for (const child of childNodes(pattern)) declare(child, scope);
    }
  };
  const walk = (node: AcornNode, outer: Scope | null): void => {
    let scope = outer;
    const isFunction = FUNCTIONS.has(node.type) || node.type === "Program";
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
      if (node.id && outer) declare(node.id as AcornNode, outer);
    if (isFunction || BLOCKS.has(node.type)) {
      scope = { names: new Map(), parent: outer, isFunction };
      scopes.set(node, scope);
    }
    const here = scope as Scope;
    if (node.type === "FunctionExpression" || node.type === "ClassExpression")
      if (node.id) declare(node.id as AcornNode, here);
    if (FUNCTIONS.has(node.type)) {
      for (const p of node.params as AcornNode[]) declare(p, here);
    }
    if (node.type === "CatchClause" && node.param) {
      declare(node.param as AcornNode, here);
    }
    if (node.type === "VariableDeclaration") {
      let target = here;
      if (node.kind === "var") {
        while (!target.isFunction && target.parent) target = target.parent;
      }
      for (const d of node.declarations as AcornNode[]) {
        declare(d.id as AcornNode, target);
      }
    }
    for (const child of childNodes(node)) walk(child, here);
  };
  walk(program, null);
  return scopes;
}

// `context.proactive ?? {}` and an optional chain are the same read.
function unwrap(node: AcornNode): AcornNode {
  if (node.type === "ChainExpression")
    return unwrap(node.expression as AcornNode);
  if (node.type === "LogicalExpression" && node.operator !== "&&")
    return unwrap(node.left as AcornNode);
  return node;
}

// The key a member access or a pattern property names in the source, or null when it is computed.
function keyOf(node: AcornNode): string | null {
  const key = (
    node.type === "Property" ? node.key : node.property
  ) as AcornNode;
  if (key.type === "Literal") return String(key.value);
  if (node.computed === true) {
    // A template with no expression is a literal too.
    const quasis = key.type === "TemplateLiteral" ? key.quasis : null;
    const only =
      Array.isArray(quasis) && quasis.length === 1 ? quasis[0] : null;
    return only ? String(only.value.cooked) : null;
  }
  return key.type === "Identifier" ? (key.name as string) : null;
}
