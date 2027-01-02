import type { Program } from "acorn";
import { TOOL_NAME_SEPARATOR } from "../agents/agent-bundle-mcp-names.js";
import { CODE_MODE_RESERVED_GLOBAL_NAMES } from "../agents/code-mode-catalog.js";
import { parseCodeModeScriptSyntax } from "../agents/code-mode-script-syntax.js";
import { CORE_TOOL_DEFINITIONS, CORE_TOOL_GROUPS } from "../agents/core-tool-facts.js";
import { createRuntimeToolMatcher } from "../agents/tool-policy-match.js";
import { normalizeToolPolicyName } from "../agents/tool-policy-shared.js";
import { expandShippedCoreToolPolicyNames } from "../agents/tool-policy.js";

type AnyNode = Record<string, unknown> & { type: string };

const WRONG_EXEC_FIELDS: Record<string, true> = {
  stdout: true,
  stderr: true,
  output: true,
  text: true,
};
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

function isExecCall(node: unknown): boolean {
  const call = isNode(node) && node.type === "AwaitExpression" ? node.argument : node;
  return isNode(call) && call.type === "CallExpression" && identifierName(call.callee) === "exec";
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

const INDIRECT_MCP_ACCESS = new Set(
  "MCP globalThis ALL_TOOLS API tools catalog namespaces eval Function".split(" "),
);

const DIRECT_MCP_CONTAINERS = new Set([
  "BlockStatement",
  "VariableDeclaration",
  "ExpressionStatement",
  "ReturnStatement",
  "AwaitExpression",
  "ObjectExpression",
  "ArrayExpression",
]);

export function singleCronMcpServer(script: string): string | undefined {
  const parsed = parseCodeModeScriptSyntax(script);
  if (!parsed.ok) {
    return undefined;
  }
  let server: string | undefined;
  const visit = (node: AnyNode, direct: boolean, callee = false): boolean => {
    if (node.type === "MemberExpression" && identifierName(node.object) === "MCP") {
      const name = node.computed
        ? isNode(node.property) && node.property.type === "Literal" && node.property.value
        : identifierName(node.property);
      if (
        !callee ||
        !direct ||
        typeof name !== "string" ||
        (server !== undefined && name !== server)
      ) {
        return false;
      }
      server = name;
      return true;
    }
    const name = identifierName(node);
    if (node.type === "ThisExpression" || (name && INDIRECT_MCP_ACCESS.has(name))) {
      return false;
    }
    for (const child of children(node)) {
      if (!node.computed && (child === node.property || (child === node.key && !node.shorthand))) {
        continue;
      }
      const called =
        (node.type === "CallExpression" && child === node.callee) ||
        (callee && child === node.object);
      const straightLine =
        called ||
        DIRECT_MCP_CONTAINERS.has(node.type) ||
        (node.type === "UnaryExpression" && node.operator === "!") ||
        (node.type === "MemberExpression" && child === node.object) ||
        (node.type === "Property" && child === node.value) ||
        (node.type === "VariableDeclarator" && child === node.init);
      if (!visit(child, direct && straightLine, called)) {
        return false;
      }
    }
    return (
      server !== undefined || (node.type !== "ReturnStatement" && node.type !== "ThrowStatement")
    );
  };
  const [wrapper] = nodesOf(parsed.program.body);
  const scriptBody = isNode(wrapper?.expression) ? wrapper.expression.body : undefined;
  return isNode(scriptBody) && visit(scriptBody, true) ? server : undefined;
}

export function findCronScriptDefect(
  program: Program,
  opts: { trigger: boolean; toolsAllow?: readonly string[] },
): string | undefined {
  const declared = new Set<string>();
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
  const memberReads: Array<{ node: AnyNode; object: AnyNode; field: string }> = [];
  const dereferenced = new Set<AnyNode>();
  const typeofNames = new Set<string>();
  let emitsJson = false;
  const visit = (node: AnyNode, scriptScope: boolean, uncertain: boolean) => {
    switch (node.type) {
      case "VariableDeclarator": {
        patternNames(node.id, declare);
        const name = identifierName(node.id);
        if (name !== undefined && isExecCall(node.init)) {
          execResults.add(name);
        }
        break;
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        patternNames(node.id, declare);
        for (const param of nodesOf(node.params)) {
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
      case "AssignmentExpression": {
        const name = identifierName(node.left);
        if (name !== undefined) {
          redeclared.add(name);
        }
        break;
      }
      case "UnaryExpression": {
        const name = node.operator === "typeof" ? identifierName(node.argument) : undefined;
        if (name !== undefined) {
          typeofNames.add(name);
        }
        break;
      }
      case "CallExpression": {
        const name = identifierName(node.callee);
        emitsJson ||= name === "json";
        if (name !== undefined && !uncertain) {
          calls.push(name);
        }
        if (isNode(node.callee) && node.callee.type === "MemberExpression") {
          if (!node.optional) {
            dereferenced.add(node.callee);
          }
          if (
            identifierName(node.callee.object) === "JSON" &&
            identifierName(node.callee.property) === "parse"
          ) {
            for (const arg of nodesOf(node.arguments)) {
              dereferenced.add(arg);
            }
          }
        }
        break;
      }
      case "MemberExpression": {
        if (isNode(node.object) && node.object.type === "MemberExpression" && !node.optional) {
          dereferenced.add(node.object);
        }
        const field = node.computed ? undefined : identifierName(node.property);
        if (field !== undefined && isNode(node.object) && !uncertain) {
          memberReads.push({ node, object: node.object, field });
        }
        break;
      }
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
      visit(child, scriptScope && !nested, uncertain || mayNotRun(node, child));
    }
  };
  const [wrapper] = nodesOf(program.body);
  const script = isNode(wrapper?.expression) ? wrapper.expression : undefined;
  for (const child of script ? children(script) : []) {
    visit(child, true, false);
  }

  const guarded = new Set<string>();
  for (const { node, object, field } of memberReads) {
    const name = identifierName(object);
    if (name !== undefined && !dereferenced.has(node)) {
      guarded.add(`${name}.${field}`);
    }
  }
  for (const { node, object, field } of declared.has("exec") ? [] : memberReads) {
    const name = identifierName(object);
    const fromExec =
      (name !== undefined &&
        execResults.has(name) &&
        !redeclared.has(name) &&
        !guarded.has(`${name}.${field}`)) ||
      isExecCall(object);
    if (fromExec && dereferenced.has(node) && Object.hasOwn(WRONG_EXEC_FIELDS, field)) {
      return `reads .${field} from an exec() result, which has no such field. exec({command}) resolves to {status, exitCode, aggregated, durationMs, warningText?, message?}; aggregated holds stdout and stderr together.`;
    }
  }

  if (opts.trigger && !emitsJson) {
    for (const value of returns) {
      const properties = value.type === "ObjectExpression" ? nodesOf(value.properties) : [];
      const fire = properties.some(
        (property) => property.type === "SpreadElement" || property.computed === true,
      )
        ? undefined
        : properties.findLast(
            (property) =>
              property.type === "Property" &&
              !property.computed &&
              isNode(property.key) &&
              (property.key.name ?? property.key.value) === "fire",
          )?.value;
      if (
        isNode(fire) &&
        ((fire.type === "Literal" && typeof fire.value !== "boolean") ||
          ["TemplateLiteral", "ObjectExpression", "ArrayExpression"].includes(fire.type))
      ) {
        return "returns a fire value that is not a boolean. Return {fire: true} or {fire: false}.";
      }
    }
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
