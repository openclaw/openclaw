import { parse } from "acorn";
import { isJsonObject } from "./protocol.js";

export type CodeModeNativeCall = {
  name: "apply_patch" | "bash";
  arguments: { input: string } | { command: string; cwd?: string };
};

const IDENTIFIER = /[A-Za-z_$][\w$]*/u.source;
const STRING = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/u.source;
const SCALAR = `(?:${STRING}|-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|true|false|null)`;
const PROPERTY = `(?:${IDENTIFIER}|${STRING})\\s*:\\s*${SCALAR}`;
const INPUT = `(?:${STRING}|\\{\\s*(?:${PROPERTY}(?:\\s*,\\s*${PROPERTY})*\\s*,?)?\\s*\\})`;
const NATIVE_CALL = `await\\s+tools\\.(?<tool>apply_patch|exec_command)\\(\\s*(?<input>${INPUT}|${IDENTIFIER})\\s*\\)`;
const SEPARATOR = `\\s*(?:;|[\\r\\n])\\s*`;
const WRAPPER = new RegExp(
  `^\\s*(?://[^\\r\\n]*\\r?\\n\\s*)*` +
    `(?:(?:const|let)\\s+(?<inputName>${IDENTIFIER})\\s*=\\s*(?<literal>${INPUT})${SEPARATOR})?` +
    `(?:text\\(\\s*${NATIVE_CALL}\\s*\\)|` +
    `(?:const|let)\\s+(?<resultName>${IDENTIFIER})\\s*=\\s*await\\s+tools\\.(?<boundTool>apply_patch|exec_command)\\(\\s*(?<boundInput>${INPUT}|${IDENTIFIER})\\s*\\)${SEPARATOR}text\\(\\s*\\k<resultName>\\s*\\))\\s*;?\\s*$`,
  "u",
);

function readStringLiteral(literal: string): string {
  const quote = literal[0];
  let body = literal.slice(1, -1);
  if ((quote !== "`" && /[\r\n]/u.test(body)) || (quote === "`" && body.includes("${"))) {
    throw new Error("not a static string");
  }
  if (quote === "`") {
    body = body.replace(/\r\n?/gu, "\n");
  }
  return JSON.parse(
    `"${body.replace(/\\[\s\S]|["\r\n\t]/gu, (token) =>
      token === "\\'" || token === "\\`"
        ? token.slice(1)
        : token.startsWith("\\")
          ? token
          : JSON.stringify(token).slice(1, -1),
    )}"`,
  );
}

