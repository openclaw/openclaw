import type { Program } from "acorn";
import { TOOL_NAME_SEPARATOR } from "../agents/agent-bundle-mcp-names.js";
import { CODE_MODE_RESERVED_GLOBAL_NAMES } from "../agents/code-mode-catalog.js";
import { CORE_TOOL_DEFINITIONS, CORE_TOOL_GROUPS } from "../agents/core-tool-facts.js";
import { createRuntimeToolMatcher } from "../agents/tool-policy-match.js";
import { normalizeToolPolicyName } from "../agents/tool-policy-shared.js";
import { expandShippedCoreToolPolicyNames } from "../agents/tool-policy.js";

type AnyNode = Record<string, unknown> & { type: string };

const CORE_TOOL_NAMES: ReadonlySet<string> = new Set(CORE_TOOL_DEFINITIONS.map((tool) => tool.id));

function isNode(value: unknown): value is AnyNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function nodesOf(value: unknown): AnyNode[] {
  return Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [];
}

function identifierName(node: unknown): string | undefined {
  return isNode(node) && node.type === "Identifier" && typeof node.name === "string"
    ? node.name
    : undefined;
}

function children(node: AnyNode): AnyNode[] {
  return Object.values(node).flatMap(nodesOf);
}

function patternNames(pattern: unknown, names: { add(name: string): unknown }) {
  if (!isNode(pattern)) {
    return;
  }
  switch (pattern.type) {
    case "Identifier": {
      const name = identifierName(pattern);
      if (name !== undefined) {
        names.add(name);
      }
      return;
    }
    case "ObjectPattern":
      for (const property of nodesOf(pattern.properties)) {
        patternNames(property.type === "RestElement" ? property.argument : property.value, names);
      }
      return;
    case "ArrayPattern":
      for (const element of nodesOf(pattern.elements)) {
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

function mayNotRun(parent: AnyNode, child: AnyNode): boolean {
  switch (parent.type) {
    case "TryStatement":
      return child === parent.block || child === parent.handler;
    case "IfStatement":
    case "ConditionalExpression":
      return child !== parent.test;
    case "LogicalExpression":
      return child === parent.right;
    case "SwitchStatement":
      return child !== parent.discriminant;
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
      return child === parent.body || child === parent.update;
    default:
      return false;
  }
}

/** Conservative save-time diagnostic, not a runtime authorization decision. */
export function findCronScriptDefect(
  program: Program,
  opts: { toolsAllow?: readonly string[] },
): string | undefined {
  const declared = new Set<string>();
  const calls: string[] = [];
  const typeofNames = new Set<string>();
  const visit = (node: AnyNode, uncertain: boolean) => {
    switch (node.type) {
      case "VariableDeclarator":
        patternNames(node.id, declared);
        break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        patternNames(node.id, declared);
        for (const param of nodesOf(node.params)) {
          patternNames(param, declared);
        }
        break;
      case "ClassDeclaration":
      case "ClassExpression":
        patternNames(node.id, declared);
        break;
      case "CatchClause":
        patternNames(node.param, declared);
        break;
      case "UnaryExpression": {
        const name = node.operator === "typeof" ? identifierName(node.argument) : undefined;
        if (name !== undefined) {
          typeofNames.add(name);
        }
        break;
      }
      case "CallExpression": {
        const name = identifierName(node.callee);
        if (name !== undefined && !uncertain) {
          calls.push(name);
        }
        break;
      }
    }
    for (const child of children(node)) {
      visit(child, uncertain || mayNotRun(node, child));
    }
  };
  const [wrapper] = nodesOf(program.body);
  const script = isNode(wrapper?.expression) ? wrapper.expression : undefined;
  for (const child of script ? children(script) : []) {
    visit(child, false);
  }

  const cap = opts.toolsAllow;
  if (
    !cap ||
    cap.some((entry) => {
      const name = normalizeToolPolicyName(entry);
      return name.startsWith("group:")
        ? !Object.hasOwn(CORE_TOOL_GROUPS, name)
        : name === "*" ||
            (!name.includes("*") &&
              !name.includes(TOOL_NAME_SEPARATOR) &&
              !CORE_TOOL_NAMES.has(name) &&
              !expandShippedCoreToolPolicyNames([name])?.some((tool) => CORE_TOOL_NAMES.has(tool)));
    })
  ) {
    return undefined;
  }
  const reachable = createRuntimeToolMatcher(
    expandShippedCoreToolPolicyNames([
      ...cap,
      ...cap.map((entry) => entry.replace(/[^A-Za-z0-9_$*:]/g, "_")),
    ]),
  );
  const unknown = calls.find(
    (name) =>
      !declared.has(name) &&
      !typeofNames.has(name) &&
      !CODE_MODE_RESERVED_GLOBAL_NAMES.has(name) &&
      !(name in globalThis) &&
      !reachable(name),
  );
  return unknown
    ? `calls ${unknown}(), which is not in this job's payload.toolsAllow. Use a tool name from toolsAllow or add the tool to it.`
    : undefined;
}
