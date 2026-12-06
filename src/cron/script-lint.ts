import type { Node, Program } from "acorn";
import { CODE_MODE_RESERVED_GLOBAL_NAMES } from "../agents/code-mode-catalog.js";
import { CORE_TOOL_DEFINITIONS, CORE_TOOL_GROUPS } from "../agents/core-tool-facts.js";

type AnyNode = Node & Record<string, unknown>;

const WRONG_EXEC_FIELDS: Record<string, true> = {
  stdout: true,
  stderr: true,
  output: true,
  text: true,
};
const CORE_TOOL_NAMES: ReadonlySet<string> = new Set(CORE_TOOL_DEFINITIONS.map((tool) => tool.id));

function isNode(value: unknown): value is AnyNode {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

function children(node: AnyNode): AnyNode[] {
  return Object.values(node).flatMap((value) =>
    Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [],
  );
}

function patternNames(pattern: unknown, names: { add(name: string): unknown }) {
  if (!isNode(pattern)) {
    return;
  }
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name as string);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties as AnyNode[]) {
        patternNames(property.type === "RestElement" ? property.argument : property.value, names);
      }
      return;
    case "ArrayPattern":
      for (const element of pattern.elements as unknown[]) {
        patternNames(element, names);
      }
      return;
    case "RestElement":
      patternNames(pattern.argument, names);
      return;
    case "AssignmentPattern":
      patternNames(pattern.left, names);
  }
}

function isExecCall(node: unknown): boolean {
  const call = isNode(node) && node.type === "AwaitExpression" ? node.argument : node;
  return (
    isNode(call) &&
    call.type === "CallExpression" &&
    isNode(call.callee) &&
    call.callee.type === "Identifier" &&
    call.callee.name === "exec"
  );
}

/**
 * Finds a defect that makes a Code Mode automation script fail on every run, when it is
 * visible without running the script. A call resolves when the script declares the name, it is
 * a JavaScript or Code Mode global, a built-in tool, or an entry or `<prefix>*` pattern of the
 * job's tool cap. A cap of `*` or a group outside the built-in groups can reach plugin tools,
 * so unknown names are not checked then.
 */
export function findCronScriptDefect(
  program: Program,
  opts: { trigger: boolean; toolsAllow?: readonly string[] },
): string | undefined {
  const declared = new Set<string>();
  // A name bound more than once may be shadowed, so its reads are not attributed to exec().
  const redeclared = new Set<string>();
  const declare = {
    add: (name: string) => {
      if (declared.has(name)) {
        redeclared.add(name);
      }
      declared.add(name);
    },
  };
  const execResults = new Set<string>();
  const calls: string[] = [];
  const returns: AnyNode[] = [];
  const memberReads: Array<{ object: AnyNode; field: string }> = [];
  // The parse source wraps the script in one async arrow; its own returns are the script's result.
  const visit = (node: AnyNode, scriptScope: boolean) => {
    switch (node.type) {
      case "VariableDeclarator":
        patternNames(node.id, declare);
        if (isNode(node.id) && node.id.type === "Identifier" && isExecCall(node.init)) {
          execResults.add(node.id.name as string);
        }
        break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        patternNames(node.id, declare);
        for (const param of node.params as AnyNode[]) {
          patternNames(param, declare);
        }
        break;
      case "ClassDeclaration":
      case "ClassExpression":
        patternNames(node.id, declare);
        break;
      case "CatchClause":
        patternNames(node.param, declare);
        break;
      case "CallExpression":
        if (isNode(node.callee) && node.callee.type === "Identifier") {
          calls.push(node.callee.name as string);
        }
        break;
      case "MemberExpression":
        if (!node.computed && isNode(node.property) && node.property.type === "Identifier") {
          memberReads.push({ object: node.object as AnyNode, field: node.property.name as string });
        }
        break;
      case "ReturnStatement":
        if (scriptScope && isNode(node.argument)) {
          returns.push(node.argument);
        }
        break;
    }
    const nested =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression";
    for (const child of children(node)) {
      visit(child, scriptScope && !nested);
    }
  };
  const [wrapper] = program.body as AnyNode[];
  const script = isNode(wrapper?.expression) ? wrapper.expression : undefined;
  for (const child of script ? children(script) : []) {
    visit(child, true);
  }

  for (const { object, field } of memberReads) {
    const name = object.type === "Identifier" ? (object.name as string) : undefined;
    const fromExec =
      (name !== undefined && execResults.has(name) && !redeclared.has(name)) || isExecCall(object);
    if (fromExec && Object.hasOwn(WRONG_EXEC_FIELDS, field)) {
      return `reads .${field} from an exec() result, which has no such field. exec({command}) resolves to {status, exitCode, aggregated, durationMs, warningText?, message?}; aggregated holds stdout and stderr together.`;
    }
  }

  if (opts.trigger) {
    for (const value of returns) {
      const fire =
        value.type === "ObjectExpression"
          ? (value.properties as AnyNode[]).find(
              (property) =>
                property.type === "Property" &&
                !property.computed &&
                isNode(property.key) &&
                (property.key.name ?? property.key.value) === "fire",
            )?.value
          : undefined;
      const literal = isNode(fire) && fire.type === "Literal" ? fire.value : undefined;
      if (
        isNode(fire) &&
        ((fire.type === "Literal" && typeof literal !== "boolean") ||
          ["TemplateLiteral", "ObjectExpression", "ArrayExpression"].includes(fire.type))
      ) {
        return "returns a fire value that is not a boolean. Return {fire: true} or {fire: false}.";
      }
    }
  }

  const cap = opts.toolsAllow;
  if (
    !cap ||
    cap.some(
      (entry) =>
        entry === "*" || (entry.startsWith("group:") && !Object.hasOwn(CORE_TOOL_GROUPS, entry)),
    )
  ) {
    return undefined;
  }
  const prefixes = cap.filter((entry) => entry.endsWith("*")).map((entry) => entry.slice(0, -1));
  const unknown = calls.find(
    (name) =>
      !declared.has(name) &&
      !CODE_MODE_RESERVED_GLOBAL_NAMES.has(name) &&
      !(name in globalThis) &&
      !CORE_TOOL_NAMES.has(name) &&
      !cap.some((entry) => entry === name || entry.replace(/[^A-Za-z0-9_$]/g, "_") === name) &&
      !prefixes.some((prefix) => name.startsWith(prefix.replace(/[^A-Za-z0-9_$]/g, "_"))),
  );
  return unknown
    ? `calls ${unknown}(), which is not a built-in tool or a tool in this job's payload.toolsAllow. Use a tool name from toolsAllow or add the tool to it.`
    : undefined;
}
