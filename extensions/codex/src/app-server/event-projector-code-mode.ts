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

export function codeModeScriptUsesTools(source: unknown): boolean {
  if (typeof source !== "string") {
    return true;
  }
  try {
    const ast = parse(`"use strict"; (async () => {\n${source}\n});`, { ecmaVersion: "latest" });
    let usesTools = false;
    const isToolsName = (node: unknown): boolean =>
      !!node &&
      typeof node === "object" &&
      (node as Record<string, unknown>).type === "Identifier" &&
      (node as Record<string, unknown>).name === "tools";
    const isNonReference = (
      parent: Record<string, unknown> | undefined,
      key: string | undefined,
    ): boolean => {
      if (parent?.type === "Property" && key === "key" && !parent.computed && !parent.shorthand) {
        return true;
      }
      return parent?.type === "MemberExpression" && key === "property" && !parent.computed;
    };
    const scopes: Array<Set<string>> = [];
    const isShadowed = (): boolean => scopes.some((scope) => scope.has("tools"));
    const collectPatternBindings = (node: unknown, names: Set<string>): void => {
      if (!node || typeof node !== "object") {
        return;
      }
      if (Array.isArray(node)) {
        for (const child of node) {
          collectPatternBindings(child, names);
        }
        return;
      }
      const record = node as Record<string, unknown>;
      if (isToolsName(record)) {
        names.add("tools");
        return;
      }
      if (record.type === "AssignmentPattern") {
        collectPatternBindings(record.left, names);
      } else if (record.type === "RestElement") {
        collectPatternBindings(record.argument, names);
      } else if (record.type === "ArrayPattern") {
        collectPatternBindings(record.elements, names);
      } else if (record.type === "ObjectPattern") {
        collectPatternBindings(record.properties, names);
      } else if (record.type === "Property") {
        collectPatternBindings(record.value, names);
      }
    };
    // Collect binding names declared directly in a scope (declarations hoist within it);
    // nested function bodies get their own scope when visited.
    const collectScopeBindings = (node: unknown, names: Set<string>): void => {
      if (!node || typeof node !== "object") {
        return;
      }
      if (Array.isArray(node)) {
        for (const child of node) {
          collectScopeBindings(child, names);
        }
        return;
      }
      const record = node as Record<string, unknown>;
      if (
        record.type === "FunctionDeclaration" ||
        record.type === "FunctionExpression" ||
        record.type === "ArrowFunctionExpression"
      ) {
        if (record.type === "FunctionDeclaration" && isToolsName(record.id)) {
          names.add("tools");
        }
        return;
      }
      if (record.type === "VariableDeclarator") {
        collectPatternBindings(record.id, names);
      } else if (record.type === "CatchClause") {
        collectPatternBindings(record.param, names);
      }
      for (const [childKey, value] of Object.entries(record)) {
        if (childKey === "start" || childKey === "end" || childKey === "loc") {
          continue;
        }
        collectScopeBindings(value, names);
      }
    };
    const visit = (node: unknown, parent?: Record<string, unknown>, key?: string): void => {
      if (usesTools || !node || typeof node !== "object") {
        return;
      }
      if (Array.isArray(node)) {
        for (const child of node) {
          visit(child, parent, key);
        }
        return;
      }
      const record = node as Record<string, unknown> & { type?: unknown; name?: unknown };
      if (
        record.type === "FunctionDeclaration" ||
        record.type === "FunctionExpression" ||
        record.type === "ArrowFunctionExpression"
      ) {
        const names = new Set<string>();
        if (record.type === "FunctionDeclaration" && isToolsName(record.id)) {
          names.add("tools");
        }
        collectPatternBindings(record.params, names);
        scopes.push(names);
        visit(record.body, record, "body");
        scopes.pop();
        return;
      }
      if (record.type === "Program" || record.type === "BlockStatement") {
        const names = new Set<string>();
        collectScopeBindings(record.type === "Program" ? record.body : record.body, names);
        scopes.push(names);
        for (const [childKey, value] of Object.entries(record)) {
          if (childKey === "start" || childKey === "end" || childKey === "loc") {
            continue;
          }
          visit(value, record, childKey);
        }
        scopes.pop();
        return;
      }
      if (
        record.type === "Identifier" &&
        record.name === "tools" &&
        !isNonReference(parent, key) &&
        !isShadowed()
      ) {
        usesTools = true;
        return;
      }
      for (const [childKey, value] of Object.entries(record)) {
        if (childKey === "start" || childKey === "end" || childKey === "loc") {
          continue;
        }
        visit(value, record, childKey);
      }
    };
    visit(ast);
    return usesTools;
  } catch {
    return true;
  }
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

const CODE_MODE_RESULT_RE =
  /^\s*Script (completed|failed)\s*\r?\nWall time\s+\d+(?:\.\d+)?\s+seconds(?:\s+\(code-mode\s+\d+(?:\.\d+)?\s+seconds;\s+overhead\s+[+-]?\d+(?:\.\d+)?\s+seconds\))?\s*\r?\nOutput:\s*([\s\S]*?)\s*$/iu;
const CODE_MODE_PENDING_RE =
  /^\s*Script running with cell ID [^\r\n]+\s*\r?\nWall time\s+\d+(?:\.\d+)?\s+seconds(?:\s+\(code-mode\s+\d+(?:\.\d+)?\s+seconds;\s+overhead\s+[+-]?\d+(?:\.\d+)?\s+seconds\))?\s*\r?\nOutput:\s*([\s\S]*?)\s*$/iu;

export function readCodeModeResult(name: string | undefined, output: string) {
  return name === "exec" || name === "wait" ? CODE_MODE_RESULT_RE.exec(output) : null;
}

export function codeModeWrapperKind(
  name: string,
  output: string,
  execution: RegExpExecArray | null,
) {
  if (name !== "exec" && name !== "wait") {
    return undefined;
  }
  const body =
    execution?.[1]?.toLowerCase() === "completed"
      ? execution[2]
      : CODE_MODE_PENDING_RE.exec(output)?.[1];
  return body === undefined
    ? undefined
    : body.trim()
      ? ("with-output" as const)
      : ("empty" as const);
}

const CODE_MODE_NESTED_CALL_ID =
  /^exec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function isCodeModeNestedCallId(id: string): boolean {
  return CODE_MODE_NESTED_CALL_ID.test(id);
}
