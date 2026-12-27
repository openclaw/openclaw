import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { JsxEmit, ModuleDetectionKind } from "typescript/proto";
import { API, type Checker } from "typescript/sync";
import { isConfigurableTimeoutSource } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { resolveInstalledNativeTypeScriptCompiler } from "./lib/native-typescript.mts";
import { loadRatchetSources, parseRatchetArgs, resolveRatchetBase } from "./lib/shrink-ratchet.mts";
import { getPropertyNameText, toLine, unwrapExpression } from "./lib/ts-guard-utils.mts";

const jsSource = /[.](?:[cm]?[jt]s|[jt]sx)$/u;
type TimeoutHit = { key: string; line: number; advisory?: boolean };

const clientType = /(?:Client|Transport|Connection|Session|Request|OpenAI|Anthropic)$/u;
const operation =
  /(?:^|_)(?:send|request|fetch|execute|connect|listen|read|write|call|run|wait|spawn|open|dispatch|invoke|download|upload|timeout)(?:_|$)/iu;

function rustCallArguments(text: string) {
  const consumed = new Set<number>();
  const mutable = new WeakSet<Set<number>>();
  const tokens = Array.from(
    text.matchAll(
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:br|r)(#{0,255})"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|\b(?:fn|let|for|if|else|while|match)\b|=>|\b\w+(?:::<[\w:,\s]+>)?\s*\(|(?:&\s*(?:mut\s+)?)?(?:::)?(?:\w+::)*\w+\s*\{|\w+|\S/gu,
    ),
  ).filter(([token]) => !token.startsWith("//") && !token.startsWith("/*"));
  const at = (i: number) => tokens[i]?.[0] ?? "";
  type Locals = Map<string, Set<number>>;
  function branch(locals: Locals) {
    const visible = new Map(locals);
    for (const [name, fields] of locals) {
      if (mutable.has(fields)) {
        const copy = new Set(fields);
        mutable.add(copy);
        visible.set(name, copy);
      }
    }
    return visible;
  }
  type Group = {
    kind: "call" | "argument-block" | "other";
    locals: Locals;
    header?: Locals;
    pattern?: boolean;
    matchBody?: boolean;
    arms?: Locals;
    fields?: Set<number>;
    binding?: string;
    nameAt?: number;
  };
  let initializer: number | undefined;
  const startsArgument = (before: string) => before.endsWith("(") || before === ",";
  const endsArgument = (after: string) => after === ")" || after === ",";
  const groups: Group[] = [{ kind: "other", locals: new Map() }];
  for (const [i, [token]] of tokens.entries()) {
    const group = groups.at(-1)!;
    const prev = at(i - 1);
    const next = at(i + 1);
    if (token === "if" && group.arms && group.pattern) {
      group.pattern = false;
    } else if (/^(?:fn|if|else|while|for|match)$/u.test(token)) {
      group.header = token === "fn" ? new Map() : branch(group.header ?? group.locals);
      group.matchBody = token === "match";
    }
    const locals = group.header ?? group.locals;
    if (token === "for" || token === "let") {
      group.pattern = true;
      const name = i + (next === "mut" ? 2 : 1);
      group.nameAt =
        token === "let" &&
        /^\w+$/u.test(at(name)) &&
        (at(name + 1) === "=" || (at(name + 1) === ":" && at(name + 2) !== ":"))
          ? name
          : undefined;
    } else if (token === "=" || token === "in" || token === "=>") {
      initializer = token === "=" && group.pattern ? group.nameAt : undefined;
      group.nameAt = undefined;
      group.pattern = false;
    }
    if (token.endsWith("(") || token === "[") {
      const method = token.split(/[:(\s]/u, 1)[0]!;
      const constructor = prev === ":" && at(i - 2) === ":" && clientType.test(at(i - 3));
      groups.push({
        kind: !group.pattern && (operation.test(method) || constructor) ? "call" : "other",
        locals,
        pattern: group.pattern,
      });
    } else if (token.endsWith("{")) {
      const argument = group.kind === "call" && startsArgument(prev);
      const bound = token !== "{" && prev === "=" ? initializer : undefined;
      const fields =
        bound !== undefined ? new Set<number>() : argument && token !== "{" ? consumed : undefined;
      if (bound !== undefined && fields && at(bound - 1) === "mut") {
        mutable.add(fields);
      }
      groups.push({
        kind: argument && token === "{" ? "argument-block" : "other",
        locals: group.matchBody ? branch(locals) : group.pattern ? locals : new Map(locals),
        pattern: group.matchBody || group.pattern,
        arms: group.matchBody ? locals : undefined,
        fields,
        binding: bound !== undefined ? at(bound) : undefined,
      });
      if (!group.pattern) {
        group.header = undefined;
        group.matchBody = false;
      }
    } else if (token === "]" || token === "}" || token === ")") {
      if (groups.length > 1) {
        groups.pop();
        const parent = groups.at(-1)!;
        if (group.binding && group.fields && next === ";") {
          parent.locals.set(group.binding, group.fields);
        }
        if (parent.arms && !parent.pattern && token === "}" && next !== ",") {
          parent.pattern = true;
          parent.locals = branch(parent.arms);
        }
      }
    } else {
      if (next === ":") {
        group.fields?.add(i);
      }
      if (group.arms && token === ",") {
        group.pattern = true;
        group.locals = branch(group.arms);
      }
      if (token === ";") {
        group.header = undefined;
        group.pattern = false;
      }
      const fields =
        prev === "." || (prev === ":" && at(i - 2) === ":") ? undefined : locals.get(token);
      if (fields) {
        const borrowed = prev === "mut" && at(i - 2) === "&";
        const argumentStart = borrowed ? at(i - 3) : prev === "&" ? at(i - 2) : prev;
        if (mutable.has(fields) && !group.pattern) {
          const member = next === "." ? at(i + 2) : undefined;
          const op = member === undefined ? i + 1 : i + 3;
          const write =
            /^(?:=(?!=)|(?:[+*/%&|^-]|<<|>>)=)/u.test(at(op) + at(op + 1) + at(op + 2)) ||
            (borrowed && member !== undefined);
          const setter = member?.match(/^set_(\w+)\s*\($/u)?.[1];
          if (write && member === undefined) {
            fields.clear();
          } else if (write || setter) {
            for (const field of fields) {
              if (at(field) === (setter ?? member)) {
                fields.delete(field);
              }
            }
          }
        }
        const clone =
          next === "." && /^(?:clone|to_owned)\s*\($/u.test(at(i + 2)) && at(i + 3) === ")";
        const after = clone ? at(i + 4) : next;
        if (prev === "=" && initializer !== undefined && after === ";") {
          const copied = new Set(fields);
          if (at(initializer - 1) === "mut") {
            mutable.add(copied);
          }
          locals.set(at(initializer), copied);
        }
        const direct =
          group.kind === "call" && startsArgument(argumentStart) && endsArgument(after);
        const tail =
          group.kind === "argument-block" &&
          prev === ";" &&
          next === "}" &&
          endsArgument(at(i + 2));
        if (!group.pattern && (direct || tail)) {
          for (const field of fields) {
            consumed.add(field);
          }
        }
        if (group.pattern || (borrowed && next !== ".")) {
          locals.delete(token);
        }
      }
    }
  }
  return new Set(Array.from(consumed, (field) => tokens[field]!.index));
}

function nativeCallArguments(text: string, python: boolean) {
  const offsets = new Set<number>();
  const groups: ("call" | "signature" | "group")[] = [];
  const moduleBindings = new Map<string, number>();
  let bindings = moduleBindings;
  let declarationLine = -1;
  const assignment = /(\w+)\s*([:=])\s*(\w+)/uy;
  const tokens =
    /#[^\n]*|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:(?:class|def|fun|func)\s+(?:<[\w.,:?*<>\s]+>\s*)?)?\w+\s*(?:<[\w.,:?*<>\s]+>|\[[\w.,:[\]\s]+\])?\s*\(|[([{)\]}]|\b\w+(?=\s*[:=,)])/gu;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (/^["'#/]/u.test(token)) {
      continue;
    }
    const lineStart = text.lastIndexOf("\n", index - 1) + 1;
    if (python && !groups.length && lineStart > declarationLine && !/\s/u.test(text[lineStart]!)) {
      bindings = moduleBindings;
    }
    if (token.endsWith("(")) {
      if (/^(?:class|def|fun|func)\s/u.test(token)) {
        declarationLine = lineStart;
        bindings = new Map(moduleBindings);
        groups.push("signature");
      } else {
        groups.push(token === "(" ? "group" : "call");
      }
    } else if (token === "[" || token === "{") {
      groups.push("group");
    } else if (token === "]" || token === "}" || token === ")") {
      groups.pop();
    } else {
      assignment.lastIndex = index;
      const match = assignment.exec(text);
      if (groups.at(-1) === "call") {
        offsets.add(index);
        if (
          match &&
          /timeout/iu.test(token) &&
          /^\s*[,)]/u.test(text.slice(assignment.lastIndex))
        ) {
          const binding = bindings.get(match[3]!);
          if (binding !== undefined) {
            offsets.add(binding);
          }
        }
      } else if (groups.at(-1) === "signature") {
        bindings.delete(token);
      } else if (match?.[2] === "=" && text[index - 1] !== ".") {
        if (/^[\d_]+$/u.test(match[3]!)) {
          bindings.set(token, index);
        } else {
          bindings.delete(token);
        }
      }
    }
  }
  return offsets;
}

