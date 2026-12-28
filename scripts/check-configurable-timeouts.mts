import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { JsxEmit, ModuleDetectionKind } from "typescript/proto";
import { API, type Checker } from "typescript/sync";
import { splitPromptArgs } from "../src/utils/shell-argv.ts";
import { isConfigurableTimeoutSource } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { resolveInstalledNativeTypeScriptCompiler } from "./lib/native-typescript.mts";
import { escapeRegExp } from "./lib/regexp.mjs";
import { loadRatchetSources, parseRatchetArgs, resolveRatchetBase } from "./lib/shrink-ratchet.mts";
import { getPropertyNameText, toLine, unwrapExpression } from "./lib/ts-guard-utils.mts";

const jsSource = /[.](?:[cm]?[jt]s|[jt]sx)$/u;
type TimeoutHit = { key: string; line: number; advisory?: boolean };

const clientType = /(?:Client|Transport|Connection|Session|Request|OpenAI|Anthropic)$/u;
const operation =
  /(?:^|_)(?:send|request|fetch|execute|connect|listen|read|write|call|run|wait|spawn|open|dispatch|invoke|download|upload|timeout)(?:_|$)/iu;

const nativeLanguages = new Map([
  [".kt", "kotlin"],
  [".py", "python"],
  [".rs", "rust"],
  [".swift", "swift"],
]);

async function nativeCode(text: string, language: string) {
  const [{ default: lexer }, { Parser }] = await Promise.all([
    import("highlight.js/lib/common"),
    import("htmlparser2"),
  ]);
  const result = lexer.highlight(text, { language, ignoreIllegals: true });
  if (result.errorRaised) {
    return "";
  }
  const visible: boolean[] = [];
  const parts: string[] = [];
  new Parser({
    onopentag(_tag, attrs) {
      const scope = attrs.class;
      visible.push(
        scope === "hljs-subst" ||
          ((visible.at(-1) ?? true) &&
            scope !== "hljs-string" &&
            scope !== "hljs-comment" &&
            scope !== "hljs-regexp"),
      );
    },
    onclosetag() {
      visible.pop();
    },
    ontext(value) {
      parts.push(
        visible.at(-1) === false ? value.replace(/[^\r\n]+/gu, (s) => " ".repeat(s.length)) : value,
      );
    },
  }).end(result.value);
  return parts.join("");
}

