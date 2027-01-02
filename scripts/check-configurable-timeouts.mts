import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, posix, resolve } from "node:path";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import * as ts from "typescript/ast";
import { createFileSystem, createFileSystemWithLib } from "typescript/fs";
import { JsxEmit, ModuleDetectionKind } from "typescript/proto";
import { API, type Checker, ElementFlags, isUnionType, TypeFlags } from "typescript/sync";
import type { Node as ShellNode } from "web-tree-sitter";
import { splitPromptArgs } from "../src/utils/shell-argv.ts";
import { isConfigurableTimeoutSource } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  createNativeTypeScriptParser,
  type NativeTypeScriptParser,
  resolveInstalledNativeTypeScriptCompiler,
} from "./lib/native-typescript.mts";
import { escapeRegExp } from "./lib/regexp.mjs";
import { loadRatchetSources, parseRatchetArgs, resolveRatchetBase } from "./lib/shrink-ratchet.mts";
import { getPropertyNameText, toLine, unwrapExpression } from "./lib/ts-guard-utils.mts";

const jsSource = /[.](?:[cm]?[jt]s|[jt]sx)$/u;
type TimeoutHit = {
  label: string;
  amount?: string;
  capped?: boolean;
  caller?: (string | number)[];
  api?: string;
  consumers?: { api: string; advisory: boolean }[];
  line: number;
  advisory?: boolean;
};

const directDeadlineArguments = new Map([
  ["@openclaw/retry.raceWithTimeout", 1],
  ["packages/retry/src/index.js.raceWithTimeout", 1],
  ["openclaw/plugin-sdk/time-runtime.raceWithTimeout", 1],
  ["openclaw/plugin-sdk/time-runtime.withTimeout", 1],
  ["@openclaw/fs-safe/advanced.withTimeout", 1],
  ["src/infra/fs-safe.js.withTimeout", 1],
  ["extensions/browser/src/sdk-node-runtime.js.withTimeout", 1],
  ["extensions/codex/src/app-server/timeout.js.withTimeout", 1],
  ["src/plugins/hook-timeout.js.withHookTimeout", 1],
  ["src/process/exec-spawn.js.waitForCommandProcessGroupExit", 2],
  ["src/shared/settle-within.js.settlesWithin", 1],
  ["test/helpers/promise.js.raceWithTimeoutResult", 1],
  ["src/utils/fetch-timeout.js.fetchWithTimeout", 2],
  ["openclaw/plugin-sdk/text-utility-runtime.fetchWithTimeout", 2],
]);

const kotlinDeadlineArgument = "timeMillis";

const signalFactories = new Set(["abort", "any", "timeout"]);
const nodeRequest = /^https?\.(?:request|get)$/u;
function isNodeRequest(node: ts.CallExpression | ts.NewExpression, api: string) {
  return ts.isNewExpression(node) ? api === "http.ClientRequest" : nodeRequest.test(api);
}
const listenerMethod =
  /^(?:on|once|addListener|prependListener|prependOnceListener|off|removeListener|removeAllListeners)$/u;
const fluentRequestMethod = (name: string) =>
  listenerMethod.test(name) ||
  /^(?:setTimeout|setMaxListeners|setHeader|setHeaders|appendHeader|end)$/u.test(name);
const bunSpawn = /^bun\.spawn(?:Sync)?$/u;
type OptionMode = "request" | "spawn" | "execFile" | "firstBag" | "fetch" | "undici.fetch";
const signalFields = ["signal", "cancelSignal"] as const;
type SignalField = (typeof signalFields)[number];
function isSignalField(key: string) {
  return key === "signal" || key === "cancelSignal";
}
type TransportOptions = {
  slots: readonly number[] | "overload";
  consumer?: string;
  signal?: SignalField;
  mode?: OptionMode;
  fields?: readonly string[];
};
const processRuntime = [
  "src/process/exec.js",
  "src/plugin-sdk/process-runtime.js",
  "openclaw/plugin-sdk/process-runtime",
];
const processLibrary = ["src/library.js", "src/index.js", "openclaw"];
const processRunner = "src/process/exec-runner.js";
const processSpawn = "src/process/exec-spawn.js";
type ProcessOptions = TransportOptions & { slots: readonly [number]; numeric?: true };
function processExports(owners: string[], names: string[], options: ProcessOptions) {
  return names.flatMap((name) => {
    const signature = { ...options, consumer: owners[0] + "." + name };
    return owners.map((owner) => [owner + "." + name, signature] as const);
  });
}
const commandDeadline: ProcessOptions = {
  slots: [1],
  fields: ["timeoutMs", "noOutputTimeoutMs"],
  signal: "signal",
  numeric: true,
};
const spawnDeadline: ProcessOptions = { slots: [1], signal: "cancelSignal" };
const processOptions = new Map([
  ...processExports([processSpawn, "src/process/exec.js"], ["spawnCommand"], spawnDeadline),
  ...processExports([processSpawn], ["spawnCommandWithInvocation"], spawnDeadline),
  ...processExports([...processRuntime, ...processLibrary], ["runExec"], {
    slots: [2],
    fields: ["timeoutMs"],
    signal: "signal",
    numeric: true,
  }),
  ...processExports(
    [processRunner, ...processRuntime, ...processLibrary],
    ["runCommandWithTimeout"],
    commandDeadline,
  ),
  ...processExports(
    [processRunner, ...processRuntime],
    ["runUtf8CommandWithTimeout"],
    commandDeadline,
  ),
  ...processExports(
    [processRunner],
    ["runCommandBuffersWithTimeout", "runUtf8CommandBuffersWithTimeout"],
    commandDeadline,
  ),
  ...processExports(["extensions/crabbox/src/crabbox-process.js"], ["runCrabboxProcess"], {
    slots: [1],
    fields: commandDeadline.fields,
    signal: "signal",
  }),
  ...processExports(processRuntime, ["runCommandBuffered"], {
    slots: [1],
    fields: commandDeadline.fields,
    signal: "signal",
  }),
  ...processExports(
    [
      "src/plugin-sdk/run-command.js",
      "openclaw/plugin-sdk/run-command",
      "src/plugin-sdk/sandbox.js",
      "openclaw/plugin-sdk/sandbox",
      "extensions/device-pair/api.js",
    ],
    ["runPluginCommandWithTimeout"],
    { slots: [0], fields: ["timeoutMs"], signal: "signal" },
  ),
]);
for (const [member, signature] of processOptions) {
  if (signature.numeric) {
    directDeadlineArguments.set(member, signature.slots[0]);
  }
}

const directDeadlineNames = new Map(
  Array.from(directDeadlineArguments, ([member, slot]) => [
    member.slice(member.lastIndexOf(".") + 1),
    slot,
  ]),
);

const costCacheFile = "src/infra/session-cost-usage-cache-runtime.ts";
const costCache = "src/infra/session-cost-usage-cache-runtime.js.";
const costReports = "src/infra/session-cost-usage-reporting.js.";
const costExports = "src/infra/session-cost-usage.js.";
const publicationWait = "maxPublicationWaitMs";
const publicationDeadline = "publicationDeadline";
const publicationOptions = new Map<string, [number, string]>([
  ["flushPendingUsageCostRefresh", [2, publicationWait]],
  ["loadSessionCostResultFromCache", [0, publicationWait]],
  [costCache + "loadCapturedSessionCostSummariesFromCache", [0, publicationWait]],
  [costCache + "loadSessionCostSummariesFromCache", [0, publicationWait]],
  [costExports + "loadSessionCostSummariesFromCache", [0, publicationWait]],
  [costCache + "runUsageReportAfterRefresh", [1, publicationDeadline]],
  [costCache + "loadCostUsageSummary", [0, publicationDeadline]],
  [costExports + "loadCostUsageSummary", [0, publicationDeadline]],
  [costCache + "loadCostUsageSummaryFromCache", [0, publicationDeadline]],
  [costExports + "loadCostUsageSummaryFromCache", [0, publicationDeadline]],
  [costReports + "loadSessionCostSummary", [0, publicationDeadline]],
  [costExports + "loadSessionCostSummary", [0, publicationDeadline]],
]);
function publicationField(key: string) {
  return key === publicationWait || key === publicationDeadline;
}
const groupOwner = "src/process/supervisor/service-child-group-ownership";
const darwinCensus = "src/process/darwin-process-inspection.js.readDarwinProcessCensus";
const censusReaders = new Set([
  groupOwner + ".js.readProcessGroupMembers",
  groupOwner + ".js.readLinuxProcessGroupMembersAsync",
  darwinCensus,
]);
const deadlineKeyword = /timeout|--max-time/iu;
const otherDirectDeadlineNames = [
  ...directDeadlineNames.keys(),
  ...Array.from(censusReaders, (name) => name.slice(name.lastIndexOf(".") + 1)),
  "readWindowsProcessCensus",
].filter((name) => !deadlineKeyword.test(name));
const transportOptions: readonly [RegExp, TransportOptions][] = [
  [
    /^src\/gateway\/call\.js\.callGateway$/u,
    { slots: [0], fields: ["timeoutMs"], signal: "signal" },
  ],
  [/^axios\.create$/u, { slots: [0], signal: "signal" }],
  [bunSpawn, { slots: [0, 1], signal: "signal", mode: "firstBag" }],
  [/^child_process\.execSync$/u, { slots: [1] }],
  [
    /^(?:child_process\.exec|axios\.(?:get|delete|head|options))$/u,
    { slots: [1], signal: "signal" },
  ],
  [/^child_process\.spawn$/u, { slots: [1, 2], mode: "spawn", signal: "signal" }],
  [/^child_process\.spawnSync$/u, { slots: [1, 2], mode: "spawn" }],
  [/^child_process\.execFile$/u, { slots: [1, 2], mode: "execFile", signal: "signal" }],
  [/^child_process\.execFileSync$/u, { slots: [1, 2], mode: "execFile" }],
  [/^execa\.execa$/u, { slots: [1, 2], signal: "cancelSignal", mode: "firstBag" }],
  [/^axios\.(?:(?:post|put|patch)(?:Form)?|query)$/u, { slots: [2], signal: "signal" }],
];

const playwrightTypesPath = join(
  dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")),
  "types/types.d.ts",
);
type PlaywrightTypes = { checker: Checker; declarations: ts.SourceFile };

const gatewayClientOwner =
  /^(?:openclaw\/plugin-sdk\/gateway-runtime|src\/gateway\/client\.js|packages\/gateway-client\/src\/client\.js)\.GatewayClient$/u;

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

function rustTimePaths(text: string) {
  type Scope = { start: number; end: number };
  const scopes = [{ start: 0, end: text.length }];
  const modules: Scope[] = [];
  const unknown: Scope[] = [];
  const imports = new Map<string, { path: string; scope: Scope } | undefined>();
  const timeouts = new Set(["timeout"]);
  const remaining = text.replace(
    /\buse\s+([^;]+);|\bmod\s+\w+\s*\{|[{}]/gu,
    (token: string, tree: string | undefined, index: number) => {
      if (!tree) {
        if (token.endsWith("{")) {
          const scope = { start: index, end: text.length };
          scopes.push(scope);
          if (token !== "{") {
            modules.push(scope);
          }
        } else if (scopes.length > 1) {
          scopes.pop()!.end = index;
        }
        return token;
      }
      const scope = scopes.at(-1)!;
      const group = /^((?:::)?(?:\w+::)+)\{([^{}]*)\}$/u.exec(tree.trim());
      for (const item of (group?.[2] ?? tree)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        const part = /^((?:::)?(?:\w+::)*\w+)(?:\s+as\s+(\w+))?$/u.exec(item);
        if (!part) {
          unknown.push(scope);
          continue;
        }
        const path =
          part[1] === "self" && group ? group[1]!.slice(0, -2) : (group?.[1] ?? "") + part[1];
        const name = part[2] ?? path.split("::").at(-1)!;
        if (path.endsWith("::timeout")) {
          timeouts.add(name);
        }
        imports.set(name, imports.has(name) ? undefined : { path, scope });
      }
      return " ";
    },
  );
  const certain = new Map<string, boolean>();
  function resolvePath(path: string, index: number, seen = new Set<string>()): string | undefined {
    if (path.startsWith("::")) {
      return path.slice(2);
    }
    const root = path.split("::", 1)[0]!;
    const visible = (scope: Scope) => scope.start <= index && index < scope.end;
    let ok = certain.get(root);
    if (ok === undefined) {
      const word = "\\b" + escapeRegExp(root) + "\\b";
      const ambiguous = timeouts.has(root)
        ? "(?<![.:]\\s*)" + word + "(?!\\s*(?:::|\\(|:\\s*\\d))"
        : "[<,]\\s*" + word + "(?=\\s*[:,>])";
      ok = !new RegExp(
        "\\b(?:as|const|crate|enum|fn|let|mod|mut|static|struct|trait|type|union)\\s+" +
          word +
          "|" +
          ambiguous,
        "u",
      ).test(remaining);
      certain.set(root, ok);
    }
    if (!ok || unknown.some(visible) || seen.has(root)) {
      return undefined;
    }
    if (!imports.has(root)) {
      return path;
    }
    const binding = imports.get(root);
    if (
      !binding ||
      !visible(binding.scope) ||
      modules.some((scope) => scope.start > binding.scope.start && visible(scope))
    ) {
      return undefined;
    }
    seen.add(root);
    const target = resolvePath(binding.path, binding.scope.start, seen);
    return target && target + path.slice(root.length);
  }
  return { resolvePath, timeouts };
}

function rustCallArguments(text: string, literalCalls: Set<string>) {
  const consumed = new Set<number>();
  const mutable = new WeakSet<Set<number>>();
  const durations = new Map<number, number>();
  const { resolvePath, timeouts } = rustTimePaths(text);
  for (const { 0: call, 1: callee, 2: name, 3: type, index } of text.matchAll(
    /(?<![\w.:])((?:::)?(?:\w+::)*(\w+))(?:::<[\w:,\s]+>)?\s*\(\s*((?:::)?(?:\w+::)*\w+)::from_(?:secs|millis)\s*\(/gu,
  )) {
    if (!timeouts.has(name!)) {
      continue;
    }
    const start = callee!.length - name!.length;
    literalCalls.add(call.slice(start));
    if (
      resolvePath(callee!, index) === "tokio::time::timeout" &&
      /^(?:(?:std|tokio)::time::)?Duration$/u.test(resolvePath(type!, index) ?? "")
    ) {
      durations.set(index + call.lastIndexOf("from_"), index + start);
    }
  }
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
    kind: "duration" | "argument-block" | "borrow" | "other";
    literal?: boolean;
    deadline?: number;
    reads?: Set<number>;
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
  function readField(
    reads: Set<number> | undefined,
    fields: Set<number>,
    dot: number,
    end: string,
  ) {
    if (at(dot) !== "." || at(dot + 2) !== end) {
      return;
    }
    for (const field of fields) {
      if (at(field) === at(dot + 1)) {
        reads?.add(tokens[field]!.index);
      }
    }
  }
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
      const deadline = group.pattern ? undefined : durations.get(tokens[i]!.index);
      groups.push({
        kind:
          deadline !== undefined
            ? "duration"
            : group.kind === "duration" && token === "(" && prev.endsWith("(")
              ? "borrow"
              : "other",
        deadline,
        reads: deadline !== undefined ? new Set() : group.reads,
        locals,
        pattern: group.pattern,
      });
    } else if (token.endsWith("{")) {
      const argument = group.kind === "duration" && prev.endsWith("(");
      const bound = token !== "{" && prev === "=" ? initializer : undefined;
      const fields =
        bound !== undefined || (argument && token !== "{") ? new Set<number>() : undefined;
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
        literal: argument && token !== "{",
        reads: group.reads,
      });
      if (!group.pattern) {
        group.header = undefined;
        group.matchBody = false;
      }
    } else if (token === "]" || token === "}" || token === ")") {
      if (groups.length > 1) {
        groups.pop();
        const parent = groups.at(-1)!;
        if (group.literal && group.fields) {
          readField(group.reads, group.fields, i + 1, ")");
        }
        if (group.deadline !== undefined && next === ",") {
          consumed.add(group.deadline);
          for (const field of group.reads!) {
            consumed.add(field);
          }
        }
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
        let dot = i + 1;
        if (group.kind === "borrow" && next === ")") {
          dot++;
        }
        if (
          at(dot) === "." &&
          /^(?:clone|to_owned)\s*\($/u.test(at(dot + 1)) &&
          at(dot + 2) === ")"
        ) {
          dot += 3;
        }
        if ((group.kind === "duration" || group.kind === "borrow") && argumentStart.endsWith("(")) {
          readField(group.reads, fields, dot, ")");
        } else if (group.kind === "argument-block" && prev === ";" && at(dot + 3) === ")") {
          readField(group.reads, fields, dot, "}");
        }
        if (group.pattern || (borrowed && next !== ".")) {
          locals.delete(token);
        }
      }
    }
  }
  return consumed;
}

function nativeArgumentField(text: string, language: string) {
  const imports = new Map<string, { path: string; end: number }>();
  const remaining = text.replace(
    /^(?:from[ \t]+([\w.]+)[ \t]+)?import[ \t]+([\w.]+)(?:[ \t]+as[ \t]+(\w+))?[ \t]*(?=;|\r?$)/gmu,
    (
      statement: string,
      from: string | undefined,
      item: string,
      alias: string | undefined,
      index: number,
    ) => {
      const name = alias ?? (language === "kotlin" ? item.split(".").at(-1)! : item.split(".")[0]!);
      const path = from ? from + "." + item : language === "python" && !alias ? name : item;
      imports.set(name, { path: imports.has(name) ? "" : path, end: index + statement.length });
      return " ".repeat(statement.length);
    },
  );
  const certain = new Map<string, boolean>();
  function unshadowed(root: string) {
    let ok = certain.get(root);
    if (ok !== undefined) {
      return ok;
    }
    const name = "\\b" + escapeRegExp(root) + "\\b";
    const ambiguous = new RegExp(
      "\\b(?:as|class|def|func|fun|import|struct|typealias)\\s+" +
        name +
        "|" +
        name +
        "(?![ \\t]*[.(<\\[])|" +
        name +
        "(?:\\s*\\.\\s*\\w+)+\\s*=(?!=)",
      "u",
    );
    ok = !ambiguous.test(remaining) && !/^\s*from [\w.]+ import \*/mu.test(remaining);
    certain.set(root, ok);
    return ok;
  }
  return (name: string, index: number) => {
    const root = name.split(".")[0]!;
    const binding = imports.get(root);
    if (binding && (!binding.path || binding.end > index)) {
      return undefined;
    }
    const path = binding ? binding.path + name.slice(root.length) : name;
    const supported =
      language === "python"
        ? binding &&
          /^(?:(?:requests|httpx)\.(?:get|post|head|request|put|patch|delete|options)|urllib\.request\.urlopen|http\.client\.HTTPS?Connection|subprocess\.run)$/u.test(
            path,
          ) &&
          "timeout"
        : language === "kotlin"
          ? /^kotlinx\.coroutines\.withTimeout(?:OrNull)?$/u.test(path) && kotlinDeadlineArgument
          : /^(?:Foundation\.)?URLRequest$/u.test(path) && "timeoutInterval";
    return supported && unshadowed(root) ? supported : undefined;
  };
}

