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

// What a name stands for: the `context` argument, its `proactive` object, or neither. Only a name given a
// value in ONE place is followed. One written again holds different things at different points, which its
// source does not tell, so the object stored in it is reported, and so is a `proactive` read through a name
// that held the context (`lost`).
// `input` is told apart from the rest because it is never the context: its own `proactive` is an argument.
type Meaning = "context" | "bag" | "lost" | "input" | "other";

interface Binding {
  meaning: Meaning;
  writes: number;
}

interface Scope {
  names: Map<string, Binding>;
  parent: Scope | null;
  // Where a `var` lands: a function's body.
  holdsVars: boolean;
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
  const given = scopes.get(wrapper)?.names.get("context");
  if (given) given.meaning = given.writes > 1 ? "lost" : "context";
  const args = scopes.get(wrapper)?.names.get("input");
  if (args?.writes === 1) args.meaning = "input";
  const fields = new Set<string>();
  let unnamed: ProactiveReads["unnamed"] = null;
  const noteUnnamed = (node: AcornNode) => {
    const loc = node.loc as { start: { line: number } } | undefined;
    unnamed ??= { line: Math.max((loc?.start.line ?? 2) - 1, 1) };
  };

  // The context handed on whole (an argument, a thrown value) is read under names the source does not tie to
  // it, so a `proactive` read off anything else may be its own, and is reported.
  let handedOn = false;
  let elsewhere: AcornNode | null = null;
  const loseSight = (node: AcornNode, meaning: Meaning): void => {
    if (meaning === "bag") noteUnnamed(node);
    else if (meaning === "context" || meaning === "lost") handedOn = true;
  };

  const meaningOf = (raw: AcornNode, scope: Scope): Meaning => {
    const n = unwrap(raw);
    if (n.type === "Identifier") {
      return bindingOf(n.name as string, scope)?.meaning ?? "other";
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
      const binding = bindingOf(target.name as string, scope);
      if (binding?.meaning !== "other") return;
      if (binding.writes > 1 && (meaning === "bag" || meaning === "input")) {
        return;
      }
      binding.meaning = binding.writes > 1 ? "lost" : meaning;
      moved = true;
    } else if (target.type === "ObjectPattern" && meaning !== "bag") {
      for (const prop of target.properties as AcornNode[]) {
        if (prop.type === "RestElement") {
          alias(prop.argument as AcornNode, meaning, scope);
        } else if (keyOf(prop) === "proactive" && meaning === "context") {
          alias(prop.value as AcornNode, "bag", scope);
        }
      }
    }
  };
  const aliases = (node: AcornNode, outer: Scope): void => {
    const scope = scopes.get(node) ?? outer;
    const pair = assignmentOf(node);
    const meaning = pair ? meaningOf(pair.source, scope) : "other";
    if (pair && meaning !== "other") {
      // A default is one of two values the name may hold.
      if (node.type !== "AssignmentPattern") alias(pair.target, meaning, scope);
      else if (meaning === "context" || meaning === "lost") {
        alias(pair.target, "lost", scope);
      }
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
    if (node.type === "Identifier") {
      const holds = meaningOf(node, scope);
      if (holds === "other" || holds === "input") loseSight(node, meaning);
      return;
    }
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
        } else if (meaning === "lost" && key === "proactive") {
          noteUnnamed(prop);
        } else if (meaning === "other" && key === "proactive") {
          elsewhere ??= prop;
        }
        readPattern(
          prop.value as AcornNode,
          meaning === "context" && key === "proactive" ? "bag" : "other",
          scope,
        );
      }
    } else if (node.type === "ArrayPattern" || node.type === "RestElement") {
      loseSight(node, meaning);
      for (const child of childNodes(node)) readPattern(child, "other", scope);
    } else {
      // An assignment to a member of something else.
      loseSight(node, meaning);
      read(node, scope);
    }
  };
  const readAssignment = (node: AcornNode, scope: Scope): void => {
    const { target, source } = assignmentOf(node) as Assignment;
    const meaning = meaningOf(source, scope);
    readPattern(target, meaning, scope);
    if (meaning === "other") read(source, scope);
    else readFallbacks(source, scope);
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
    if (node.type === "ExpressionStatement") {
      const expression = node.expression as AcornNode;
      if (assignmentOf(expression)) readAssignment(expression, scope);
      else read(expression, scope);
      return;
    }
    const pair = assignmentOf(node);
    if (pair) {
      readAssignment(node, scope);
      // An assignment inside an expression also hands its value on.
      if (node.type === "AssignmentExpression") {
        loseSight(node, meaningOf(pair.source, scope));
      }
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
      } else if (
        meaningOf(node, scope) === "bag" ||
        (meaningOf(object, scope) === "lost" && keyOf(node) === "proactive")
      ) {
        noteUnnamed(node);
      } else if (meaningOf(object, scope) !== "other" && keyOf(node) !== null) {
        readFallbacks(object, scope);
      } else {
        if (keyOf(node) === "proactive") elsewhere ??= node;
        read(object, scope);
      }
      if (node.computed === true) read(node.property as AcornNode, scope);
      return;
    }
    if (node.type === "Identifier") {
      loseSight(node, meaningOf(node, scope));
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
  if (handedOn && elsewhere) noteUnnamed(elsewhere);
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

function bindingOf(name: string, from: Scope): Binding | null {
  for (let s: Scope | null = from; s; s = s.parent) {
    const found = s.names.get(name);
    if (found) return found;
  }
  return null;
}

// The names a pattern binds or writes. A member it assigns to is no name.
function namesIn(pattern: AcornNode): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name as string];
    case "AssignmentPattern":
      return namesIn(pattern.left as AcornNode);
    case "Property":
      return namesIn(pattern.value as AcornNode);
    case "ObjectPattern":
    case "ArrayPattern":
    case "RestElement":
      return childNodes(pattern).flatMap(namesIn);
    default:
      return [];
  }
}