function rustCallArguments(text: string) {
  const consumed = new Set<number>();
  const mutable = new WeakSet<Set<number>>();
  const tokens = Array.from(
    text.matchAll(
      /\b(?:fn|let|for|if|else|while|match)\b|=>|\b\w+(?:::<[\w:,\s]+>)?\s*\(|(?:&\s*(?:mut\s+)?)?(?:::)?(?:\w+::)*\w+\s*\{|\w+|\S/gu,
    ),
  );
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
      if (!group.pattern && /^\w/u.test(token)) {
        consumed.add(i);
      }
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
    /\b(?:(?:class|def|fun|func)\s+(?:<[\w.,:?*<>\s]+>\s*)?)?\w+\s*(?:<[\w.,:?*<>\s]+>|\[[\w.,:[\]\s]+\])?\s*\(|[([{)\]}]|\b\w+(?=\s*[:=,)])/gu;
  for (const { 0: token, index } of text.matchAll(tokens)) {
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
        if (token !== "(") {
          offsets.add(index);
        }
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

const connectionTimeoutFields = ["connectTimeout", "readTimeout"];
const nativeDeadlineFields = {
  swift: new Map([
    ["Foundation.URLRequest", ["timeoutInterval"]],
    [
      "Foundation.URLSessionConfiguration",
      ["timeoutIntervalForRequest", "timeoutIntervalForResource"],
    ],
  ]),
  kotlin: new Map([
    ["java.net.URLConnection", connectionTimeoutFields],
    ["java.net.HttpURLConnection", connectionTimeoutFields],
    ["javax.net.ssl.HttpsURLConnection", connectionTimeoutFields],
  ]),
};

function nativeDeadlineAssignments(code: string, language: keyof typeof nativeDeadlineFields) {
  const offsets = new Set<number>();
  const owners = new Map<string, string[]>();
  const fields = nativeDeadlineFields[language];
  const imports = new Map<string, string>();
  if (language === "swift") {
    for (const type of fields.keys()) {
      imports.set(type.slice("Foundation.".length), type);
    }
  } else {
    for (const [, type, alias] of code.matchAll(
      /(?:^|;)[ \t]*import[ \t]+([\w.]+)(?:[ \t]+as[ \t]+(\w+))?[ \t]*(?=;|\r?$)/gmu,
    )) {
      const name = alias ?? type!.split(".").at(-1)!;
      imports.set(name, imports.has(name) ? "" : type!);
    }
  }
  const localTypes = new Set(
    Array.from(
      code.matchAll(
        /\b(?:actor|class|enum|func|interface|let|object|protocol|struct|typealias|val|var)\s+`?(\w+)/gu,
      ),
      (match) => match[1],
    ),
  );
  if (language === "kotlin") {
    for (const [, parameters] of code.matchAll(
      /\b(?:fun|(?:class|interface|typealias)\s+`?\w+`?)\s*<([^(){}]+)>/gu,
    )) {
      for (const [, name] of parameters!.matchAll(
        /(?:^|,)\s*(?:(?:in|out|reified)\s+)*`?(\w+)/gu,
      )) {
        localTypes.add(name);
      }
    }
  }
  for (const { 0: statement, index } of code.matchAll(/[{}]|[^{};\n]+/gu)) {
    if (!statement.trim()) {
      continue;
    }
    const member = /^\s*(\w+)\s*\.\s*(\w+)\s*=(?!=)/u.exec(statement);
    if (member) {
      const field = member[2]!;
      if (owners.get(member[1]!)?.includes(field)) {
        offsets.add(index + member[0].lastIndexOf(field));
      }
    }
    const declaration = /^\s*(?:let|val|var)\s+(\w+)\s*(?::\s*([\w.]+)\s*)?=\s*(.*?)\s*$/u.exec(
      statement,
    );
    if (
      !member &&
      !declaration &&
      !/^\s*\w+\s*=(?!=)/u.test(statement) &&
      !/^\s*(?!(?:catch|for|if|switch|when|while)\b)\w+(?:\s*\??\.\s*\w+)*\s*\(.*\)\s*$/u.test(
        statement,
      )
    ) {
      owners.clear();
      continue;
    }
    const value = member ? statement.slice(member[0].length) : (declaration?.[3] ?? statement);
    for (const [, written, borrowed] of value.matchAll(
      /(?:\b(\w+)`?\s*)?(?<![=!<>])=(?!=)|(?<!&)&(?!&)\s*`?(\w+)?|\+\+|--/gu,
    )) {
      const binding = written ?? borrowed;
      if (binding) {
        owners.delete(binding);
      } else {
        owners.clear();
      }
    }
    if (!declaration) {
      continue;
    }
    const [, name, annotation, initializer] = declaration;
    let type = annotation;
    if (!type && language === "swift") {
      type =
        /^((?:Foundation\.)?(?:URLRequest|URLSessionConfiguration))\((?:[^()]|\([^()]*\))*\)$/u.exec(
          initializer!,
        )?.[1] ??
        /^((?:Foundation\.)?URLSessionConfiguration)\.(?:default|ephemeral)$/u.exec(
          initializer!,
        )?.[1];
    } else if (!type && language === "kotlin") {
      type = /^\w+(?:\s*\??\.\s*\w+|\s*\((?:[^()]|\([^()]*\))*\))*\s+as\s+([\w.]+)$/u.exec(
        initializer!,
      )?.[1];
    }
    const root = type?.split(".")[0];
    const members =
      type && root && !localTypes.has(root) && (type === root || !imports.has(root))
        ? fields.get(imports.get(type) ?? type)
        : undefined;
    if (members) {
      owners.set(name!, members);
    } else {
      owners.delete(name!);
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
  function* commandsIn(text: string) {
    const tree = parser.parse(text);
    if (!tree) {
      throw new Error("Could not parse shell script for timeout checks");
    }
    try {
      for (const command of tree.rootNode.descendantsOfType("command")) {
        const name = command.childForFieldName("name");
        if (!name) {
          continue;
        }
        yield [name, ...command.childrenForFieldName("argument")].map((node) => {
          const quoted = /^["']/u.test(node.text) && node.text.at(-1) === node.text[0];
          return {
            value: quoted ? node.text.slice(1, -1) : node.text,
            start: node.startIndex + (quoted ? 1 : 0),
          };
        });
      }
    } finally {
      tree.delete();
    }
  }
  return function argumentsIn(
    text: string,
    argv?: { value: string; start: number }[],
    pathOnly = false,
  ): Set<number> {
    const argumentsAt = new Set<number>();
    for (const words of argv ? [argv] : commandsIn(text)) {
      let restricted = pathOnly;
      let commandBuiltin = false;
      let wrapper = true;
      let duration = false;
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
          if (
            commandBuiltin &&
            value.startsWith("-") &&
            value !== "--" &&
            (restricted || !/^-p+$/u.test(value))
          ) {
            break;
          }
          if (/^(?:-|\w+=)/u.test(value)) {
            operand = wrapperOption?.test(value) ?? false;
            continue;
          }
          if (duration) {
            duration = false;
            wrapperOption = undefined;
            continue;
          }
          if (restricted && (value.includes("/") || value === "exec")) {
            break;
          }
          const executable = value.slice(value.lastIndexOf("/") + 1);
          commandBuiltin = executable === "command";
          restricted &&= commandBuiltin;
          if (/^(?:command|env|exec|sudo|time|nice|nohup)$/u.test(executable)) {
            wrapperOption = commandOptions.get(executable);
            continue;
          }
          if (/^(?:echo|printf)$/u.test(executable)) {
            break;
          }
          if (executable === "timeout") {
            argumentsAt.add(start + value.length - executable.length);
            duration = true;
            wrapperOption = /^(?:-k|--kill-after|-s|--signal)$/u;
            continue;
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
  };
}

function dockerfileArguments(text: string, scan: Awaited<ReturnType<typeof shellScanner>>) {
  const offsets = new Set<number>();
  const logicalLines = text.replace(/\\[ \t]*\r?\n(?:[ \t]*(?:#[^\n]*)?\r?\n)*/gu, (continuation) =>
    " ".repeat(continuation.length),
  );
  const instructions = /^.+$/gmu;
  type ShellMode = false | "normal" | "path";
  function runsShell(args: string[], command: boolean): ShellMode {
    const [name, ...flags] = args;
    if (!name || !/^(?:.*\/)?(?:a|ba|da|k|z)?sh$/u.test(name)) {
      return false;
    }
    const bash = /(?:^|\/)bash$/u.test(name);
    const options = bash ? /^-[cabelufhkmprvxBCEHPT]*o?$/u : /^-[ceux]*o?$/u;
    let commandString = false;
    let pathOnly = false;
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i]!;
      if (bash && /^(?:--login|--noprofile|--norc|--posix|--verbose)$/u.test(flag)) {
        continue;
      }
      if (!options.test(flag) || flag.length < 2) {
        return false;
      }
      if (flag.endsWith("o") && !/^(?:pipefail|errexit|nounset|xtrace)$/u.test(flags[++i] ?? "")) {
        return false;
      }
      commandString ||= flag.includes("c");
      pathOnly ||= flag.includes("r");
    }
    return commandString === command && (pathOnly ? "path" : "normal");
  }
  const stages = new Map<string, ShellMode>();
  let stage: string | undefined;
  let shellForm: ShellMode = "normal";
  for (let match; (match = instructions.exec(logicalLines));) {
    const [line] = match;
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+as\s+(\S+))?/iu.exec(line);
    if (from) {
      shellForm = stages.get(from[1]!.toLowerCase()) ?? "normal";
      stage = from[2]?.toLowerCase();
    } else if (/^\s*SHELL\s/iu.test(line)) {
      const vector = line.slice(line.indexOf("["));
      shellForm =
        /^\[\s*(?:"[^"\\]*"\s*,\s*)*"[^"\\]*"\s*\]\s*$/u.test(vector) &&
        runsShell(
          Array.from(vector.matchAll(/"([^"]*)"/gu), ([, word]) => word!),
          true,
        );
    }
    if (stage) {
      stages.set(stage, shellForm);
    }
    if (/^[ \t]*#[ \t]*escape[ \t]*=[ \t]*`/iu.test(line)) {
      break;
    }
    if (/^[ \t]*(?:ONBUILD\s+)?(?:RUN|COPY|ADD)\s+.*<</iu.test(line)) {
      const words = /(?:[^\s"'\\]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/gu;
      const [instruction, ...operands] = Array.from(line.matchAll(words), ([word]) => word);
      const command = operands.filter((word) => !word.startsWith("--") && !word.startsWith("<<"));
      const script =
        instruction?.toUpperCase() === "RUN" &&
        operands.filter((word) => word.startsWith("<<")).length === 1 &&
        (command.length ? runsShell(command, false) : shellForm);
      for (const word of operands) {
        const marker = /^\d*<<(-?)([^<]+)$/u.exec(word);
        if (!marker) {
          continue;
        }
        const [tag] = splitPromptArgs(marker[2]!);
        const end = new RegExp(`^${marker[1] ? "\\t*" : ""}${escapeRegExp(tag!)}$`, "gmu");
        const bodyStart = instructions.lastIndex + 1;
        end.lastIndex = bodyStart;
        const terminator = end.exec(text);
        if (!terminator) {
          return offsets;
        }
        if (script && shellForm) {
          const body = text.slice(bodyStart, terminator.index);
          const first = marker[1] ? body.replace(/^\t+/u, "") : body;
          const shebang = /^#![ \t]*([^\r\n]*)/u.exec(first)?.[1];
          const mode =
            command.length || shebang === undefined
              ? script
              : runsShell(
                  splitPromptArgs(shebang.replace(/^\/usr\/bin\/env\s+(?:-S\s+)?/u, "")),
                  false,
                );
          const needsPath = command.length ? command[0]!.includes("/") : shebang !== undefined;
          if (mode && !(shellForm === "path" && needsPath)) {
            for (const offset of scan(body, undefined, mode === "path")) {
              offsets.add(bodyStart + offset);
            }
          }
        }
        instructions.lastIndex = end.lastIndex;
      }
    }
    const prefix = /^[ \t]*(?:RUN|CMD|ENTRYPOINT|HEALTHCHECK(?:\s+--\S+)*\s+CMD)\s+/iu.exec(line);
    if (!prefix) {
      continue;
    }
    const start = match.index + prefix[0].length;
    const body = line.slice(prefix[0].length);
    let argv;
    if (body.startsWith("[")) {
      if (!/^\[\s*(?:"[^"\\]*"\s*,\s*)*"[^"\\]*"\s*\]\s*$/u.test(body)) {
        continue;
      }
      argv = Array.from(body.matchAll(/"([^"]*)"/gu), (word) => ({
        value: word[1]!,
        start: word.index + 1,
      }));
    }
    if (!argv && !shellForm) {
      continue;
    }
    for (const offset of scan(body, argv, !argv && shellForm === "path")) {
      offsets.add(start + offset);
    }
  }
  return offsets;
}

async function nativeTimeouts(file: string, text: string, shellArguments?: Set<number>) {
  const hits: TimeoutHit[] = [];
  const language = nativeLanguages.get(extname(file));
  const code = language && (await nativeCode(text, language));
  const operands =
    code === undefined
      ? shellArguments
      : language === "rust"
        ? rustCallArguments(code)
        : nativeCallArguments(code, language === "python");
  const provenMembers =
    code && (language === "kotlin" || language === "swift")
      ? nativeDeadlineAssignments(code, language)
      : undefined;
  const memberAssignment = /(?<=\.\s*)\w+\s*=(?!=)/uy;
  let offset = 0;
  const fixed =
    /\b(?:withTimeout(?:OrNull)?|timeoutInterval(?:ForRequest|ForResource)?|connectTimeout|readTimeout|writeTimeout|callTimeout|(?:connect_|read_|write_)?timeout|set(?:Read|Write|Connect)Timeout)\s*(?:[(:=]\s*|\s+)(?:Duration::from_(?:secs|millis)\s*\(\s*)?([0-9][0-9_.]*)(?:L|\.seconds|\.milliseconds)?(?=\s*(?:$|[),;{}]|\\$))|(?:(?:--(?:(?:[a-z\d]+-)*timeout(?:-(?:ms|seconds))?|max-time)|-TimeoutSec)(?:=|\s+)|\btimeout\s+)(\d+(?:\.\d+)?)(?=$|[\s;&|)"'])/gu;
  for (const [index, line] of text.split("\n").entries()) {
    const lineStart = offset;
    offset += line.length + 1;
    const commentLine = /^\s*(?:#|\/\/|\*)/u.test(line);
    for (const hit of line.matchAll(fixed)) {
      if (!(Number.parseFloat((hit[1] ?? hit[2]!).replaceAll("_", "")) > 0)) {
        continue;
      }
      const at = lineStart + hit.index;
      memberAssignment.lastIndex = at;
      const operand =
        code !== undefined && memberAssignment.test(code)
          ? (provenMembers?.has(at) ?? false)
          : operands?.has(at);
      if (commentLine && !operand) {
        continue;
      }
      const advisory =
        operand !== undefined
          ? !operand
          : /^\w+\s*[:=]/u.test(hit[0]) && !/(?:\.|--)\s*$/u.test(line.slice(0, hit.index));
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

function constantAt(value: ts.Identifier, constants: Map<string, ts.Expression>, checker: Checker) {
  const initializer = constants.get(value.text);
  if (!initializer) {
    return undefined;
  }
  const symbol = ts.isShorthandPropertyAssignment(value.parent)
    ? checker.getShorthandAssignmentValueSymbol(value.parent)
    : checker.getSymbolAtLocation(value);
  return symbol?.valueDeclaration?.resolve() === initializer.parent ? initializer : undefined;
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
      const initializer = constantAt(value, constants, checker);
      if (!initializer || seen.has(initializer)) {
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
    const data = node.arguments?.[0] && unwrapExpression(node.arguments[0]);
    if (
      !data ||
      !ts.isObjectLiteralExpression(data) ||
      !data.properties.every((property) => {
        if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
          return false;
        }
        const name = getPropertyNameText(property.name);
        return name !== null && name !== "toJSON" && name !== "__proto__";
      })
    ) {
      return undefined;
    }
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
    const seen = new Set<ts.Expression>();
    let node = value && unwrapExpression(value);
    while (node && !seen.has(node)) {
      seen.add(node);
      if (ts.isIdentifier(node) && !isNullish(node, checker)) {
        node = resolveObjectInitializer(node);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        node = unwrapExpression(node.right);
      } else {
        return (
          ts.isNumericLiteral(node) ||
          ts.isStringLiteral(node) ||
          node.kind === ts.SyntaxKind.TrueKeyword ||
          node.kind === ts.SyntaxKind.FalseKeyword ||
          node.kind === ts.SyntaxKind.NullKeyword ||
          fixedValue(node) !== undefined
        );
      }
    }
    return false;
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
      const initial = constantAt(value, constants, checker);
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
  const writes = new Map<ts.Expression, Map<string, ts.BinaryExpression[]>>();
  const appliedWrites = new Map<ts.BinaryExpression, string>();
  const uncertainWrites = new Map<ts.BinaryExpression, string>();
  function blockOf(node: ts.Node) {
    let parent = node.parent;
    while (!ts.isSourceFile(parent) && !ts.isBlock(parent)) {
      parent = parent.parent;
    }
    return parent;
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
        for (const [key, assignments] of writes.get(declaration.name) ?? []) {
          for (const write of assignments) {
            uncertainWrites.set(write, key);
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
    const fields = writes.get(object) ?? new Map<string, ts.BinaryExpression[]>();
    const assignments = fields.get(key) ?? [];
    assignments.push(node);
    fields.set(key, assignments);
    writes.set(object, fields);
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
        for (const [key, history] of writes.get(initializer) ?? []) {
          if (form !== "options" || keys.has(key) || (include && !include(key))) {
            continue;
          }
          const block = blockOf(node);
          const possible = history.filter(
            (write) => write.end < node.pos || write.parent.parent !== block,
          );
          const last = possible.at(-1);
          if (!last) {
            continue;
          }
          const direct = last.parent.parent === block && last.end < node.pos;
          keys.set(key, direct ? last.right : undefined);
          if (direct && properties === requestProperties) {
            appliedWrites.set(last, key);
          } else {
            for (const write of possible) {
              uncertainWrites.set(write, key);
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
  type ImportBinding = { binding: ts.Node; module: string; method?: string };
  const imports = new Map<string, ImportBinding>();
  const timerImports = new Map<string, ImportBinding>();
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
    if (!clause || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      continue;
    }
    const bindings = [
      "bun",
      "axios",
      "child_process",
      "node:child_process",
      "node:http",
      "node:https",
      "http",
      "https",
    ].includes(module)
      ? imports
      : timerImports;
    if (
      bindings === timerImports &&
      !/^(?:node:)?(?:net|tls|http2|timers\/promises)$/u.test(module)
    ) {
      continue;
    }
    if (clause.name) {
      bindings.set(clause.name.text, { binding: clause, module });
    }
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, { binding: named, module });
    } else if (named) {
      for (const binding of named.elements) {
        const method = (binding.propertyName ?? binding.name).text;
        if (!binding.isTypeOnly) {
          bindings.set(binding.name.text, {
            binding,
            module,
            method: method === "default" ? undefined : method,
          });
        }
      }
    }
  }
  function imported(node: ts.Expression, bindings = imports) {
    const item = ts.isIdentifier(node) ? bindings.get(node.text) : undefined;
    return item &&
      checker
        .getSymbolAtLocation(node)
        ?.declarations?.some((decl) => decl.resolve() === item.binding)
      ? item
      : undefined;
  }
  function timerMember(node: ts.Expression) {
    const receiver = ts.isPropertyAccessExpression(node) ? node.expression : node;
    const origin = imported(receiver) ?? imported(receiver, timerImports);
    if (!origin) {
      return undefined;
    }
    const member = ts.isPropertyAccessExpression(node)
      ? !origin.method && node.name.text
      : origin.method;
    return member ? origin.module.replace(/^node:/u, "") + "." + member : undefined;
  }
  function deadlineReceiver(receiver: ts.Identifier) {
    const value = resolveObjectInitializer(receiver);
    if (!value || (!ts.isCallExpression(value) && !ts.isNewExpression(value))) {
      return false;
    }
    const member = timerMember(value.expression);
    const supported = ts.isNewExpression(value)
      ? member === "net.Socket" || member === "tls.TLSSocket" || member === "http.ClientRequest"
      : member !== undefined &&
        /^(?:net\.(?:connect|createConnection)|(?:tls|http2)\.connect|https?\.(?:request|get|createServer))$/u.test(
          member,
        );
    return supported ? value : undefined;
  }
  function functionOwner(node: ts.Node) {
    let current = node;
    while (!ts.isSourceFile(current) && !ts.isFunctionLikeDeclaration(current)) {
      current = current.parent;
    }
    return current;
  }
  const listeners = new Map<ts.Expression, ts.CallExpression[]>();
  const suspensionPoints = new Map<ts.Node, number[]>();
  function isPromiseSettlement(name: ts.Identifier) {
    const parameter = checker.getSymbolAtLocation(name)?.valueDeclaration?.resolve();
    if (
      parameter &&
      ts.isBindingElement(parameter) &&
      ts.isObjectBindingPattern(parameter.parent)
    ) {
      const property = parameter.propertyName ?? parameter.name;
      const declaration = parameter.parent.parent;
      const initializer = ts.isVariableDeclaration(declaration)
        ? declaration.initializer
        : undefined;
      if (
        !property ||
        !ts.isIdentifier(property) ||
        !["resolve", "reject"].includes(property.text) ||
        !initializer ||
        !ts.isCallExpression(initializer)
      ) {
        return false;
      }
      const method = initializer.expression;
      return (
        ts.isPropertyAccessExpression(method) &&
        method.name.text === "withResolvers" &&
        ts.isIdentifier(method.expression) &&
        method.expression.text === "Promise" &&
        !checker.getSymbolAtLocation(method.expression)?.declarations?.length
      );
    }
    if (!parameter || !ts.isParameterDeclaration(parameter)) {
      return false;
    }
    const executor = parameter.parent;
    const call = executor.parent;
    return (
      (ts.isArrowFunction(executor) || ts.isFunctionExpression(executor)) &&
      executor.parameters.slice(0, 2).includes(parameter) &&
      ts.isNewExpression(call) &&
      call.arguments?.[0] === executor &&
      ts.isIdentifier(call.expression) &&
      call.expression.text === "Promise" &&
      !checker.getSymbolAtLocation(call.expression)?.declarations?.length
    );
  }
  function enforcesDeadline(node: ts.CallExpression, name: ts.Identifier) {
    const receiver = deadlineReceiver(name);
    if (!receiver) {
      return false;
    }
    const api = timerMember(receiver.expression) ?? "";
    const server = /^https?\.createServer$/u.test(api);
    const stream = /^(?:net|tls|http2)\./u.test(api);
    const callbacks: (ts.Node | string)[] = [];
    let uncertain = false;
    const block = blockOf(node);
    const owner = functionOwner(node);
    const suspension = suspensionPoints.get(owner)?.find((position) => position >= node.end);
    const exit = block.statements.find(
      (statement) =>
        statement.pos >= node.end &&
        (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)),
    );
    const registrations = listeners.get(receiver) ?? [];
    for (const registration of registrations) {
      const callback = registration.arguments[1];
      const method = registration.expression;
      if (!ts.isPropertyAccessExpression(method)) {
        continue;
      }
      const key =
        callback && ts.isIdentifier(callback)
          ? (resolveObjectInitializer(callback) ??
            checker.getSymbolAtLocation(callback)?.valueDeclaration?.resolve() ??
            callback.text)
          : callback;
      const direct =
        registration === node ||
        (ts.isExpressionStatement(registration.parent) &&
          (ts.isSourceFile(registration.parent.parent) || ts.isBlock(registration.parent.parent)) &&
          registration.parent.parent.pos <= block.pos &&
          registration.parent.parent.end >= block.end);
      const duration = registration.arguments[0];
      const removal =
        /^(?:off|removeListener|removeAllListeners)$/u.test(method.name.text) ||
        (stream &&
          method.name.text === "setTimeout" &&
          duration &&
          ts.isNumericLiteral(duration) &&
          Number(duration.text) === 0);
      const scope = blockOf(registration);
      const cleanup =
        removal &&
        ts.isBlock(scope) &&
        ts.isTryStatement(scope.parent) &&
        scope.parent.finallyBlock === scope &&
        ((scope.parent.pos <= node.pos && scope.parent.end >= node.end) ||
          (scope.parent.parent === block && (!exit || scope.parent.end <= exit.pos)));
      if (
        functionOwner(registration) !== owner ||
        (suspension !== undefined && registration.pos >= suspension) ||
        (!cleanup && (!direct || (exit && registration.pos >= exit.end)))
      ) {
        uncertain = true;
        continue;
      }
      if (removal) {
        if (!key) {
          callbacks.length = 0;
        } else {
          const index = callbacks.lastIndexOf(key);
          if (index >= 0) {
            callbacks.splice(index, 1);
          }
        }
      } else if (key) {
        callbacks.push(key);
      }
    }
    if (!callbacks.length) {
      return server && !uncertain;
    }
    return callbacks.some((handler) => {
      if (typeof handler === "string") {
        return false;
      }
      if (ts.isIdentifier(handler) && isPromiseSettlement(handler)) {
        return true;
      }
      if (
        (!ts.isArrowFunction(handler) &&
          !ts.isFunctionExpression(handler) &&
          !ts.isFunctionDeclaration(handler)) ||
        !handler.body
      ) {
        return false;
      }
      const socket = server ? handler.parameters[0] : undefined;
      function terminates(child: ts.Node): boolean | undefined {
        if (ts.isFunctionLikeDeclaration(child)) {
          return undefined;
        }
        if (ts.isCallExpression(child)) {
          const target = child.expression;
          if (ts.isIdentifier(target) && isPromiseSettlement(target)) {
            return true;
          }
          if (
            ts.isPropertyAccessExpression(target) &&
            ts.isIdentifier(target.expression) &&
            /^(?:abort|destroy|close|end)$/u.test(target.name.text)
          ) {
            if (
              socket &&
              checker.getSymbolAtLocation(target.expression)?.valueDeclaration?.resolve() === socket
            ) {
              return true;
            }
            if (!server && resolveObjectInitializer(target.expression) === receiver) {
              return true;
            }
          }
        }
        return child.forEachChild(terminates);
      }
      return Boolean(terminates(handler.body));
    });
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
    const sourceName =
      origin?.module ??
      (ts.isIdentifier(receiver) &&
      /^(?:https?|axios)$/u.test(receiver.text) &&
      !checker.getSymbolAtLocation(receiver)
        ? receiver.text
        : undefined);
    if (sourceName && /^(?:node:)?https?$/u.test(sourceName) && /^(?:get|request)$/u.test(method)) {
      return [0, 1];
    }
    const axios = origin
      ? origin.module === "axios" && origin.method === undefined
      : sourceName === "axios";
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
      if (method === "send") {
        return -1;
      }
    }
    return operation.test(method) ||
      (!owner && axios) ||
      /^(?:execa|callGateway|fetchWithTimeout|runWithTimeout)$/u.test(method)
      ? last
      : -1;
  }
  function collectWrites(node: ts.Node): void {
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      const owner = functionOwner(node);
      const points = suspensionPoints.get(owner) ?? [];
      points.push(node.end);
      suspensionPoints.set(owner, points);
    }
    if (ts.isBinaryExpression(node)) {
      recordWrite(node);
    }
    node.forEachChild(collectWrites);
  }
  collectWrites(source);
  function collectRequestObjects(node: ts.Node): void {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression)
      ) {
        const method = node.expression.name.text;
        const event = node.arguments[0];
        const isTimer = method === "setTimeout" && node.arguments[1];
        const isListener =
          /^(?:on|once|addListener|off|removeListener|removeAllListeners)$/u.test(method) &&
          (event
            ? ts.isStringLiteral(event) && event.text === "timeout"
            : method === "removeAllListeners");
        if (isTimer || isListener) {
          const receiver = deadlineReceiver(node.expression.expression);
          if (receiver) {
            const calls = listeners.get(receiver) ?? [];
            calls.push(node);
            listeners.set(receiver, calls);
          }
        }
      }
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
    node.forEachChild(collectRequestObjects);
  }
  collectRequestObjects(source);
  function fixedValue(value: ts.Expression, resolveName = true): string | undefined {
    const node = unwrapExpression(value);
    if (ts.isNumericLiteral(node) && Number(node.text) > 0) {
      return node.text;
    }
    if (resolveName && ts.isIdentifier(node) && !isNullish(node, checker)) {
      const initializer = constantAt(node, constants, checker);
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
      if (
        ts.isIdentifier(node.expression) &&
        (timerImports.has(node.expression.text) || constants.has(node.expression.text)) &&
        timerMember(
          unwrapExpression(constantAt(node.expression, constants, checker) ?? node.expression),
        ) === "timers/promises.setTimeout"
      ) {
        check(callee, node.arguments[0], true);
      } else if (callee === "AbortSignal.timeout") {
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
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.name.text === "setTimeout" &&
        !["window", "globalThis"].includes(node.expression.expression.text)
      ) {
        check(callee, node.arguments[0], !enforcesDeadline(node, node.expression.expression));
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
    const shell =
      file.endsWith(".sh") || file === "Dockerfile"
        ? (bash ??= await shellScanner(resources))
        : undefined;
    const scan = async (source: string): Promise<TimeoutHit[]> => {
      if (!jsSource.test(file)) {
        const args =
          shell && (file === "Dockerfile" ? dockerfileArguments(source, shell) : shell(source));
        return nativeTimeouts(file, source, args);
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
    const existing = prior ? await scan(prior) : [];
    for (const hit of await scan(text)) {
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