const commandOptions = new Map([
  ["env", /^(?:-[uCS]|--(?:unset|chdir|split-string))$/u],
  [
    "sudo",
    /^(?:-[ughrptCDRT]|--(?:user|group|host|role|prompt|type|chdir|chroot|command-timeout))$/u,
  ],
  ["nice", /^(?:-n|--adjustment)$/u],
  [
    "curl",
    /^(?:-[fsSLkqvNIOi046g]*[aAbcCdDeEFhHKmoPQrtTuUwxXyYz]|--(?:data(?:-\w+)?|form(?:-string)?|json|header|output|url(?:-query)?|user(?:-agent)?|config|request|cookie|referer|proxy|upload-file|write-out|connect-timeout|max-time))$/u,
  ],
  [
    "wget",
    /^(?:-[aeioOtxTUBP]|--(?:header|post-data|post-file|body-data|body-file|user-agent|output-document|output-file|execute|config|(?:read-|dns-|connect-)?timeout))$/u,
  ],
  ["openclaw", /^(?:--[^=]+|-\w)$/u],
]);

async function shellScanner(resources: DisposableStack) {
  const { Language, Parser } = await import("web-tree-sitter");
  await Parser.init();
  const grammar = createRequire(import.meta.url).resolve("tree-sitter-bash/tree-sitter-bash.wasm");
  const parser = new Parser().setLanguage(await Language.load(grammar));
  resources.defer(() => parser.delete());
  return function argumentsIn(text: string): Set<number> {
    const tree = parser.parse(text);
    if (!tree) {
      throw new Error("Could not parse shell script for timeout checks");
    }
    const argumentsAt = new Set<number>();
    try {
      for (const command of tree.rootNode.descendantsOfType("command")) {
        const name = command.childForFieldName("name");
        if (!name) {
          continue;
        }
        const words = [name, ...command.childrenForFieldName("argument")].map((node) => {
          const quoted = /^["']/u.test(node.text) && node.text.at(-1) === node.text[0];
          return {
            value: quoted ? node.text.slice(1, -1) : node.text,
            start: node.startIndex + (quoted ? 1 : 0),
          };
        });
        let wrapper = true;
        let wrapperOption: RegExp | undefined;
        let shell = false;
        let takesValue: RegExp | undefined;
        let script = false;
        let operand = false;
        for (const { value, start } of words) {
          if (wrapper) {
            if (operand) {
              operand = false;
              continue;
            }
            if (/^(?:-|\w+=)/u.test(value)) {
              operand = wrapperOption?.test(value) ?? false;
              continue;
            }
            const executable = value.slice(value.lastIndexOf("/") + 1);
            if (/^(?:command|env|exec|sudo|time|nice|nohup)$/u.test(executable)) {
              wrapperOption = commandOptions.get(executable);
              continue;
            }
            if (/^(?:echo|printf)$/u.test(executable)) {
              break;
            }
            if (executable === "timeout") {
              argumentsAt.add(start + value.length - executable.length);
            }
            takesValue = commandOptions.get(executable);
            shell = /^(?:ba|da|k|z)?sh$/u.test(executable);
            wrapper = false;
          } else if (script) {
            for (const offset of argumentsIn(value)) {
              argumentsAt.add(start + offset);
            }
            break;
          } else if (value === "--") {
            break;
          } else if (operand) {
            operand = false;
          } else if (shell && /^-[a-zA-Z]*c[a-zA-Z]*$/u.test(value)) {
            script = true;
          } else {
            const explicitUnit = /^--(?:[a-z-]+-)?timeout-(?:ms|seconds)(?:=|$)/u.test(value);
            if ((takesValue || explicitUnit) && value.startsWith("--") && !/\s/u.test(value)) {
              argumentsAt.add(start);
            }
            operand = takesValue?.test(value) ?? /^--[^=]+$/u.test(value);
          }
        }
      }
      return argumentsAt;
    } finally {
      tree.delete();
    }
  };
}

function nativeTimeouts(file: string, text: string, shellArguments?: Set<number>) {
  const hits: TimeoutHit[] = [];
  const args = file.endsWith(".rs")
    ? rustCallArguments(text)
    : /\.(?:kt|py|swift)$/u.test(file)
      ? nativeCallArguments(text, file.endsWith(".py"))
      : undefined;
  let offset = 0;
  const fixed =
    /\b(?:withTimeout(?:OrNull)?|timeoutInterval(?:ForRequest|ForResource)?|connectTimeout|readTimeout|writeTimeout|callTimeout|(?:connect_|read_|write_)?timeout|set(?:Read|Write|Connect)Timeout)\s*(?:[(:=]\s*|\s+)(?:Duration::from_(?:secs|millis)\s*\(\s*)?([0-9][0-9_.]*)(?:L|\.seconds|\.milliseconds)?(?=\s*(?:$|[),;{}]|\\$))|(?:(?:--(?:(?:[a-z\d]+-)*timeout(?:-(?:ms|seconds))?|max-time)|-TimeoutSec)(?:=|\s+)|\btimeout\s+)(\d+(?:\.\d+)?)(?=$|[\s;&|)"'])/gu;
  for (const [index, line] of text.split("\n").entries()) {
    const lineStart = offset;
    offset += line.length + 1;
    if (/^\s*(?:#|\/\/|\*)/u.test(line)) {
      continue;
    }
    for (const hit of line.matchAll(fixed)) {
      if (!(Number.parseFloat((hit[1] ?? hit[2]!).replaceAll("_", "")) > 0)) {
        continue;
      }
      const advisory = shellArguments
        ? !shellArguments.has(lineStart + hit.index)
        : /^\w+\s*[:=]/u.test(hit[0]) &&
          !/(?:\.|--)\s*$/u.test(line.slice(0, hit.index)) &&
          !args?.has(lineStart + hit.index);
      hits.push({ key: hit[0].replaceAll(/\s+/gu, " "), line: index + 1, advisory });
    }
  }
  return hits;
}

function cancelsWork(callback: ts.Expression | undefined): boolean {
  if (!callback) {
    return false;
  }
  const cancels = (node: ts.Expression) => {
    const name = ts.isPropertyAccessExpression(node) ? node.name : node;
    return ts.isIdentifier(name) && ["abort", "reject", "onTimeout"].includes(name.text);
  };
  function visit(node: ts.Node): boolean | undefined {
    if (ts.isCallExpression(node) && cancels(node.expression)) {
      return true;
    }
    return node.forEachChild(visit);
  }
  return cancels(callback) || Boolean(visit(callback));
}

function objectMethod(callee: ts.Expression) {
  const node = unwrapExpression(callee);
  return ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Object"
    ? node.name.text
    : undefined;
}

function isNullish(argument: ts.Expression | undefined, checker: Checker): boolean {
  const node = argument && unwrapExpression(argument);
  if (!node || node.kind === ts.SyntaxKind.NullKeyword) {
    return true;
  }
  if (!ts.isIdentifier(node) || node.text !== "undefined") {
    return false;
  }
  const symbol = checker.getSymbolAtLocation(node);
  return symbol !== undefined && checker.isUndefinedSymbol(symbol);
}

function dataTransform(callee: ts.Expression, checker: Checker) {
  const node = unwrapExpression(callee);
  if (
    ts.isIdentifier(node) &&
    node.text === "structuredClone" &&
    !checker.getSymbolAtLocation(node)
  ) {
    return "clone";
  }
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "JSON" &&
    (node.name.text === "stringify" || node.name.text === "parse") &&
    !checker.getSymbolAtLocation(node.expression)
  ) {
    return node.name.text;
  }
  return undefined;
}

type OptionsForm = "options" | "entries" | "json";
type KeyFilter = (key: string) => boolean;

function intersectKeys(first?: KeyFilter, second?: KeyFilter): KeyFilter | undefined {
  return first && second ? (key) => first(key) && second(key) : (first ?? second);
}

function optionValue(property: ts.Node) {
  if (ts.isArrayLiteralExpression(property)) {
    return property.elements[1];
  }
  if (ts.isPropertyAssignment(property)) {
    return property.initializer;
  }
  if (ts.isShorthandPropertyAssignment(property) && ts.isIdentifier(property.name)) {
    return property.name;
  }
  return undefined;
}

function namedJsonLists(
  source: ts.SourceFile,
  constants: Map<string, ts.Expression>,
  checker: Checker,
) {
  function arrayFor(expression: ts.Identifier) {
    const seen = new Set<ts.Expression>();
    let value: ts.Expression = expression;
    while (ts.isIdentifier(value)) {
      const initializer = constants.get(value.text);
      if (!initializer || seen.has(initializer)) {
        return undefined;
      }
      const symbol = ts.isShorthandPropertyAssignment(value.parent)
        ? checker.getShorthandAssignmentValueSymbol(value.parent)
        : checker.getSymbolAtLocation(value);
      const declaration = symbol?.valueDeclaration?.resolve();
      if (
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        declaration.initializer !== initializer
      ) {
        return undefined;
      }
      seen.add(initializer);
      value = unwrapExpression(initializer);
    }
    return ts.isArrayLiteralExpression(value) ? value : undefined;
  }
  const allowed = new Set<ts.Node>();
  const escaped = new Set<ts.ArrayLiteralExpression>();
  for (const initializer of constants.values()) {
    const declaration = initializer.parent;
    if (
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableStatement(declaration.parent.parent) &&
      !declaration.parent.parent.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      )
    ) {
      allowed.add(declaration.name);
      allowed.add(unwrapExpression(initializer));
    }
  }
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      node.arguments[1] &&
      dataTransform(node.expression, checker) === "stringify"
    ) {
      allowed.add(unwrapExpression(node.arguments[1]));
    }
    if (ts.isIdentifier(node) && !allowed.has(node)) {
      const array = arrayFor(node);
      if (array) {
        escaped.add(array);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return (name: ts.Identifier) => {
    const array = arrayFor(name);
    return array && !escaped.has(array) ? array : undefined;
  };
}

function inputForm(
  node: ts.CallExpression | ts.NewExpression,
  form: OptionsForm,
  checker: Checker,
  namedList: (name: ts.Identifier) => ts.ArrayLiteralExpression | undefined,
): OptionsForm | KeyFilter | undefined {
  const method = objectMethod(node.expression);
  const transform = ts.isCallExpression(node) && dataTransform(node.expression, checker);
  if (
    method === "freeze" ||
    transform === "clone" ||
    (form === "entries" &&
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Map")
  ) {
    return form;
  }
  if (form === "entries" && method === "entries") {
    return "options";
  }
  if (form === "options" && method === "fromEntries") {
    return "entries";
  }
  if (form === "options" && transform === "parse" && isNullish(node.arguments?.[1], checker)) {
    return "json";
  }
  if (form === "json" && transform === "stringify") {
    const argument = node.arguments?.[1];
    if (isNullish(argument, checker)) {
      return () => true;
    }
    const value = argument && unwrapExpression(argument);
    const list = value && ts.isIdentifier(value) ? namedList(value) : value;
    if (list && ts.isArrayLiteralExpression(list)) {
      const keys = new Set(
        list.elements
          .map(unwrapExpression)
          .filter((key) => ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key))
          .map((key) => key.text),
      );
      return (key) => keys.has(key);
    }
  }
  return undefined;
}

function globalBoolean(expr: ts.Expression, checker: Checker) {
  return ts.isIdentifier(expr) && expr.text === "Boolean" && !checker.getSymbolAtLocation(expr);
}

function retainsPositive(expr: ts.Expression, value: string, checker: Checker): boolean {
  const node = unwrapExpression(expr);
  if (ts.isIdentifier(node)) {
    return node.text === value;
  }
  if (ts.isCallExpression(node) && globalBoolean(node.expression, checker) && node.arguments[0]) {
    return retainsPositive(node.arguments[0], value, checker);
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isPrefixUnaryExpression(node.operand) &&
    node.operand.operator === ts.SyntaxKind.ExclamationToken
  ) {
    return retainsPositive(node.operand.operand, value, checker);
  }
  if (!ts.isBinaryExpression(node)) {
    return false;
  }
  const { left, right, operatorToken } = node;
  if (operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return retainsPositive(left, value, checker) && retainsPositive(right, value, checker);
  }
  if (
    ts.isIdentifier(left) &&
    left.text === value &&
    ts.isNumericLiteral(right) &&
    Number(right.text) === 0
  ) {
    return [
      ts.SyntaxKind.GreaterThanToken,
      ts.SyntaxKind.GreaterThanEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ].includes(operatorToken.kind);
  }
  return (
    (operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken ||
      operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
    ts.isIdentifier(left) &&
    left.text === value &&
    isNullish(right, checker)
  );
}

function entryFilter(
  predicate: ts.Expression | undefined,
  checker: Checker,
): KeyFilter | "positive" | undefined {
  if (predicate && globalBoolean(predicate, checker)) {
    return () => true;
  }
  if (
    !predicate ||
    (!ts.isArrowFunction(predicate) && !ts.isFunctionExpression(predicate)) ||
    predicate.asteriskToken ||
    predicate.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
  ) {
    return undefined;
  }
  let body = predicate.body;
  if (ts.isBlock(body)) {
    const statement = body.statements.length === 1 && body.statements[0];
    if (!statement || !ts.isReturnStatement(statement) || !statement.expression) {
      return undefined;
    }
    body = statement.expression;
  }
  body = unwrapExpression(body);
  if (body.kind === ts.SyntaxKind.TrueKeyword || body.kind === ts.SyntaxKind.FalseKeyword) {
    return () => body.kind === ts.SyntaxKind.TrueKeyword;
  }
  const pattern = predicate.parameters[0]?.name;
  if (!pattern || !ts.isArrayBindingPattern(pattern)) {
    return undefined;
  }
  const [binding, value] = pattern.elements;
  if (
    value &&
    ts.isBindingElement(value) &&
    !value.dotDotDotToken &&
    value.name &&
    ts.isIdentifier(value.name) &&
    retainsPositive(body, value.name.text, checker)
  ) {
    return "positive";
  }
  if (
    !binding ||
    !ts.isBindingElement(binding) ||
    binding.dotDotDotToken ||
    !binding.name ||
    !ts.isIdentifier(binding.name) ||
    !ts.isBinaryExpression(body)
  ) {
    return undefined;
  }
  const { left, operatorToken, right } = body;
  if (!ts.isIdentifier(left) || left.text !== binding.name.text || !ts.isStringLiteral(right)) {
    return undefined;
  }
  switch (operatorToken.kind) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsToken:
      return (key) => key === right.text;
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsToken:
      return (key) => key !== right.text;
    default:
      return undefined;
  }
}

function fixedTimeouts(source: ts.SourceFile, checker: Checker) {
  const constants = new Map<string, ts.Expression>();
  function collectConstants(statement: ts.Node) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const entry of statement.declarationList.declarations) {
        if (ts.isIdentifier(entry.name) && entry.initializer) {
          constants.set(entry.name.text, entry.initializer);
        }
      }
    }
    statement.forEachChild(collectConstants);
  }
  collectConstants(source);
  function excludeAmbiguousBindings(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) ||
      ts.isParameterDeclaration(node) ||
      ts.isBindingElement(node)
    ) {
      const name = node.name;
      if (
        name &&
        ts.isIdentifier(name) &&
        (ts.isBindingElement(node) ||
          ts.isParameterDeclaration(node) ||
          constants.get(name.text) !== node.initializer)
      ) {
        constants.delete(name.text);
      }
    }
    node.forEachChild(excludeAmbiguousBindings);
  }
  if (constants.size) {
    excludeAmbiguousBindings(source);
  }
  function hasJsonValue(value: ts.Expression | undefined): boolean {
    const node = value && unwrapExpression(value);
    return (
      node !== undefined &&
      (ts.isNumericLiteral(node) ||
        ts.isStringLiteral(node) ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
          hasJsonValue(node.right)) ||
        fixedValue(node) !== undefined)
    );
  }
  let lists: ReturnType<typeof namedJsonLists> | undefined;
  const namedList = (name: ts.Identifier) =>
    constants.has(name.text)
      ? (lists ??= namedJsonLists(source, constants, checker))(name)
      : undefined;
  const deadlineField = /^(?:timeout|[a-z]\w*Timeout)(?:Ms|Seconds)?$/u;
  const replacements = new Map<ts.Identifier, ts.BinaryExpression[]>();
  function resolveObjectInitializer(binding: ts.Identifier) {
    const seen = new Set<string>();
    let value: ts.Expression = binding;
    while (ts.isIdentifier(value)) {
      const initial = constants.get(value.text);
      if (!initial) {
        const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration?.resolve();
        if (
          !declaration ||
          (!ts.isParameterDeclaration(declaration) && !ts.isBindingElement(declaration)) ||
          !declaration.name ||
          !ts.isIdentifier(declaration.name)
        ) {
          return undefined;
        }
        const latest = replacements
          .get(declaration.name)
          ?.findLast(
            (write) =>
              write.end < value.pos &&
              write.parent.parent.pos <= value.pos &&
              write.parent.parent.end >= value.end,
          );
        return latest?.right ?? declaration.name;
      }
      if (seen.has(value.text)) {
        return undefined;
      }
      seen.add(value.text);
      value = unwrapExpression(initial);
    }
    return value;
  }
  type Write = ts.BinaryExpression;
  type Fields = Map<string, Set<Write | undefined>>;
  type State = Map<ts.Expression, Fields>;
  let state: State = new Map();
  const atUse = new WeakMap<ts.Identifier, Fields>();
  const appliedWrites = new Map<Write, string>();
  const uncertainWrites = new Map<Write, string>();
  function joinWrites(before: State, left: State, right: State) {
    const merged: State = new Map();
    for (const object of new Set([...left.keys(), ...right.keys()])) {
      const a = left.get(object);
      const b = right.get(object);
      const fields: Fields = new Map();
      for (const key of new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])) {
        const alternatives = new Set([
          ...(a?.get(key) ?? [undefined]),
          ...(b?.get(key) ?? [undefined]),
        ]);
        fields.set(key, alternatives);
        for (const prior of before.get(object)?.get(key) ?? []) {
          if (prior && !alternatives.has(prior)) {
            uncertainWrites.set(prior, key);
          }
        }
      }
      merged.set(object, fields);
    }
    return merged;
  }
  function recordWrite(node: ts.BinaryExpression) {
    if (
      node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isExpressionStatement(node.parent)
    ) {
      return;
    }
    const target = unwrapExpression(node.left);
    if (ts.isIdentifier(target)) {
      const declaration = checker.getSymbolAtLocation(target)?.valueDeclaration?.resolve();
      if (
        declaration &&
        (ts.isParameterDeclaration(declaration) || ts.isBindingElement(declaration)) &&
        declaration.name &&
        ts.isIdentifier(declaration.name)
      ) {
        const previous = replacements.get(declaration.name) ?? [];
        previous.push(node);
        replacements.set(declaration.name, previous);
        for (const [key, writes] of state.get(declaration.name) ?? []) {
          for (const write of writes) {
            if (write) {
              uncertainWrites.set(write, key);
            }
          }
        }
      }
      return;
    }
    if (
      (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) ||
      !ts.isIdentifier(target.expression)
    ) {
      return;
    }
    const object = resolveObjectInitializer(target.expression);
    const key = ts.isPropertyAccessExpression(target)
      ? target.name.text
      : ts.isStringLiteral(target.argumentExpression)
        ? target.argumentExpression.text
        : undefined;
    if (!key || !object || !deadlineField.test(key)) {
      return;
    }
    state.set(object, new Map(state.get(object)).set(key, new Set([node])));
  }
  const requestProperties = new Set<ts.Node>();
  const otherProperties = new Set<ts.Node>();
  function collectOptions(
    value: ts.Expression,
    keys: Map<string, ts.Expression | undefined>,
    seen: Set<ts.Node>,
    properties: Set<ts.Node>,
    include?: KeyFilter,
    form: OptionsForm = "options",
  ) {
    const node = unwrapExpression(value);
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const initializer = resolveObjectInitializer(node);
      if (initializer) {
        for (const [key, alternatives] of atUse.get(node) ?? []) {
          if (form !== "options" || keys.has(key) || (include && !include(key))) {
            continue;
          }
          if (!alternatives.has(undefined)) {
            const values = Array.from(alternatives, (write) => write?.right);
            keys.set(key, values.every(hasJsonValue) ? values[0] : undefined);
          }
          if (properties === requestProperties) {
            for (const write of alternatives) {
              if (write) {
                appliedWrites.set(write, key);
              }
            }
          }
        }
        collectOptions(initializer, keys, seen, properties, include, form);
      }
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const first = node.arguments?.[0];
      const input = first && inputForm(node, form, checker, namedList);
      if (first && typeof input === "function") {
        const serialized = new Map(keys);
        collectOptions(
          first,
          serialized,
          new Set(seen),
          properties,
          intersectKeys(input, include),
          "options",
        );
        for (const [key, propertyValue] of serialized) {
          if (hasJsonValue(propertyValue)) {
            keys.set(key, propertyValue);
          }
        }
      } else if (first && typeof input === "string") {
        collectOptions(first, keys, seen, properties, include, input);
      } else if (form === "entries" && ts.isPropertyAccessExpression(node.expression)) {
        const filter =
          node.expression.name.text === "filter" ? entryFilter(first, checker) : undefined;
        const keep = typeof filter === "function" ? filter : undefined;
        collectOptions(
          node.expression.expression,
          keep ? keys : new Map(keys),
          new Set(seen),
          filter ? properties : otherProperties,
          intersectKeys(keep, include),
          "entries",
        );
      }
    } else if (ts.isSatisfiesExpression(node)) {
      collectOptions(node.expression, keys, seen, properties, include, form);
    } else if (ts.isConditionalExpression(node)) {
      const left = new Map(keys);
      const right = new Map(keys);
      collectOptions(node.whenTrue, left, new Set(seen), properties, include, form);
      collectOptions(node.whenFalse, right, new Set(seen), properties, include, form);
      for (const [key, propertyValue] of left) {
        if (right.has(key)) {
          keys.set(key, hasJsonValue(right.get(key)) ? propertyValue : undefined);
        }
      }
    } else if (form === "entries" && ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements.toReversed()) {
        if (ts.isSpreadElement(element)) {
          collectOptions(element.expression, keys, seen, properties, include, "entries");
          continue;
        }
        const pair = unwrapExpression(element);
        const key = ts.isArrayLiteralExpression(pair) ? pair.elements[0] : undefined;
        if (
          key &&
          ts.isStringLiteral(key) &&
          !keys.has(key.text) &&
          (!include || include(key.text))
        ) {
          keys.set(key.text, optionValue(pair));
          properties.add(pair);
        }
      }
    } else if (form === "options" && ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties.toReversed()) {
        if (ts.isSpreadAssignment(property)) {
          collectOptions(property.expression, keys, seen, properties, include, form);
        } else {
          const name = getPropertyNameText(property.name);
          if (name && keys.has(name)) {
            otherProperties.add(property);
          } else if (name && (!include || include(name))) {
            keys.set(name, optionValue(property));
            properties.add(property);
          }
        }
      }
    }
  }
  const imports = new Map<string, { binding: ts.Node; module: string; method?: string }>();
  for (const [name, value] of constants) {
    const init = unwrapExpression(value);
    if (
      ts.isCallExpression(init) &&
      ts.isIdentifier(init.expression) &&
      init.expression.text === "require" &&
      init.arguments.length === 1 &&
      ts.isStringLiteral(init.arguments[0]!) &&
      !checker.getSymbolAtLocation(init.expression)?.declarations?.length
    ) {
      imports.set(name, { binding: value.parent, module: init.arguments[0].text });
    }
  }
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (
      !clause ||
      clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      !["bun", "axios", "child_process", "node:child_process"].includes(module)
    ) {
      continue;
    }
    if (clause.name) {
      imports.set(clause.name.text, { binding: clause, module });
    }
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) {
      imports.set(named.name.text, { binding: named, module });
    } else if (named) {
      for (const binding of named.elements) {
        const method = (binding.propertyName ?? binding.name).text;
        if (!binding.isTypeOnly) {
          imports.set(binding.name.text, {
            binding,
            module,
            method: method === "default" ? undefined : method,
          });
        }
      }
    }
  }
  function imported(node: ts.Expression) {
    const item = ts.isIdentifier(node) ? imports.get(node.text) : undefined;
    return item &&
      checker
        .getSymbolAtLocation(node)
        ?.declarations?.some((decl) => decl.resolve() === item.binding)
      ? item
      : undefined;
  }
  function optionIndex(node: ts.CallExpression | ts.NewExpression) {
    const callee = unwrapExpression(node.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    if (!ts.isIdentifier(name)) {
      return -1;
    }
    const owner = ts.isPropertyAccessExpression(callee)
      ? unwrapExpression(callee.expression)
      : undefined;
    const origin = imported(owner ?? callee);
    const method = (!owner && origin?.method) || name.text;
    const last = (node.arguments?.length ?? 0) - 1;
    if (ts.isNewExpression(node)) {
      return clientType.test(method) ? last : -1;
    }
    if (/^exec(?:Sync)?$/u.test(method)) {
      return 1;
    }
    if (/^(?:execFile|spawn)(?:Sync)?$/u.test(method)) {
      if (last !== 0 || !method.startsWith("spawn")) {
        return [1, 2];
      }
      if (origin?.module === "bun" && (owner ? !origin.method : Boolean(origin.method))) {
        return 0;
      }
      if (!owner) {
        return -1;
      }
      const runtime =
        ts.isPropertyAccessExpression(owner) && owner.name.text === "Bun"
          ? owner.expression
          : owner;
      const expected = runtime === owner ? "Bun" : "globalThis";
      return ts.isIdentifier(runtime) &&
        runtime.text === expected &&
        !checker.getSymbolAtLocation(runtime)?.declarations?.length
        ? 0
        : -1;
    }
    const receiver = owner ?? callee;
    const axios = origin
      ? origin.module === "axios" && origin.method === undefined
      : ts.isIdentifier(receiver) &&
        receiver.text === "axios" &&
        !checker.getSymbolAtLocation(receiver);
    if (owner) {
      if (/^(?:post|put|patch)(?:Form)?$/u.test(method)) {
        return ts.isPropertyAccessExpression(owner) && owner.name.text === "request" ? 1 : 2;
      }
      if (/^(?:get|delete|head|options)$/u.test(method)) {
        return 1;
      }
      if (method === "create" && axios) {
        return 0;
      }
      if (
        /^(?:goto|click|dblclick|hover|fill|type|press|innerText|textContent|waitFor\w*)$/u.test(
          method,
        )
      ) {
        return last;
      }
      if (method === "send" && (!ts.isIdentifier(owner) || !/client$/iu.test(owner.text))) {
        return -1;
      }
    }
    return operation.test(method) ||
      (!owner && axios) ||
      /^(?:execa|callGateway|fetchWithTimeout|runWithTimeout)$/u.test(method)
      ? last
      : -1;
  }
  let exceptions: State[] | undefined;
  function collectRequestObjects(node: ts.Node, breaks?: State[]): boolean {
    if (breaks && ts.isTryStatement(node) && node.finallyBlock) {
      const pending: State[] = [];
      const entered = state;
      state = new Map(entered);
      const outerExceptions = exceptions;
      const failures: State[] = [];
      exceptions = failures;
      const normal = collectRequestObjects(node.tryBlock, pending);
      const afterTry = state;
      if (node.catchClause) {
        state = failures.length
          ? failures.reduce((left, right) => joinWrites(entered, left, right))
          : new Map(entered);
        failures.length = 0;
      }
      const recovered = node.catchClause && collectRequestObjects(node.catchClause.block, pending);
      exceptions = outerExceptions;
      const fallthrough =
        normal && recovered ? joinWrites(entered, afterTry, state) : normal ? afterTry : state;
      const cleanup = node.finallyBlock;
      const propagate = (paths: State[], target: State[] | undefined) => {
        if (!target || paths.length === 0) {
          return;
        }
        state = paths.reduce((left, right) => joinWrites(entered, left, right));
        if (collectRequestObjects(cleanup, breaks)) {
          target.push(state);
        }
      };
      propagate(pending, breaks);
      propagate(failures, outerExceptions);
      state = fallthrough;
      return collectRequestObjects(node.finallyBlock, breaks) && Boolean(normal || recovered);
    }
    if (breaks && ts.isBreakStatement(node) && !node.label) {
      breaks.push(new Map(state));
      return false;
    }
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let reachable = true;
      for (const statement of node.statements) {
        if (ts.isFunctionDeclaration(statement)) {
          collectRequestObjects(statement);
        } else if (reachable) {
          reachable = collectRequestObjects(statement, breaks);
        }
      }
      return reachable;
    }
    if (ts.isIfStatement(node)) {
      collectRequestObjects(node.expression);
      const before = state;
      state = new Map(before);
      const thenContinues = collectRequestObjects(node.thenStatement, breaks);
      const left = state;
      state = new Map(before);
      const elseContinues =
        !node.elseStatement || collectRequestObjects(node.elseStatement, breaks);
      if (thenContinues) {
        state = elseContinues ? joinWrites(before, left, state) : left;
      }
      return thenContinues || elseContinues;
    }
    if (
      ts.isWhileStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const before = state;
      state = new Map(before);
      node.forEachChild((child) => {
        if (child !== node.statement) {
          collectRequestObjects(child);
        }
      });
      const condition = ts.isForStatement(node)
        ? node.condition
        : ts.isWhileStatement(node)
          ? node.expression
          : node;
      const optional = condition && condition.kind !== ts.SyntaxKind.TrueKeyword;
      const exits: State[] = optional ? [before] : [];
      const header = new Map(state);
      const reachesBackEdge = collectRequestObjects(node.statement, exits);
      if (reachesBackEdge) {
        if (optional) {
          exits.push(state);
        }
        if ([...state].some(([object, fields]) => fields !== header.get(object))) {
          state = joinWrites(header, header, state);
          collectRequestObjects(node.statement, exits);
        }
      }
      state = exits.length
        ? exits.reduce((left, right) => joinWrites(before, left, right))
        : before;
      return true;
    }
    const outer = ts.isFunctionLikeDeclaration(node) ? state : undefined;
    const previousExceptions = exceptions;
    if (outer) {
      exceptions = undefined;
      state = new Map(outer);
    }
    node.forEachChild((child) => {
      collectRequestObjects(child, outer || ts.isSwitchStatement(node) ? undefined : breaks);
    });
    if (outer) {
      state = outer;
      exceptions = previousExceptions;
    }
    if (
      exceptions &&
      (ts.isCallExpression(node) ||
        ts.isNewExpression(node) ||
        ts.isAwaitExpression(node) ||
        ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
          !(
            ts.isBinaryExpression(node.parent) &&
            node.parent.left === node &&
            node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
          )) ||
        ts.isThrowStatement(node))
    ) {
      exceptions.push(new Map(state));
    }
    if (state.size && ts.isIdentifier(node)) {
      const object = resolveObjectInitializer(node);
      const fields = object && state.get(object);
      if (fields) {
        atUse.set(node, fields);
      }
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const options = optionIndex(node);
      for (const [position, argument] of (node.arguments ?? []).entries()) {
        collectOptions(
          argument,
          new Map(),
          new Set(),
          (typeof options === "number" ? position === options : options.includes(position))
            ? requestProperties
            : otherProperties,
        );
      }
    }
    if (ts.isBinaryExpression(node)) {
      recordWrite(node);
    }
    return !ts.isReturnStatement(node) && !ts.isThrowStatement(node);
  }
  collectRequestObjects(source);
  function fixedValue(value: ts.Expression, resolveName = true): string | undefined {
    const node = unwrapExpression(value);
    if (ts.isNumericLiteral(node) && Number(node.text) > 0) {
      return node.text;
    }
    if (resolveName && ts.isIdentifier(node) && !isNullish(node, checker)) {
      const initializer = constants.get(node.text);
      return initializer && fixedValue(initializer, false);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const left = fixedValue(node.left, resolveName);
      const right = fixedValue(node.right, resolveName);
      return left && right ? left + " * " + right : undefined;
    }
    return undefined;
  }
  const hits: TimeoutHit[] = [];
  function check(name: string, value: ts.Expression | undefined, advisory = false) {
    const fixed = value && fixedValue(value);
    if (value && fixed) {
      hits.push({ key: name + ": " + fixed, line: toLine(source, value), advisory });
    }
  }
  function visit(node: ts.Node) {
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isArrayLiteralExpression(node)
    ) {
      const advisory = !requestProperties.has(node);
      if (advisory && !otherProperties.has(node)) {
        node.forEachChild(visit);
        return;
      }
      const name = ts.isArrayLiteralExpression(node)
        ? node.elements[0] && ts.isStringLiteral(node.elements[0])
          ? node.elements[0].text
          : undefined
        : getPropertyNameText(node.name);
      if (name && deadlineField.test(name)) {
        check(name, optionValue(node), advisory);
      }
    } else if (ts.isBinaryExpression(node)) {
      const key = appliedWrites.get(node) ?? uncertainWrites.get(node);
      if (key) {
        check(key, node.right, !appliedWrites.has(node));
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      if (callee === "AbortSignal.timeout") {
        check(callee, node.arguments[0]);
      } else if (
        [
          "raceWithTimeout",
          "raceWithTimeoutResult",
          "withTimeout",
          "withHookTimeout",
          "settlesWithin",
        ].includes(callee)
      ) {
        check(callee, node.arguments[1]);
      } else if (
        /^[a-zA-Z_$][a-zA-Z0-9_$]*\.setTimeout$/u.test(callee) &&
        !["window.setTimeout", "globalThis.setTimeout"].includes(callee)
      ) {
        check(callee, node.arguments[0]);
      } else if (
        /^(?:(?:globalThis|window)\.)?set(?:Safe)?Timeout$/u.test(callee) &&
        cancelsWork(node.arguments[0])
      ) {
        check(callee, node.arguments[1]);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return hits;
}

export async function findNewFixedTimeouts(
  root: string,
  argv: string[],
  onAdvisory?: (message: string) => void,
) {
  const options = parseRatchetArgs(argv);
  const base = resolveRatchetBase(root, options);
  if (!base || options.prune) {
    throw new Error("Timeout checks need a Git base, not a stored baseline.");
  }
  const roots = [
    "--",
    "src",
    "packages",
    "extensions",
    "ui/src",
    "scripts",
    "skills",
    "apps",
    "crates",
    ":(top,glob)*.mjs",
    "Dockerfile",
  ];
  const git = (...args: string[]) =>
    execFileSync("git", [...args, ...roots], { cwd: root, encoding: "utf8" }).split("\0");
  const diff = git(
    "diff",
    "--name-status",
    "-z",
    "--find-renames",
    "--diff-filter=AMR",
    ...(options.staged ? ["--cached"] : []),
    base,
  );
  const files = new Map<string, string | undefined>();
  for (let i = 0; diff[i];) {
    const status = diff[i++]!;
    const previous = diff[i++]!;
    const file = status.startsWith("R") ? diff[i++]! : previous;
    if (isConfigurableTimeoutSource(file)) {
      files.set(
        file,
        status === "A" || !isConfigurableTimeoutSource(previous) ? undefined : previous,
      );
    }
  }
  if (!options.staged) {
    for (const file of git("ls-files", "-z", "--others", "--exclude-standard").filter(
      isConfigurableTimeoutSource,
    )) {
      files.set(file, undefined);
    }
  }
  const before = loadRatchetSources(
    root,
    [...files.values()].filter((file) => file !== undefined),
    base,
  );
  const after = options.staged ? loadRatchetSources(root, [...files.keys()]) : undefined;
  const findings: string[] = [];
  using resources = new DisposableStack();
  let compiler: API | undefined;
  let bash: Awaited<ReturnType<typeof shellScanner>> | undefined;
  for (const [file, previous] of files) {
    const path = join(root, file);
    if (!after && !lstatSync(path).isFile()) {
      continue;
    }
    const text = after?.get(file) ?? readFileSync(path, "utf8");
    if (!/timeout|--max-time/iu.test(text)) {
      continue;
    }
    const prior = previous && before.get(previous);
    const shell = file.endsWith(".sh") ? (bash ??= await shellScanner(resources)) : undefined;
    const scan = (source: string): TimeoutHit[] => {
      if (!jsSource.test(file)) {
        return nativeTimeouts(file, source, shell?.(source));
      }
      compiler ??= resources.use(
        new API({ cwd: root, tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable }),
      );
      const fileName = resolve(path);
      using snapshot = compiler.createSnapshot({
        fileSystem: createFileSystem([[fileName, source]]),
        createPrograms: [
          {
            rootFiles: [fileName],
            compilerOptions: {
              allowJs: true,
              experimentalDecorators: true,
              jsx: JsxEmit.Preserve,
              noLib: true,
              noResolve: true,
              types: [],
              target: ts.ScriptTarget.ESNext,
              moduleDetection: ModuleDetectionKind.Force,
            },
          },
        ],
      });
      const [program] = snapshot.operation.createdPrograms;
      const parsed = program.getSourceFile(fileName);
      if (!parsed) {
        throw new Error(`Native TypeScript did not parse ${fileName}`);
      }
      return fixedTimeouts(parsed, program.getProject().checker);
    };
    const existing = prior ? scan(prior) : [];
    for (const hit of scan(text)) {
      const index = existing.findIndex(
        (old) => old.key === hit.key && old.advisory === hit.advisory,
      );
      if (index === -1) {
        const message = file + ":" + hit.line + " fixed " + hit.key;
        if (hit.advisory) {
          onAdvisory?.(message);
        } else {
          findings.push(message);
        }
      } else {
        existing.splice(index, 1);
      }
    }
  }
  return findings;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const findings = await findNewFixedTimeouts(process.cwd(), process.argv.slice(2), (message) =>
    console.warn("Check whether this value reaches a deadline: " + message),
  );
  if (findings.length) {
    console.error(findings.join("\n"));
    console.error(
      "Pass the user's timeout through; keep numbers as defaults only. See CONTRIBUTING.md#configurable-timeouts.",
    );
    process.exitCode = 1;
  }
}