// Every declared name in the scope the language gives it, with how many places give it a value.
function declareNames(program: AcornNode): Map<AcornNode, Scope> {
  const scopes = new Map<AcornNode, Scope>();
  const argumentsOf = new Map<Scope, Scope>();
  const open = (parent: Scope | null, holdsVars = false): Scope => ({
    names: new Map(),
    parent,
    holdsVars,
  });
  const declare = (pattern: AcornNode, scope: Scope, writes: number): void => {
    for (const name of namesIn(pattern)) {
      if (!scope.names.has(name)) {
        scope.names.set(name, { meaning: "other", writes });
      }
    }
  };
  const walk = (node: AcornNode, outer: Scope): void => {
    let scope = outer;
    if (FUNCTIONS.has(node.type)) {
      if (node.id) {
        const own = node.type === "FunctionDeclaration" ? outer : open(outer);
        declare(node.id as AcornNode, own, 1);
        scope = own;
      }
      // The arguments and their defaults do not see what the body declares.
      scope = open(node.type === "FunctionDeclaration" ? outer : scope);
      scopes.set(node, scope);
      for (const p of node.params as AcornNode[]) declare(p, scope, 1);
      for (const p of node.params as AcornNode[]) walk(p, scope);
      const body = node.body as AcornNode;
      if (body.type !== "BlockStatement") {
        walk(body, scope);
        return;
      }
      const inner = open(scope, true);
      scopes.set(body, inner);
      argumentsOf.set(inner, scope);
      for (const child of childNodes(body)) walk(child, inner);
      return;
    }
    if (node.type === "SwitchStatement") {
      // The value switched on is read outside the scope the cases share.
      walk(node.discriminant as AcornNode, outer);
      const cases = open(outer);
      for (const c of node.cases as AcornNode[]) {
        scopes.set(c, cases);
        for (const child of childNodes(c)) walk(child, cases);
      }
      return;
    }
    if (node.type === "ClassDeclaration") {
      declare(node.id as AcornNode, outer, 1);
    }
    if (BLOCKS.has(node.type)) {
      scope = open(outer, node.type === "StaticBlock");
      scopes.set(node, scope);
    }
    if (node.type === "ClassExpression" && node.id) {
      declare(node.id as AcornNode, scope, 1);
    }
    if (node.type === "CatchClause" && node.param) {
      declare(node.param as AcornNode, scope, 1);
    }
    if (node.type === "VariableDeclaration") {
      for (const d of node.declarations as AcornNode[]) {
        const id = d.id as AcornNode;
        if (node.kind !== "var") {
          declare(id, scope, 0);
          continue;
        }
        let target = scope;
        while (!target.holdsVars && target.parent) target = target.parent;
        for (const name of namesIn(id)) {
          // A `var` that repeats an argument of its function is that argument.
          if (argumentsOf.get(target)?.names.has(name)) continue;
          if (!target.names.has(name)) {
            target.names.set(name, { meaning: "other", writes: 0 });
          }
        }
      }
    }
    for (const child of childNodes(node)) walk(child, scope);
  };
  const root = open(null, true);
  scopes.set(program, root);
  for (const child of childNodes(program)) walk(child, root);

  const count = (node: AcornNode, outer: Scope): void => {
    const scope = scopes.get(node) ?? outer;
    for (const name of writtenBy(node)) {
      const binding = bindingOf(name, scope);
      if (binding) binding.writes++;
    }
    for (const child of childNodes(node)) count(child, scope);
  };
  count(program, root);
  return scopes;
}

// The names a node gives a value to, besides the ones a declaration already counts (an argument, a caught
// error, a function, a class).
function writtenBy(node: AcornNode): string[] {
  switch (node.type) {
    case "VariableDeclarator":
      return node.init ? namesIn(node.id as AcornNode) : [];
    case "AssignmentExpression":
      return namesIn(node.left as AcornNode);
    case "UpdateExpression":
      return namesIn(node.argument as AcornNode);
    case "ForInStatement":
    case "ForOfStatement": {
      const left = node.left as AcornNode;
      return left.type === "VariableDeclaration"
        ? (left.declarations as AcornNode[]).flatMap((d) =>
            namesIn(d.id as AcornNode),
          )
        : namesIn(left);
    }
    default:
      return [];
  }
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