function readLiteral(input: string): unknown {
  if (!input.startsWith("{")) {
    return readStringLiteral(input);
  }
  const properties = new RegExp(`(${IDENTIFIER}|${STRING})\\s*:\\s*(${SCALAR})`, "gu");
  const entries: Array<[string, unknown]> = [];
  for (const match of input.matchAll(properties)) {
    const key = /^["'`]/u.test(match[1]!) ? readStringLiteral(match[1]!) : match[1]!;
    if (key === "__proto__") {
      return undefined;
    }
    const value = match[2]!;
    entries.push([key, /^["'`]/u.test(value) ? readStringLiteral(value) : JSON.parse(value)]);
  }
  return Object.fromEntries(entries);
}

export function readCodeModeNativeCall(source: unknown): CodeModeNativeCall | undefined {
  if (typeof source !== "string") {
    return undefined;
  }
  const match = WRAPPER.exec(source)?.groups;
  if (
    !match ||
    [match.inputName, match.resultName].some((name) => name === "tools" || name === "text") ||
    (match.inputName && match.inputName === match.resultName)
  ) {
    return undefined;
  }
  const operand = match.input ?? match.boundInput;
  if (!operand || (match.inputName && operand !== match.inputName)) {
    return undefined;
  }
  try {
    parse(`"use strict"; (async () => {\n${source}\n});`, { ecmaVersion: "latest" });
    const input = readLiteral(match.literal ?? operand);
    const tool = match.tool ?? match.boundTool;
    if (
      tool === "apply_patch" &&
      typeof input === "string" &&
      /^\*\*\* Begin Patch\r?\n[\s\S]*\r?\n\*\*\* End Patch(?:\r?\n)?$/u.test(input)
    ) {
      return { name: "apply_patch", arguments: { input } };
    }
    if (
      tool === "exec_command" &&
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

const CODE_MODE_DIRECT_TOOL_NAMESPACES = new Set(["openclaw_direct", "openclaw"]);
const CODE_MODE_NON_IMAGE_TOOLS = new Set([
  "exec_command",
  "apply_patch",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "ls",
  "skills_read",
  "skills_search",
  "tool_search",
  "tool_describe",
  "update_plan",
]);

type AstNode = Record<string, unknown> & { type: string };

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function readStaticMemberChain(
  node: AstNode,
): { root: string; segments: string[] } | "dynamic" | null {
  const target =
    node.type === "ChainExpression" && isAstNode(node.expression) ? node.expression : node;
  if (target.type !== "MemberExpression") {
    return null;
  }
  const segments: string[] = [];
  let current: AstNode = target;
  while (current.type === "MemberExpression") {
    const prop = current.property;
    if (!isAstNode(prop)) {
      return "dynamic";
    }
    if (current.computed === true) {
      if (prop.type === "Literal" && typeof prop.value === "string") {
        segments.unshift(prop.value);
      } else {
        return "dynamic";
      }
    } else if (prop.type === "Identifier" && typeof prop.name === "string") {
      segments.unshift(prop.name);
    } else {
      return "dynamic";
    }
    const obj = current.object;
    if (!isAstNode(obj)) {
      return "dynamic";
    }
    current = obj.type === "ChainExpression" && isAstNode(obj.expression) ? obj.expression : obj;
  }
  if (current.type === "Identifier" && typeof current.name === "string") {
    return { root: current.name, segments };
  }
  return null;
}

function resolveCodeModeToolName(segments: readonly string[]): string | undefined {
  if (segments.length === 1) {
    const name = segments[0]!;
    for (const namespace of CODE_MODE_DIRECT_TOOL_NAMESPACES) {
      const prefix = `${namespace}__`;
      if (name.startsWith(prefix)) {
        return name.slice(prefix.length);
      }
    }
    return name;
  }
  if (segments.length === 2 && CODE_MODE_DIRECT_TOOL_NAMESPACES.has(segments[0]!)) {
    return segments[1];
  }
  return undefined;
}

export function isCodeModeViewImageInspectionExec(source: unknown): boolean {
  if (typeof source !== "string" || !source.trim()) {
    return false;
  }
  let program: unknown;
  try {
    program = parse(`"use strict"; (async () => {\n${source}\n});`, { ecmaVersion: "latest" });
  } catch {
    return false;
  }
  if (!isAstNode(program) || !Array.isArray(program.body)) {
    return false;
  }
  const wrapper = program.body[1];
  if (
    !isAstNode(wrapper) ||
    wrapper.type !== "ExpressionStatement" ||
    !isAstNode(wrapper.expression) ||
    wrapper.expression.type !== "ArrowFunctionExpression"
  ) {
    return false;
  }
  const rootBody = wrapper.expression.body;
  if (!isAstNode(rootBody)) {
    return false;
  }

  let sawViewImage = false;
  let unsafe = false;

  const walk = (value: unknown): void => {
    if (unsafe || !value) {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
        if (unsafe) {
          return;
        }
      }
      return;
    }
    if (!isAstNode(value)) {
      return;
    }
    if (value.type === "Identifier") {
      if (value.name === "tools") {
        unsafe = true;
      }
      return;
    }
    if (value.type === "CallExpression" && isAstNode(value.callee)) {
      const chain = readStaticMemberChain(value.callee);
      if (chain === "dynamic") {
        walk(value.callee);
        walk(value.arguments);
        return;
      }
      if (chain && chain.root === "tools") {
        const toolName = resolveCodeModeToolName(chain.segments);
        if (toolName === "view_image") {
          sawViewImage = true;
        } else if (!toolName || !CODE_MODE_NON_IMAGE_TOOLS.has(toolName)) {
          unsafe = true;
          return;
        }
        walk(value.arguments);
        return;
      }
    }
    if (value.type === "MemberExpression") {
      walk(value.object);
      if (value.computed === true) {
        walk(value.property);
      }
      return;
    }
    if (value.type === "Property") {
      if (value.computed === true) {
        walk(value.key);
      }
      walk(value.value);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "type" || key === "start" || key === "end") {
        continue;
      }
      walk(child);
      if (unsafe) {
        return;
      }
    }
  };

  walk(rootBody);
  return sawViewImage && !unsafe;
}
