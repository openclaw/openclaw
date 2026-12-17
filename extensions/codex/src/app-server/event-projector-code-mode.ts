import { parse, type Expression, type Statement } from "acorn";
import { isJsonObject } from "./protocol.js";

export type CodeModeNativeCall = {
  name: "apply_patch" | "bash";
  arguments: { input: string } | { command: string; cwd?: string };
};

const INVALID = Symbol("invalid");
const PATCH_RE = /^\*\*\* Begin Patch\r?\n[\s\S]*\r?\n\*\*\* End Patch(?:\r?\n)?$/u;

const readString = (node: Expression): string | undefined =>
  node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1
      ? (node.quasis[0]?.value.cooked ?? undefined)
      : undefined;

function readInput(node: Expression): unknown {
  const str = readString(node);
  if (str !== undefined || node.type !== "ObjectExpression") {
    return str;
  }
  const entries: Array<[string, unknown]> = [];
  for (const prop of node.properties) {
    if (
      prop.type !== "Property" ||
      prop.kind !== "init" ||
      prop.computed ||
      prop.method ||
      prop.shorthand
    ) {
      return undefined;
    }
    const key = prop.key.type === "Identifier" ? prop.key.name : readString(prop.key);
    const v = prop.value;
    const value =
      readString(v) ??
      (v.type === "Literal" && !v.regex && !v.bigint && v.value !== undefined
        ? v.value
        : v.type === "UnaryExpression" &&
            v.operator === "-" &&
            v.prefix &&
            v.argument.type === "Literal" &&
            typeof v.argument.value === "number"
          ? -v.argument.value
          : INVALID);
    if (key === undefined || key === "__proto__" || value === INVALID) {
      return undefined;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

const readBinding = (stmt: Statement | undefined) => {
  const d =
    stmt?.type === "VariableDeclaration" &&
    (stmt.kind === "const" || stmt.kind === "let") &&
    stmt.declarations.length === 1
      ? stmt.declarations[0]
      : undefined;
  return d?.id.type === "Identifier" && d.init && d.id.name !== "tools" && d.id.name !== "text"
    ? { name: d.id.name, init: d.init }
    : undefined;
};

const readTextArg = (stmt: Statement | undefined): Expression | undefined => {
  const call =
    stmt?.type === "ExpressionStatement" && stmt.expression.type === "CallExpression"
      ? stmt.expression
      : undefined;
  const arg =
    call &&
    !call.optional &&
    call.callee.type === "Identifier" &&
    call.callee.name === "text" &&
    call.arguments.length === 1
      ? call.arguments[0]
      : undefined;
  return arg && arg.type !== "SpreadElement" ? arg : undefined;
};

const readNativeCall = (node: Expression | undefined) => {
  const call =
    node?.type === "AwaitExpression" && node.argument.type === "CallExpression"
      ? node.argument
      : undefined;
  const c =
    call &&
    !call.optional &&
    call.arguments.length === 1 &&
    call.arguments[0]?.type !== "SpreadElement"
      ? call.callee
      : undefined;
  return c?.type === "MemberExpression" &&
    !c.computed &&
    !c.optional &&
    c.object.type === "Identifier" &&
    c.object.name === "tools" &&
    c.property.type === "Identifier" &&
    (c.property.name === "apply_patch" || c.property.name === "exec_command")
    ? {
        tool: c.property.name,
        // SAFETY: non-spread call argument validated above
        arg: call!.arguments[0] as Expression,
      }
    : undefined;
};

export function readCodeModeNativeCall(source: unknown): CodeModeNativeCall | undefined {
  if (typeof source !== "string") {
    return undefined;
  }
  try {
    const body = parse(`"use strict"; (async () => {\n${source}\n});`, {
      ecmaVersion: "latest",
    }).body;
    const wrapper =
      body.length === 2 && body[1]?.type === "ExpressionStatement" ? body[1].expression : undefined;
    const stmts =
      wrapper?.type === "ArrowFunctionExpression" && wrapper.body.type === "BlockStatement"
        ? wrapper.body.body
        : [];
    const first = stmts.length >= 2 ? readBinding(stmts[0]) : undefined;
    const boundVal = first ? readInput(first.init) : undefined;
    const boundName = boundVal !== undefined ? first?.name : undefined;
    const rest = boundName ? stmts.slice(1) : stmts;
    const resultBind = rest.length === 2 ? readBinding(rest[0]) : undefined;
    const textArg = rest.length === 2 ? readTextArg(rest[1]) : undefined;
    const call =
      rest.length === 1
        ? readNativeCall(readTextArg(rest[0]))
        : resultBind &&
            resultBind.name !== boundName &&
            textArg?.type === "Identifier" &&
            textArg.name === resultBind.name
          ? readNativeCall(resultBind.init)
          : undefined;
    const input = !call
      ? undefined
      : boundName
        ? call.arg.type === "Identifier" && call.arg.name === boundName
          ? boundVal
          : undefined
        : readInput(call.arg);
    if (call?.tool === "apply_patch" && typeof input === "string" && PATCH_RE.test(input)) {
      return { name: "apply_patch", arguments: { input } };
    }
    if (
      call?.tool === "exec_command" &&
      isJsonObject(input) &&
      typeof input.cmd === "string" &&
      (input.workdir === undefined || typeof input.workdir === "string")
    ) {
      return {
        name: "bash",
        arguments: {
          command: input.cmd,
          ...(typeof input.workdir === "string" ? { cwd: input.workdir } : {}),
        },
      };
    }
  } catch {}
  return undefined;
}

export function codeModeCommandFailed(output: string): boolean {
  try {
    const result: unknown = JSON.parse(output);
    return (
      isJsonObject(result) &&
      typeof result.output === "string" &&
      typeof result.wall_time_seconds === "number" &&
      typeof result.exit_code === "number" &&
      Number.isInteger(result.exit_code) &&
      result.exit_code !== 0 &&
      result.session_id === undefined
    );
  } catch {
    return false;
  }
}
