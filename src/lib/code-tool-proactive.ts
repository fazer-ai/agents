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

function collect(program: AcornNode): ProactiveReads {
  // Names bound to `context` and to `context.proactive`, so a renamed read is still seen.
  const contexts = new Set(["context"]);
  const bags = new Set<string>();
  const fields = new Set<string>();
  let unnamed: ProactiveReads["unnamed"] = null;
  const noteUnnamed = (node: AcornNode) => {
    const loc = node.loc as { start: { line: number } } | undefined;
    unnamed ??= { line: Math.max((loc?.start.line ?? 2) - 1, 1) };
  };

  const isContext = (n: AcornNode): boolean =>
    n.type === "Identifier" && contexts.has(n.name as string);
  const isBag = (raw: AcornNode): boolean => {
    const n = unwrap(raw);
    if (n.type === "Identifier") return bags.has(n.name as string);
    return (
      n.type === "MemberExpression" &&
      isContext(unwrap(n.object as AcornNode)) &&
      keyOf(n) === "proactive"
    );
  };

  const readBagPattern = (pattern: AcornNode): void => {
    if (pattern.type === "Identifier") {
      bags.add(pattern.name as string);
      return;
    }
    if (pattern.type !== "ObjectPattern") {
      noteUnnamed(pattern);
      return;
    }
    for (const prop of pattern.properties as AcornNode[]) {
      const key = prop.type === "Property" ? keyOf(prop) : null;
      if (key === null) noteUnnamed(prop);
      else fields.add(key);
    }
  };
  // Bindings first, since a function above the declaration may use the name.
  const bind = (target: AcornNode, init: AcornNode): void => {
    const source = unwrap(init);
    if (isBag(source)) {
      readBagPattern(target);
      return;
    }
    if (!isContext(source)) return;
    if (target.type === "Identifier") {
      contexts.add(target.name as string);
    } else if (target.type === "ObjectPattern") {
      for (const prop of target.properties as AcornNode[]) {
        if (prop.type !== "Property" || keyOf(prop) !== "proactive") continue;
        const value = prop.value as AcornNode;
        readBagPattern(
          value.type === "AssignmentPattern"
            ? (value.left as AcornNode)
            : value,
        );
      }
    }
  };
  const bindings = (node: AcornNode): void => {
    if (node.type === "VariableDeclarator" && node.init) {
      bind(node.id as AcornNode, node.init as AcornNode);
    }
    for (const child of childNodes(node)) bindings(child);
  };
  bindings(program);

  const read = (node: AcornNode): void => {
    if (node.type === "MemberExpression" && isBag(node.object as AcornNode)) {
      const key = keyOf(node);
      if (key === null) {
        noteUnnamed(node);
        read(node.property as AcornNode);
      } else fields.add(key);
      return;
    }
    // Declared above: the pattern or the new name stands for the read.
    if (node.type === "VariableDeclarator" && node.init) {
      if (isBag(node.init as AcornNode)) return;
      read(node.init as AcornNode);
      return;
    }
    if (isBag(node) && node.type !== "LogicalExpression") {
      noteUnnamed(node);
      return;
    }
    // A key or a property that only happens to share the name of a binding is not a read of it.
    if (node.type === "MemberExpression" && node.computed !== true) {
      read(node.object as AcornNode);
      return;
    }
    if (node.type === "Property" && node.computed !== true) {
      read(node.value as AcornNode);
      return;
    }
    for (const child of childNodes(node)) read(child);
  };
  read(program);
  return { fields: [...fields], unnamed };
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