function nativeCallArguments(text: string, language: string) {
  const argumentField = nativeArgumentField(text, language);
  const python = language === "python";
  const offsets = new Set<number>();
  const groups: string[] = [];
  const moduleBindings = new Map<string, number>();
  let bindings = moduleBindings;
  let declarationLine = -1;
  const assignment = /(\w+)\s*([:=])\s*(\w+)/uy;
  const tokens =
    /\b(?:(?:class|def|fun|func)\s+(?:<[\w.,:?*<>\s]+>\s*)?)?(?:\w+\.)*\w+\s*(?:<[\w.,:?*<>\s]+>|\[[\w.,:[\]\s]+\])?\s*\(|[([{)\]}]|\b\w+(?=\s*[:=,)])/gu;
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
        const callee = token.split(/[<([\s]/u, 1)[0]!;
        const field = callee && argumentField(callee, index);
        if (field && text.slice(0, index).trimEnd().endsWith(".")) {
          groups.push("unknown");
          continue;
        }
        if (field) {
          offsets.add(index + callee.lastIndexOf(".") + 1);
        }
        groups.push(token === "(" ? "group" : field || "unknown");
      }
    } else if (token === "[" || token === "{") {
      groups.push("group");
    } else if (token === "]" || token === "}" || token === ")") {
      groups.pop();
    } else {
      assignment.lastIndex = index;
      const match = assignment.exec(text);
      if (groups.at(-1) === token && match?.[2] === (language === "swift" ? ":" : "=")) {
        offsets.add(index);
        if (/^\s*[,)]/u.test(text.slice(assignment.lastIndex))) {
          const binding = bindings.get(match[3]!);
          if (binding !== undefined) {
            offsets.add(binding);
          }
        }
      } else if (groups.at(-1) === "signature") {
        bindings.delete(token);
      } else if (!groups.length && match?.[2] === "=" && text[index - 1] !== ".") {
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
    const setter =
      language === "kotlin" && /^\s*(\w+)\s*\.\s*(set(Read|Connect)Timeout)\s*\(/u.exec(statement);
    if (setter && owners.get(setter[1]!)?.includes(setter[3]!.toLowerCase() + "Timeout")) {
      offsets.add(index + setter[0].lastIndexOf(setter[2]!));
    }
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
  [
    "sudo",
    /^(?:-[ughrptCDRT]|--(?:user|group|host|role|prompt|type|chdir|chroot|command-timeout))$/u,
  ],
  ["nice", /^(?:-n|--adjustment)$/u],
  [
    "curl",
    /^--(?:data(?:-\w+)?|form(?:-string)?|json|header|output|url(?:-query)?|user(?:-agent)?|config|request|cookie|referer|proxy|upload-file|write-out|connect-timeout|max-time)$/u,
  ],
  [
    "wget",
    /^--(?:header|post-data|post-file|body-data|body-file|user-agent|output-document|output-file|execute|config|(?:read-|dns-|connect-)?timeout)$/u,
  ],
]);

type ShellWord = {
  value: string;
  start: number;
  concatenated?: boolean;
  node?: ShellNode;
  script?: string;
};

function shellOperationWord(node: ShellNode): string | [string] {
  const text = node.text;
  if (!node.hasError) {
    if (node.type === "command_name" && node.firstNamedChild) {
      return shellOperationWord(node.firstNamedChild);
    }
    if (node.type === "raw_string") {
      return text.slice(1, -1);
    }
    if (
      node.type === "string" &&
      node.namedChildren.every((part) => part.type === "string_content")
    ) {
      return text.slice(1, -1).replace(/\\([$`"\\\n])/gu, (_, c: string) => (c === "\n" ? "" : c));
    }
    if (node.type === "word" && /^(?:[-\w.,/:@%+=]|\\[^\n])+$/u.test(text)) {
      return text.replace(/\\(.)/gsu, "$1");
    }
    if (node.type === "concatenation") {
      const parts = node.children.map(shellOperationWord);
      if (parts.every((part) => typeof part === "string")) {
        return parts.join("");
      }
    }
  }
  return [text];
}

function envCommand(words: ShellWord[], from: number): number {
  let options = true;
  for (let index = from; index < words.length; index++) {
    const { value, start, concatenated } = words[index]!;
    if (/^\w+=/u.test(value) || (options && (value === "--" || value === "-"))) {
      options = false;
      continue;
    }
    if (!value.startsWith("-")) {
      return index;
    }
    if (!options) {
      break;
    }
    if (
      /^(?:-[iv]+|--(?:ignore-environment|debug|list-signal-handling|(?:block|default|ignore)-signal(?:=.+)?))$/u.test(
        value,
      )
    ) {
      continue;
    }
    const flag = /^(?:-[iv]*[aCuS]|--(?:argv0|chdir|unset|split-string)(?:=|$))/u.exec(value)?.[0];
    if (!flag) {
      break;
    }
    const flagIndex = index;
    const attached = flag.length < value.length || flag.endsWith("=");
    const arg = attached
      ? { value: value.slice(flag.length), start: start + flag.length }
      : words[++index];
    if (!arg) {
      break;
    }
    if (!flag.endsWith("S") && !flag.startsWith("--split-string")) {
      continue;
    }
    const quoted =
      concatenated === true &&
      attached &&
      /^["']/u.test(arg.value) &&
      arg.value.at(-1) === arg.value[0];
    const literal = quoted ? arg.value.slice(1, -1) : arg.value;
    if (!/^[ \t]*[-\w./:@%+=]+(?:[ \t]+[-\w./:@%+=]+)*[ \t]*$/u.test(literal)) {
      break;
    }
    const expanded = Array.from(literal.matchAll(/\S+/gu), (word) => ({
      value: word[0],
      start: arg.start + Number(quoted) + word.index,
    }));
    const prefix = flag.startsWith("--") ? "" : flag.slice(0, -1);
    if (prefix.length > 1) {
      expanded.unshift({ value: prefix, start });
    }
    words.splice(flagIndex, index - flagIndex + 1, ...expanded);
    index = flagIndex - 1;
  }
  return words.length;
}

function shellCommandString(shell: string, words: ShellWord[], from: number) {
  const bash = shell === "bash";
  const short = bash ? /^[+-][abcefhiklmnoOprstuvxBCEHPT]+$/u : /^[+-][acefilmnosuvx]+$/u;
  let command = false;
  let noexec = false;
  let longOptions = bash;
  for (let index = from; index < words.length; index++) {
    const word = words[index]!;
    const flag = word.value;
    if (flag === "--" || flag === "-") {
      return command && !noexec ? words[index + 1] : undefined;
    }
    if (!/^[+-]/u.test(flag)) {
      return command && !noexec ? word : undefined;
    }
    if (longOptions && /^(?:--rcfile|--init-file)$/u.test(flag)) {
      index++;
      continue;
    }
    if (
      longOptions &&
      /^(?:--login|--noediting|--noprofile|--norc|--posix|--verbose)$/u.test(flag)
    ) {
      continue;
    }
    if (!short.test(flag)) {
      return undefined;
    }
    longOptions = false;
    command ||= flag.includes("c");
    for (const option of flag) {
      if (option === "n") {
        noexec = flag.startsWith("-");
      } else if (option === "o" || option === "O") {
        const name = words[++index]?.value ?? "";
        if (!/^[a-zA-Z_][\w-]*$/u.test(name)) {
          return undefined;
        }
        if (option === "o" && name === "noexec") {
          noexec = flag.startsWith("-");
        }
      }
    }
  }
  return undefined;
}

const shellUnitSeconds = new Map([
  ["m", 60n],
  ["h", 3600n],
  ["d", 86400n],
  ["w", 604800n],
]);

function shellDuration(literal: string, format = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/u) {
  const match = format.exec(literal);
  if (!match) {
    return undefined;
  }
  const [whole, fraction = ""] = match[1]!.split(".");
  const scaled =
    BigInt(whole! + fraction) * (shellUnitSeconds.get(match[2]?.toLowerCase() ?? "") ?? 1n);
  const digits = scaled.toString().padStart(fraction.length + 1, "0");
  const point = digits.length - fraction.length;
  const decimal = digits.slice(point).replace(/0+$/u, "");
  return { literal, amount: digits.slice(0, point) + (decimal && "." + decimal) };
}

type ShellDuration = NonNullable<ReturnType<typeof shellDuration>>;
type ShellFinding = Omit<TimeoutHit, "line">;
type ShellArguments = Map<number, ShellFinding[]>;
type ShellCommandRange = { from: number; to?: number; mayRetry?: boolean };

const decimalOption = /^(\d+(?:\.\d+)?)$/u;
const integerOption = /^(\d+)$/u;
const wgetPeriod = /^\+?(\d+(?:\.\d*)?|\.\d+)([smhdw]?)$/iu;
const namedTimeoutOption =
  /^(--(?:(?:[a-z\d]+-)*timeout(?:-(?:ms|seconds))?|max-time))(?:=(.*))?$/u;

const transferShortOptions = new Map([
  ["curl", /^-([#0146aBfgGiIjJklLnNOpqRsSvZ]*)(?:([:AbcCdDeEFhHKmoPQrtTuUwxXyYz])(.*))?$/su],
  ["wget", /^-([46bcdEFHkKLmNpqrSvx]*)(?:([aABDeIilnoOPQRtTUwXY])(.*))?$/su],
]);
const wgetTimeoutRoles = ["--dns-timeout", "--connect-timeout", "--read-timeout"];

function shellOptionBinding(executable: string, value: string, short?: RegExpExecArray | null) {
  if (
    (executable === "curl" && short?.[2] === "m") ||
    (executable === "wget" && short?.[2] === "T")
  ) {
    return {
      option: executable === "curl" ? "--max-time" : "--timeout",
      attached: short[3] || undefined,
      format: executable === "curl" ? decimalOption : wgetPeriod,
    };
  }
  if (executable === "curl") {
    const match =
      /^(--(?:(?:retry-)?max-time|connect-timeout|expect100-timeout|happy-eyeballs-timeout-ms|retry))(?:=(.*))?$/u.exec(
        value,
      );
    if (!match) {
      return undefined;
    }
    const option = match[1]!;
    return {
      option,
      attached: match[2],
      format:
        option === "--retry" || option === "--happy-eyeballs-timeout-ms"
          ? integerOption
          : decimalOption,
    };
  }
  const match = namedTimeoutOption.exec(value);
  if (!match) {
    return undefined;
  }
  const option = match[1]!;
  let format;
  if (executable === "wget" && /^--(?:read-|dns-|connect-)?timeout$/u.test(option)) {
    format = wgetPeriod;
  } else if (executable === "openclaw") {
    format = integerOption;
  } else if (
    !commandOptions.has(executable) &&
    /^--(?:[a-z-]+-)?timeout-(?:ms|seconds)$/u.test(option)
  ) {
    format = decimalOption;
  }
  return format && { option, attached: match[2], format };
}

function shellWordIdentity({ value, node, script }: ShellWord) {
  return script ? { script } : node ? shellOperationWord(node) : value;
}

function shellOperation(owner: ShellWord, command: ShellWord[]) {
  const argv = [shellWordIdentity(owner), ...command.map(shellWordIdentity)];
  return createHash("sha256").update(JSON.stringify(argv)).digest("hex");
}

async function shellScanner(resources: DisposableStack) {
  const { Language, Parser } = await import("web-tree-sitter");
  await Parser.init();
  const grammar = createRequire(import.meta.url).resolve("tree-sitter-bash/tree-sitter-bash.wasm");
  const parser = new Parser().setLanguage(await Language.load(grammar));
  resources.defer(() => parser.delete());
  function* commandsIn(text: string): Generator<ShellWord[]> {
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
        const words = [name, ...command.childrenForFieldName("argument")];
        if (command.parent?.type === "redirected_statement") {
          for (const redirect of command.parent.childrenForFieldName("redirect")) {
            if (redirect.type === "file_redirect") {
              words.push(...redirect.childrenForFieldName("destination").slice(1));
            }
          }
        }
        yield words.map((node) => {
          const quoted = /^["']/u.test(node.text) && node.text.at(-1) === node.text[0];
          return {
            value: quoted ? node.text.slice(1, -1) : node.text,
            start: node.startIndex + (quoted ? 1 : 0),
            concatenated: node.type === "concatenation",
            node,
          };
        });
      }
    } finally {
      tree.delete();
    }
  }
  return function argumentsIn(
    text: string,
    argv?: ShellWord[],
    pathOnly = false,
    script?: ShellWord,
  ): ShellArguments {
    const argumentsAt: ShellArguments = new Map();
    for (const words of argv ? [[...argv]] : commandsIn(text)) {
      const originalLength = words.length;
      const deadlines = new Map<
        number,
        {
          owner: ShellWord;
          command: ShellCommandRange;
          hits: ShellFinding[];
          roles?: Set<string>;
        }
      >();
      const effectiveOptions = new Map<string, Set<string>>();
      const timeoutOperands = new Map<ShellWord, ShellWord[]>();
      const operationWords = (command: ShellWord[]) =>
        command.flatMap((word) => timeoutOperands.get(word) ?? [word]);
      let request: ShellCommandRange = { from: 0, to: words.length };
      let restricted = pathOnly;
      let commandBuiltin = false;
      let wrapper = true;
      let durationAt: number | undefined;
      let killAfter: ShellDuration | undefined;
      let endOptions = false;
      let wrapperOption: RegExp | undefined;
      let executable = "";
      let commandAt = 0;
      let takesValue: RegExp | undefined;
      let operand = false;
      for (let index = 0; index < words.length; index++) {
        const { value, start } = words[index]!;
        if (wrapper) {
          if (operand) {
            operand = false;
            continue;
          }
          if (durationAt !== undefined) {
            const identity = shellWordIdentity(words[index]!);
            const option = typeof identity === "string" ? identity : value;
            if (!endOptions && option.startsWith("-")) {
              const binding = /^(?:-v*([sk])(.*)|--(signal|kill-after)(?:=(.+))?)$/u.exec(option);
              if (option === "--") {
                endOptions = true;
              } else if (binding) {
                const attached = binding[2] || binding[4];
                const next = attached ? undefined : words[++index];
                if (binding[1] === "k" || binding[3] === "kill-after") {
                  const argument = next ? shellWordIdentity(next) : attached;
                  killAfter = shellDuration(
                    typeof argument === "string" ? argument : (next?.value ?? ""),
                  );
                }
              } else if (!/^(?:-v+|--(?:verbose|foreground|preserve-status))$/u.test(option)) {
                break;
              }
              continue;
            }
            if (words[index + 1]) {
              const owner = words[durationAt]!;
              const duration = shellDuration(value);
              const configured = value.startsWith("$") && typeof identity !== "string";
              if ((duration || configured) && typeof shellWordIdentity(owner) === "string") {
                for (const word of words.slice(durationAt, index + 1)) {
                  timeoutOperands.set(word, []);
                }
              }
              if ((duration ? duration.amount !== "0" : configured) && (duration || killAfter)) {
                deadlines.set(owner.start + owner.value.lastIndexOf("/") + 1, {
                  hits: (
                    [
                      ["timeout", "shell.timeout", duration],
                      ["timeout --kill-after", "shell.timeout.kill-after", killAfter],
                    ] as const
                  ).flatMap(([name, api, period]) =>
                    period && period.amount !== "0"
                      ? [{ label: name + " " + period.literal, api, amount: period.amount }]
                      : [],
                  ),
                  owner,
                  command: { from: index + 1 },
                });
              }
            }
            durationAt = undefined;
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
          if (restricted && (value.includes("/") || value === "exec")) {
            break;
          }
          executable = value.slice(value.lastIndexOf("/") + 1);
          commandBuiltin = executable === "command";
          restricted &&= commandBuiltin;
          if (executable === "env") {
            index = envCommand(words, index + 1) - 1;
            wrapperOption = undefined;
            continue;
          }
          if (/^(?:command|exec|sudo|time|nice|nohup)$/u.test(executable)) {
            wrapperOption = commandOptions.get(executable);
            continue;
          }
          if (/^(?:echo|printf)$/u.test(executable)) {
            break;
          }
          if (executable === "timeout") {
            durationAt = index;
            killAfter = undefined;
            endOptions = false;
            wrapperOption = undefined;
            continue;
          }
          if (/^(?:a|ba|da|k|z)?sh$/u.test(executable)) {
            const command = shellCommandString(executable, words, index + 1);
            if (command) {
              const literal = shellWordIdentity(command) === command.value ? command : undefined;
              for (const [offset, duration] of argumentsIn(
                command.value,
                undefined,
                false,
                literal,
              )) {
                argumentsAt.set(command.start + offset, duration);
              }
            }
            break;
          }
          commandAt = index;
          request = { from: index + 1, to: words.length };
          takesValue = commandOptions.get(executable);
          wrapper = false;
        } else {
          const word = words[index]!;
          const identity = shellWordIdentity(word);
          const option = typeof identity === "string" ? identity : value;
          if (option === "--") {
            break;
          }
          const short = transferShortOptions.get(executable)?.exec(option);
          const switches = Array.from(short?.[1] ?? "", (flag) => ({ value: "-" + flag, start }));
          if (switches.length && !short?.[2]) {
            timeoutOperands.set(word, switches);
            continue;
          }
          if (executable === "curl" && (option === "--next" || short?.[2] === ":")) {
            if (switches.length) {
              words.splice(index, 0, ...switches);
              index += switches.length;
            }
            timeoutOperands.set(word, [{ value: "--next", start }]);
            request.to = index;
            request = { from: index + 1, to: words.length };
            effectiveOptions.clear();
            continue;
          }
          const binding = shellOptionBinding(executable, option, short);
          if (binding) {
            const next = binding.attached === undefined ? words[index + 1] : undefined;
            const argument = next
              ? next.node?.type === "number"
                ? next.value
                : shellWordIdentity(next)
              : binding.attached;
            const duration =
              typeof argument === "string" && shellDuration(argument, binding.format);
            const configured = next
              ? typeof argument !== "string"
              : typeof identity !== "string" && binding.attached?.includes("$");
            const retryCount = binding.option === "--retry";
            if (duration || configured || retryCount || binding.option === "--retry-max-time") {
              timeoutOperands.set(word, switches);
              if (next) {
                timeoutOperands.set(next, []);
                index++;
              }
              if (retryCount) {
                request.mayRetry = configured || Boolean(duration && duration.amount !== "0");
                continue;
              }
              let roles: Set<string> | undefined;
              if (executable === "wget" || executable === "curl") {
                roles = new Set(
                  executable === "wget" && binding.option === "--timeout"
                    ? wgetTimeoutRoles
                    : [binding.option],
                );
                for (const role of roles) {
                  effectiveOptions.get(role)?.delete(role);
                  effectiveOptions.set(role, roles);
                }
                argumentsAt.set(start, []);
              }
              if (duration && duration.amount !== "0") {
                const label = next ? value + " " + duration.literal : value;
                deadlines.set(start, {
                  owner: words[commandAt]!,
                  command: request,
                  roles,
                  hits: [
                    {
                      label,
                      api: roles ? "shell.option" : "shell.option." + binding.option,
                      amount: duration.amount,
                    },
                  ],
                });
              }
              continue;
            }
          }
          const next = words[index + 1];
          if (
            next &&
            (short?.[2]
              ? !short[3]
              : (takesValue?.test(option) ??
                (shellWordIdentity(next) !== "--" &&
                  (/^--[^=]+$/u.test(option) ||
                    (executable === "openclaw" && /^-\w$/u.test(option))))))
          ) {
            index++;
          }
        }
      }
      const statement = script && words[0]?.node?.parent;
      if (
        script &&
        statement?.type === "command" &&
        statement.text === text &&
        statement.namedChildCount === originalLength
      ) {
        const [owner, ...command] = operationWords(words);
        if (owner) {
          script.script = shellOperation(owner, command);
        }
      }
      for (const [at, { hits, owner, command, roles }] of deadlines) {
        if (roles?.size === 0 || (roles?.has("--retry-max-time") && !command.mayRetry)) {
          continue;
        }
        const inputs = words.slice(command.from, command.to);
        const operation = shellOperation(owner, operationWords(inputs));
        for (const hit of hits) {
          hit.consumers = roles
            ? Array.from(roles, (role) => ({ api: operation + role, advisory: false }))
            : [{ api: operation, advisory: false }];
        }
        argumentsAt.set(at, hits);
      }
    }
    return argumentsAt;
  };
}

function dockerfileArguments(text: string, scan: Awaited<ReturnType<typeof shellScanner>>) {
  const offsets: ShellArguments = new Map();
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
            for (const [offset, duration] of scan(body, undefined, mode === "path")) {
              offsets.set(bodyStart + offset, duration);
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
    for (const [offset, duration] of scan(body, argv, !argv && shellForm === "path")) {
      offsets.set(start + offset, duration);
    }
  }
  return offsets;
}

const powerShellTimeoutParameter =
  /-(?:(?<operation>OperationTimeoutSeconds)|ConnectionTimeoutSeconds|TimeoutSec)\b/iu;
const powerShellSeconds = /(?:\d+(?:\.\d+)?|'\d+'|"\d+")/u;
const powerShellTimeoutBinding = new RegExp(
  `(?<parameter>${powerShellTimeoutParameter.source})(?:[ \\t]+|:[ \\t]*)(?<seconds>${powerShellSeconds.source})(?=$|[\\s;|)"'])`,
  "gimu",
);
const powerShellBoundSeconds = new RegExp(`^${powerShellSeconds.source}$`, "u");
const powerShellWebOption = new RegExp(
  String.raw`(?<!\S)(?:-(?:UseBasicParsing|Verbose|vb|Debug|db)(?::\S+)?|` +
    String.raw`(?<parameter>(?<timeout>${powerShellTimeoutParameter.source})|-(?:Uri|Body|Headers|Method|OutFile|` +
    String.raw`(?:Error|Information|Warning)(?:Action|Variable)|Out(?:Buffer|Variable)|PipelineVariable|ProgressAction|` +
    String.raw`ea|ev|infa|iv|wa|wv|ob|ov|pv|proga))(?:[ \t]+|:[ \t]*)(?<word>[^-@\s]\S*))(?=$|\s)`,
  "giu",
);

function powerShellTarget(raw: string) {
  const variable = /^\$(\w+)$/u.exec(raw) ?? /^"\$(\w+)"$/u.exec(raw);
  if (variable) {
    return "variable:" + variable[1]!.toLowerCase();
  }
  const literal =
    /^'([^']*)'$/u.exec(raw)?.[1] ??
    /^"([^"$`]+)"$/u.exec(raw)?.[1] ??
    (/^[\w:/][\w:/\\.?=%+-]*$/u.test(raw) ? raw : undefined);
  return literal === undefined ? undefined : "literal:" + literal;
}

async function powerShellDownloadArguments(text: string) {
  const { getSingletonHighlighter } = await import("shiki");
  const grammar = (await getSingletonHighlighter({ langs: ["powershell"] })).getLanguage(
    "powershell",
  );
  const offsets = new Map<number, TimeoutHit>();
  function record(
    at: number,
    parameter: string,
    seconds: string,
    operation?: string,
    command?: string,
    target?: string,
  ) {
    if (offsets.has(at)) {
      return;
    }
    const value = Number(/^['"]/u.test(seconds) ? seconds.slice(1, -1) : seconds);
    const floor = Math.floor(value);
    const bound = value - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(value);
    if (!(bound > 0 && bound <= 2_147_483_647)) {
      return;
    }
    offsets.set(at, {
      line: 0,
      api: (command?.toLowerCase() ?? "powershell") + (operation ? ".operation" : ".connection"),
      consumers: target ? [{ api: target, advisory: false }] : undefined,
      amount: String(bound),
      label: parameter + " " + seconds,
      advisory: !command,
    });
  }
  function scan(source: string, start: number) {
    const direct =
      /^[ \t]*(?:\$\w+[ \t]*=[ \t]*)?(Invoke-(?:WebRequest|RestMethod))((?:[ \t]+(?!--(?=\s|$))(?:@\w+|[-\w$:/\\.~?=%+]+)(?=\s|$))*)/gimu;
    for (const match of source.matchAll(direct)) {
      const args = match[2]!;
      const argsStart = start + match.index + match[0].length - args.length;
      let afterNamedOptions = 0;
      let uri: string | undefined;
      const timeouts = [];
      for (const option of args.matchAll(powerShellWebOption)) {
        const end = option.index + option[0].length;
        if (afterNamedOptions + args.slice(afterNamedOptions).search(/\S/u) === option.index) {
          afterNamedOptions = end;
        }
        const { parameter, word, timeout, operation } = option.groups!;
        if (!word || !parameter) {
          continue;
        }
        const raw = text.slice(argsStart + end - word.length, argsStart + end);
        if (parameter.toLowerCase() === "-uri") {
          uri = raw;
        } else if (timeout && powerShellBoundSeconds.test(raw)) {
          timeouts.push({ at: argsStart + option.index, parameter, seconds: raw, operation });
        }
      }
      const first = /^[ \t]*([^-@#\s]\S*)/u.exec(args.slice(afterNamedOptions));
      if (uri === undefined && first) {
        const end = argsStart + afterNamedOptions + first[0].length;
        uri = text.slice(end - first[1]!.length, end);
      }
      const target = uri && powerShellTarget(uri);
      for (const { at, parameter, seconds, operation } of timeouts) {
        record(at, parameter, seconds, operation, match[1], target);
      }
    }
  }
  const blocks: boolean[] = [];
  const groups: { code: string; start: number; statementStart: number; executable: boolean }[] = [];
  let start = 0;
  let state: ReturnType<typeof grammar.tokenizeLine>["ruleStack"] | null = null;
  let code = "";
  const lines = text.split("\n");
  let statementStart = 0;
  for (const [index, physical] of lines.entries()) {
    const line = physical.endsWith("\r") ? physical.slice(0, -1) : physical;
    const tokens = grammar.tokenizeLine(line, state);
    state = tokens.ruleStack;
    let continued = false;
    for (const { startIndex, endIndex, scopes } of tokens.tokens) {
      const value = line.slice(startIndex, endIndex);
      const role = scopes.at(-1);
      const section = scopes.at(-2);
      const table = section === "meta.hashtable.powershell";
      const braceStart = role === "punctuation.section.braces.begin.powershell";
      const braceEnd = role === "punctuation.section.braces.end.powershell";
      const open = section === "meta.scriptblock.powershell" && braceStart;
      const close = section === "meta.scriptblock.powershell" && braceEnd;
      if (open) {
        const statement =
          /^\s*(?:\}\s*)?(?:function\s+[\w:-]+|(?:if|elseif|while|for|foreach|switch)\s*\([^{}]*\)|else|do|try|catch|finally)\s*$/iu;
        blocks.push(
          (blocks.at(-1) ?? true) &&
            statement.test(text.slice(start + statementStart, start + code.length)),
        );
      }
      const embedded = scopes.lastIndexOf("meta.embedded.substatement.powershell");
      const mask =
        blocks.at(-1) === false || scopes.some((scope) => scope.startsWith("comment."))
          ? "#"
          : scopes.some((scope, i) => i > embedded && scope.startsWith("string."))
            ? "~"
            : undefined;
      if (
        !mask &&
        ((table && braceStart) || scopes.includes("punctuation.section.group.begin.powershell"))
      ) {
        groups.push({
          code,
          start,
          statementStart,
          executable: (groups.at(-1)?.executable ?? true) && line[startIndex - 1] !== "`",
        });
        start += code.length + value.length;
        code = "";
        statementStart = 0;
      } else if (
        !mask &&
        ((table && braceEnd) || scopes.includes("punctuation.section.group.end.powershell"))
      ) {
        const parent = groups.pop();
        if (parent) {
          if (!table && parent.executable) {
            scan(code, start);
          }
          code = parent.code + "~".repeat(code.length + 2);
          start = parent.start;
          statementStart = parent.statementStart;
        }
      } else if (
        !mask &&
        role === "keyword.operator.other.powershell" &&
        value === "`" &&
        endIndex === line.length
      ) {
        continued = true;
      } else if (
        !mask &&
        line[startIndex - 1] !== "`" &&
        (open || close || role === "punctuation.terminator.statement.powershell" || value === "|")
      ) {
        code += "\n".padStart(value.length);
        statementStart = code.length;
      } else {
        const sigil =
          role === "keyword.other.array.begin.powershell" ||
          role === "keyword.other.hashtable.begin.powershell" ||
          role === "punctuation.definition.subexpression.powershell" ||
          role === "punctuation.section.embedded.substatement.begin.powershell";
        code += mask ? mask.repeat(value.length) : sigil ? "~" : value;
      }
      if (close) {
        blocks.pop();
      }
    }
    const lineEnd = physical.slice(line.length) + (index + 1 < lines.length ? "\n" : "");
    if (continued) {
      const separator = /[^\s:]`$/u.test(line) && /^\S/u.test(lines[index + 1] ?? "") ? "~" : " ";
      code += separator.repeat(lineEnd.length + 1);
    } else {
      code += lineEnd;
      statementStart = code.length;
    }
  }
  scan(code, start);
  for (const binding of text.matchAll(powerShellTimeoutBinding)) {
    record(
      binding.index,
      binding.groups!.parameter!,
      binding.groups!.seconds!,
      binding.groups!.operation,
    );
  }
  const ordered = new Map([...offsets].toSorted(([left], [right]) => left - right));
  let line = 0;
  let end = lines[0]!.length + 1;
  for (const [at, hit] of ordered) {
    while (at >= end) {
      end += lines[++line]!.length + 1;
    }
    hit.line = line + 1;
  }
  return ordered;
}

async function nativeTimeouts(file: string, text: string, shellArguments?: ShellArguments) {
  const powerShell =
    file.endsWith(".ps1") && powerShellTimeoutParameter.test(text)
      ? await powerShellDownloadArguments(text)
      : undefined;
  const hits = Array.from(powerShell?.values() ?? []);
  const parsed = [...(shellArguments ?? [])].toSorted(([a], [b]) => b - a);
  const language = nativeLanguages.get(extname(file));
  const code = language && (await nativeCode(text, language));
  const rustCalls = new Set<string>();
  const operands =
    code === undefined
      ? shellArguments
      : language === "rust"
        ? rustCallArguments(code, rustCalls)
        : nativeCallArguments(code, language!);
  const provenMembers =
    code && (language === "kotlin" || language === "swift")
      ? nativeDeadlineAssignments(code, language)
      : undefined;
  const memberAssignment = /(?<=\.\s*)\w+\s*=(?!=)/uy;
  let offset = 0;
  const fixed =
    /\b(?:withTimeout(?:OrNull)?|timeMillis|timeoutInterval(?:ForRequest|ForResource)?|connectTimeout|readTimeout|writeTimeout|callTimeout|(?:connect_|read_|write_)?timeout|set(?:Read|Write|Connect)Timeout)\s*(?:[(:=]\s*|\s+)(?:(?:std::time::)?Duration::from_(?:secs|millis)\s*\(\s*)?([0-9][0-9_.]*)(?:L|\.seconds|\.milliseconds)?(?=\s*(?:$|[),;{}]|\\$))|(?:(?:--(?:(?:[a-z\d]+-)*timeout(?:-(?:ms|seconds))?|max-time)|-TimeoutSec)(?:=|\s+)|\btimeout\s+)(\d+(?:\.\d+)?)(?=$|[\s;&|)"'])/gu;
  const candidates = rustCalls.size
    ? new RegExp(
        fixed.source +
          "|\\b(?:" +
          [...rustCalls].map(escapeRegExp).join("|") +
          ")\\s*([0-9][0-9_.]*)(?=\\s*(?:$|[),;{}]))",
        "gu",
      )
    : powerShell
      ? new RegExp(fixed.source.replace("-TimeoutSec", "(?i:-TimeoutSec)(?==)"), "gu")
      : fixed;
  for (const [index, line] of text.split("\n").entries()) {
    const lineStart = offset;
    offset += line.length + 1;
    const commentLine = /^\s*(?:#|\/\/|\*)/u.test(line);
    const lineHits: [number, ShellFinding][] = [];
    while (parsed.length && parsed.at(-1)![0] < offset) {
      const [at, findings] = parsed.pop()!;
      for (const finding of findings) {
        lineHits.push([at, finding]);
      }
    }
    for (const hit of line.matchAll(candidates)) {
      const at = lineStart + hit.index;
      if (powerShell?.has(at) || shellArguments?.has(at)) {
        continue;
      }
      const literal = hit[1] ?? hit[2] ?? hit[3];
      if (!literal || !(Number.parseFloat(literal.replaceAll("_", "")) > 0)) {
        continue;
      }
      memberAssignment.lastIndex = at;
      const operand =
        code !== undefined && memberAssignment.test(code)
          ? (provenMembers?.has(at) ?? false)
          : provenMembers?.has(at) || operands?.has(at);
      if (commentLine && operand === false) {
        continue;
      }
      lineHits.push([at, { label: hit[0].replaceAll(/\s+/gu, " "), advisory: !operand }]);
    }
    for (const [, hit] of lineHits.toSorted(([a], [b]) => a - b)) {
      hits.push({ ...hit, line: index + 1 });
    }
  }
  return hits;
}

function objectMethod(callee: ts.Expression, checker: Checker) {
  const node = unwrapExpression(callee);
  return ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Object" &&
    !checker.getSymbolAtLocation(node.expression)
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

type OptionsForm = "options" | "overload" | "spread" | "entries" | "json";

function optionAlternative(node: ts.Expression) {
  return (
    ts.isConditionalExpression(node) ||
    (ts.isBinaryExpression(node) &&
      (ts.isLogicalOperator(node.operatorToken.kind) ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
  );
}

function isObjectForm(form: OptionsForm) {
  return form === "options" || form === "overload" || form === "spread";
}

type SpreadResult = ts.Expression | boolean | null | undefined;
type OptionClaim = {
  fixed?: ReadonlySet<ts.Node>;
  value?: ts.Expression;
  values?: ReadonlyMap<ts.Expression | undefined, boolean>;
  optional: boolean;
  configurable: boolean;
  noPositiveLiteral?: boolean;
  openRefresh?: boolean;
};
function union<T>(a?: ReadonlySet<T>, b?: ReadonlySet<T>) {
  return a && b && a !== b ? new Set([...a, ...b]) : (a ?? b);
}
function claimValues(claim?: OptionClaim): ReadonlyMap<ts.Expression | undefined, boolean> {
  return claim?.values ?? new Map(claim?.value || !claim ? [[claim?.value, true]] : []);
}
type EntryFilter = (key: string, value?: ts.Expression) => boolean | undefined;
type EntryLiteral = string | number | boolean | null | undefined;
const unknownEntry = Symbol("unknown entry");

function intersectFilters(first: EntryFilter, second?: EntryFilter): EntryFilter {
  if (!second) {
    return first;
  }
  return (key, value) => {
    const a = first(key, value);
    const b = second(key, value);
    return a === false || b === false ? false : a && b;
  };
}

function literalKey(value: ts.Expression) {
  const key = unwrapExpression(value);
  return ts.isStringLiteral(key) ||
    ts.isNoSubstitutionTemplateLiteral(key) ||
    ts.isNumericLiteral(key)
    ? key.text
    : undefined;
}

function optionName(name: ts.PropertyName) {
  return ts.isComputedPropertyName(name)
    ? (literalKey(name.expression) ?? null)
    : getPropertyNameText(name);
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

function escapedLists(
  source: ts.SourceFile,
  constants: Map<string, ts.Expression>,
  arraysFor: (name: ts.Identifier) => ts.ArrayLiteralExpression[],
  listArgument: (call: ts.CallExpression) => ts.Expression | undefined,
) {
  const allowed = new Set<ts.Node>();
  const escaped = new Set<ts.ArrayLiteralExpression>();
  function allow(expression: ts.Expression) {
    const value = unwrapExpression(expression);
    allowed.add(value);
    if (optionAlternative(value) || ts.isSatisfiesExpression(value)) {
      value.forEachChild((child) => {
        if (ts.isExpression(child)) {
          allow(child);
        }
      });
    }
  }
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
      allow(initializer);
    }
  }
  function visit(node: ts.Node) {
    const argument = ts.isCallExpression(node) && listArgument(node);
    if (argument) {
      allow(argument);
    } else if (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent)) {
      allow(node.expression);
    } else if (ts.isIdentifier(node) && !allowed.has(node)) {
      for (const array of arraysFor(node)) {
        escaped.add(array);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return escaped;
}

function inputForm(
  node: ts.CallExpression | ts.NewExpression,
  form: OptionsForm,
  checker: Checker,
  namedList: (name: ts.Identifier) => ts.ArrayLiteralExpression | undefined,
): OptionsForm | { plain: boolean; include: (key: string) => boolean; open?: boolean } | undefined {
  const method = objectMethod(node.expression, checker);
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
  if (isObjectForm(form) && method === "fromEntries") {
    return "entries";
  }
  if (isObjectForm(form) && transform === "parse" && isNullish(node.arguments?.[1], checker)) {
    return "json";
  }
  if (form === "json" && transform === "stringify") {
    const data = node.arguments?.[0] && unwrapExpression(node.arguments[0]);
    const plain =
      data !== undefined &&
      ts.isObjectLiteralExpression(data) &&
      data.properties.every((property) => {
        if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
          return false;
        }
        const name = optionName(property.name);
        return name !== null && name !== "toJSON" && name !== "__proto__";
      });
    const argument = node.arguments?.[1];
    if (isNullish(argument, checker)) {
      return { plain, include: () => true };
    }
    const value = argument && unwrapExpression(argument);
    const list = value && ts.isIdentifier(value) ? namedList(value) : value;
    if (list && ts.isArrayLiteralExpression(list)) {
      const keys = new Set(list.elements.map(literalKey));
      return { plain, include: (key) => keys.has(key), open: keys.has(undefined) };
    }
  }
  return undefined;
}

function globalBoolean(expr: ts.Expression, checker: Checker) {
  return ts.isIdentifier(expr) && expr.text === "Boolean" && !checker.getSymbolAtLocation(expr);
}

function entryValuePredicate(
  expr: ts.Expression,
  value: string,
  checker: Checker,
): ((actual: EntryLiteral) => boolean) | undefined {
  const node = unwrapExpression(expr);
  if (ts.isIdentifier(node) && node.text === value) {
    return Boolean;
  }
  if (ts.isCallExpression(node) && globalBoolean(node.expression, checker) && node.arguments[0]) {
    return entryValuePredicate(node.arguments[0], value, checker);
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isPrefixUnaryExpression(node.operand) &&
    node.operand.operator === ts.SyntaxKind.ExclamationToken
  ) {
    return entryValuePredicate(node.operand.operand, value, checker);
  }
  if (!ts.isBinaryExpression(node)) {
    return undefined;
  }
  const { left, right, operatorToken } = node;
  const op = operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
    const a = entryValuePredicate(left, value, checker);
    const b = entryValuePredicate(right, value, checker);
    return a && b && ((actual) => a(actual) && b(actual));
  }
  if (
    ts.isTypeOfExpression(left) &&
    ts.isIdentifier(left.expression) &&
    left.expression.text === value &&
    ts.isStringLiteral(right) &&
    right.text === "number" &&
    (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken)
  ) {
    return (actual) => typeof actual === "number";
  }
  if (!ts.isIdentifier(left) || left.text !== value) {
    return undefined;
  }
  if (ts.isNumericLiteral(right) && Number(right.text) === 0) {
    switch (op) {
      case ts.SyntaxKind.GreaterThanToken:
        return (actual) => Number(actual) > 0;
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return (actual) => Number(actual) >= 0;
      case ts.SyntaxKind.ExclamationEqualsToken:
        return (actual) => actual == null || Number(actual) !== 0;
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return (actual) => actual !== 0;
      default:
        return undefined;
    }
  }
  if (isNullish(right, checker)) {
    if (op === ts.SyntaxKind.ExclamationEqualsToken) {
      return (actual) => actual != null;
    }
    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
      const excluded =
        unwrapExpression(right).kind === ts.SyntaxKind.NullKeyword ? null : undefined;
      return (actual) => actual !== excluded;
    }
  }
  return undefined;
}

function entryFilter(
  predicate: ts.Expression | undefined,
  checker: Checker,
  literal: (value?: ts.Expression) => EntryLiteral | typeof unknownEntry,
): EntryFilter | undefined {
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
    !value.initializer &&
    value.name &&
    ts.isIdentifier(value.name)
  ) {
    const accepts = entryValuePredicate(body, value.name.text, checker);
    if (accepts) {
      return (_key, expression) => {
        const actual = literal(expression);
        return actual === unknownEntry ? undefined : accepts(actual);
      };
    }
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

function numericExports(parser: NativeTypeScriptParser, file: string, text: string) {
  const values = new Map<string, string>();
  if (!/\bexport(?:\s+const\b|\s*\/)/u.test(text) || !/[=]\s*[(</.\d]/u.test(text)) {
    return values;
  }
  const source = parser.parseSourceFile(file, text);
  if (parser.getSyntacticDiagnostics().length) {
    return values;
  }
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      statement.modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      continue;
    }
    for (const decl of statement.declarationList.declarations) {
      const value = decl.initializer && unwrapExpression(decl.initializer);
      if (
        ts.isIdentifier(decl.name) &&
        value &&
        ts.isNumericLiteral(value) &&
        Number.isFinite(Number(value.text)) &&
        Number(value.text) > 0
      ) {
        values.set(decl.name.text, value.text);
      }
    }
  }
  return values;
}

function isNumericModulePath(file: string) {
  return (
    /^[\w-]+(?:\/[\w-][\w.-]*)*[.][cm]?[jt]s$/u.test(file) &&
    !file.split("/").includes("node_modules") &&
    isConfigurableTimeoutSource(file)
  );
}

function numericImports(root: string, parser: NativeTypeScriptParser, ref?: string) {
  const cache = new Map<string, Map<string, string>>();
  function readSource(file: string) {
    const paths = new Set([file, file.replace(/([.][cm]?)js$/u, "$1ts")]);
    if (ref !== undefined) {
      const args = ref ? ["ls-tree", "-z", ref] : ["ls-files", "--stage", "-z"];
      const entries = execFileSync("git", ["--literal-pathspecs", ...args, "--", ...paths], {
        cwd: root,
        encoding: "utf8",
      })
        .split("\0")
        .filter(Boolean);
      const entry = entries[0];
      if (entries.length !== 1 || !entry || !/^100(?:644|755) /u.test(entry)) {
        return undefined;
      }
      const name = entry.slice(entry.indexOf("\t") + 1);
      return paths.has(name)
        ? { name, text: loadRatchetSources(root, [name], ref).get(name) }
        : undefined;
    }
    let dir = root;
    for (const part of posix.dirname(file).split("/")) {
      dir = join(dir, part);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        return undefined;
      }
    }
    const matches = [...paths].filter((path) =>
      lstatSync(join(root, path), { throwIfNoEntry: false }),
    );
    const name = matches[0];
    if (matches.length === 1 && name && lstatSync(join(root, name)).isFile()) {
      return { name, text: readFileSync(join(root, name), "utf8") };
    }
    return undefined;
  }
  return (file: string, member: string) => {
    if (!isNumericModulePath(file)) {
      return undefined;
    }
    const cached = cache.get(file);
    if (cached) {
      return cached.get(member);
    }
    const target = readSource(file);
    const values = target?.text
      ? numericExports(parser, target.name, target.text)
      : new Map<string, string>();
    cache.set(file, values);
    return values.get(member);
  };
}

function unchangedNumericImporters(
  root: string,
  staged: boolean,
  changed: ReadonlyMap<string, string | undefined>,
  modules: ReadonlyMap<string, ReadonlySet<string>>,
  parser: NativeTypeScriptParser,
) {
  const callers = new Map<string, string>();
  if (!modules.size) {
    return callers;
  }
  const names = new Set<string>();
  const exportedNames = new Set<string>();
  for (const [file, identifiers] of modules) {
    names.add(escapeRegExp(posix.basename(file)));
    for (const name of identifiers) {
      exportedNames.add(name);
    }
  }
  const literal = String.raw`["'][.]{1,2}/([^"'\\]*/)?(${[...names].join("|")})["']`;
  const escaped = String.raw`(^|from|[*]/)[[:space:]]*["']([.]{1,2}/[^"'\\]*\\|[.]{0,2}\\([./ux]|[[:space:]]*$))`;
  const result = spawnSync(
    "git",
    [
      "grep",
      "--no-color",
      "--no-column",
      "--no-line-number",
      "-z",
      "-o",
      "-a",
      "-E",
      "-f",
      "-",
      ...(staged ? ["--cached"] : []),
      "--",
      "*.[jt]s",
      "*.[jt]sx",
      "*.[cm][jt]s",
    ],
    {
      cwd: root,
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      input: literal + "\n" + escaped,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw result.error ?? new Error(result.stderr || "Could not search numeric imports");
  }
  const candidates = new Set<string>();
  for (const match of result.stdout.matchAll(/([^\0]+)\0([^\n]+)\n/gu)) {
    const file = match[1]!;
    const specifier = match[2]!;
    if (
      !changed.has(file) &&
      isConfigurableTimeoutSource(file) &&
      (specifier.includes("\\") ||
        modules.has(posix.join(posix.dirname(file), specifier.slice(1, -1))))
    ) {
      candidates.add(file);
    }
  }
  const sources = staged ? loadRatchetSources(root, [...candidates]) : undefined;
  const changedNames = [...exportedNames];
  for (const file of candidates) {
    const text = sources?.get(file) ?? readFileSync(join(root, file), "utf8");
    if (
      !text.includes("import") ||
      !text.includes("from") ||
      (!text.includes("\\u") && !changedNames.some((name) => text.includes(name)))
    ) {
      continue;
    }
    const source = parser.parseSourceFile(file, text);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue;
      }
      const bindings = statement.importClause?.namedBindings;
      const members = modules.get(posix.join(posix.dirname(file), statement.moduleSpecifier.text));
      if (
        members &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some((item) => members.has((item.propertyName ?? item.name).text))
      ) {
        callers.set(file, text);
        break;
      }
    }
  }
  return callers;
}

function fixedTimeouts(
  source: ts.SourceFile,
  checker: Checker,
  file: string,
  standardTypes: () => Checker,
  importedNumber: ReturnType<typeof numericImports>,
  playwright?: PlaywrightTypes,
) {
  const imports = new Map<ts.Node, { module: string; method?: string }>();
  function addImport(binding: ts.Node, module: string, member?: string) {
    imports.set(binding, { module, method: member === "default" ? undefined : member });
  }
  function collectRequire(entry: ts.VariableDeclaration) {
    const init = entry.initializer && unwrapExpression(entry.initializer);
    if (
      !init ||
      !ts.isCallExpression(init) ||
      !ts.isIdentifier(init.expression) ||
      init.expression.text !== "require" ||
      init.arguments.length !== 1 ||
      !ts.isStringLiteral(init.arguments[0]!) ||
      checker.getSymbolAtLocation(init.expression)?.declarations?.length
    ) {
      return;
    }
    const module = init.arguments[0].text;
    if (ts.isIdentifier(entry.name)) {
      addImport(entry, module);
    } else if (ts.isObjectBindingPattern(entry.name)) {
      for (const binding of entry.name.elements) {
        const key = binding.propertyName ?? binding.name;
        if (
          !binding.dotDotDotToken &&
          !binding.initializer &&
          binding.name &&
          ts.isIdentifier(binding.name) &&
          key &&
          (ts.isIdentifier(key) || ts.isStringLiteral(key))
        ) {
          addImport(binding, module, key.text);
        }
      }
    }
  }
  const constants = new Map<string, ts.Expression>();
  function collectConstants(statement: ts.Node) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const entry of statement.declarationList.declarations) {
        collectRequire(entry);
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
  function omittedJsonProperty(value: ts.Expression | undefined): boolean {
    const seen = new Set<ts.Expression>();
    let node = value && unwrapExpression(value);
    while (node && ts.isIdentifier(node) && !seen.has(node)) {
      seen.add(node);
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration?.resolve();
      if (isNullish(node, checker) || (declaration && ts.isFunctionDeclaration(declaration))) {
        return true;
      }
      node = resolveObjectInitializer(node);
    }
    return (
      node !== undefined &&
      (ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isVoidExpression(node))
    );
  }
  function listArrays(value: ts.Expression) {
    return spreadResults(value).filter(
      (item): item is ts.ArrayLiteralExpression =>
        item !== null && typeof item === "object" && ts.isArrayLiteralExpression(item),
    );
  }
  let escaped: ReturnType<typeof escapedLists> | undefined;
  function unescaped(array: ts.ArrayLiteralExpression) {
    escaped ??= escapedLists(
      source,
      constants,
      (name) => {
        const value = boundValue(name);
        return value === name ? [] : listArrays(value);
      },
      (call) =>
        dataTransform(call.expression, checker) === "stringify"
          ? call.arguments[1]
          : signalMethod(call.expression) === "any"
            ? call.arguments[0]
            : undefined,
    );
    return !escaped.has(array);
  }
  const namedList = (name: ts.Identifier) => {
    const value = boundValue(name);
    return ts.isArrayLiteralExpression(value) && unescaped(value) ? value : undefined;
  };
  const deadlineField = /^(?:timeout|[a-z]\w*Timeout)(?:Ms|Seconds)?$/u;
  const replacements = new Map<ts.Identifier, ts.BinaryExpression[]>();
  function resolveObjectInitializer(binding: ts.Identifier) {
    const { value } = reference(binding, false);
    if (!ts.isIdentifier(value)) {
      return value;
    }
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
  const reassigned = new Set<ts.Node>();
  const replacedGlobals = new Set<string | undefined>();
  const replacedSignalImports = new Set<string>();
  function replacedGlobal(name: string) {
    return replacedGlobals.has(name) || replacedGlobals.has(undefined);
  }
  const replacedResolverGroups = new Set<ts.Expression>();
  type FieldWrite = { node: ts.Expression; value?: ts.Expression };
  type FieldWrites = Map<ts.Node, Map<string, FieldWrite[]>>;
  const writes: FieldWrites = new Map();
  const defaultsWrites: FieldWrites = new Map();
  function appendWrite(history: FieldWrites, owner: ts.Node, field: string, write: FieldWrite) {
    const fields = history.get(owner) ?? new Map<string, FieldWrite[]>();
    const assignments = fields.get(field) ?? [];
    assignments.push(write);
    fields.set(field, assignments);
    history.set(owner, fields);
  }
  const changedMembers = new Map<ts.Expression, Set<string | undefined>>();
  function changedMember(owner: ts.Expression, member: string) {
    const changes = changedMembers.get(owner);
    return changes?.has(member) || changes?.has(undefined);
  }
  const observedOptions = new Map<ts.Node, string>();
  type Consumer = {
    call: ts.CallExpression | ts.NewExpression;
    api: string;
    counted?: Set<string>;
  };
  const optionConsumers = new Map<ts.Node, Map<Consumer, boolean>>();
  function acceptOption(node: ts.Node, consumer: Consumer, blocking: boolean) {
    const uses = optionConsumers.get(node) ?? new Map<Consumer, boolean>();
    uses.set(consumer, blocking || uses.get(consumer) === true);
    optionConsumers.set(node, uses);
  }
  function blockOf(node: ts.Node) {
    let parent = node.parent;
    while (!ts.isSourceFile(parent) && !ts.isBlock(parent)) {
      parent = parent.parent;
    }
    return parent;
  }
  function recordWrite(node: ts.BinaryExpression | ts.DeleteExpression) {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
        node.operatorToken.kind > ts.SyntaxKind.LastAssignment)
    ) {
      return;
    }
    const assigned =
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isExpressionStatement(node.parent);
    const target = unwrapExpression(ts.isBinaryExpression(node) ? node.left : node.expression);
    if (ts.isIdentifier(target)) {
      if (unboundName(target, target.text)) {
        replacedGlobals.add(target.text);
      }
      const declaration = checker.getSymbolAtLocation(target)?.valueDeclaration?.resolve();
      if (
        assigned &&
        declaration &&
        (ts.isParameterDeclaration(declaration) || ts.isBindingElement(declaration)) &&
        declaration.name &&
        ts.isIdentifier(declaration.name)
      ) {
        const previous = replacements.get(declaration.name) ?? [];
        previous.push(node);
        replacements.set(declaration.name, previous);
        for (const [key, assignments] of writes.get(declaration.name) ?? []) {
          if (deadlineField.test(key)) {
            for (const write of assignments) {
              observedOptions.set(write.node, key);
            }
          }
        }
      }
      return;
    }
    if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) {
      return;
    }
    const key = ts.isPropertyAccessExpression(target)
      ? target.name.text
      : ts.isStringLiteral(target.argumentExpression)
        ? target.argumentExpression.text
        : undefined;
    recordMemberWrite(target.expression, key, node, assigned ? node.right : undefined);
  }
  function markChangedMember(owner: ts.Expression, key: string | undefined) {
    const identity = deadlineReceiver(owner) ?? reference(owner).value;
    const members = changedMembers.get(identity) ?? new Set<string | undefined>();
    members.add(key);
    changedMembers.set(identity, members);
  }
  function recordMemberWrite(
    owner: ts.Expression,
    key: string | undefined,
    node: ts.Expression,
    value?: ts.Expression,
  ) {
    if (key === undefined || key === "bind") {
      if (globalBuiltin(owner, "fetch")) {
        replacedGlobals.add("fetch.bind");
      }
      const member = memberOrigin(owner);
      if (member && (member.name === "abort" || member.name === "destroy")) {
        markChangedMember(member.owner, member.name + ".bind");
      }
    }
    if (key === undefined || key === "then") {
      const member = memberOrigin(owner);
      if (member?.name === "prototype" && globalPromise(member.owner)) {
        replacedGlobals.add("Promise.prototype.then");
      }
      markChangedMember(thenOwner(owner), "then");
    }
    if ((key === undefined || key === "from") && globalBuiltin(owner, "Array")) {
      replacedGlobals.add("Array.from");
    }
    if ((key === undefined || key === "withResolvers") && globalPromise(reference(owner).value)) {
      replacedGlobals.add("Promise.withResolvers");
    }
    if ((!key || signalFactories.has(key)) && globalBuiltin(owner, "AbortSignal")) {
      for (const member of key ? [key] : signalFactories) {
        replacedGlobals.add("AbortSignal." + member);
      }
    }
    if ((key === undefined || bunSpawn.test("bun." + key)) && globalBuiltin(owner, "Bun")) {
      replacedSignalImports.add("bun." + (key ?? "*"));
    }
    const { value: target, binding } = reference(owner);
    const origin = binding && imports.get(binding);
    if (origin && !origin.method) {
      replacedSignalImports.add(moduleId(origin.module) + "." + (key ?? "*"));
    }
    if (hasAxios && (key === undefined || key === "signal" || key === "timeout")) {
      const defaults = optionMember(owner);
      if (defaults?.api === "axios.defaults") {
        for (const field of key ? [key] : ["timeout", "signal"]) {
          appendWrite(defaultsWrites, defaults.owner, field, {
            node,
            value: key ? value : undefined,
          });
        }
      }
    }
    if (!ts.isIdentifier(owner)) {
      return;
    }
    const object = resolveObjectInitializer(owner);
    if (key === undefined || key === "clearTimeout" || key === "setTimeout") {
      const clock =
        unboundName(target, "globalThis") ||
        unboundName(target, "window") ||
        unboundName(target, "global")
          ? ""
          : binding && /^(?:node:)?timers$/u.test(imports.get(binding)?.module ?? "")
            ? "timers."
            : undefined;
      if (clock !== undefined) {
        for (const member of key ? [key] : ["clearTimeout", "setTimeout"]) {
          replacedGlobals.add(clock + member);
        }
      }
    }
    if (
      key === undefined ||
      [
        "fetch",
        "Request",
        "URL",
        "AbortSignal",
        "Promise",
        "AbortController",
        "Math",
        "Error",
        "Bun",
      ].includes(key)
    ) {
      if (globalObject(target)) {
        replacedGlobals.add(key);
      }
    }
    if (
      !key ||
      key === "signal" ||
      key === "abort" ||
      key === "destroy" ||
      fluentRequestMethod(key)
    ) {
      markChangedMember(owner, key);
    }
    if (
      object &&
      (key === undefined || /^(?:promise|resolve|reject)$/u.test(key)) &&
      ts.isCallExpression(object) &&
      promiseMethod(object.expression, "withResolvers")
    ) {
      replacedResolverGroups.add(object);
    }
    if (
      !object ||
      (key !== undefined &&
        !isSignalField(key) &&
        !(hasAxios && key === "timeout") &&
        !(hasReports && (publicationField(key) || key === "requestRefresh")) &&
        !(value && deadlineField.test(key)))
    ) {
      return;
    }
    const targets = new Set([object]);
    if (
      (!key || isSignalField(key) || (hasAxios && key === "timeout" && !value)) &&
      optionAlternative(object)
    ) {
      for (const part of spreadResults(object)) {
        if (part && typeof part === "object") {
          targets.add(boundValue(part));
        }
      }
    }
    for (const writeTarget of targets) {
      for (const field of key === undefined ? mutableFields : [key]) {
        appendWrite(writes, writeTarget, field, {
          node,
          value: key && writeTarget === object ? value : undefined,
        });
      }
    }
  }
  function entryLiteral(
    value?: ts.Expression,
    resolveName = true,
  ): EntryLiteral | typeof unknownEntry {
    const node = value && unwrapExpression(value);
    if (!node) {
      return unknownEntry;
    }
    if (node.kind === ts.SyntaxKind.NullKeyword) {
      return null;
    }
    if (ts.isVoidExpression(node) || isNullish(node, checker)) {
      return undefined;
    }
    if (ts.isNumericLiteral(node)) {
      return Number(node.text);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      return node.kind === ts.SyntaxKind.TrueKeyword;
    }
    if (
      ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(node.operand)
    ) {
      return -Number(node.operand.text);
    }
    if (resolveName && ts.isIdentifier(node)) {
      return entryLiteral(constantAt(node, constants, checker), false);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const left = entryLiteral(node.left, resolveName);
      const right = entryLiteral(node.right, resolveName);
      if (typeof left === "number" && typeof right === "number") {
        return left * right;
      }
    }
    return unknownEntry;
  }
  const boundSpreadResults = new Map<ts.Expression, SpreadResult[]>();
  function branchResults(node: ts.Expression, expand: (branch: ts.Expression) => SpreadResult[]) {
    if (ts.isConditionalExpression(node)) {
      const condition = spreadResults(node.condition);
      return [
        ...(condition.some(Boolean) ? expand(node.whenTrue) : []),
        ...(condition.some((result) => !result) ? expand(node.whenFalse) : []),
      ];
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (ts.isLogicalOperator(operator) || operator === ts.SyntaxKind.QuestionQuestionToken) {
        const left = spreadResults(node.left);
        const returned = left.filter((result) =>
          operator === ts.SyntaxKind.QuestionQuestionToken
            ? result != null
            : Boolean(result) === (operator === ts.SyntaxKind.BarBarToken),
        );
        return returned.length === left.length ? returned : returned.concat(expand(node.right));
      }
    }
    return undefined;
  }
  function spreadResults(value: ts.Expression): SpreadResult[] {
    const node = unwrapExpression(value);
    const branches = branchResults(node, spreadResults);
    if (branches) {
      return branches;
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      return spreadResults(node.operand).map((result) => !result);
    }
    if (ts.isSatisfiesExpression(node)) {
      return spreadResults(node.expression);
    }
    if (ts.isIdentifier(node)) {
      const bound = resolveObjectInitializer(node);
      if (bound && !ts.isIdentifier(bound)) {
        let results = boundSpreadResults.get(bound);
        if (!results) {
          boundSpreadResults.set(bound, [node, false, null]);
          results = [...new Set(spreadResults(bound))];
          boundSpreadResults.set(bound, results);
        }
        return writes.has(bound) ? results.map((result) => (result ? node : result)) : results;
      }
    }
    if (ts.isCallExpression(node)) {
      const method = objectMethod(node.expression, checker);
      if (method === "freeze" && node.arguments[0]) {
        return spreadResults(node.arguments[0]);
      }
      if (
        ["fromEntries", "entries", "keys", "values"].includes(method ?? "") ||
        signalMethod(node.expression)
      ) {
        return [node];
      }
    }
    const literal = entryLiteral(node);
    if (literal !== unknownEntry) {
      return [literal == null ? literal : Boolean(literal)];
    }
    if (ts.isTypeOfExpression(node)) {
      return [true];
    }
    if (
      ts.isLiteralExpression(node) ||
      ts.isPrefixUnaryExpression(node) ||
      ts.isPostfixUnaryExpression(node) ||
      ts.isDeleteExpression(node) ||
      ts.isTemplateExpression(node) ||
      (ts.isBinaryExpression(node) && ts.isBitwiseOperatorOrHigher(node.operatorToken.kind))
    ) {
      return [true, false];
    }
    if (
      ts.isObjectLiteralExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isArrayLiteralExpression(node)
    ) {
      return [node];
    }
    return [node, false, null];
  }
  function inputs(expression: ts.Expression) {
    const reads = new Set<string>();
    const seen = new Set<ts.Node>();
    function collectReads(node: ts.Node, suffix = "") {
      if (ts.isPropertyAccessExpression(node)) {
        collectReads(node.expression, "." + node.name.text + suffix);
      } else if (ts.isPropertyAssignment(node)) {
        collectReads(node.initializer);
      } else if (ts.isIdentifier(node)) {
        const value = boundValue(node);
        reads.add(node.text + suffix);
        if (value !== node && !seen.has(value)) {
          seen.add(value);
          collectReads(value, suffix);
        }
      } else {
        node.forEachChild((child) => collectReads(child));
      }
    }
    collectReads(expression);
    return reads;
  }
  function independentChoice(condition: ts.Expression, alternative: ts.Expression) {
    const configured = inputs(alternative);
    return ![...inputs(condition)].some((a) =>
      [...configured].some((b) => a === b || a.startsWith(b + ".") || b.startsWith(a + ".")),
    );
  }
  function sameSetting(
    left: ts.Expression,
    right: ts.Expression,
    seen = new Set<ts.Expression>(),
  ): boolean {
    const a = reference(left);
    const b = reference(right);
    if (a.value === b.value || (a.binding && a.binding === b.binding)) {
      return true;
    }
    if (seen.has(a.value)) {
      return false;
    }
    seen.add(a.value);
    const x = memberOrigin(left);
    const y = memberOrigin(right);
    if (x || y) {
      return Boolean(x && y && x.name === y.name && sameSetting(x.owner, y.owner, seen));
    }
    return (
      !a.binding &&
      !b.binding &&
      ts.isIdentifier(a.value) &&
      ts.isIdentifier(b.value) &&
      a.value.text === b.value.text &&
      checker.getSymbolAtLocation(a.value) === checker.getSymbolAtLocation(b.value)
    );
  }
  function isSettingRead(expression: ts.Expression) {
    const value = boundValue(expression);
    return (
      (ts.isIdentifier(value) || Boolean(memberOrigin(value))) &&
      entryLiteral(value) === unknownEntry
    );
  }
  function presenceCheck(test: ts.Expression) {
    const condition = boundValue(test);
    if (!ts.isBinaryExpression(condition)) {
      return undefined;
    }
    const op = condition.operatorToken.kind;
    const equal =
      op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    if (
      !equal &&
      op !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      op !== ts.SyntaxKind.ExclamationEqualsToken
    ) {
      return undefined;
    }
    const [setting, empty] = isNullish(condition.right, checker)
      ? [condition.left, condition.right]
      : [condition.right, condition.left];
    if (!isNullish(empty, checker) || !isSettingRead(setting)) {
      return undefined;
    }
    const strict =
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
    return {
      setting,
      equal,
      match: strict
        ? unwrapExpression(empty).kind === ts.SyntaxKind.NullKeyword
          ? "null"
          : "undefined"
        : "nullish",
    };
  }
  function suppliesSetting(
    test: ts.Expression,
    absentWhenTrue: boolean,
    alternatives: Iterable<ts.Expression | undefined>,
  ) {
    const guard = presenceCheck(test);
    if (!guard || guard.equal !== absentWhenTrue) {
      return false;
    }
    const { setting } = guard;
    let supplied = false;
    for (const alternative of alternatives) {
      const value = alternative && boundValue(alternative);
      const input =
        value && ts.isCallExpression(value) && signalMethod(value.expression) === "timeout"
          ? value.arguments[0]
          : alternative;
      if (!input || !sameSetting(setting, input)) {
        return false;
      }
      supplied = true;
    }
    return supplied;
  }
  function mergedValues(
    key: string,
    a?: OptionClaim,
    b?: OptionClaim,
    merge?: "fallback" | { test: ts.Expression; leftWhenTrue: boolean },
  ) {
    if (key !== "timeout" && !isSignalField(key)) {
      return undefined;
    }
    const left = claimValues(a);
    const right = claimValues(b);
    const values = new Map<ts.Expression | undefined, boolean>();
    function add(branch: ReadonlyMap<ts.Expression | undefined, boolean>, independent: boolean) {
      for (const [value, blocking] of branch) {
        values.set(value, values.get(value) === true || (blocking && independent));
      }
    }
    if (merge === "fallback") {
      add(left, true);
      const omission = values.get(undefined);
      if (omission !== undefined) {
        values.delete(undefined);
        add(right, omission);
      }
    } else {
      add(left, !merge || !suppliesSetting(merge.test, merge.leftWhenTrue, right.keys()));
      add(right, !merge || !suppliesSetting(merge.test, !merge.leftWhenTrue, left.keys()));
    }
    return values;
  }
  const choiceAmounts = new Map<ts.ConditionalExpression, Map<ts.Expression, boolean>>();
  function reachableChoices(value: ts.Expression): ReadonlyMap<ts.Expression, boolean> {
    const choice = boundValue(value);
    if (!ts.isConditionalExpression(choice)) {
      return new Map([[value, true]]);
    }
    const cached = choiceAmounts.get(choice);
    if (cached) {
      return cached;
    }
    const amounts = new Map<ts.Expression, boolean>();
    choiceAmounts.set(choice, amounts);
    const branches = branchResults(choice, (branch) => [branch])!;
    for (const branch of [choice.whenTrue, choice.whenFalse]) {
      if (!branches.includes(branch)) {
        continue;
      }
      const other = branch === choice.whenTrue ? choice.whenFalse : choice.whenTrue;
      const independent =
        !branches.includes(other) ||
        !suppliesSetting(choice.condition, branch === choice.whenTrue, [other]);
      for (const [amount, blocking] of reachableChoices(branch)) {
        amounts.set(amount, amounts.get(amount) === true || (independent && blocking));
      }
    }
    return amounts;
  }
  function collectOptions(
    value: ts.Expression,
    keys: Map<string, OptionClaim>,
    seen: Set<ts.Node>,
    deadlineKeys: {
      possible: readonly string[];
      blocking: EntryFilter;
      candidates: Map<ts.Node, string>;
      dataOnly?: boolean;
      optionalBag?: boolean;
      alternativeRole?: (value: ts.Expression) => "options" | "empty" | undefined;
    },
    include?: EntryFilter,
    form: OptionsForm = "options",
    readAt = value,
    sharedChoice?: Pick<ts.ConditionalExpression, "condition" | "whenTrue" | "whenFalse">,
  ): boolean {
    const node = unwrapExpression(value);
    function supply(key: string, next: OptionClaim) {
      const later = keys.get(key);
      if (!later) {
        keys.set(key, next);
      } else if (later.optional) {
        keys.set(key, {
          value: later.value === next.value ? later.value : undefined,
          fixed: union(
            next.configurable ? undefined : later.fixed,
            later.noPositiveLiteral ? next.fixed : undefined,
          ),
          values: mergedValues(key, later, next, "fallback"),
          configurable: later.configurable || next.configurable,
          openRefresh: later.openRefresh || next.openRefresh,
          noPositiveLiteral: later.noPositiveLiteral && next.noPositiveLiteral,
          optional: next.optional,
        });
      }
    }
    function noPositiveLiteral(literal: EntryLiteral | typeof unknownEntry) {
      return literal !== unknownEntry && !(typeof literal === "number" && literal > 0);
    }
    function claim(
      key: string,
      propertyValue?: ts.Expression,
      materialized?: OptionClaim,
      property?: ts.Node,
    ) {
      const later = keys.get(key);
      if (later && !later.optional) {
        return false;
      }
      const retained = include ? include(key, propertyValue) : true;
      if (retained === false) {
        return later ? false : undefined;
      }
      const literal = deadlineKeys.possible.includes(key) ? entryLiteral(propertyValue) : undefined;
      const blocking = retained === true && deadlineKeys.blocking(key, propertyValue) === true;
      const keepValue = retained && !(isSignalField(key) && deadlineKeys.dataOnly);
      supply(key, {
        fixed: blocking
          ? (materialized?.fixed ?? (property ? new Set([property]) : undefined))
          : undefined,
        value: keepValue ? propertyValue : undefined,
        values: keepValue ? materialized?.values : undefined,
        configurable: materialized?.configurable ?? literal === unknownEntry,
        noPositiveLiteral: materialized?.noPositiveLiteral ?? noPositiveLiteral(literal),
        optional: retained === true ? Boolean(materialized?.optional) : !isSignalField(key),
      });
      return (!later || later.noPositiveLiteral === true) && blocking;
    }
    function collectProperty(key: string, property: ts.Node) {
      const blocking = claim(key, optionValue(property), undefined, property);
      if (
        blocking !== undefined &&
        (deadlineField.test(key) || (blocking && publicationField(key)))
      ) {
        observedOptions.set(property, key);
        if (blocking) {
          deadlineKeys.candidates.set(property, key);
        }
      }
    }
    function uncertain(filter = include) {
      for (const key of deadlineKeys.possible) {
        if (filter?.(key) === false) {
          continue;
        }
        if (key === "requestRefresh" && form === "spread") {
          if (keys.has(key) && !keys.get(key)?.optional) {
            continue;
          }
          const local = checker.getTypeAtLocation(node);
          const spread =
            local.flags & TypeFlags.Any ? standardTypes().getTypeAtLocation(node) : local;
          const parts = isUnionType(spread) ? spread.getTypes() : [spread];
          const openRefresh = parts.some((part) => {
            const index = !part.getProperty(key) && part.getStringIndexType();
            return (
              index &&
              (isUnionType(index) ? index.getTypes() : [index]).some((type) =>
                type.isBooleanLiteralType()
                  ? !type.value
                  : Boolean(
                      type.flags &
                      (TypeFlags.Any |
                        TypeFlags.Unknown |
                        TypeFlags.Boolean |
                        TypeFlags.TypeParameter),
                    ),
              )
            );
          });
          if (openRefresh || parts.some((part) => part.getProperty(key))) {
            supply(key, { configurable: true, optional: true, openRefresh });
          }
          continue;
        }
        supply(key, { configurable: true, optional: !isSignalField(key) });
      }
    }
    if (seen.has(node)) {
      return false;
    }
    seen.add(node);
    const alternative = form === "overload" ? deadlineKeys.alternativeRole?.(node) : undefined;
    if (alternative === "empty") {
      return true;
    }
    const signalBag = isObjectForm(form) && deadlineKeys.possible.some(isSignalField);
    const results = sharedChoice
      ? [sharedChoice.whenTrue, sharedChoice.whenFalse]
      : ((signalBag || form === "overload" || ts.isConditionalExpression(node)) &&
          branchResults(node, (branch) => [branch])) ||
        (form === "spread" &&
          !ts.isIdentifier(node) &&
          !ts.isCallExpression(node) &&
          spreadResults(node));
    if (results && !results.includes(node)) {
      const branches = [
        ...new Set(results.map((result) => (typeof result === "object" ? result : null))),
      ];
      let allObjects = true;
      const states = branches.map((branch, i) => {
        const state = i === branches.length - 1 ? keys : new Map(keys);
        if (
          branch
            ? !collectOptions(branch, state, new Set(seen), deadlineKeys, include, form, readAt)
            : !deadlineKeys.optionalBag
        ) {
          allObjects = false;
        }
        return state;
      });
      const choice = sharedChoice ?? (ts.isConditionalExpression(node) ? node : undefined);
      const guard = choice
        ? { test: choice.condition, leftWhenTrue: true }
        : ts.isBinaryExpression(node) && ts.isLogicalOperator(node.operatorToken.kind)
          ? { test: node.left, leftWhenTrue: node.operatorToken.kind === ts.SyntaxKind.BarBarToken }
          : undefined;
      for (const state of states.slice(0, -1)) {
        for (const key of new Set([...state.keys(), ...keys.keys()])) {
          const left = state.get(key);
          const right = keys.get(key);
          const keep = (
            field: OptionClaim | undefined,
            other: OptionClaim | undefined,
            whenTrue: boolean,
          ) =>
            !other?.configurable ||
            (field?.fixed &&
              choice &&
              (sharedChoice
                ? !suppliesSetting(choice.condition, whenTrue, claimValues(other).keys())
                : independentChoice(
                    choice.condition,
                    other.value ?? (whenTrue ? choice.whenFalse : choice.whenTrue),
                  )))
              ? field?.fixed
              : undefined;
          keys.set(key, {
            fixed: union(keep(left, right, true), keep(right, left, false)),
            value: left?.value === right?.value ? left?.value : undefined,
            values: mergedValues(key, left, right, guard),
            configurable: Boolean(left?.configurable || right?.configurable),
            openRefresh: left?.openRefresh || right?.openRefresh,
            noPositiveLiteral:
              (!left || left.noPositiveLiteral) && (!right || right.noPositiveLiteral),
            optional: !left || !right || left.optional || right.optional,
          });
        }
      }
      return allObjects;
    }
    if (ts.isIdentifier(node)) {
      const initializer = resolveObjectInitializer(node);
      if (initializer) {
        for (const [key, history] of writes.get(initializer) ?? []) {
          if (!isObjectForm(form) || include?.(key) === false) {
            continue;
          }
          const use = isSignalField(key) ? readAt : node;
          const block = blockOf(use);
          let possible = history.filter(
            (write) => write.node.end < use.pos || write.node.parent.parent !== block,
          );
          if (key === "timeout" && possible.some((write) => !write.value)) {
            if (!possible.at(-1)?.value) {
              supply(key, { optional: true, configurable: false, noPositiveLiteral: true });
            }
            possible = possible.filter((write) => write.value);
          }
          const last = possible.at(-1);
          if (!last) {
            continue;
          }
          const later = keys.get(key);
          const direct = last.node.parent.parent === block && last.node.end < use.pos;
          if (
            isSignalField(key) ||
            key === "requestRefresh" ||
            (publicationField(key) && !last.value)
          ) {
            claim(key, direct ? last.value : undefined);
            continue;
          }
          const values = direct ? undefined : possible.map((write) => entryLiteral(write.value));
          const blocking = values
            ? claim(key, undefined, {
                configurable: values.includes(unknownEntry),
                noPositiveLiteral: values.every(noPositiveLiteral),
                optional: true,
              })
            : claim(key, last.value, undefined, last.node);
          if (direct && blocking) {
            observedOptions.set(last.node, key);
            deadlineKeys.candidates.set(last.node, key);
          } else if (later) {
            if (!later.value) {
              observedOptions.set(last.node, key);
            }
          } else if (blocking !== undefined) {
            for (const write of possible) {
              observedOptions.set(write.node, key);
            }
          }
        }
        if (initializer === node) {
          uncertain();
        } else {
          return collectOptions(initializer, keys, seen, deadlineKeys, include, form, readAt);
        }
      } else if (!isNullish(node, checker)) {
        uncertain();
      }
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const first = node.arguments?.[0];
      const input = first && inputForm(node, form, checker, namedList);
      const inputKeys =
        input && ts.isCallExpression(node) && dataTransform(node.expression, checker)
          ? { ...deadlineKeys, dataOnly: true }
          : deadlineKeys;
      if (first && typeof input === "object") {
        const selected = input.open ? include : intersectFilters(input.include, include);
        if (!input.plain) {
          uncertain(selected);
          return false;
        }
        const serialized = new Map(keys);
        collectOptions(
          first,
          serialized,
          new Set(seen),
          { ...inputKeys, blocking: intersectFilters(deadlineKeys.blocking, input.include) },
          selected,
          "options",
        );
        for (const [key, field] of serialized) {
          if (!omittedJsonProperty(field.value)) {
            keys.set(key, field);
          }
        }
        return true;
      } else if (first && typeof input === "string") {
        if (include && form === "entries" && (input === "options" || ts.isNewExpression(node))) {
          const materialized = new Map(keys);
          collectOptions(
            first,
            materialized,
            seen,
            {
              ...inputKeys,
              blocking: intersectFilters(deadlineKeys.blocking, include),
            },
            undefined,
            input,
          );
          for (const [key, field] of materialized) {
            claim(key, field.value, field);
          }
        } else {
          const object = collectOptions(first, keys, seen, inputKeys, include, input);
          return (isObjectForm(form) && input === "entries") || object;
        }
      } else if (form === "entries" && ts.isPropertyAccessExpression(node.expression)) {
        const filtering = node.expression.name.text === "filter";
        const filter = filtering
          ? (entryFilter(first, checker, entryLiteral) ?? (() => undefined))
          : undefined;
        if (!filtering) {
          uncertain();
        }
        collectOptions(
          node.expression.expression,
          filtering ? keys : new Map(keys),
          new Set(seen),
          filtering ? deadlineKeys : { ...deadlineKeys, blocking: () => false },
          filter ? intersectFilters(filter, include) : include,
          "entries",
        );
      } else if (
        !isObjectForm(form) ||
        !["keys", "values", "entries"].includes(objectMethod(node.expression, checker) ?? "")
      ) {
        uncertain();
      }
    } else if (ts.isSatisfiesExpression(node)) {
      return collectOptions(node.expression, keys, seen, deadlineKeys, include, form, readAt);
    } else if (form === "entries" && ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements.toReversed()) {
        if (ts.isSpreadElement(element)) {
          collectOptions(element.expression, keys, seen, deadlineKeys, include, "entries");
          continue;
        }
        const pair = unwrapExpression(element);
        const first = ts.isArrayLiteralExpression(pair) && pair.elements[0];
        const key = first ? literalKey(first) : undefined;
        if (key === undefined) {
          uncertain();
        } else {
          collectProperty(key, pair);
        }
      }
    } else if (isObjectForm(form) && ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties.toReversed()) {
        if (ts.isSpreadAssignment(property)) {
          collectOptions(property.expression, keys, seen, deadlineKeys, include, "spread");
        } else {
          const name = optionName(property.name);
          if (name === null) {
            uncertain();
          } else if (name) {
            collectProperty(name, property);
          }
        }
      }
      return true;
    } else if (
      !isObjectForm(form) ||
      (!ts.isArrayLiteralExpression(node) &&
        !ts.isLiteralExpression(node) &&
        !ts.isVoidExpression(node) &&
        node.kind !== ts.SyntaxKind.NullKeyword &&
        node.kind !== ts.SyntaxKind.FalseKeyword &&
        node.kind !== ts.SyntaxKind.TrueKeyword)
    ) {
      uncertain();
    }
    return (
      alternative === "options" ||
      (deadlineKeys.optionalBag === true && !spreadResults(node).some(Boolean))
    );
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
    if (clause.name) {
      addImport(clause, module);
    }
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) {
      addImport(named, module);
    } else if (named) {
      for (const binding of named.elements) {
        if (!binding.isTypeOnly) {
          addImport(binding, module, (binding.propertyName ?? binding.name).text);
        }
      }
    }
  }
  function reference(
    expression: ts.Expression,
    preserveImport = true,
    initialized: boolean | "request" = false,
  ) {
    let value = unwrapExpression(expression);
    const seen = new Set<ts.Node>();
    while (ts.isIdentifier(value)) {
      const symbol = ts.isShorthandPropertyAssignment(value.parent)
        ? checker.getShorthandAssignmentValueSymbol(value.parent)
        : checker.getSymbolAtLocation(value);
      const declarations = symbol?.declarations;
      const binding = declarations?.length === 1 ? declarations[0]!.resolve() : undefined;
      if (!binding || seen.has(binding) || reassigned.has(binding)) {
        break;
      }
      if (initialized) {
        const declaration = ts.isBindingElement(binding) ? binding.parent.parent : binding;
        if (
          ts.isVariableDeclaration(declaration) &&
          !initializedBefore(declaration, value) &&
          !(initialized === "request" && initializedRequestCapture(declaration, value))
        ) {
          break;
        }
      }
      if (
        (preserveImport && imports.has(binding)) ||
        !ts.isVariableDeclaration(binding) ||
        !binding.initializer ||
        !(binding.parent.flags & ts.NodeFlags.Const)
      ) {
        return { value, binding };
      }
      seen.add(binding);
      value = unwrapExpression(binding.initializer);
    }
    return { value };
  }
  function moduleId(module: string) {
    return module.startsWith(".")
      ? posix.join(posix.dirname(file), module)
      : module.replace(/^node:/u, "");
  }
  function importedMember(node: ts.Expression, initialized = false) {
    const receiver = ts.isPropertyAccessExpression(node) ? node.expression : node;
    const binding = ts.isIdentifier(receiver) && reference(receiver, true, initialized).binding;
    const origin = binding && imports.get(binding);
    if (
      !origin ||
      (ts.isPropertyAccessExpression(node) && origin.method) ||
      (!ts.isPropertyAccessExpression(node) && ts.isNamespaceImport(binding))
    ) {
      return undefined;
    }
    const member = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : (origin.method ?? "default");
    if (
      origin.module === "axios" &&
      ts.isNamespaceImport(binding) &&
      member !== "default" &&
      member !== "create"
    ) {
      return undefined;
    }
    return moduleId(origin.module) + "." + member;
  }
  function nativeOptionAlias(node: ts.Expression) {
    if (!ts.isIdentifier(node)) {
      return undefined;
    }
    const { value, binding } = reference(node);
    if (ts.isPropertyAccessExpression(value)) {
      const api = importedMember(value);
      return api && (nodeRequest.test(api) || api === "stream/promises.pipeline") ? api : undefined;
    }
    if (
      binding &&
      ts.isBindingElement(binding) &&
      ts.isObjectBindingPattern(binding.parent) &&
      !binding.initializer &&
      !binding.dotDotDotToken
    ) {
      const decl = binding.parent.parent;
      const key = binding.propertyName ?? binding.name;
      if (
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        decl.parent.flags & ts.NodeFlags.Const &&
        key &&
        ts.isIdentifier(key)
      ) {
        const owner = reference(decl.initializer).binding;
        const origin = owner && imports.get(owner);
        const api =
          origin && !origin.method && origin.module.replace(/^node:/u, "") + "." + key.text;
        return api && (nodeRequest.test(api) || api === "stream/promises.pipeline")
          ? api
          : undefined;
      }
    }
    return undefined;
  }
  const hasAxios = Array.from(imports.values()).some((item) => item.module === "axios");
  const hasReports =
    file === costCacheFile ||
    file === "src/infra/session-cost-usage-reporting.ts" ||
    Array.from(imports.values()).some(({ module }) => module.includes("session-cost-usage"));
  const mutableFields = [
    ...signalFields,
    ...(hasAxios ? ["timeout"] : []),
    ...(hasReports ? [publicationWait, publicationDeadline, "requestRefresh"] : []),
  ];
  type OptionMember = { api: string; owner: ts.Node };
  const replaced = new Map<string, Set<ts.Node>>();
  function replaceMember(member: OptionMember) {
    const owners = replaced.get(member.api) ?? new Set();
    owners.add(member.owner);
    replaced.set(member.api, owners);
  }
  function optionMember(
    expression: ts.Expression,
    initialized = false,
    seen = new Set<ts.Expression>(),
  ): OptionMember | undefined {
    const node = unwrapExpression(expression);
    const direct =
      importedMember(node, initialized) ??
      nativeOptionAlias(node) ??
      (ts.isPropertyAccessExpression(node) &&
      bunSpawn.test("bun." + node.name.text) &&
      globalBuiltin(node.expression, "Bun")
        ? "bun." + node.name.text
        : undefined);
    let member: OptionMember | undefined;
    if (direct) {
      member = { api: direct, owner: source };
    } else if (hasAxios && !seen.has(node)) {
      seen.add(node);
      if (ts.isIdentifier(node)) {
        const { value } = reference(node, true, initialized);
        if (value !== node) {
          const alias = optionMember(value, initialized, seen);
          return alias?.api.startsWith("axios.") ? alias : undefined;
        }
      }
      if (
        ts.isCallExpression(node) &&
        optionMember(node.expression, initialized, seen)?.api === "axios.create"
      ) {
        member = { api: "axios.default", owner: node };
      } else {
        const part = memberOrigin(node, initialized);
        const receiver = part && optionMember(part.owner, initialized, seen);
        if (
          part &&
          receiver?.api === "axios.default" &&
          (part.name !== "default" || receiver.owner === source)
        ) {
          member = { api: "axios." + part.name, owner: receiver.owner };
        }
      }
    }
    return member && !replaced.get(member.api)?.has(member.owner) ? member : undefined;
  }
  function deadlineReceiver(expression: ts.Expression) {
    let value = reference(expression).value;
    if (ts.isIdentifier(value)) {
      value = resolveObjectInitializer(value) ?? value;
    }
    const chain = new Map<ts.CallExpression, string>();
    while (
      ts.isCallExpression(value) &&
      ts.isPropertyAccessExpression(value.expression) &&
      fluentRequestMethod(value.expression.name.text)
    ) {
      if (chain.has(value)) {
        return undefined;
      }
      chain.set(value, value.expression.name.text);
      value = reference(value.expression.expression).value;
    }
    if (!ts.isCallExpression(value) && !ts.isNewExpression(value)) {
      return undefined;
    }
    const member = optionMember(value.expression)?.api ?? "";
    const supported = ts.isNewExpression(value)
      ? member === "net.Socket" || member === "tls.TLSSocket" || member === "http.ClientRequest"
      : /^(?:net\.(?:connect|createConnection)|(?:tls|http2)\.connect|https?\.(?:request|get|createServer))$/u.test(
          member,
        );
    if (supported && (!chain.size || isNodeRequest(value, member))) {
      for (const method of chain.values()) {
        if (changedMember(value, method)) {
          return undefined;
        }
      }
      return value;
    }
    return undefined;
  }
  function functionOwner(node: ts.Node) {
    let current = node;
    while (!ts.isSourceFile(current) && !ts.isFunctionLikeDeclaration(current)) {
      current = current.parent;
    }
    return current;
  }
  const listeners = new Map<ts.Expression, ts.CallExpression[]>();
  const controlPoints = new Map<ts.Node, ts.Node[]>();
  const asyncDisposals = new Set<ts.Node>();
  const suspends = (node: ts.Node) =>
    ts.isAwaitExpression(node) ||
    ts.isYieldExpression(node) ||
    (ts.isForOfStatement(node) && node.awaitModifier);
  function boundValue(node: ts.Expression) {
    const value = unwrapExpression(node);
    return ts.isIdentifier(value) ? (resolveObjectInitializer(value) ?? value) : value;
  }
  function unboundName(node: ts.Expression, name: string) {
    return (
      ts.isIdentifier(node) &&
      node.text === name &&
      !checker.getSymbolAtLocation(node)?.declarations?.length
    );
  }
  function globalObject(node: ts.Expression) {
    return ["globalThis", "global", "window"].some((name) => unboundName(node, name));
  }
  function globalBuiltin(expression: ts.Expression, name: string) {
    const { value } = reference(expression);
    return (
      !replacedGlobal(name) &&
      (unboundName(value, name) ||
        (ts.isPropertyAccessExpression(value) &&
          value.name.text === name &&
          globalObject(reference(value.expression).value)))
    );
  }
  function globalPromise(node: ts.Expression) {
    const ctor = unwrapExpression(node);
    return (
      !replacedGlobal("Promise") &&
      (unboundName(ctor, "Promise") ||
        (ts.isPropertyAccessExpression(ctor) &&
          ctor.name.text === "Promise" &&
          unboundName(ctor.expression, "globalThis")))
    );
  }
  function inlinePromise(executor: ts.Node) {
    if (
      (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor)) ||
      executor.asteriskToken
    ) {
      return undefined;
    }
    let argument: ts.Node = executor;
    while (ts.isParenthesizedExpression(argument.parent)) {
      argument = argument.parent;
    }
    const call = argument.parent;
    return ts.isNewExpression(call) &&
      call.arguments?.length === 1 &&
      call.arguments[0] === argument &&
      globalPromise(call.expression)
      ? { call, executor }
      : undefined;
  }
  function promiseMethod(node: ts.Expression, method: string) {
    return (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === method &&
      globalPromise(node.expression)
    );
  }
  function memberOrigin(expression: ts.Expression, initialized = false) {
    const { value, binding } = reference(expression, true, initialized);
    if (ts.isPropertyAccessExpression(value)) {
      return { name: value.name.text, owner: value.expression };
    }
    if (ts.isElementAccessExpression(value) && ts.isStringLiteral(value.argumentExpression)) {
      return { name: value.argumentExpression.text, owner: value.expression };
    }
    if (
      binding &&
      ts.isBindingElement(binding) &&
      !binding.dotDotDotToken &&
      ts.isObjectBindingPattern(binding.parent)
    ) {
      const declaration = binding.parent.parent;
      const key = binding.propertyName ?? binding.name;
      if (
        ts.isVariableDeclaration(declaration) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer &&
        key &&
        (ts.isIdentifier(key) || ts.isStringLiteral(key))
      ) {
        return { name: key.text, owner: declaration.initializer };
      }
    }
    return undefined;
  }
  function resolverPart(value: ts.Expression) {
    const part = memberOrigin(value);
    const group = part && boundValue(part.owner);
    return part &&
      group &&
      ts.isCallExpression(group) &&
      promiseMethod(group.expression, "withResolvers") &&
      !replacedResolverGroups.has(group)
      ? { name: part.name, group }
      : undefined;
  }
  function abortController(expression: ts.Expression) {
    const { value } = reference(expression);
    if (
      !ts.isNewExpression(value) ||
      changedMember(value, "abort") ||
      replacedGlobal("AbortController")
    ) {
      return undefined;
    }
    const ctor = reference(value.expression).value;
    const global =
      ts.isPropertyAccessExpression(ctor) &&
      ctor.name.text === "AbortController" &&
      ts.isIdentifier(ctor.expression) &&
      ctor.expression.text === "globalThis"
        ? ctor.expression
        : ts.isIdentifier(ctor) && ctor.text === "AbortController"
          ? ctor
          : undefined;
    return global && !checker.getSymbolAtLocation(global)?.declarations?.length ? value : undefined;
  }
  const controllerUses = new Map<ts.NewExpression, Set<ts.Expression>>();
  function separateControllerPaths(
    controller: ts.NewExpression,
    timer: ts.Expression,
    use: ts.Expression,
  ) {
    const scope = blockOf(controller);
    const owner = functionOwner(controller);
    const contains = (body: ts.Node, site: ts.Node) => body.pos <= site.pos && site.end <= body.end;
    if (
      functionOwner(timer) !== owner ||
      functionOwner(use) !== owner ||
      !contains(scope, timer) ||
      !contains(scope, use)
    ) {
      return false;
    }
    const [first, later] = timer.pos < use.pos ? [timer, use] : [use, timer];
    let separate = false;
    for (let part: ts.Node = first; part !== scope; part = part.parent) {
      const parent = part.parent;
      if (
        ts.isIfStatement(parent) &&
        (part === parent.thenStatement || part === parent.elseStatement)
      ) {
        const opposite =
          part === parent.thenStatement ? parent.elseStatement : parent.thenStatement;
        const last = ts.isBlock(part) ? part.statements.at(-1) : part;
        separate ||=
          Boolean(opposite && contains(opposite, later)) ||
          Boolean(
            last &&
            (ts.isReturnStatement(last) || ts.isThrowStatement(last)) &&
            later.pos >= parent.end &&
            (ts.isBlock(parent.parent) || ts.isSourceFile(parent.parent)) &&
            contains(parent.parent, later),
          );
      } else if (
        ts.isForStatement(parent) ||
        ts.isForOfStatement(parent) ||
        ts.isForInStatement(parent) ||
        ts.isDoStatement(parent) ||
        ts.isWhileStatement(parent)
      ) {
        separate = false;
      }
    }
    return separate;
  }
  const requestControllers = new Map<ts.Expression, ts.NewExpression>();
  function signalController(signal: ts.Expression) {
    const part = memberOrigin(signal);
    const controller = part?.name === "signal" && abortController(part.owner);
    return controller && !changedMember(controller, "signal") ? controller : undefined;
  }
  const raced = new Set<ts.Expression>();
  function recordRace(node: ts.CallExpression) {
    const list = node.arguments[0] && unwrapExpression(node.arguments[0]);
    if (!list || !ts.isArrayLiteralExpression(list)) {
      return;
    }
    const participants = new Set<ts.Expression>();
    for (const item of list.elements) {
      const value = boundValue(item);
      const part = resolverPart(value);
      if (part?.name === "promise") {
        participants.add(part.group);
      } else if (
        !part &&
        ((ts.isIdentifier(value) && !isNullish(value, checker)) ||
          ts.isPropertyAccessExpression(value) ||
          ts.isNewExpression(value) ||
          (ts.isCallExpression(value) && !promiseMethod(value.expression, "withResolvers")))
      ) {
        participants.add(value);
      }
    }
    if (participants.size > 1) {
      for (const participant of participants) {
        raced.add(participant);
      }
    }
  }
  function thenOwner(value: ts.Expression) {
    const part = resolverPart(value);
    return part?.name === "promise" ? part.group : boundValue(value);
  }
  function observesWait(
    promise: ts.CallExpression | ts.NewExpression,
    rejects: boolean,
    site: ts.Expression = promise,
    block = blockOf(site),
  ) {
    return controlPoints.get(functionOwner(site))?.some((point) => {
      const read = ts.isReturnStatement(point)
        ? point.expression
        : ts.isAwaitExpression(point) && point;
      if (!read || read.end < site.end || !inSequence(read, block, site.end)) {
        return false;
      }
      let wait = boundValue(ts.isAwaitExpression(read) ? read.expression : read);
      const seen = new Set<ts.CallExpression>();
      while (
        ts.isCallExpression(wait) &&
        ts.isPropertyAccessExpression(wait.expression) &&
        wait.expression.name.text === "then"
      ) {
        const receiver = boundValue(wait.expression.expression);
        if (
          !rejects ||
          seen.has(wait) ||
          (wait.flags | receiver.flags | promise.flags) & ts.NodeFlags.OptionalChain ||
          wait.arguments.length > 1 ||
          wait.arguments.some(ts.isSpreadElement) ||
          changedMember(thenOwner(receiver), "then") ||
          replacedGlobal("Promise.prototype.then") ||
          (ts.isCallExpression(promise) && replacedGlobal("Promise.withResolvers"))
        ) {
          return false;
        }
        seen.add(wait);
        wait = receiver;
      }
      if (ts.isNewExpression(promise)) {
        return wait === promise;
      }
      const part = resolverPart(wait);
      return part?.name === "promise" && part.group === promise;
    });
  }
  function settlementIntent(
    value: ts.Expression,
    onIdle: boolean,
    request?: { receiver: ts.Expression; site: ts.Expression },
  ) {
    const part = resolverPart(value);
    if (part) {
      if (
        request &&
        !observesWait(part.group, part.name === "reject", request.site, blockOf(request.receiver))
      ) {
        return undefined;
      }
      return part.name === "reject" ||
        (part.name === "resolve" && (onIdle || raced.has(part.group)))
        ? "deadline"
        : "delay";
    }
    const parameter =
      ts.isIdentifier(value) && checker.getSymbolAtLocation(value)?.valueDeclaration?.resolve();
    if (!parameter || !ts.isParameterDeclaration(parameter)) {
      return undefined;
    }
    const promise = inlinePromise(parameter.parent);
    const rejects = parameter === promise?.executor.parameters[1];
    if (promise && (!request || observesWait(promise.call, rejects))) {
      return rejects ||
        (parameter === promise.executor.parameters[0] && (onIdle || raced.has(promise.call)))
        ? "deadline"
        : "delay";
    }
    return undefined;
  }
  function callbackArgument(argument: ts.Expression | undefined) {
    return argument && checker.getTypeAtLocation(argument).getCallSignatures().length > 0;
  }
  function callbackIdentity(callback: ts.Expression | undefined) {
    if (!callback) {
      return undefined;
    }
    const { value, binding } = reference(callback);
    if (!ts.isIdentifier(value)) {
      return value;
    }
    if (binding && (ts.isParameterDeclaration(binding) || ts.isBindingElement(binding))) {
      return binding.name;
    }
    return binding && ts.isFunctionDeclaration(binding) ? binding : value.text;
  }
  function terminatesRequest(
    member: ts.PropertyAccessExpression,
    receiver: ts.Expression,
    emitterThis = false,
  ) {
    const name = member.name.text;
    return (
      (name === "abort" || name === "destroy") &&
      !changedMember(receiver, name) &&
      ((emitterThis && unwrapExpression(member.expression).kind === ts.SyntaxKind.ThisKeyword) ||
        deadlineReceiver(member.expression) === receiver)
    );
  }
  function unwrapRequestHandlerValue(expression: ts.Expression): ts.Expression {
    const value = unwrapExpression(expression);
    return ts.isSatisfiesExpression(value) ? unwrapRequestHandlerValue(value.expression) : value;
  }
  function timerIntent(
    handler: ReturnType<typeof callbackIdentity>,
    site: ts.Expression,
    idle?: {
      receiver: ts.Expression;
      site: ts.Expression;
      server: boolean;
      request: boolean;
      controller?: ts.NewExpression;
    },
    seen = new Set<ts.Node>(),
  ): "deadline" | "possible" | "delay" {
    if (!handler) {
      return "delay";
    }
    function connectedController(owner: ts.Expression) {
      const controller = abortController(owner);
      return controller &&
        (idle
          ? idle.request && idle.controller === controller
          : Array.from(controllerUses.get(controller) ?? []).some(
              (use) => !separateControllerPaths(controller, site, use),
            ))
        ? controller
        : undefined;
    }
    if (
      typeof handler !== "string" &&
      ts.isCallExpression(handler) &&
      ts.isPropertyAccessExpression(handler.expression) &&
      handler.expression.name.text === "bind"
    ) {
      const method = reference(handler.expression.expression).value;
      if (
        ts.isPropertyAccessExpression(method) &&
        (method.name.text === "abort" || method.name.text === "destroy")
      ) {
        const [target, reason] = handler.arguments;
        const boundError =
          method.name.text === "destroy" &&
          handler.arguments.length === 2 &&
          reason &&
          ts.isNewExpression(reason) &&
          unboundName(reason.expression, "Error") &&
          !replacedGlobal("Error") &&
          (!reason.arguments?.length ||
            (reason.arguments.length === 1 && ts.isStringLiteralLikeNode(reason.arguments[0]!)));
        if (target && (handler.arguments.length === 1 || boundError)) {
          const wire = deadlineReceiver(target);
          if (
            wire &&
            (idle
              ? idle.request && idle.receiver === wire
              : isNodeRequest(wire, optionMember(wire.expression)?.api ?? "")) &&
            terminatesRequest(method, wire) &&
            !changedMember(wire, method.name.text + ".bind")
          ) {
            return "deadline";
          }
          const controller = method.name.text === "abort" && connectedController(target);
          if (
            controller &&
            abortController(method.expression) === controller &&
            !changedMember(controller, "abort.bind")
          ) {
            return "deadline";
          }
        }
        return "possible";
      }
    }
    if (
      typeof handler === "string" ||
      ts.isIdentifier(handler) ||
      ts.isPropertyAccessExpression(handler)
    ) {
      const settlement =
        typeof handler !== "string" &&
        settlementIntent(handler, Boolean(idle), idle?.request ? idle : undefined);
      const name =
        typeof handler === "string"
          ? handler
          : ts.isIdentifier(handler)
            ? handler.text
            : handler.name.text;
      return (
        settlement ||
        (/^on(?:Timeout|Deadline|Expired?|Abort|Cancel)$/u.test(name) ? "possible" : "delay")
      );
    }
    if (
      (!ts.isArrowFunction(handler) &&
        !ts.isFunctionExpression(handler) &&
        !ts.isFunctionDeclaration(handler)) ||
      !handler.body ||
      (idle?.request && handler.asteriskToken) ||
      seen.has(handler)
    ) {
      return "delay";
    }
    const socket = idle?.server && !seen.size ? handler.parameters[0] : undefined;
    const emitterThis = idle?.request && !seen.size && !ts.isArrowFunction(handler);
    const suspension = idle?.request && controlPoints.get(handler)?.find(suspends);
    seen.add(handler);
    let possible = false;
    const unwrapValue = idle?.request ? unwrapRequestHandlerValue : unwrapExpression;
    function provesDeadline(input: ts.Node): true | undefined {
      const node = idle?.request && ts.isExpression(input) ? unwrapValue(input) : input;
      if (ts.isFunctionLikeDeclaration(node)) {
        return undefined;
      }
      if (idle?.request && ts.isVoidExpression(node)) {
        return provesDeadline(node.expression);
      }
      const target = ts.isCallExpression(node) && unwrapValue(node.expression);
      if (
        idle?.request &&
        target &&
        (!suspension || node.end < suspension.end) &&
        ts.isPropertyAccessExpression(target) &&
        terminatesRequest(target, idle.receiver, emitterThis)
      ) {
        return true;
      }
      if (idle?.request && (!target || (node.flags | target.flags) & ts.NodeFlags.OptionalChain)) {
        return undefined;
      }
      if (target && (!suspension || node.end < suspension.end)) {
        const intent = timerIntent(callbackIdentity(target), site, idle, seen);
        if (intent === "deadline") {
          return true;
        }
        possible ||= intent === "possible";
        if (
          ts.isPropertyAccessExpression(target) &&
          /^(?:abort|cancel|destroy|close|end|kill|terminate)$/u.test(target.name.text)
        ) {
          possible = true;
          const name = target.name.text;
          const owner = unwrapExpression(target.expression);
          if (name === "abort" && connectedController(owner)) {
            return true;
          }
          if (!idle?.request && ts.isIdentifier(owner)) {
            const value = resolveObjectInitializer(owner);
            if (idle && /^(?:abort|destroy|close|end)$/u.test(name)) {
              if (
                (socket &&
                  checker.getSymbolAtLocation(owner)?.valueDeclaration?.resolve() === socket) ||
                (!idle.server && value === idle.receiver)
              ) {
                return true;
              }
            } else if (!idle && (name === "abort" || name === "destroy")) {
              const wire = deadlineReceiver(owner);
              const api = wire && importedMember(wire.expression);
              if (
                api &&
                (name === "destroy"
                  ? !api.endsWith(".createServer")
                  : /^https?\.(?:request|get|ClientRequest)$/u.test(api))
              ) {
                return true;
              }
            }
          }
        }
      }
      return node.forEachChild(provesDeadline);
    }
    function requestOutcome(
      statement: ts.Statement,
      beforeFinally = false,
    ): "continue" | "terminates" | "unresolved" {
      if (ts.isBlock(statement)) {
        for (const child of statement.statements) {
          const outcome = requestOutcome(child, beforeFinally);
          if (outcome !== "continue") {
            return outcome;
          }
        }
        return "continue";
      }
      if (ts.isIfStatement(statement)) {
        const yes = requestOutcome(statement.thenStatement, beforeFinally);
        const no = statement.elseStatement
          ? requestOutcome(statement.elseStatement, beforeFinally)
          : "continue";
        if (yes === no) {
          return yes;
        }
        return yes === "unresolved" || no === "unresolved" ? "unresolved" : "continue";
      }
      if (beforeFinally) {
        return ts.isReturnStatement(statement) ||
          ts.isThrowStatement(statement) ||
          ts.isExpressionStatement(statement) ||
          (ts.isVariableStatement(statement) &&
            !(statement.declarationList.flags & ts.NodeFlags.Using))
          ? "continue"
          : "unresolved";
      }
      if (
        ts.isTryStatement(statement) &&
        statement.finallyBlock &&
        requestOutcome(statement.tryBlock, true) === "continue" &&
        (!statement.catchClause ||
          requestOutcome(statement.catchClause.block, true) === "continue") &&
        requestOutcome(statement.finallyBlock) === "terminates"
      ) {
        return "terminates";
      }
      if (
        (ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) &&
        statement.expression &&
        provesDeadline(statement.expression)
      ) {
        return "terminates";
      }
      return ts.isExpressionStatement(statement) || ts.isVariableStatement(statement)
        ? "continue"
        : "unresolved";
    }
    const deadline =
      idle?.request && ts.isBlock(handler.body)
        ? requestOutcome(handler.body) === "terminates"
        : provesDeadline(handler.body);
    seen.delete(handler);
    return deadline ? "deadline" : possible ? "possible" : "delay";
  }
  function directStatement(call: ts.Expression) {
    let parent = call.parent;
    while (
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      (ts.isPropertyAccessExpression(parent) &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent)
    ) {
      parent = ts.isPropertyAccessExpression(parent) ? parent.parent.parent : parent.parent;
    }
    return ts.isVariableDeclaration(parent) ? parent.parent.parent : parent;
  }
  function uninterrupted(call: ts.Node, after: number) {
    return !controlPoints
      .get(functionOwner(call))
      ?.some((point) => point.end >= after && point.end < call.end);
  }
  function inSequence(call: ts.Expression, body: ts.Node, after: number, allowResult = true) {
    const statement = directStatement(call);
    return (
      ((ts.isArrowFunction(statement) && statement.body === body) ||
        ((ts.isBlock(body) || ts.isSourceFile(body)) &&
          statement.parent === body &&
          (ts.isExpressionStatement(statement) ||
            (allowResult &&
              (ts.isReturnStatement(statement) || ts.isVariableStatement(statement)))))) &&
      uninterrupted(call, after)
    );
  }
  function initializedBefore(declaration: ts.VariableDeclaration, read: ts.Expression) {
    const scope = declaration.parent.parent.parent;
    return (
      (ts.isBlock(scope) || ts.isSourceFile(scope)) &&
      declaration.end <= read.pos &&
      scope.end >= read.end &&
      functionOwner(declaration) === functionOwner(read)
    );
  }
  function timerFinalizer(statement: ts.Statement) {
    let adjacent = true;
    let current = statement;
    while (true) {
      const parent = current.parent;
      if (ts.isIfStatement(parent)) {
        current = parent;
        continue;
      }
      if (!ts.isBlock(parent) && !ts.isSourceFile(parent)) {
        break;
      }
      if (adjacent) {
        const next = parent.statements[parent.statements.indexOf(current) + 1];
        if (next && ts.isTryStatement(next) && next.finallyBlock) {
          return next.finallyBlock;
        }
        adjacent = parent.statements.length === 1;
      }
      if (ts.isSourceFile(parent)) {
        break;
      }
      if (ts.isTryStatement(parent.parent) && parent.parent.tryBlock === parent) {
        return parent.parent.finallyBlock;
      }
      current = parent;
    }
    return undefined;
  }
  function clearsTimer(expression: ts.Expression, timer: ts.CallExpression) {
    const { value } = reference(expression, true, true);
    const browserTimer =
      ts.isPropertyAccessExpression(timer.expression) &&
      unboundName(timer.expression.expression, "window");
    if (importedMember(value, true) === "timers.clearTimeout") {
      return !browserTimer && !replacedGlobal("timers.clearTimeout");
    }
    if (replacedGlobal("clearTimeout")) {
      return false;
    }
    return (
      (!browserTimer && unboundName(value, "clearTimeout")) ||
      (ts.isPropertyAccessExpression(value) &&
        value.name.text === "clearTimeout" &&
        unboundName(value.expression, browserTimer ? "window" : "globalThis"))
    );
  }
  function clearedDuringSetup(timer: ts.CallExpression, api: string) {
    const branch = timer.parent;
    const value = ts.isConditionalExpression(branch) && branch.condition !== timer ? branch : timer;
    const write = value.parent;
    const handle =
      ts.isVariableDeclaration(write) && write.initializer === value
        ? write.name
        : ts.isBinaryExpression(write) &&
            write.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            write.right === value &&
            ts.isExpressionStatement(write.parent)
          ? write.left
          : undefined;
    if (!handle || !ts.isIdentifier(handle)) {
      return false;
    }
    const declaredAt = (name: ts.Identifier) =>
      checker.getSymbolAtLocation(name)?.valueDeclaration?.resolve();
    const symbol = checker.getSymbolAtLocation(handle);
    const binding = symbol?.valueDeclaration?.resolve();
    const owner = functionOwner(timer);
    if (
      !symbol ||
      !binding ||
      replacedGlobal(api === "timers.setTimeout" ? api : "setTimeout") ||
      !ts.isVariableDeclaration(binding) ||
      !ts.isVariableDeclarationList(binding.parent) ||
      !ts.isVariableStatement(binding.parent.parent) ||
      binding.parent.flags & ts.NodeFlags.Using ||
      (binding !== write &&
        (!(binding.parent.flags & ts.NodeFlags.Let) || !initializedBefore(binding, timer))) ||
      (binding === write && binding.parent.declarations.length !== 1) ||
      ("asteriskToken" in owner && owner.asteriskToken)
    ) {
      return false;
    }
    const statement = binding === write ? binding.parent.parent : write.parent;
    const cleanup = ts.isStatement(statement) && timerFinalizer(statement);
    if (
      !cleanup ||
      [...asyncDisposals].some(
        (scope) =>
          scope.end >= timer.end && scope.end <= cleanup.pos && functionOwner(scope) === owner,
      ) ||
      controlPoints
        .get(owner)
        ?.some((point) => suspends(point) && point.end >= timer.end && point.pos < cleanup.pos)
    ) {
      return false;
    }
    const handles = new Set<ts.Node>([binding]);
    const reads = new Set<ts.Node>([binding.name, handle]);
    function readsHandle(input?: ts.Expression) {
      const arg = input && unwrapExpression(input);
      const decl = arg && ts.isIdentifier(arg) && declaredAt(arg);
      if (!arg || !decl || !handles.has(decl)) {
        return false;
      }
      reads.add(arg);
      return true;
    }
    for (const step of cleanup.statements) {
      if (
        ts.isVariableStatement(step) &&
        step.declarationList.flags & ts.NodeFlags.Const &&
        !(step.declarationList.flags & ts.NodeFlags.Using) &&
        step.declarationList.declarations.every(
          (decl) =>
            ts.isIdentifier(decl.name) && readsHandle(decl.initializer) && handles.add(decl),
        )
      ) {
        continue;
      }
      const call = ts.isExpressionStatement(step) && unwrapExpression(step.expression);
      if (
        !call ||
        !ts.isCallExpression(call) ||
        call.flags & ts.NodeFlags.OptionalChain ||
        !clearsTimer(call.expression, timer) ||
        call.arguments.length !== 1 ||
        !readsHandle(call.arguments[0])
      ) {
        return false;
      }
      const references = checker.getReferencesToSymbolInFile(source.fileName, symbol);
      return (
        references.length > 0 &&
        references.every((ref) => {
          const use = ref.resolve();
          if (!use) {
            return false;
          }
          if (reads.has(use)) {
            return true;
          }
          const reset = use.parent;
          return (
            ts.isBinaryExpression(reset) &&
            reset.left === use &&
            ts.isExpressionStatement(reset.parent) &&
            reset.parent.parent === cleanup &&
            reset.pos >= call.end
          );
        })
      );
    }
    return false;
  }
  function enforcesDeadline(
    node: ts.CallExpression | ts.NewExpression,
    receiver: ReturnType<typeof deadlineReceiver>,
  ) {
    if (!receiver) {
      return false;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "setTimeout" &&
      changedMember(receiver, "setTimeout")
    ) {
      return false;
    }
    const api = optionMember(receiver.expression)?.api ?? "";
    const request = isNodeRequest(receiver, api);
    const server = /^https?\.createServer$/u.test(api);
    const stream = /^(?:net|tls|http2)\./u.test(api);
    const callbacks: {
      handler: NonNullable<ReturnType<typeof callbackIdentity>>;
      method?: string;
    }[] = [];
    let uncertain = false;
    const block = blockOf(node);
    const owner = functionOwner(node);
    const suspension = controlPoints
      .get(owner)
      ?.find((point) => suspends(point) && point.end >= node.end)?.end;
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
      const handler = callbackIdentity(callback);
      const terminalMethod =
        request &&
        handler &&
        typeof handler !== "string" &&
        ts.isPropertyAccessExpression(handler) &&
        terminatesRequest(handler, receiver)
          ? handler.name.text
          : undefined;
      const replacesDuration =
        request && method.name.text === "setTimeout" && registration.end > node.end;
      const duration = registration.arguments[0];
      const removal =
        /^(?:off|removeListener|removeAllListeners)$/u.test(method.name.text) ||
        (stream &&
          method.name.text === "setTimeout" &&
          duration &&
          ts.isNumericLiteral(duration) &&
          Number(duration.text) === 0);
      const listenerOwner = functionOwner(registration);
      const container = listenerOwner.parent;
      const promise =
        request &&
        listenerOwner !== owner &&
        (inlinePromise(listenerOwner) ??
          ((removal || replacesDuration) &&
            container &&
            ts.isCallExpression(container) &&
            inlinePromise(functionOwner(container))));
      const scope = blockOf(registration);
      const direct = promise
        ? inSequence(promise.call, block, node.end) &&
          inSequence(registration, promise.executor.body, promise.executor.body.pos)
        : registration === node ||
          (request &&
            registration.pos <= node.pos &&
            registration.end >= node.end &&
            uninterrupted(registration, node.end)) ||
          (scope.pos <= block.pos &&
            scope.end >= block.end &&
            inSequence(registration, scope, node.end, request));
      const cleanup =
        removal &&
        ts.isBlock(scope) &&
        ts.isTryStatement(scope.parent) &&
        scope.parent.finallyBlock === scope &&
        ((scope.parent.pos <= node.pos && scope.parent.end >= node.end) ||
          (scope.parent.parent === block && (!exit || scope.parent.end <= exit.pos)));
      if (
        (listenerOwner !== owner &&
          (!promise || functionOwner(promise.call) !== owner || promise.call.pos < node.end)) ||
        (suspension !== undefined && registration.pos >= suspension) ||
        (!cleanup && exit && registration.pos >= exit.end)
      ) {
        uncertain = true;
        continue;
      }
      if (replacesDuration) {
        return false;
      }
      if (!direct && !cleanup) {
        uncertain = true;
        if (!request || !removal) {
          continue;
        }
      }
      if (removal) {
        if (!handler) {
          callbacks.length = 0;
        } else {
          const index = callbacks.findLastIndex(
            (entry) =>
              entry.handler === handler ||
              (terminalMethod !== undefined && entry.method === terminalMethod),
          );
          if (index >= 0) {
            callbacks.splice(index, 1);
          }
        }
      } else if (handler) {
        callbacks.push({ handler, method: terminalMethod });
      }
    }
    if (!callbacks.length) {
      return server && !uncertain;
    }
    const idle = {
      receiver,
      site: node,
      server,
      request,
      controller: requestControllers.get(receiver),
    };
    return callbacks.some(
      ({ handler, method }) => method || timerIntent(handler, node, idle) === "deadline",
    );
  }
  function playwrightMethod(call: ts.CallExpression, callee: ts.PropertyAccessExpression) {
    if (!playwright || !call.arguments.length) {
      return undefined;
    }
    const declaration = playwright.checker.getResolvedSignature(call).declaration?.resolve();
    if (
      !declaration ||
      !ts.isMethodSignatureDeclaration(declaration) ||
      declaration.getSourceFile() !== playwright.declarations ||
      !ts.isInterfaceDeclaration(declaration.parent) ||
      !/^(?:Page|Frame|Locator|APIRequestContext)$/u.test(declaration.parent.name.text) ||
      getPropertyNameText(declaration.name) !== callee.name.text
    ) {
      return undefined;
    }
    const receiver = playwright.checker.getTypeAtLocation(callee.expression).getNonNullableType();
    return receiver
      .getSymbol()
      ?.declarations.some((handle) => handle.resolve() === declaration.parent)
      ? { declaration, owner: declaration.parent.name.text }
      : undefined;
  }
  function requestRole(input: ts.Expression, api: string) {
    const protocol = api.startsWith("https.") ? "https:" : "http:";
    const addressRole = (url: URL | null) => (url?.protocol === protocol ? "address" : "invalid");
    const value = reference(input, true, true).value;
    if (ts.isStringLiteralLikeNode(value)) {
      return addressRole(URL.parse(value.text));
    }
    if (ts.isNewExpression(value) && globalBuiltin(value.expression, "URL")) {
      const [path, base] = value.arguments ?? [];
      if (!path) {
        return "invalid";
      }
      const text = reference(path, true, true).value;
      if (!ts.isStringLiteralLikeNode(text)) {
        return "address";
      }
      const origin = base && reference(base, true, true).value;
      const literalBase = origin && ts.isStringLiteralLikeNode(origin) ? origin.text : undefined;
      const url = URL.parse(text.text, literalBase);
      return !url && origin && literalBase === undefined ? "address" : addressRole(url);
    }
    if (isNullish(value, checker)) {
      return "empty";
    }
    const type = checker.getTypeAtLocation(input);
    if (type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) {
      return "unknown";
    }
    if (type.isStringLiteralType()) {
      return addressRole(URL.parse(type.value));
    }
    if (type.getCallSignatures().length) {
      return "callback";
    }
    if (checker.isTypeAssignableTo(type, checker.getStringType())) {
      return "address";
    }
    return type.flags & TypeFlags.Object ? "options" : "unknown";
  }
  function sharedRequestChoice(args: readonly ts.Expression[], api: string) {
    if (args.length < 2 || args.length > 3) {
      return undefined;
    }
    const first = boundValue(args[0]!);
    const second = boundValue(args[1]!);
    if (!ts.isConditionalExpression(first) || !ts.isConditionalExpression(second)) {
      return undefined;
    }
    const a = presenceCheck(first.condition);
    const b = presenceCheck(second.condition);
    if (!a || !b || a.match !== b.match || !sameSetting(a.setting, b.setting)) {
      return undefined;
    }
    const yes = a.equal === b.equal ? second.whenTrue : second.whenFalse;
    const no = a.equal === b.equal ? second.whenFalse : second.whenTrue;
    const callbackSlot = (v: ts.Expression) => {
      const role = requestRole(v, api);
      return role === "empty" || role === "callback";
    };
    if (requestRole(first.whenTrue, api) === "address" && callbackSlot(no)) {
      return { condition: first.condition, whenTrue: yes, whenFalse: first.whenFalse };
    }
    if (requestRole(first.whenFalse, api) === "address" && callbackSlot(yes)) {
      return { condition: first.condition, whenTrue: first.whenTrue, whenFalse: no };
    }
    return undefined;
  }
  function minimumStages(input: ts.Expression, parents = new Set<ts.Expression>()): number {
    const list = boundValue(input);
    if (ts.isArrayLiteralExpression(list)) {
      if (parents.has(list) || list.elements.some(ts.isOmittedExpression)) {
        return 0;
      }
      const seen = new Set(parents).add(list);
      return list.elements.reduce(
        (n, item) => n + (ts.isSpreadElement(item) ? minimumStages(item.expression, seen) : 1),
        0,
      );
    }
    const type = checker.getTypeAtLocation(input);
    return type.isTupleType()
      ? type.getTarget().elementFlags.filter((flag) => flag === ElementFlags.Required).length
      : 0;
  }
  function localReportFunction(callee: ts.Expression) {
    if (file !== costCacheFile && file !== "src/infra/session-cost-usage-reporting.ts") {
      return undefined;
    }
    const { binding } = reference(callee);
    return binding && ts.isFunctionDeclaration(binding) && binding.parent === source
      ? binding
      : undefined;
  }
  function optionsFor(
    node: ts.CallExpression | ts.NewExpression,
    api = signalApi(node.expression, optionMember(node.expression)?.api),
  ): TransportOptions | undefined {
    const callee = unwrapExpression(node.expression);
    if (isNodeRequest(node, api)) {
      const args = node.arguments ?? [];
      return {
        slots: args.some(ts.isSpreadElement) ? [] : "overload",
        mode: "request",
        signal: "signal",
      };
    }
    if (ts.isNewExpression(node)) {
      if (gatewayClientOwner.test(api)) {
        return {
          slots: [0],
          fields: ["requestTimeoutMs", "connectChallengeTimeoutMs", "preauthHandshakeTimeoutMs"],
        };
      }
      return /^(?:openai\.(?:default|OpenAI)|@anthropic-ai\/sdk\.(?:default|Anthropic))$/u.test(api)
        ? { slots: [0] }
        : undefined;
    }
    const local = hasReports && !api && localReportFunction(callee)?.name?.text;
    const consumer = api || (local && (file === costCacheFile ? costCache : costReports) + local);
    const publication =
      hasReports &&
      consumer &&
      (publicationOptions.get(consumer) ??
        (file === costCacheFile && local ? publicationOptions.get(local) : undefined));
    if (consumer && publication) {
      const [slot, field] = publication;
      return node.arguments.slice(0, slot + 1).some(ts.isSpreadElement)
        ? undefined
        : { consumer, slots: [slot], fields: [field] };
    }
    if (api === "stream/promises.pipeline") {
      const args = node.arguments;
      const last = args.at(-1);
      if (
        !last ||
        args.some(ts.isSpreadElement) ||
        !(args.length > 2 || (args.length === 2 && minimumStages(args[0]!) >= 2))
      ) {
        return undefined;
      }
      const options = [...reachableChoices(last).keys()].every((choice) => {
        const bag = reference(choice, true, true).value;
        return (
          ts.isObjectLiteralExpression(bag) &&
          bag.properties.every(
            (p) =>
              !ts.isSpreadAssignment(p) && ["signal", "end"].includes(optionName(p.name) ?? ""),
          )
        );
      });
      return options ? { slots: [args.length - 1], signal: "signal", fields: [] } : undefined;
    }
    if (nativeFetch(callee) || api === "undici.fetch") {
      return {
        slots: [1],
        signal: "signal",
        fields: [],
        mode: api === "undici.fetch" ? api : "fetch",
      };
    }
    if (
      api.endsWith(".fetchWithTimeout") &&
      directDeadlineArguments.has(api) &&
      (!node.arguments[3] || nativeFetch(node.arguments[3]))
    ) {
      return { slots: [1], signal: "signal", fields: [] };
    }
    if (api.startsWith("axios.")) {
      const [input, second] = node.arguments;
      if (!input || node.arguments.some(ts.isSpreadElement)) {
        return undefined;
      }
      if (api === "axios.default" || api === "axios.request") {
        const types =
          checker.getTypeAtLocation(input).flags & TypeFlags.Any ? standardTypes() : checker;
        let url = input;
        const seen = new Set<ts.Expression>();
        while (!seen.has(url)) {
          seen.add(url);
          const type = types.getTypeAtLocation(url);
          if (!(type.flags & TypeFlags.Any)) {
            return {
              slots: [types.isTypeAssignableTo(type, types.getStringType()) ? 1 : 0],
              signal: "signal",
            };
          }
          const part = boundValue(url);
          if (ts.isIdentifier(part)) {
            const declaration = checker.getSymbolAtLocation(part)?.valueDeclaration?.resolve();
            if (
              !declaration ||
              (ts.isParameterDeclaration(declaration) &&
                !declaration.type &&
                !declaration.initializer)
            ) {
              return { slots: [second ? 1 : 0], signal: "signal" };
            }
          }
          if (
            !ts.isBinaryExpression(part) ||
            (part.operatorToken.kind !== ts.SyntaxKind.BarBarToken &&
              part.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken)
          ) {
            break;
          }
          const left = types.getTypeAtLocation(part.left).getNonNullableType();
          if (
            left.flags & TypeFlags.Any ||
            !types.isTypeAssignableTo(left, types.getStringType())
          ) {
            break;
          }
          url = part.right;
        }
        return { slots: [0], signal: "signal" };
      }
    }
    const command = processOptions.get(api);
    if (command) {
      if (node.arguments.slice(0, command.slots[0] + 1).some(ts.isSpreadElement)) {
        return undefined;
      }
      return command;
    }
    if (api) {
      return transportOptions.find(([matches]) => matches.test(api))?.[1];
    }
    if (!ts.isPropertyAccessExpression(callee)) {
      return undefined;
    }
    const method = callee.name.text;
    const methodOwner = playwrightMethod(node, callee);
    const signature = methodOwner?.declaration;
    if (signature && playwright && method !== "isVisible" && method !== "isHidden") {
      const slot = signature.parameters.length - 1;
      const param = signature.parameters[slot];
      const argument = node.arguments[slot];
      if (
        argument &&
        param?.type &&
        param.name &&
        ts.isIdentifier(param.name) &&
        !node.arguments.slice(0, slot + 1).some(ts.isSpreadElement) &&
        (param.name.text === "options" ||
          (param.name.text === "optionsOrPredicate" &&
            ts.isObjectLiteralExpression(boundValue(argument))))
      ) {
        const type = playwright.checker.getTypeAtLocation(param.type);
        if (
          (isUnionType(type) ? type.getTypes() : [type]).some((part) => part.getProperty("timeout"))
        ) {
          return {
            slots: [slot],
            consumer: "playwright." + methodOwner.owner + "." + method,
          };
        }
      }
    }
    return undefined;
  }
  function signalMethod(callee: ts.Expression) {
    const member = memberOrigin(callee);
    return member &&
      signalFactories.has(member.name) &&
      globalBuiltin(member.owner, "AbortSignal") &&
      !replacedGlobal("AbortSignal." + member.name)
      ? member.name
      : undefined;
  }
  function firstSignalUse(
    seen: Map<ts.Expression, boolean>,
    value: ts.Expression,
    blocking: boolean,
  ) {
    const prior = seen.get(value);
    if (prior === true || prior === blocking) {
      return false;
    }
    seen.set(value, blocking);
    return true;
  }
  function consumeSignal(
    expression: ts.Expression,
    consumer: Consumer,
    blocking = true,
    seen = new Map<ts.Expression, boolean>(),
  ) {
    for (const [part, independent] of reachableChoices(expression)) {
      for (const value of spreadResults(part)) {
        if (!value || typeof value !== "object") {
          continue;
        }
        if (!ts.isCallExpression(value)) {
          const controller = blocking && independent && signalController(value);
          if (controller) {
            const uses = controllerUses.get(controller) ?? new Set<ts.Expression>();
            uses.add(consumer.call);
            controllerUses.set(controller, uses);
          }
          continue;
        }
        const method = signalMethod(value.expression);
        if (method === "timeout") {
          acceptOption(value, consumer, blocking && independent);
        } else if (method === "any" && value.arguments[0]) {
          consumeSignalList(value.arguments[0], consumer, blocking && independent, seen);
        }
      }
    }
  }
  function consumeSignalList(
    input: ts.Expression,
    consumer: Consumer,
    blocking: boolean,
    seen: Map<ts.Expression, boolean>,
  ) {
    const value = unwrapExpression(input);
    for (const list of listArrays(value)) {
      if ((value !== list && !unescaped(list)) || !firstSignalUse(seen, list, blocking)) {
        continue;
      }
      for (const element of list.elements) {
        if (ts.isSpreadElement(element)) {
          consumeSignalList(element.expression, consumer, blocking, seen);
        } else {
          consumeSignal(element, consumer, blocking, seen);
        }
      }
    }
  }
  function inheritedField(claim?: OptionClaim) {
    let inherited: boolean | undefined;
    for (const [value, independent] of claimValues(claim)) {
      if (!value) {
        inherited = inherited === true || independent;
      } else if (spreadResults(value).includes(undefined)) {
        for (const [part, blocking] of reachableChoices(value)) {
          if (spreadResults(part).includes(undefined)) {
            const choice = boundValue(part);
            const fallback =
              ts.isBinaryExpression(choice) &&
              choice.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
              isSettingRead(choice.left);
            inherited = inherited === true || (independent && blocking && !fallback);
          }
        }
      }
    }
    return inherited;
  }
  function consumeSignals(claim: OptionClaim | undefined, consumer: Consumer, blocking = true) {
    for (const [value, independent] of claimValues(claim)) {
      if (value) {
        consumeSignal(value, consumer, blocking && independent);
      }
    }
  }
  type OptionsArgument = {
    argument: ts.Expression;
    object: boolean;
    claimed: Map<string, OptionClaim>;
    candidates: Map<ts.Node, string>;
  };
  function childOptions(
    api: "spawn" | "execFile",
    second?: OptionsArgument,
    third?: OptionsArgument,
  ) {
    if (!second || callbackArgument(second.argument)) {
      return [];
    }
    const value = boundValue(second.argument);
    const literal = entryLiteral(value);
    if (literal !== unknownEntry && literal != null) {
      return [];
    }
    const next = third && boundValue(third.argument);
    const array = next && ts.isArrayLiteralExpression(next);
    const nextLiteral = entryLiteral(next);
    const notCallback =
      third?.object || array || (nextLiteral !== unknownEntry && nextLiteral != null);
    const directOptions =
      api === "execFile"
        ? !notCallback
        : !third?.object ||
          second.object ||
          spreadResults(value).some(
            (part) => part && typeof part === "object" && ts.isObjectLiteralExpression(part),
          );
    const selected: OptionsArgument[] = [];
    if (directOptions && !ts.isArrayLiteralExpression(value)) {
      selected.push(second);
    }
    if (third && !second.object && !array && !callbackArgument(third.argument)) {
      selected.push(third);
    }
    return selected;
  }
  function nativeFetch(expression: ts.Expression) {
    const { value } = reference(expression, true, true);
    if (globalBuiltin(value, "fetch")) {
      return true;
    }
    return (
      ts.isCallExpression(value) &&
      !(value.flags & ts.NodeFlags.OptionalChain) &&
      ts.isPropertyAccessExpression(value.expression) &&
      value.expression.name.text === "bind" &&
      !replacedGlobal("fetch.bind") &&
      globalBuiltin(value.expression.expression, "fetch") &&
      value.arguments.length === 1 &&
      globalObject(reference(value.arguments[0]!).value)
    );
  }
  function signalApi(expression: ts.Expression, knownApi?: string) {
    const api = knownApi || optionMember(reference(expression, true, true).value)?.api || "";
    return replacedSignalImports.has(api) ||
      replacedSignalImports.has(api.slice(0, api.lastIndexOf(".") + 1) + "*")
      ? ""
      : api;
  }
  function requestFetch(expression: ts.Expression) {
    return globalBuiltin(expression, "Request")
      ? "fetch"
      : signalApi(expression) === "undici.Request"
        ? "undici.fetch"
        : undefined;
  }
  function collectWrites(node: ts.Node): void {
    if (ts.isVariableDeclarationList(node) && (ts.NodeFlags.AwaitUsing & ~node.flags) === 0) {
      asyncDisposals.add(blockOf(node));
    }
    if (suspends(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      const owner = functionOwner(node);
      const points = controlPoints.get(owner) ?? [];
      points.push(node);
      controlPoints.set(owner, points);
    }
    if (ts.isBinaryExpression(node)) {
      if (
        ts.isIdentifier(node.left) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const decl = checker.getSymbolAtLocation(node.left)?.valueDeclaration?.resolve();
        if (decl) {
          reassigned.add(decl);
        }
      }
      if (
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
      ) {
        const member = optionMember(node.left);
        if (
          member &&
          (member.api.startsWith("axios.") ||
            nodeRequest.test(member.api) ||
            member.api === "http.ClientRequest")
        ) {
          replaceMember(member);
        }
      }
    }
    if (ts.isBinaryExpression(node) || ts.isDeleteExpression(node)) {
      recordWrite(node);
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments?.length) {
      const method = objectMethod(node.expression, checker);
      if (method === "assign" || method === "defineProperty" || method === "defineProperties") {
        const key =
          method === "defineProperty" && node.arguments[1]
            ? literalKey(node.arguments[1])
            : undefined;
        recordMemberWrite(node.arguments[0]!, key, node);
      } else {
        const bags = node.arguments.filter((arg) => {
          const init = ts.isIdentifier(arg) && resolveObjectInitializer(arg);
          return (
            (init && (ts.isObjectLiteralExpression(init) || optionAlternative(init))) ||
            (hasAxios && optionMember(arg)?.api === "axios.defaults")
          );
        });
        if (
          bags.length &&
          !method &&
          !(ts.isNewExpression(node) && requestFetch(node.expression))
        ) {
          const signature = optionsFor(node);
          for (const bag of bags) {
            if (signature?.signal) {
              continue;
            }
            const reportInput =
              signature?.fields?.some(publicationField) &&
              signature.slots !== "overload" &&
              signature.slots.some((slot) => node.arguments?.[slot] === bag);
            for (const key of mutableFields) {
              if (reportInput && (publicationField(key) || key === "requestRefresh")) {
                continue;
              }
              recordMemberWrite(bag, key, node);
            }
          }
        }
      }
    }
    node.forEachChild(collectWrites);
  }
  collectWrites(source);
  function initializedRequestCapture(declaration: ts.VariableDeclaration, read: ts.Expression) {
    const callback = functionOwner(read);
    if (
      (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
      declaration.end > callback.pos ||
      !ts.isVariableStatement(declaration.parent.parent) ||
      !declaration.initializer ||
      !ts.isNewExpression(reference(declaration.initializer).value)
    ) {
      return false;
    }
    let site: ts.Expression = callback;
    while (
      ts.isParenthesizedExpression(site.parent) ||
      (ts.isCallExpression(site.parent) && !(site.parent.flags & ts.NodeFlags.OptionalChain))
    ) {
      site = site.parent;
    }
    const statement = directStatement(site);
    return (
      statement.parent === declaration.parent.parent.parent &&
      (ts.isExpressionStatement(statement) ||
        ts.isVariableStatement(statement) ||
        ts.isReturnStatement(statement)) &&
      uninterrupted(statement, declaration.end)
    );
  }
  function consumeRequestInput(first: ts.Expression, consumer: Consumer, inherited: boolean) {
    const consumedRequests = new Map<ts.Expression, boolean>();
    const pending: [ts.Expression, boolean][] = [[first, inherited]];
    while (pending.length) {
      const [input, blocking] = pending.pop()!;
      const { value } = reference(input, true, "request");
      if (ts.isIdentifier(value)) {
        continue;
      }
      for (const part of spreadResults(value)) {
        if (
          !part ||
          typeof part !== "object" ||
          !ts.isNewExpression(part) ||
          !firstSignalUse(consumedRequests, part, blocking) ||
          requestFetch(part.expression) !== consumer.api ||
          !part.arguments?.[0] ||
          part.arguments.some(ts.isSpreadElement)
        ) {
          continue;
        }
        const claimed = new Map<string, OptionClaim>();
        if (part.arguments[1]) {
          collectOptions(part.arguments[1], claimed, new Set(), {
            possible: ["signal"],
            blocking: () => false,
            candidates: new Map(),
          });
        }
        const signal = claimed.get("signal");
        consumeSignals(signal, consumer, blocking);
        const inheritance = inheritedField(signal);
        if (inheritance !== undefined) {
          pending.push([part.arguments[0], blocking && inheritance]);
        }
      }
    }
  }
  const requestOptions: [Consumer, ts.Node][] = [];
  const instanceDefaults = new Map<ts.Node, { parent: ts.Node; options?: OptionsArgument }>();
  const inheritedOptions: { owner: ts.Node; key: string; consumer: Consumer; blocking: boolean }[] =
    [];
  function consumeOption(
    options: OptionsArgument,
    key: string,
    consumer: Consumer,
    request = false,
    blocking = true,
  ) {
    const claim = options.claimed.get(key);
    if (key === publicationDeadline && consumer.api.endsWith(".loadCostUsageSummaryFromCache")) {
      const refresh = options.claimed.get("requestRefresh");
      const flag = refresh && entryLiteral(refresh.value);
      if (flag === false || refresh?.openRefresh) {
        return;
      }
      if (flag === unknownEntry) {
        const input = checker.getTypeAtLocation(options.argument);
        for (const arm of isUnionType(input) ? input.getTypes() : [input]) {
          const property = arm.getProperty("requestRefresh");
          if (!property) {
            if (isUnionType(input)) {
              continue;
            }
            return;
          }
          const type = checker.getTypeOfSymbolAtLocation(property, options.argument);
          const parts = isUnionType(type) ? type.getTypes() : [type];
          if (
            !parts.every(
              (part) =>
                part.flags & TypeFlags.Undefined || (part.isBooleanLiteralType() && part.value),
            )
          ) {
            return;
          }
        }
      }
    }
    if (isSignalField(key)) {
      consumeSignals(claim, consumer, blocking);
      if (request && claim?.value && !claim.optional) {
        const controller = signalController(claim.value);
        if (controller) {
          requestControllers.set(consumer.call, controller);
        }
      }
    } else {
      for (const [candidate, field] of options.candidates) {
        if (field !== key) {
          continue;
        }
        const fixed = blocking && claim?.fixed?.has(candidate) === true;
        if (request && fixed) {
          requestOptions.push([consumer, candidate]);
        } else {
          acceptOption(candidate, consumer, fixed);
        }
      }
    }
  }
  function collectRequestObjects(node: ts.Node): void {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const member = optionMember(node.expression);
      const api = signalApi(node.expression, member?.api);
      const signature = optionsFor(node, api);
      const slots = signature?.slots ?? [];
      const { mode, fields = ["timeout"] } = signature ?? {};
      const request = mode === "request";
      const fetch = mode === "fetch" || mode === "undici.fetch" ? mode : undefined;
      const consumer = { call: node, api: signature?.consumer ?? fetch ?? api };
      const factory = api === "axios.create";
      const signalKey = !node.arguments?.some(ts.isSpreadElement) && signature?.signal;
      const options: OptionsArgument[] = [];
      let address = false;
      let callback = false;
      const args = node.arguments ?? [];
      const sharedChoice = slots === "overload" && sharedRequestChoice(args, api);
      const invalidAddress =
        slots === "overload" && args[0] && requestRole(args[0], api) === "invalid";
      for (const [index, argument] of args.entries()) {
        const eligible =
          slots === "overload"
            ? !invalidAddress &&
              (index === 0 ||
                (index === 1 && !sharedChoice && requestRole(argument, api) !== "callback"))
            : slots.includes(index);
        const keys = eligible ? fields : [];
        const claimed = new Map<string, OptionClaim>();
        const candidates = new Map<ts.Node, string>();
        const object = collectOptions(
          argument,
          claimed,
          new Set(),
          {
            possible:
              eligible && consumer.api.endsWith(".loadCostUsageSummaryFromCache")
                ? [...keys, "requestRefresh"]
                : eligible && signalKey
                  ? [...keys, signalKey]
                  : keys,
            blocking: (key) => keys.includes(key),
            candidates,
            optionalBag: slots === "overload" && index === 1 && address,
            alternativeRole:
              slots !== "overload"
                ? undefined
                : (value) => {
                    const role = requestRole(value, api);
                    if (index === 0 && role === "address") {
                      address = true;
                      return "empty";
                    }
                    if (index === 1 && (role === "callback" || (address && role === "empty"))) {
                      callback = true;
                      return "empty";
                    }
                    return role === "options" ? role : undefined;
                  },
          },
          undefined,
          eligible ? "overload" : "options",
          argument,
          (index === 0 && sharedChoice) || undefined,
        );
        if (eligible) {
          options.push({ argument, object, claimed, candidates });
        }
      }
      const selected =
        slots === "overload"
          ? options.filter(
              (option, index) =>
                option.object &&
                (index === 0 ? callback || !options[1]?.object : address || !options[0]?.object),
            )
          : mode === "firstBag" && options[0]?.object
            ? options.slice(0, 1)
            : mode === "spawn" || mode === "execFile"
              ? childOptions(mode, options[0], options[1])
              : options;
      if (factory && member && !node.arguments?.some(ts.isSpreadElement)) {
        instanceDefaults.set(node, { parent: member.owner, options: selected[0] });
      } else {
        const axiosOwner = signalKey && member?.api.startsWith("axios.") && member.owner;
        for (const key of signalKey ? [...fields, signalKey] : fields) {
          for (const option of selected) {
            consumeOption(option, key, consumer, request);
          }
          if (fetch || axiosOwner) {
            const blocking = inheritedField(selected[0]?.claimed.get(key));
            if (blocking !== undefined) {
              if (fetch && node.arguments?.[0]) {
                consumeRequestInput(node.arguments[0], consumer, blocking);
              } else if (axiosOwner) {
                inheritedOptions.push({ owner: axiosOwner, key, consumer, blocking });
              }
            }
          }
        }
      }
    }
    node.forEachChild(collectRequestObjects);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const event = node.arguments[0];
      if (method === "race" && globalPromise(node.expression.expression)) {
        recordRace(node);
      }
      const isTimer = method === "setTimeout";
      const isListener =
        listenerMethod.test(method) &&
        (event
          ? ts.isStringLiteral(event) && event.text === "timeout"
          : method === "removeAllListeners");
      if (isTimer || isListener) {
        const receiver = deadlineReceiver(node.expression.expression);
        if (
          receiver &&
          !changedMember(receiver, method) &&
          (isListener ||
            node.arguments[1] ||
            isNodeRequest(receiver, optionMember(receiver.expression)?.api ?? ""))
        ) {
          const calls = listeners.get(receiver) ?? [];
          calls.push(node);
          listeners.set(receiver, calls);
        }
      }
    }
  }
  collectRequestObjects(source);
  function initializedDefaultsCapture(write: ts.Expression, scope: ts.Node, owner: ts.Node) {
    if (
      !ts.isBinaryExpression(write) ||
      !ts.isExpressionStatement(write.parent) ||
      write.parent.parent !== source ||
      write.end > scope.pos ||
      !uninterrupted(write, source.pos) ||
      !(ts.isPropertyAccessExpression(write.left) || ts.isElementAccessExpression(write.left)) ||
      optionMember(write.left.expression, true)?.owner !== owner
    ) {
      return false;
    }
    const statement = ts.isFunctionDeclaration(scope)
      ? scope
      : ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)
        ? directStatement(scope)
        : undefined;
    if (
      statement?.parent !== source ||
      (!ts.isVariableStatement(statement) && !ts.isFunctionDeclaration(statement)) ||
      !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      return false;
    }
    if (!ts.isFunctionDeclaration(scope) || !scope.name) {
      return true;
    }
    const symbol = checker.getSymbolAtLocation(scope.name);
    return (
      symbol &&
      checker.getReferencesToSymbolInFile(source.fileName, symbol).every((ref) => {
        const use = ref.resolve();
        return use === scope.name || (use && functionOwner(use) === source && use.pos >= write.end);
      })
    );
  }
  function defaultsWriteAt(owner: ts.Node, key: string, read: ts.Node) {
    const history = defaultsWrites.get(owner)?.get(key);
    if (!history) {
      return undefined;
    }
    const scope = functionOwner(read);
    let last: FieldWrite | undefined;
    for (const write of history) {
      if (
        functionOwner(write.node) !== scope &&
        !initializedDefaultsCapture(write.node, scope, owner)
      ) {
        return { node: write.node };
      }
      if (write.node.end <= read.pos) {
        const block = write.node.parent.parent;
        last =
          (ts.isBlock(block) || ts.isSourceFile(block)) &&
          block.pos <= read.pos &&
          block.end >= read.end
            ? write
            : { node: write.node };
      }
    }
    return last;
  }
  for (const use of inheritedOptions) {
    let { owner, blocking } = use;
    let read: ts.Node = use.consumer.call;
    while (!replaced.get("axios.defaults")?.has(owner)) {
      const write = defaultsWriteAt(owner, use.key, read);
      if (write) {
        if (write.value) {
          if (isSignalField(use.key)) {
            consumeSignal(write.value, use.consumer, blocking);
          } else {
            observedOptions.set(write.node, use.key);
            acceptOption(write.node, use.consumer, blocking);
          }
        }
        break;
      }
      const defaults = instanceDefaults.get(owner);
      if (!defaults) {
        break;
      }
      if (defaults.options) {
        consumeOption(defaults.options, use.key, use.consumer, false, blocking);
        const inheritance = inheritedField(defaults.options.claimed.get(use.key));
        if (inheritance === undefined) {
          break;
        }
        blocking &&= inheritance;
      }
      read = owner;
      owner = defaults.parent;
    }
  }
  for (const [consumer, field] of requestOptions) {
    acceptOption(field, consumer, enforcesDeadline(consumer.call, consumer.call));
  }
  function mathPair(value: ts.Expression, name: "min" | "max") {
    const call = unwrapExpression(value);
    if (
      ts.isCallExpression(call) &&
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === name &&
      globalBuiltin(call.expression.expression, "Math") &&
      call.arguments.length === 2 &&
      !call.arguments.some(ts.isSpreadElement)
    ) {
      return call.arguments.map(unwrapExpression);
    }
    return undefined;
  }
  function fixedDuration(
    value: ts.Expression,
    resolveImported: boolean,
    resolveName = true,
  ): { label: string; ms: number; capped?: boolean } | undefined {
    const node = unwrapExpression(value);
    if (ts.isNumericLiteral(node) && Number(node.text) > 0) {
      return { label: node.text, ms: Number(node.text) };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = entryLiteral(node.left, resolveName);
      const right = entryLiteral(node.right, resolveName);
      if (typeof left === "number" && typeof right === "number") {
        const ms = left + right;
        return ms > 0 && Number.isFinite(ms) ? { label: String(ms), ms } : undefined;
      }
    }
    const floor = mathPair(node, "max");
    const upper = floor?.some((arg) => ts.isNumericLiteral(arg) && Number(arg.text) <= 1)
      ? floor.find((arg) => !ts.isNumericLiteral(arg))
      : node;
    const caps = upper && mathPair(upper, "min");
    if (caps) {
      let cap: ReturnType<typeof fixedDuration>;
      let capped = false;
      for (const arg of caps) {
        if (ts.isNumericLiteral(arg) && Number(arg.text) === 0) {
          return undefined;
        }
        const candidate = fixedDuration(arg, resolveImported, resolveName);
        capped ||= !candidate || Boolean(candidate.capped);
        if (candidate && candidate.ms < (cap?.ms ?? MAX_TIMER_TIMEOUT_MS)) {
          cap = candidate;
        }
      }
      return cap && { ...cap, capped };
    }
    if (ts.isIdentifier(node) && !isNullish(node, checker)) {
      if (resolveImported) {
        const binding = reference(node).binding;
        const origin = binding && ts.isImportSpecifier(binding) && imports.get(binding);
        if (origin && origin.method && /^\.\.?\//u.test(origin.module)) {
          const label = importedNumber(moduleId(origin.module), origin.method);
          if (label) {
            return { label, ms: Number(label) };
          }
        }
      }
      const initializer = resolveName ? constantAt(node, constants, checker) : undefined;
      return initializer && fixedDuration(initializer, resolveImported, false);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const left = fixedDuration(node.left, resolveImported, resolveName);
      const right = fixedDuration(node.right, resolveImported, resolveName);
      return left && right
        ? {
            label: left.label + " * " + right.label,
            ms: left.ms * right.ms,
            capped: left.capped || right.capped,
          }
        : undefined;
    }
    return undefined;
  }
  function callerShape(amount: ts.Expression) {
    let caller: ts.Node = amount.parent;
    while (caller.parent && !ts.isCallExpression(caller) && !ts.isStatement(caller)) {
      caller = caller.parent;
    }
    const parts: (string | number)[] = [];
    function collect(node: ts.Node) {
      if (node === amount) {
        parts.push("duration");
        return;
      }
      if (ts.isParenthesizedExpression(node)) {
        collect(node.expression);
        return;
      }
      parts.push(node.kind);
      if ("text" in node && typeof node.text === "string") {
        parts.push(node.text);
      }
      if ("operator" in node && typeof node.operator === "number") {
        parts.push(node.operator);
      }
      node.forEachChild(collect);
      parts.push(-1);
    }
    collect(caller);
    return parts;
  }
  const hits: TimeoutHit[] = [];
  function check(
    label: string,
    value: ts.Expression | undefined,
    advisory = false,
    api?: string,
    uses?: ReadonlyMap<Consumer, boolean>,
  ) {
    if (!value) {
      return;
    }
    const provenConsumer = !advisory && (!uses || [...uses.values()].some(Boolean));
    for (const [amount, independent] of reachableChoices(value)) {
      const limit = fixedDuration(amount, independent && provenConsumer);
      if (!limit) {
        continue;
      }
      const { label: fixed, capped } = limit;
      if (label === publicationWait || label === "monotonicDeadlineAfter") {
        const duration = reference(amount).value;
        const floor = mathPair(duration, "max");
        const cap = floor?.some((part) => entryLiteral(part) === 0)
          ? floor.find((part) => entryLiteral(part) !== 0)
          : duration;
        if (cap && mathPair(cap, "min")?.some((part) => entryLiteral(part) === 0)) {
          continue;
        }
      }
      const consumers: TimeoutHit["consumers"] = [];
      if (uses) {
        for (const [use, blocking] of uses) {
          const soft = advisory || !independent || !blocking;
          const key = JSON.stringify([api ?? label, fixed, Boolean(capped), soft]);
          const counted = (use.counted ??= new Set());
          if (!counted.has(key)) {
            counted.add(key);
            consumers.push({ api: use.api, advisory: soft });
          }
        }
        if (!consumers.length) {
          continue;
        }
      }
      hits.push({
        caller: callerShape(amount),
        label: label + ": " + fixed,
        amount: fixed,
        capped,
        api,
        consumers: uses ? consumers : undefined,
        line: toLine(source, amount),
        advisory: advisory || !independent,
      });
    }
  }
  function publicationEnd(value: ts.Expression) {
    let remaining = reference(value).value;
    if (ts.isCallExpression(remaining) && !remaining.arguments.length) {
      const getter = reference(remaining.expression).value;
      if (ts.isArrowFunction(getter) && !getter.parameters.length && !ts.isBlock(getter.body)) {
        remaining = unwrapExpression(getter.body);
      }
    }
    const pair = mathPair(remaining, "max");
    if (pair?.some((part) => ts.isNumericLiteral(part) && Number(part.text) === 0)) {
      remaining = pair.find(ts.isBinaryExpression) ?? remaining;
    }
    if (
      !ts.isBinaryExpression(remaining) ||
      remaining.operatorToken.kind !== ts.SyntaxKind.MinusToken
    ) {
      return undefined;
    }
    const now = unwrapExpression(remaining.right);
    return ts.isCallExpression(now) &&
      signalApi(now.expression) === "src/shared/monotonic-time.js.monotonicNow"
      ? remaining.left
      : undefined;
  }
  const publicationClocks = new Map<ts.Expression, Map<Consumer, boolean>>();
  function checkPublication(
    key: string,
    value: ts.Expression,
    uses?: ReadonlyMap<Consumer, boolean>,
  ) {
    let amount = value;
    const end = key === publicationDeadline ? value : publicationEnd(value);
    if (end) {
      let call = reference(end).value;
      if (
        file === costCacheFile &&
        ts.isBinaryExpression(call) &&
        call.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        ts.isPropertyAccessExpression(call.left) &&
        call.left.name.text === publicationDeadline
      ) {
        call = reference(call.right).value;
      }
      if (
        !ts.isCallExpression(call) ||
        !call.arguments[0] ||
        signalApi(call.expression) !== "src/shared/monotonic-time.js.monotonicDeadlineAfter"
      ) {
        return;
      }
      amount = call.arguments[0];
    }
    const duration = unwrapExpression(amount);
    if (file === costCacheFile && ts.isCallExpression(duration)) {
      const helper = localReportFunction(duration.expression);
      const statements = helper?.body?.statements;
      if (
        helper?.name?.text === "usageReportRefreshWaitMs" &&
        statements?.length === 1 &&
        ts.isReturnStatement(statements[0]!) &&
        statements[0].expression
      ) {
        amount = statements[0].expression;
      }
    }
    if (end && uses) {
      const joined = publicationClocks.get(amount) ?? new Map<Consumer, boolean>();
      for (const [consumer, blocking] of uses) {
        joined.set(consumer, blocking || joined.get(consumer) === true);
      }
      publicationClocks.set(amount, joined);
      return;
    }
    check(
      end ? "monotonicDeadlineAfter" : key,
      amount,
      false,
      uses ? undefined : costCache + "createUsageCostPublicationDeadline",
      uses,
    );
  }
  function censusConsumer(node: ts.CallExpression, api: string) {
    if (api === "src/infra/windows-process-census.js.readWindowsProcessCensus") {
      return api;
    }
    const parent = node.parent;
    const fromDarwinCensus =
      api === darwinCensus &&
      !replacedGlobal("Array.from") &&
      ts.isCallExpression(parent) &&
      parent.arguments[0] === node &&
      ts.isPropertyAccessExpression(parent.expression) &&
      parent.expression.name.text === "from" &&
      globalBuiltin(parent.expression.expression, "Array");
    if (
      !fromDarwinCensus &&
      !ts.isSpreadElement(parent) &&
      !(ts.isForOfStatement(parent) && parent.expression === node)
    ) {
      return undefined;
    }
    if (file === groupOwner + ".ts") {
      const { binding } = reference(node.expression);
      if (
        binding &&
        ts.isFunctionDeclaration(binding) &&
        binding.parent === source &&
        binding.name &&
        binding.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        const local = groupOwner + ".js." + binding.name.text;
        return censusReaders.has(local) ? local : undefined;
      }
    }
    return censusReaders.has(api) ? api : undefined;
  }
  function processClock(expr: ts.Expression) {
    return (
      ts.isCallExpression(expr) &&
      !expr.arguments.length &&
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "now" &&
      globalBuiltin(expr.expression.expression, "performance")
    );
  }
  function checkProcessDeadline(node: ts.IfStatement) {
    if (!ts.isBlock(node.parent)) {
      return;
    }
    const test = node.expression;
    const loop = node.parent.parent;
    if (
      !(ts.isForStatement(loop) || ts.isWhileStatement(loop)) ||
      !ts.isBinaryExpression(test) ||
      test.operatorToken.kind !== ts.SyntaxKind.GreaterThanEqualsToken ||
      !processClock(test.left)
    ) {
      return;
    }
    const body = node.thenStatement;
    const end = ts.isBlock(body) ? body.statements.at(-1) : body;
    if (!end || !(ts.isThrowStatement(end) || ts.isReturnStatement(end))) {
      return;
    }
    const deadline = reference(test.right).value;
    if (
      !ts.isBinaryExpression(deadline) ||
      deadline.operatorToken.kind !== ts.SyntaxKind.PlusToken
    ) {
      return;
    }
    const anchor = reference(deadline.left).value;
    if (
      ts.isBinaryExpression(anchor) &&
      anchor.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      processClock(anchor.left)
    ) {
      check("cleanup deadline", deadline.right);
    }
  }
  function visit(node: ts.Node) {
    if (file.startsWith("src/process/") && ts.isIfStatement(node)) {
      checkProcessDeadline(node);
    }
    const key = observedOptions.get(node);
    if (key) {
      const field = ts.isBinaryExpression(node) ? node.right : optionValue(node);
      const uses = optionConsumers.get(node);
      if (publicationField(key)) {
        if (field && uses) {
          checkPublication(key, field, uses);
        }
      } else {
        check(key, field, !uses, undefined, uses);
      }
    } else if (file === costCacheFile && ts.isReturnStatement(node) && node.expression) {
      const owner = functionOwner(node);
      if (
        ts.isFunctionDeclaration(owner) &&
        owner.parent === source &&
        owner.name?.text === "createUsageCostPublicationDeadline" &&
        owner.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        checkPublication(publicationDeadline, node.expression);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const api = signalApi(node.expression, importedMember(node.expression));
      if (
        file === costCacheFile &&
        node.arguments[1] &&
        !node.arguments.slice(0, 2).some(ts.isSpreadElement) &&
        localReportFunction(node.expression)?.name?.text === "waitForUsageCostPublication"
      ) {
        checkPublication(
          publicationWait,
          node.arguments[1],
          new Map([[{ call: node, api: costCache + "waitForUsageCostPublication" }, true]]),
        );
      }
      const census = censusConsumer(node, api);
      const position = directDeadlineArguments.get(api);
      const checkArgument = (
        slot: number,
        advisory = false,
        owner = processOptions.get(api)?.consumer ?? api,
      ) =>
        check(
          callee,
          node.arguments[slot],
          advisory,
          owner || undefined,
          new Map([[{ call: node, api: owner || callee }, true]]),
        );
      if (census && node.arguments[0] && !ts.isSpreadElement(node.arguments[0])) {
        checkArgument(0, false, census);
      } else if (
        ts.isIdentifier(node.expression) &&
        (api === "timers/promises.setTimeout" ||
          importedMember(
            unwrapExpression(constantAt(node.expression, constants, checker) ?? node.expression),
          ) === "timers/promises.setTimeout")
      ) {
        checkArgument(0, true, "timers/promises.setTimeout");
      } else if (callee === "AbortSignal.timeout" || signalMethod(node.expression) === "timeout") {
        const uses = optionConsumers.get(node);
        check(callee, node.arguments[0], !uses, "AbortSignal.timeout", uses);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "waitForTimeout" &&
        playwrightMethod(node, node.expression)
      ) {
        checkArgument(0, true);
      } else if (
        position !== undefined &&
        !node.arguments.slice(0, position + 1).some(ts.isSpreadElement)
      ) {
        checkArgument(position);
      } else if (directDeadlineNames.has(callee)) {
        checkArgument(directDeadlineNames.get(callee)!, true);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "setTimeout" &&
        api !== "timers.setTimeout" &&
        (ts.isIdentifier(node.expression.expression)
          ? !["window", "globalThis"].includes(node.expression.expression.text)
          : Boolean(deadlineReceiver(node.expression.expression)))
      ) {
        checkArgument(0, !enforcesDeadline(node, deadlineReceiver(node.expression.expression)));
      } else if (
        /^(?:(?:globalThis|window)\.)?set(?:Safe)?Timeout$/u.test(callee) ||
        api === "timers.setTimeout" ||
        api === "src/utils/timer-delay.js.setSafeTimeout"
      ) {
        const target = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.expression
          : node.expression;
        const clock =
          api === "timers.setTimeout" ||
          api === "src/utils/timer-delay.js.setSafeTimeout" ||
          (callee.endsWith("setTimeout") &&
            !checker.getSymbolAtLocation(target)?.declarations?.length);
        const intent = timerIntent(callbackIdentity(node.arguments[0]), node);
        if (intent !== "delay") {
          checkArgument(1, !clock || intent === "possible" || clearedDuringSetup(node, api));
        }
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  if (file === "src/process/exec.ts" || file === "src/process/exec-runner.ts") {
    for (const fn of source.statements) {
      if (
        !ts.isFunctionDeclaration(fn) ||
        !fn.name ||
        !fn.body ||
        !fn.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        continue;
      }
      const name = fn.name.text;
      const api = file.slice(0, -3) + ".js." + name;
      const signature = processOptions.get(api);
      if (!signature || signature.consumer !== api) {
        continue;
      }
      const value = fn.parameters[signature.slots[0]]?.initializer;
      if (!value) {
        continue;
      }
      if (signature.numeric) {
        check(name + " default", value, false, api + ".default");
      }
      const fields = signature.fields ?? [];
      const claimed = new Map<string, OptionClaim>();
      const candidates = new Map<ts.Node, string>();
      collectOptions(value, claimed, new Set(), {
        possible: fields,
        blocking: (key) => fields.includes(key),
        candidates,
      });
      for (const [node, key] of candidates) {
        if (claimed.get(key)?.fixed?.has(node)) {
          check(name + " default " + key, optionValue(node), false, api + ".default." + key);
        }
      }
    }
  }
  for (const [duration, uses] of publicationClocks) {
    check("monotonicDeadlineAfter", duration, false, undefined, uses);
  }
  return hits;
}

const launcherFile = "src/update/launcher.ts";
const launcherValues = new Set([
  "LAUNCHER_FORMAT",
  "TRIAL_BUDGET_MS",
  "POST_UPGRADE_BUDGET_MS",
  "GATEWAY_SERVICE_STOP_TIMEOUT_MS",
]);
const launcherStatements = new Set([
  "LINK_SOURCE",
  "LEGACY_ROLLBACK_SOURCE",
  "MANIFEST_RESTORE_SOURCE",
]);

function launcherNumber(expression: ts.Expression): number {
  const value = unwrapExpression(expression);
  if (ts.isNumericLiteral(value)) {
    return Number(value.text);
  }
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
    return launcherNumber(value.left) * launcherNumber(value.right);
  }
  return Number.NaN;
}

function residentLauncher(source: ts.SourceFile, checker: Checker) {
  const constants = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const entry of statement.declarationList.declarations) {
        if (ts.isIdentifier(entry.name) && entry.initializer) {
          constants.set(entry.name.text, entry.initializer);
        }
      }
    }
  }
  function receiver(expression: ts.Expression, name: string) {
    const access = unwrapExpression(expression);
    return ts.isPropertyAccessExpression(access) && access.name.text === name
      ? unwrapExpression(access.expression)
      : undefined;
  }
  function serializedSlot(value: ts.Expression) {
    if (!ts.isCallExpression(value) || value.arguments.length !== 1) {
      return undefined;
    }
    const json = receiver(value.expression, "stringify");
    if (
      !json ||
      !ts.isIdentifier(json) ||
      json.text !== "JSON" ||
      checker.getSymbolAtLocation(json)?.declarations?.length
    ) {
      return undefined;
    }
    const arg = unwrapExpression(value.arguments[0]!);
    if (ts.isArrayLiteralExpression(arg)) {
      return "[]";
    }
    if (ts.isIdentifier(arg) && arg.text === "LAUNCHER_CONFIG_URL") {
      return '""';
    }
    const local = ts.isIdentifier(arg) ? constantAt(arg, constants, checker) : arg;
    const literal = local && unwrapExpression(local);
    return literal && ts.isStringLiteralLikeNode(literal)
      ? JSON.stringify(literal.text)
      : undefined;
  }
  const initializer = constants.get("LAUNCHER_SOURCE");
  const output = initializer && unwrapExpression(initializer);
  if (!output || !ts.isCallExpression(output)) {
    return undefined;
  }
  const unsigned = receiver(output.expression, "replace");
  if (!unsigned || !ts.isIdentifier(unsigned) || unsigned.text !== "UNSIGNED_LAUNCHER") {
    return undefined;
  }
  const binding = constantAt(unsigned, constants, checker);
  const input = binding && unwrapExpression(binding);
  if (!input || !ts.isTaggedTemplateExpression(input)) {
    return undefined;
  }
  const tag = receiver(input.tag, "raw");
  if (
    !tag ||
    !ts.isIdentifier(tag) ||
    tag.text !== "String" ||
    checker.getSymbolAtLocation(tag)?.declarations?.length
  ) {
    return undefined;
  }
  if (
    output.arguments.length !== 2 ||
    !ts.isStringLiteral(output.arguments[0]!) ||
    output.arguments[0]!.text !== "\n"
  ) {
    return { line: toLine(source, output), error: "unsupported launcher source transformation" };
  }
  const { template } = input;
  const line = toLine(source, template);
  if (ts.isNoSubstitutionTemplateLiteral(template)) {
    return { line, body: template.getText(source).slice(1, -1) };
  }
  let body = template.head.rawText;
  let previous = template.head.end;
  for (const { expression, literal } of template.templateSpans) {
    const value = unwrapExpression(expression);
    const slot = value.getText(source);
    if (
      launcherStatements.has(slot) &&
      /(?:^|\n)[ \t]*$/u.test(body) &&
      /^[ \t]*(?:\r?\n|$)/u.test(literal.rawText)
    ) {
      body += ";";
    } else if (ts.isIdentifier(value) && launcherValues.has(slot)) {
      const local = constantAt(value, constants, checker);
      const number = local && launcherNumber(local);
      if (number !== undefined && !Number.isFinite(number)) {
        return { line: toLine(source, expression), error: "unsupported launcher interpolation" };
      }
      body += number ?? slot;
    } else {
      const serialized = serializedSlot(value);
      if (serialized === undefined) {
        return { line: toLine(source, expression), error: "unsupported launcher interpolation" };
      }
      body += serialized;
    }
    const start = source.getLineAndCharacterOfPosition(previous).line;
    body += "\n".repeat(toLine(source, literal) - 1 - start) + literal.rawText;
    previous = literal.end;
  }
  return { line, body };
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
  const after = options.staged
    ? loadRatchetSources(root, [...files.keys()])
    : new Map<string, string>();
  const launcherScript = "./src/update/launcher.mjs";
  let launcherOffset = 0;
  const findings: string[] = [];
  using resources = new DisposableStack();
  let compiler: API | undefined;
  let playwrightDeclarations: string | undefined;
  let processTypes: (readonly [string, string])[] | undefined;
  let bash: Awaited<ReturnType<typeof shellScanner>> | undefined;
  using parser = createNativeTypeScriptParser({ cwd: root });
  const beforeNumber = numericImports(root, parser, base);
  const afterNumber = numericImports(root, parser, options.staged ? "" : undefined);
  async function scan(
    file: string,
    source: string,
    importedNumber: ReturnType<typeof numericImports>,
  ): Promise<TimeoutHit[]> {
    const js = jsSource.test(file);
    if (
      file !== launcherFile &&
      file !== costCacheFile &&
      !(file.startsWith("src/process/") && source.includes("performance")) &&
      !deadlineKeyword.test(source) &&
      !(js && (source.includes(publicationWait) || source.includes(publicationDeadline))) &&
      !((file.endsWith(".sh") || file === "Dockerfile") && /curl|wget/u.test(source)) &&
      !(js
        ? otherDirectDeadlineNames.some((name) => source.includes(name))
        : file.endsWith(".kt") && source.includes(kotlinDeadlineArgument))
    ) {
      return [];
    }
    if (!js) {
      const shell =
        file.endsWith(".sh") || file === "Dockerfile"
          ? (bash ??= await shellScanner(resources))
          : undefined;
      const args =
        shell && (file === "Dockerfile" ? dockerfileArguments(source, shell) : shell(source));
      return nativeTimeouts(file, source, args);
    }
    compiler ??= resources.use(
      new API({ cwd: root, tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable }),
    );
    const fileName = resolve(root, file);
    const input = [fileName, source] as const;
    const compilerOptions = {
      allowJs: true,
      experimentalDecorators: true,
      jsx: JsxEmit.Preserve,
      noResolve: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      moduleDetection: ModuleDetectionKind.Force,
    };
    using snapshot = compiler.createSnapshot({
      fileSystem: createFileSystem([input]),
      createPrograms: [
        { rootFiles: [fileName], compilerOptions: { ...compilerOptions, noLib: true } },
      ],
    });
    const [program] = snapshot.operation.createdPrograms;
    const parsed = program.getSourceFile(fileName);
    if (!parsed) {
      throw new Error(`Native TypeScript did not parse ${fileName}`);
    }
    const checker = program.getProject().checker;
    if (file === launcherFile) {
      const generated = residentLauncher(parsed, checker);
      if (generated && source === before.get(file)) {
        if (generated.body) {
          before.set(launcherScript, generated.body);
        }
      } else if (generated?.error) {
        findings.push(file + ":" + generated.line + " " + generated.error);
      } else if (generated?.body) {
        launcherOffset = generated.line - 1;
        after.set(launcherScript, generated.body);
        files.set(launcherScript, launcherScript);
      }
    }
    const diagnostic = file === launcherScript && program.getSyntacticDiagnostics()[0];
    if (diagnostic) {
      if (source === after.get(file)) {
        const line = parsed.getLineAndCharacterOfPosition(diagnostic.pos).line + 1;
        findings.push(
          launcherFile + ":" + (launcherOffset + line) + " unsupported launcher syntax",
        );
      }
      return [];
    }
    const usePlaywright = parsed.imports.some(
      (name) => ts.isStringLiteral(name) && /^(?:playwright|playwright-core)$/u.test(name.text),
    );
    using library = new DisposableStack();
    let typed: ReturnType<typeof snapshot.update> | undefined;
    function standardProgram() {
      if (!typed) {
        const definitions = (processTypes ??= ["globals", "process"].map((name) => {
          const path = join(
            dirname(createRequire(import.meta.url).resolve("@types/node/package.json")),
            name + ".d.ts",
          );
          return [path, readFileSync(path, "utf8")] as const;
        }));
        const sources = [input, ...definitions];
        if (usePlaywright) {
          sources.push([
            playwrightTypesPath,
            (playwrightDeclarations ??= readFileSync(playwrightTypesPath, "utf8")),
          ]);
        }
        typed = library.use(
          snapshot.update({
            fileSystem: createFileSystemWithLib(sources),
            createPrograms: [
              {
                rootFiles: sources.map(([path]) => path),
                compilerOptions: {
                  ...compilerOptions,
                  lib: ["lib.es5.d.ts"],
                  paths: usePlaywright
                    ? {
                        playwright: [playwrightTypesPath],
                        "playwright-core": [playwrightTypesPath],
                      }
                    : undefined,
                },
              },
            ],
          }),
        );
      }
      const standard = typed.operation.createdPrograms?.[0];
      if (!standard) {
        throw new Error(
          `Native TypeScript did not create the standard type program for ${fileName}`,
        );
      }
      return standard;
    }
    const standardTypes = () => standardProgram().getProject().checker;
    return fixedTimeouts(
      parsed,
      checker,
      file,
      standardTypes,
      importedNumber,
      usePlaywright
        ? {
            checker: standardTypes(),
            declarations: standardProgram().getSourceFile(playwrightTypesPath)!,
          }
        : undefined,
    );
  }
  const modules = new Map<string, Set<string>>();
  for (const [file, previous] of files) {
    const path = join(root, file);
    if (!after.has(file) && !options.staged && !lstatSync(path).isFile()) {
      continue;
    }
    const source = after.get(file) ?? readFileSync(path, "utf8");
    after.set(file, source);
    if (!isNumericModulePath(file)) {
      continue;
    }
    const values = numericExports(parser, file, source);
    if (!values.size) {
      continue;
    }
    const prior = previous === file && before.get(file);
    const old = prior ? numericExports(parser, file, prior) : undefined;
    for (const [name, value] of values) {
      if (old?.get(name) === value) {
        continue;
      }
      for (const id of [file, file.replace(/([.][cm]?)ts$/u, "$1js")]) {
        const names = modules.get(id) ?? new Set<string>();
        names.add(name);
        modules.set(id, names);
      }
    }
  }
  for (const [file, source] of unchangedNumericImporters(
    root,
    options.staged,
    files,
    modules,
    parser,
  )) {
    files.set(file, file);
    after.set(file, source);
    before.set(file, source);
  }
  for (const [file, previous] of files) {
    const source = after.get(file);
    if (source === undefined) {
      continue;
    }
    const hits = await scan(file, source, afterNumber);
    if (!hits.length && (file !== launcherFile || !after.has(launcherScript))) {
      continue;
    }
    const prior = previous && before.get(previous);
    const existing = previous && prior ? await scan(previous, prior, beforeNumber) : [];
    const allowances = new Map<string, { fixed: number; capped: number }>();
    function identities(hit: TimeoutHit) {
      const owners = hit.consumers ?? [{ api: undefined, advisory: Boolean(hit.advisory) }];
      return owners.map(
        ({ api: owner, advisory }) =>
          [
            JSON.stringify([advisory, hit.amount, hit.api, hit.api ? undefined : hit.label, owner]),
            advisory,
          ] as const,
      );
    }
    for (const priorHit of existing) {
      for (const [key] of identities(priorHit)) {
        const counts = allowances.get(key) ?? { fixed: 0, capped: 0 };
        counts[priorHit.capped ? "capped" : "fixed"]++;
        allowances.set(key, counts);
      }
    }
    const unchanged = new Set<TimeoutHit>();
    if (existing.some((hit) => hit.capped)) {
      const site = (hit: TimeoutHit) =>
        JSON.stringify([hit.caller, hit.label, hit.api, hit.consumers, Boolean(hit.advisory)]);
      const priorBySite = Map.groupBy(existing.toReversed(), site);
      for (const hit of hits) {
        const priorHit = priorBySite.get(site(hit))?.pop();
        if (priorHit && !priorHit.capped && !hit.capped) {
          unchanged.add(hit);
        }
      }
    }
    const priority = (hit: TimeoutHit) => (hit.capped ? 2 : unchanged.has(hit) ? 0 : 1);
    const unmatched = new Map<TimeoutHit, boolean>();
    for (const hit of hits.toSorted((a, b) => priority(a) - priority(b))) {
      let advisory: boolean | undefined;
      for (const [key, soft] of identities(hit)) {
        const counts = allowances.get(key);
        const kind = hit.capped && counts?.capped ? "capped" : "fixed";
        if (counts?.[kind]) {
          counts[kind]--;
        } else {
          advisory = (advisory ?? true) && soft;
        }
      }
      if (advisory !== undefined) {
        unmatched.set(hit, advisory);
      }
    }
    for (const hit of hits) {
      const advisory = unmatched.get(hit);
      if (advisory !== undefined) {
        const location =
          file === launcherScript
            ? launcherFile + ":" + (launcherOffset + hit.line)
            : file + ":" + hit.line;
        const message = location + " fixed " + hit.label;
        if (advisory) {
          onAdvisory?.(message);
        } else {
          findings.push(message);
        }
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
