import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { parse } from "@babel/parser";
import traverse, { type Scope } from "@babel/traverse";
import * as t from "@babel/types";
import { isTimeoutTestHarness } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";

const OUTPUT = "docs/reference/operation-timeouts.json";
const SCRIPT = "scripts/generate-operation-timeout-catalog.mts";
const CHANNEL_SCHEMAS = "src/config/bundled-channel-config-metadata.generated.ts";
const CORE_SCHEMA = "src/config/zod-schema.ts";
const JS = /\.[cm]?[jt]sx?$/u;
const UNIT_NAME = /(?:timeout|deadline|shutdownGrace)/iu;
const ENV = /^OPENCLAW_[A-Z0-9_]*(?:TIMEOUT|DEADLINE|SHUTDOWN_GRACE)[A-Z0-9_]*$/u;
const KEY = /^[a-zA-Z][a-zA-Z0-9._-]*$/u;
type Source = { file: string; text: string };
type Unit = "ms" | "s" | "duration" | "unspecified";
type Fallback = number | string;
type Surface =
  | "operation"
  | "ui"
  | "apple-shared"
  | "ios"
  | "watchos"
  | "macos"
  | "desktop"
  | "omarchy"
  | "rust-native"
  | "android"
  | "wear"
  | "env"
  | "config"
  | "flag"
  | "family"
  | "browser storage"
  | "build argument"
  | "service"
  | "environment operation";
type Entry = {
  surface: Surface;
  key: string;
  unit: Unit;
  fallback: Fallback;
  maximum?: number;
  locations: string[];
};
type Add = (
  surface: Surface,
  key: string,
  unit: Unit,
  fallback: Fallback,
  line: number,
  maximum?: number,
) => void;
const KEYED_CALL =
  /^(?:resolve(?:Package(?:Lifecycle)?|Ui(?:Request)?)?Timeout(?:Ms|Seconds)|resolveVideoOperationTimeoutMs|configuredUiTimeoutMs|workerTimeout|OperationRetryWindow|PageRetryWindow)$/u;
const runtime = "runtime-dependent";
const delegated = "set by caller or enclosing policy";

function eligible(file: string) {
  if (file === CHANNEL_SCHEMAS) {
    return true;
  }
  return (
    file !== SCRIPT &&
    !isTimeoutTestHarness(file) &&
    !/(?:^|\/)(?:\.|docs\/|examples\/|contributing\/|vendor\/|ThirdParty\/|generated\/)|\.(?:generated|d)\./u.test(
      file,
    ) &&
    (file === "Dockerfile" ||
      file === "apps/linux/omarchy/bridge.cpp" ||
      JS.test(file) ||
      /\.(?:kt|swift|rs|go|py|sh|ps1|ya?ml|service)$|\/openclaw\.plugin\.json$|^ui\/index\.html$/u.test(
        file,
      ))
  );
}
function unitOf(name: string): Unit {
  if (/millis|(?:_ms|Ms)\b|<ms>/iu.test(name)) {
    return "ms";
  }
  if (/second|secs?\b|<s>/iu.test(name)) {
    return "s";
  }
  return /<duration>/iu.test(name) ? "duration" : "unspecified";
}
function literal(node: t.Node | null | undefined) {
  return t.isStringLiteral(node) ? node.value : t.isIdentifier(node) ? node.name : undefined;
}
function constantInitializer(node: t.Node, scope: Scope) {
  if (!t.isIdentifier(node)) {
    return undefined;
  }
  const binding = scope.getBinding(node.name);
  if (binding?.constant && binding.kind === "const" && binding.path.isVariableDeclarator()) {
    return { node: binding.path.node.init, scope: binding.path.scope };
  }
  return undefined;
}
function simple(
  node: t.Node | null | undefined,
  scope: Scope,
  depth = 0,
): string | number | undefined {
  if (!node || depth > 12) {
    return undefined;
  }
  const next = (n: t.Node | null | undefined) => simple(n, scope, depth + 1);
  if (t.isNumericLiteral(node) || t.isStringLiteral(node)) {
    return node.value;
  }
  if (
    t.isTSAsExpression(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSNonNullExpression(node)
  ) {
    return next(node.expression);
  }
  if (t.isTemplateLiteral(node) && !node.expressions.length) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  const binding = constantInitializer(node, scope);
  if (binding) {
    return simple(binding.node, binding.scope, depth + 1);
  }
  if (t.isMemberExpression(node)) {
    const ref = constantInitializer(node.object, scope);
    const obj = ref?.node && t.isTSAsExpression(ref.node) ? ref.node.expression : ref?.node;
    const key = node.computed ? next(node.property) : literal(node.property);
    if (
      !ref ||
      !t.isObjectExpression(obj) ||
      typeof key !== "string" ||
      obj.properties.some((p) => !t.isObjectProperty(p) || p.computed)
    ) {
      return undefined;
    }
    const p = obj.properties.findLast(
      (prop) => t.isObjectProperty(prop) && literal(prop.key) === key,
    );
    if (t.isObjectProperty(p)) {
      return simple(p.value, ref.scope, depth + 1);
    }
  }
  if (t.isBinaryExpression(node)) {
    const a = next(node.left),
      b = next(node.right);
    if (typeof a !== "number" || typeof b !== "number") {
      return undefined;
    }
    switch (node.operator) {
      case "+":
        return a + b;
      case "-":
        return a - b;
      case "*":
        return a * b;
      case "/":
        return b === 0 ? undefined : a / b;
      default:
        return undefined;
    }
  }
  if (t.isUnaryExpression(node) && node.operator === "-") {
    const v = next(node.argument);
    if (typeof v === "number") {
      return -v;
    }
  }
  return undefined;
}
function describeFallback(node: t.Node | null | undefined, scope: Scope): Fallback {
  const value = simple(node, scope);
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value)) {
    return Number(value);
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?(?:ms|s|m|h|d)$/u.test(value)) {
    return value;
  }
  if (t.isIdentifier(node) && node.name !== "undefined") {
    return "symbol: " + node.name;
  }
  if (
    t.isCallExpression(node) &&
    t.isIdentifier(node.callee, { name: "String" }) &&
    node.arguments.length === 1
  ) {
    return describeFallback(node.arguments[0], scope);
  }
  if (
    t.isBinaryExpression(node, { operator: "/" }) &&
    t.isIdentifier(node.left) &&
    simple(node.right, scope) === 1000
  ) {
    return "symbol: " + node.left.name + " (divided by 1000)";
  }
  if (t.isConditionalExpression(node) || t.isLogicalExpression(node)) {
    return "conditional";
  }
  return node ? runtime : delegated;
}
function imported(
  node: t.Node,
  scope: Scope,
  file: string,
  depth = 0,
): { name: string; module: string } | undefined {
  if (depth > 6) {
    return undefined;
  }
  const ns =
    t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.object)
      ? node.object
      : undefined;
  const id = ns ?? node;
  if (!t.isIdentifier(id)) {
    return undefined;
  }
  const path = scope.getBinding(id.name)?.path;
  if (path?.isImportSpecifier() || (ns && path?.isImportNamespaceSpecifier())) {
    const decl = path.parent;
    const name = path.isImportSpecifier()
      ? literal(path.node.imported)
      : t.isMemberExpression(node)
        ? literal(node.property)
        : undefined;
    if (t.isImportDeclaration(decl) && name) {
      let module = decl.source.value;
      if (module.startsWith(".")) {
        module = posix.join(posix.dirname(file), module);
      }
      return { name, module: module.replace(/\.(?:ts|js)$/u, "") };
    }
  }
  const binding = constantInitializer(id, scope);
  if (ns && t.isMemberExpression(node) && t.isAwaitExpression(binding?.node)) {
    const call = binding.node.argument;
    const source = t.isImportExpression(call) ? call.source : undefined;
    const name = literal(node.property);
    if (name && t.isStringLiteral(source) && source.value.startsWith(".")) {
      return {
        name,
        module: posix.join(posix.dirname(file), source.value).replace(/\.(?:ts|js)$/u, ""),
      };
    }
  }
  if (!ns && binding?.node) {
    return imported(binding.node, binding.scope, file, depth + 1);
  }
  if (path?.isFunctionDeclaration()) {
    return { name: id.name, module: file.replace(/\.ts$/u, "") };
  }
  return undefined;
}
const owners = new Map<string, Surface>([
  ["src/config/timeout-defaults", "operation"],
  ["openclaw/plugin-sdk/time-runtime", "operation"],
  ["openclaw/plugin-sdk/video-generation", "operation"],
  ["packages/normalization-core/src/timeout-defaults", "operation"],
  ["@openclaw/normalization-core/timeout-defaults", "operation"],
  ...(
    [
      "node-runtime-env.mjs",
      "scripts/lib/record-shared.mjs",
      "scripts/lib/plain-gh.mjs",
      "scripts/lib/tooling-dependencies.mjs",
      "scripts/lib/managed-cleanup-handoff.mts",
      "scripts/lib/managed-child-process.mts",
      "scripts/gateway-publication-notify.mjs",
      "scripts/github/mobile-store-release-notify.mjs",
      "scripts/lib/android-release-signing-process.mjs",
    ] as const
  ).map((name) => [name, "environment operation"] as const),
  ["scripts/lib/package-lifecycle-marker.mjs", "environment operation"],
  ["skills/create-template/scripts/inventory.mjs", "environment operation"],
  [
    "extensions/knowledge/skills/knowledge-source-ingest/scripts/ingest-options.mjs",
    "environment operation",
  ],
  ["ui/src/lib/ui-timeouts", "ui"],
  ["ui/public/sw.js", "ui"],
  ["ui/src/lib/operation-retry-window", "ui"],
  ["ui/src/pages/page-retry-window", "ui"],
]);
type ReadSource = (file: string) => string | undefined;
type FindNumber = (module: string, name: string) => number | undefined;

function numericExports(read: ReadSource): FindNumber {
  const cache = new Map<string, number | undefined>();
  const find: FindNumber = (specifier, name) => {
    let module = specifier;
    const id = module + "#" + name;
    if (cache.has(id)) {
      return cache.get(id);
    }
    cache.set(id, undefined);
    if (module.startsWith("@openclaw/")) {
      const [pkg, subpath = "index"] = module.slice("@openclaw/".length).split("/");
      module = "packages/" + pkg + "/src/" + subpath;
    }
    if (module.startsWith("openclaw/plugin-sdk/")) {
      module = "src/plugin-sdk/" + module.slice("openclaw/plugin-sdk/".length);
    }
    const candidates = JS.test(module)
      ? [module]
      : [module + ".ts", module + ".js", module + ".tsx"];
    for (const file of candidates) {
      const text = read(file);
      if (!text) {
        continue;
      }
      const ast = parse(text, {
        sourceType: "unambiguous",
        plugins: [
          "typescript",
          ...(file.endsWith("x") ? ["jsx" as const] : []),
          "decorators-legacy",
        ],
      });
      let result: number | undefined;
      traverse(ast, {
        Program(path) {
          for (const stmt of path.node.body) {
            if (!t.isExportNamedDeclaration(stmt)) {
              continue;
            }
            if (t.isVariableDeclaration(stmt.declaration, { kind: "const" })) {
              const decl = stmt.declaration.declarations.find((d) =>
                t.isIdentifier(d.id, { name }),
              );
              const v = simple(decl?.init, path.scope);
              if (typeof v === "number" && Number.isFinite(v)) {
                result = v;
              }
            }
            const spec = stmt.specifiers.find(
              (x) => t.isExportSpecifier(x) && literal(x.exported) === name,
            );
            if (!t.isExportSpecifier(spec)) {
              continue;
            }
            if (stmt.source?.value.startsWith(".")) {
              const target = posix
                .join(posix.dirname(file), stmt.source.value)
                .replace(/\.(?:ts|js)$/u, "");
              const sourceName = literal(spec.local);
              if (sourceName) {
                result = find(target, sourceName);
              }
            } else if (!stmt.source) {
              const v = simple(spec.local, path.scope);
              if (typeof v === "number" && Number.isFinite(v)) {
                result = v;
              }
            }
          }
          path.stop();
        },
      });
      cache.set(id, result);
      return result;
    }
    return undefined;
  };
  return find;
}

function js(source: Source, add: Add, findNumber: FindNumber) {
  const { file, text } = source;
  const readFallback = (node: t.Node | undefined, scope: Scope): Fallback => {
    if (
      t.isCallExpression(node) &&
      t.isIdentifier(node.callee, { name: "String" }) &&
      node.arguments.length === 1
    ) {
      return readFallback(node.arguments[0], scope);
    }
    const value = describeFallback(node, scope);
    if (typeof value !== "string" || !value.startsWith("symbol: ") || !node) {
      return value;
    }
    const division =
      t.isBinaryExpression(node, { operator: "/" }) && simple(node.right, scope) === 1000;
    const symbol = division && t.isBinaryExpression(node) ? node.left : node;
    const ref = imported(symbol, scope, file);
    const resolved = ref ? findNumber(ref.module, ref.name) : undefined;
    return resolved === undefined ? value : resolved / (division ? 1000 : 1);
  };
  const ast = parse(text, {
    sourceType: "unambiguous",
    plugins: ["typescript", ...(file.endsWith("x") ? ["jsx" as const] : []), "decorators-legacy"],
    allowReturnOutsideFunction: true,
  });
  traverse(ast, {
    "CallExpression|NewExpression"(path) {
      const node = path.node;
      if (!t.isCallExpression(node) && !t.isNewExpression(node)) {
        return;
      }
      const { scope } = path;
      const [keyNode, valueNode, defaultNode] = node.arguments;
      const line = node.loc!.start.line;
      const target = imported(node.callee, scope, file);
      const surface = target && owners.get(target.module);
      const owner =
        surface === "operation" && file.startsWith("apps/linux/scripts/")
          ? "environment operation"
          : surface;
      if (target && owner && KEYED_CALL.test(target.name)) {
        const unit = target.name.endsWith("Seconds") ? "s" : "ms";
        const parent = path.parent;
        const bound =
          t.isCallExpression(parent) &&
          t.matchesPattern(parent.callee, "Math.min") &&
          !scope.getBinding("Math") &&
          parent.arguments.length === 2
            ? readFallback(
                parent.arguments.find((arg) => arg !== node),
                scope,
              )
            : undefined;
        const maximum = typeof bound === "number" ? bound : undefined;
        const record = (
          keyExpr: t.Node | undefined,
          val: t.Node | undefined,
          caller: Scope,
          at: number,
        ) => {
          const key = simple(keyExpr, caller);
          if (typeof key !== "string" || !KEY.test(key)) {
            return;
          }
          const value = target.name.endsWith("RetryWindow")
            ? "retry policy (no fixed elapsed deadline)"
            : readFallback(val, caller);
          add(
            owner,
            key,
            unit,
            value === 0 || value === -1
              ? "sentinel: " + value + " (caller-defined behavior)"
              : value,
            at,
            maximum,
          );
        };
        record(keyNode, valueNode, scope, line);
        if (t.isIdentifier(keyNode) && scope.getBinding(keyNode.name)?.kind === "param") {
          const fn = path.getFunctionParent();
          if (fn?.isFunctionDeclaration() && fn.node.id && !KEYED_CALL.test(fn.node.id.name)) {
            const k = fn.node.params.findIndex((p) => t.isIdentifier(p, { name: keyNode.name }));
            const v = fn.node.params.findIndex(
              (p) => t.isIdentifier(valueNode) && t.isIdentifier(p, { name: valueNode.name }),
            );
            for (const ref of fn.parentPath.scope.getBinding(fn.node.id.name)?.referencePaths ??
              []) {
              if (
                k < 0 ||
                !ref.parentPath.isCallExpression() ||
                ref.parentPath.node.callee !== ref.node
              ) {
                continue;
              }
              const call = ref.parentPath;
              if (v >= 0) {
                record(
                  call.node.arguments[k],
                  call.node.arguments[v],
                  call.scope,
                  call.node.loc!.start.line,
                );
              } else {
                const key = simple(call.node.arguments[k], call.scope);
                if (typeof key === "string" && KEY.test(key)) {
                  add(
                    owner,
                    key,
                    unit,
                    readFallback(valueNode, scope),
                    call.node.loc!.start.line,
                    maximum,
                  );
                }
              }
            }
          }
        }
      }
      if (
        t.isMemberExpression(node.callee) &&
        ["option", "requiredOption"].includes(literal(node.callee.property) ?? "") &&
        t.isStringLiteral(keyNode)
      ) {
        const flag = keyNode.value.match(/--[\w-]+/u)?.[0];
        if (!flag || !UNIT_NAME.test(flag) || !/<[^>]+>|\[[^\]]+\]/u.test(keyNode.value)) {
          return;
        }
        let chain = node.callee.object;
        let command = "";
        while (t.isCallExpression(chain) && t.isMemberExpression(chain.callee)) {
          if (
            literal(chain.callee.property) === "command" &&
            t.isStringLiteral(chain.arguments[0])
          ) {
            command = chain.arguments[0].value.split(/[ <[]/u)[0]!;
            break;
          }
          chain = chain.callee.object;
        }
        const unit = unitOf(
          keyNode.value + " " + (t.isStringLiteral(valueNode) ? valueNode.value : ""),
        );
        const outer =
          t.isCallExpression(defaultNode) && t.isIdentifier(defaultNode.callee, { name: "String" })
            ? defaultNode.arguments[0]
            : defaultNode;
        const ref = t.isCallExpression(outer) ? imported(outer.callee, scope, file) : undefined;
        const key =
          ref && owners.has(ref.module) && KEYED_CALL.test(ref.name) && t.isCallExpression(outer)
            ? simple(outer.arguments[0], scope)
            : undefined;
        add(
          "flag",
          (command ? command + " " : "") + flag,
          unit,
          typeof key === "string" ? "operation: " + key : readFallback(defaultNode, scope),
          line,
        );
      }
      if (
        t.isStringLiteral(keyNode) &&
        ENV.test(keyNode.value) &&
        target &&
        ((target.module === "scripts/frv.mjs" && target.name === "configuredTimeout") ||
          (target.module === "scripts/package-openclaw-for-docker.mts" &&
            target.name === "resolveTimeoutMs"))
      ) {
        add("env", keyNode.value, "ms", readFallback(valueNode, scope), line);
      }
    },
    "MemberExpression|OptionalMemberExpression"(p) {
      const n = p.node;
      if (!t.isMemberExpression(n) && !t.isOptionalMemberExpression(n)) {
        return;
      }
      const parts: string[] = [];
      let parent: t.Node = n;
      while (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) {
        const prop =
          !parent.computed || t.isStringLiteral(parent.property)
            ? literal(parent.property)
            : undefined;
        if (!prop) {
          break;
        }
        parts.unshift(prop);
        parent = parent.object;
      }
      if (t.isIdentifier(parent)) {
        parts.unshift(parent.name);
      }
      const root = parts.findLastIndex((x) => x === "cfg" || x === "config");
      const field = parts.slice(root + 1);
      if (
        root >= 0 &&
        [
          "agents",
          "tools",
          "gateway",
          "channels",
          "plugins",
          "models",
          "session",
          "media",
          "commands",
          "cron",
          "browser",
          "talk",
          "secrets",
        ].includes(field[0]!) &&
        UNIT_NAME.test(field.at(-1)!)
      ) {
        const d =
          t.isLogicalExpression(p.parent, { operator: "??" }) && p.parent.left === n
            ? p.parent.right
            : undefined;
        const ref = d && t.isCallExpression(d) ? imported(d.callee, p.scope, file) : undefined;
        const key =
          ref && owners.has(ref.module) && KEYED_CALL.test(ref.name) && t.isCallExpression(d)
            ? simple(d.arguments[0], p.scope)
            : undefined;
        add(
          "config",
          field.join("."),
          unitOf(field.at(-1)!),
          typeof key === "string" ? "operation: " + key : readFallback(d, p.scope),
          n.loc!.start.line,
        );
      }
      const name = literal(n.property);
      if (!name || !ENV.test(name) || (n.computed && !t.isStringLiteral(n.property))) {
        return;
      }
      const obj = n.object;
      if (
        !(
          t.isIdentifier(obj, { name: "env" }) ||
          ((t.isMemberExpression(obj) || t.isOptionalMemberExpression(obj)) &&
            literal(obj.property) === "env")
        )
      ) {
        return;
      }
      const def =
        t.isLogicalExpression(p.parent) && p.parent.left === n ? p.parent.right : undefined;
      add(
        "env",
        name,
        name === "OPENCLAW_MANTIS_CRABBOX_IDLE_TIMEOUT" ? "duration" : unitOf(name),
        readFallback(def, p.scope),
        n.loc!.start.line,
      );
    },
    ObjectProperty(p) {
      const property = literal(p.node.key);
      if (
        (file === "src/daemon/systemd-unit.ts" &&
          /^Service\.Timeout(?:Start|Stop)Sec$/u.test(property ?? "")) ||
        (file === "src/daemon/launchd-plist.ts" && property === "ExitTimeOut")
      ) {
        add(
          "service",
          (file.includes("systemd") ? "systemd." : "launchd.") + property,
          "s",
          readFallback(p.node.value, p.scope),
          p.node.loc!.start.line,
        );
      }
      if (!/^src\/config\/schema\.(?:help|labels)[.\w-]*\.ts$/u.test(file)) {
        return;
      }
      const key = literal(p.node.key);
      if (
        key?.includes(".") &&
        !key.startsWith("timeouts.") &&
        UNIT_NAME.test(key) &&
        t.isStringLiteral(p.node.value)
      ) {
        add(
          "config",
          key,
          unitOf(key.split(".").at(-1)!) !== "unspecified"
            ? unitOf(key.split(".").at(-1)!)
            : unitOf(p.node.value.value),
          delegated,
          p.node.loc!.start.line,
        );
      }
    },
  });
}

type Schema = {
  properties?: Record<string, Schema>;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  items?: Schema;
  additionalProperties?: Schema | boolean;
  default?: unknown;
  description?: string;
  pattern?: string;
};
function schemaControls(schema: Schema | undefined, prefix: string, add: Add, line = 0) {
  if (!schema) {
    return;
  }
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    const key = prefix ? prefix + "." + name : name;
    if (UNIT_NAME.test(name) && !/timeouts$/iu.test(name)) {
      add(
        "config",
        key,
        unitOf(name) !== "unspecified"
          ? unitOf(name)
          : child.pattern?.includes("ms|s|m|h")
            ? "duration"
            : unitOf(child.description ?? ""),
        typeof child.default === "number" ? child.default : "no default declared in schema",
        line,
      );
    }
    if (
      key === "plugins.entries.*.hooks.timeouts" &&
      typeof child.additionalProperties === "object"
    ) {
      add("config", key + ".*", "ms", "no default declared in schema", line);
    }
    schemaControls(child, key, add, line);
  }
  for (const member of [
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.allOf ?? []),
  ]) {
    schemaControls(member, prefix, add, line);
  }
  schemaControls(schema.items, prefix + ".*", add, line);
  if (typeof schema.additionalProperties === "object") {
    schemaControls(schema.additionalProperties, prefix + ".*", add, line);
  }
}
function manifest(text: string, add: Add) {
  const m: {
    id: string;
    configSchema?: Schema;
    channelConfigs?: Record<string, { schema?: Schema }>;
  } = JSON.parse(text);
  schemaControls(m.configSchema, "plugins.entries." + m.id + ".config", add);
  for (const [id, v] of Object.entries(m.channelConfigs ?? {})) {
    schemaControls(v.schema, "channels." + id, add);
  }
}
function bundledChannelSchemas(text: string, add: Add) {
  const program = parse(text, { sourceType: "module", plugins: ["typescript"] }).program;
  for (const statement of program.body) {
    if (!t.isVariableDeclaration(statement)) {
      continue;
    }
    for (const { id, init } of statement.declarations) {
      if (
        !t.isIdentifier(id, { name: "loadPackedChannelRows" }) ||
        !t.isArrowFunctionExpression(init) ||
        !t.isArrayExpression(init.body)
      ) {
        continue;
      }
      for (const row of init.body.elements) {
        if (!t.isArrayExpression(row) || !row.elements.every((x) => t.isStringLiteral(x))) {
          throw new Error("Unsupported channel schema row in " + CHANNEL_SCHEMAS);
        }
        const { channelId, schema }: { channelId: string; schema: Schema } = JSON.parse(
          row.elements.map((x) => x.value).join(""),
        );
        schemaControls(schema, "channels." + channelId, add, row.loc!.start.line);
      }
      return;
    }
  }
  throw new Error("Unsupported channel schema format in " + CHANNEL_SCHEMAS);
}
function atom(raw: string): Fallback {
  const clean = raw.trim().replace(/^default:\s*/u, "");
  if (/^-?\d[\d_]*(?:\.\d+)?L?$/u.test(clean)) {
    return Number(clean.replaceAll("_", "").replace(/L$/u, ""));
  }
  if (clean === "null" || clean === "") {
    return delegated;
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_.]*$/u.test(clean)) {
    return "symbol: " + clean;
  }
  return clean.includes("?") ? "conditional" : runtime;
}
function argumentsAt(text: string, offset: number): string[] {
  let i = offset;
  const args: string[] = [];
  let start = i,
    depth = 0,
    quote = "";
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ")" && !depth) {
      args.push(text.slice(start, i).trim());
      return args;
    } else if (ch === "," && !depth) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    } else if ("([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch)) {
      depth--;
    }
  }
  return [];
}
function maskRustTestItems(input: string) {
  let text = input;
  const item =
    /#\[(?:cfg\(test\)|(?:tokio::)?test(?:\([^\]]*\))?)\]\s*(?:(?:async\s+)?fn|mod)\s+\w+[^;{]*\{/gu;
  let m: RegExpExecArray | null;
  while ((m = item.exec(text)) !== null) {
    const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|[{}]/gu;
    tokens.lastIndex = item.lastIndex;
    let depth = 1,
      token;
    while (depth && (token = tokens.exec(text)) !== null) {
      if (token[0] === "{") {
        depth++;
      } else if (token[0] === "}") {
        depth--;
      }
    }
    const end = depth ? text.length : tokens.lastIndex;
    text =
      text.slice(0, m.index) + text.slice(m.index, end).replace(/[^\n]/gu, " ") + text.slice(end);
    item.lastIndex = end;
  }
  return text;
}
function native({ file, text: source }: Source, add: Add) {
  let text = source;
  const apple: Surface = file.startsWith("apps/macos/")
    ? "macos"
    : file.startsWith("apps/ios/WatchApp/")
      ? "watchos"
      : file.startsWith("apps/ios/")
        ? "ios"
        : "apple-shared";
  if (file.endsWith(".rs")) {
    text = maskRustTestItems(text);
  }
  const line = (i: number) => text.slice(0, i).split("\n").length;
  if (
    file.endsWith(".swift") ||
    file.endsWith(".rs") ||
    file === "apps/linux/omarchy/bridge.cpp" ||
    file === "apps/linux/omarchy/bridge.py"
  ) {
    const api = file.endsWith(".swift")
      ? /\b((?:NativeTimeouts|AppTimeouts|OpenClawNativeTimeoutDefaults|timeouts)\s*\.(?:milliseconds|seconds|rpc|overrideMilliseconds)|timeouts\s*\.probeWindow|OpenClawChatGatewayRequest)\(\s*/gu
      : file.endsWith(".rs")
        ? /\b(?:openclaw_gateway_client|crate)::(operation_timeout|configured_timeout_ms|configured_timeout)\(\s*/gu
        : file.endsWith(".py")
          ? /\b(TIMEOUTS\.get)\(\s*/gu
          : /\b(timeoutMs)\(\s*/gu;
    for (const m of text.matchAll(api)) {
      if (/^\s*(?:\/\/|#|\*)/u.test(text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index))) {
        continue;
      }
      const args = argumentsAt(text, m.index + m[0].length);
      const chat = m[1] === "OpenClawChatGatewayRequest";
      if (chat && args.some((a) => a.startsWith("timeoutMs:"))) {
        continue;
      }
      const key = args[0]?.match(chat ? /^method:\s*"([\w.-]+)"$/u : /^"([\w.-]+)"$/u)?.[1];
      if (key) {
        const value = chat
          ? args
              .find((a) => a.startsWith("defaultTimeoutMs:"))
              ?.replace(/^defaultTimeoutMs:\s*/u, "")
          : args[1];
        const valueUnit = /\.(?:seconds|probeWindow)$/u.test(m[1]!) ? "s" : "ms";
        const val =
          chat && !value
            ? atom(text.match(/defaultTimeoutMs:\s*Int\s*=\s*([\d_]+)/u)?.[1] ?? "defaultTimeoutMs")
            : m[1]!.endsWith(".overrideMilliseconds")
              ? delegated
              : atom(value ?? "");
        add(
          file.endsWith(".swift")
            ? apple
            : file.endsWith(".cpp") || file.endsWith(".py")
              ? "omarchy"
              : file.startsWith("apps/linux/")
                ? "desktop"
                : "rust-native",
          (chat ? "chat.rpc." : "") + key,
          valueUnit,
          val,
          line(m.index),
        );
      } else if (file.endsWith(".swift") && args[0]?.includes("\\(")) {
        const family = args[0].replace(/^"|"$/gu, "").replace(/\\\(\w+\)/gu, "{parameter}");
        if (/^[\w.{}-]+$/u.test(family)) {
          add(
            "family",
            family,
            m[1]!.endsWith(".seconds") ? "s" : "ms",
            atom(args[1] ?? ""),
            line(m.index),
          );
        }
      }
    }
  }
  if (file.includes("/OpenClawMacCLI/")) {
    for (const m of text.matchAll(/\btimeoutOverride\("([\w.-]+)"\)\s*\?\?\s*([\d_]+)/gu)) {
      add(apple, m[1]!, "ms", atom(m[2]!), line(m.index));
    }
  }
  if (file.endsWith("/RealtimeTalkRelaySession.swift")) {
    const budget = text.match(
      /NativeTimeouts\.milliseconds\(method,\s*default:\s*([\d_]+)\)/u,
    )?.[1];
    if (budget) {
      for (const m of text.matchAll(/self\.requestJSON\(\s*method:\s*"([\w.-]+)"/gu)) {
        add(apple, m[1]!, "ms", atom(budget), line(m.index));
      }
    }
  }
  if (file.endsWith("/OperationTimeout.kt")) {
    const watch = new Set(
      text
        .match(/private val watchKeys = setOf\(([^)]*)\)/u)?.[1]
        ?.match(/(?<=OperationTimeout\.)\w+/gu),
    );
    for (const m of text.matchAll(/^ {2}([A-Z]\w+)\(([^,()]+)(?:,[^\n]*)?\),$/gmu)) {
      const id = m[1]!;
      add(
        watch.has(id) ? "wear" : "android",
        id[0]!.toLowerCase() + id.slice(1),
        "ms",
        atom(m[2]!),
        line(m.index),
      );
    }
  }
  if (file.endsWith(".sh") || file.endsWith(".ps1")) {
    for (const m of text.matchAll(/\$\((?:mac_app_poll_deadline|poll_deadline_ms) ([\w.-]+)\)/gu)) {
      add(
        "environment operation",
        m[1]!,
        "ms",
        "polling policy (no fixed elapsed deadline)",
        line(m.index),
      );
    }
    const calls =
      /(?:\$\(|^[\t ]*|\bGet-InstallerTimeoutMs\s+)(?:(?:(?:openclaw|installer|stage|mac_app)_)?timeout_(ms|seconds)\s+)?["']?([a-z][\w-]*\.[\w.-]+)["']?\s+([^\s)]+)/gmu;
    for (const m of text.matchAll(calls)) {
      if (!m[1] && !m[0].startsWith("Get-InstallerTimeoutMs")) {
        continue;
      }
      const unit = m[1] === "seconds" ? "s" : "ms";
      const variable = text.slice(0, m.index).match(/\$\{(OPENCLAW_[A-Z0-9_]+):-$/u)?.[1];
      if (variable && ENV.test(variable)) {
        add("env", variable, unit, "operation: " + m[2], line(m.index));
      }
      add("environment operation", m[2]!, unit, atom(m[3]!), line(m.index));
    }
  }
  if (file.endsWith(".sh")) {
    for (const m of text.matchAll(/\$\{(OPENCLAW_[A-Z0-9_]+):-\}/gu)) {
      if (ENV.test(m[1]!) && unitOf(m[1]!) !== "unspecified") {
        add("env", m[1]!, unitOf(m[1]!), delegated, line(m.index));
      }
    }
  }
  if (/\.(?:sh|ya?ml|service)$/u.test(file)) {
    for (const m of text.matchAll(/\$\{(OPENCLAW_[A-Z0-9_]+):-([0-9]+(?:ms|s|m|h)?)\}/gu)) {
      if (!ENV.test(m[1]!)) {
        continue;
      }
      const val = m[2]!.match(/^(\d+)(ms|s|m|h)?$/u)!;
      const unit = val[2];
      add(
        "env",
        m[1]!,
        unit === "ms" ? "ms" : unit ? "s" : unitOf(m[1]!),
        Number(val[1]) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1),
        line(m.index),
      );
    }
  }
  if (file === "scripts/docs-i18n/translator.go") {
    const vars = new Map(
      Array.from(text.matchAll(/(\w+)\s*=\s*"(OPENCLAW_\w+)"/gu), (m) => [m[1], m[2]]),
    );
    const values = new Map(
      Array.from(text.matchAll(/(\w+)\s*=\s*(\d+)\s*\*\s*time\.(Minute|Second)\b/gu), (m) => [
        m[1],
        Number(m[2]) * (m[3] === "Minute" ? 60 : 1),
      ]),
    );
    for (const m of text.matchAll(/return docsI18nDuration\((\w+), (\w+)\)/gu)) {
      const name = vars.get(m[1]);
      if (name) {
        add("env", name, "s", values.get(m[2]) ?? runtime, line(m.index));
      }
    }
  }
  if (file === "ui/index.html") {
    for (const m of text.matchAll(/\bdeadlineFor\("(ui\.[\w.-]+)",\s*(\w+)\)/gu)) {
      add("ui", m[1]!, "ms", atom(m[2]!), line(m.index));
    }
  }
}

export function buildTimeoutCatalog(
  sources: Iterable<Source>,
  coreSchema?: Schema,
  readSource?: ReadSource,
): Entry[] {
  if (!readSource) {
    const files = new Map(Array.from(sources, (s) => [s.file, s] as const));
    return buildTimeoutCatalog(files.values(), coreSchema, (file) => files.get(file)?.text);
  }
  const findNumber = numericExports(readSource);
  const entries = new Map<string, Entry>();
  const schemaKeys = new Set<string>();
  const addFor =
    (file: string): Add =>
    (surface, key, unit, fallback, line, maximum) => {
      if (
        surface === "env" &&
        (key === "OPENCLAW_TIMEOUTS" ||
          key === "OPENCLAW_DOCKER_BUILD_REQUIRE_TIMEOUT" ||
          /(?:^|_)(?:TEST|VITEST|E2E|SMOKE)(?:_|$)/u.test(key))
      ) {
        return;
      }
      if (surface === "config") {
        if (/timeouts$/iu.test(key)) {
          return;
        }
        if (
          file === CORE_SCHEMA ||
          file === CHANNEL_SCHEMAS ||
          file.endsWith("/openclaw.plugin.json")
        ) {
          schemaKeys.add(key);
        }
      }
      const id = JSON.stringify([
        surface,
        key,
        unit,
        fallback,
        ...(maximum === undefined ? [] : [maximum]),
      ]);
      const row = entries.get(id) ?? {
        surface,
        key,
        unit,
        fallback,
        ...(maximum === undefined ? {} : { maximum }),
        locations: [],
      };
      const location = file + (line ? ":" + line : "");
      if (!row.locations.includes(location)) {
        row.locations.push(location);
      }
      entries.set(id, row);
    };
  if (coreSchema) {
    schemaControls(coreSchema, "", addFor(CORE_SCHEMA));
  }
  for (const source of sources) {
    const { file, text } = source;
    if (!eligible(file) || !/timeout|deadline|shutdownGrace|RetryWindow/iu.test(text)) {
      continue;
    }
    const add = addFor(file);
    if (file === "Dockerfile") {
      for (const m of text.matchAll(/^ARG (DOCKER_GPG_[A-Z_]+_TIMEOUT_SECONDS)=(\d+)$/gmu)) {
        add("build argument", m[1]!, "s", Number(m[2]), text.slice(0, m.index).split("\n").length);
      }
    } else if (file === CHANNEL_SCHEMAS) {
      bundledChannelSchemas(text, add);
    } else if (file.endsWith("/openclaw.plugin.json")) {
      manifest(text, add);
    } else if (JS.test(file)) {
      if (
        file === "extensions/vault/vault-secret-ref-resolver.js" ||
        file === "extensions/browser/chrome-extension/modules/native-bootstrap.js"
      ) {
        const vault = file.startsWith("extensions/vault/");
        const def = /const (?:VAULT_FETCH_TIMEOUT_MS|NATIVE_MESSAGE_TIMEOUT_MS) = ([0-9_]+);/u.exec(
          text,
        );
        const key = vault ? "plugin.vault.fetch" : "nativeBootstrapTimeoutMs";
        if (def && text.includes(key)) {
          add(
            vault ? "environment operation" : "browser storage",
            key,
            "ms",
            Number(def[1]!.replaceAll("_", "")),
            text.slice(0, def.index).split("\n").length,
          );
        }
      }
      try {
        js(source, add, findNumber);
      } catch (cause) {
        throw new Error("Cannot inventory " + file, { cause });
      }
    } else {
      native(source, add);
    }
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return Array.from(entries.entries())
    .filter(
      ([, row]) =>
        !coreSchema || row.surface !== "config" || schemaKeys.has(row.key.replaceAll("[]", ".*")),
    )
    .toSorted(([a], [b]) => cmp(a, b))
    .map(([, row]) => {
      row.locations.sort(cmp);
      return row;
    });
}
function repositoryFiles() {
  return new Set(
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(eligible),
  );
}
function* repositorySources(files: Set<string>) {
  for (const file of files) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      yield { file, text: readFileSync(file, "utf8") };
    }
  }
}
if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || (mode && mode !== "--check")) {
    throw new Error("Usage: node " + SCRIPT + " [--check]");
  }
  const { tsImport } = await import("tsx/esm/api");
  const { OpenClawSchema } = await tsImport("../" + CORE_SCHEMA, import.meta.url);
  const files = repositoryFiles();
  const rows = buildTimeoutCatalog(
    repositorySources(files),
    OpenClawSchema.toJSONSchema({
      io: "input",
      target: "draft-07",
      unrepresentable: "any",
    }),
    (file) =>
      files.has(file) && lstatSync(file, { throwIfNoEntry: false })?.isFile()
        ? readFileSync(file, "utf8")
        : undefined,
  );
  const result =
    '{\n  "schemaVersion": 1,\n  "generatedBy": "' +
    SCRIPT +
    '",\n  "scope": "Static fallbacks at production declarations and recognized resolver calls; distinct caller defaults are retained. A schema-only setting is not proof of its runtime fallback. A source reference is not an end-to-end test. Units describe fallbacks and any reported maximum, not the units of overrides. A maximum identifies a statically recognized cap at that call site. Operation rows use the runtime map; environment operation rows read the launch environment (OPENCLAW_TIMEOUTS). Desktop, Omarchy and Rust native controls also read their own launch environment. UI uses browser/Gateway settings. Apple, Android and Wear use device settings; apple-shared identifies shared Apple code, not availability on every device. Config, env, service, browser storage, build argument and flag rows identify separate controls or service directives, not keys for the operation map. Family rows are patterns, not literal keys.",\n  "entries": [\n' +
    rows.map((row) => "    " + JSON.stringify(row)).join(",\n") +
    "\n  ]\n}\n";
  if (mode === "--check") {
    if (readFileSync(OUTPUT, "utf8") !== result) {
      throw new Error(OUTPUT + " is stale; run node " + SCRIPT);
    }
  } else {
    writeFileSync(OUTPUT, result);
  }
  console.log(rows.length + " timeout observations: " + OUTPUT);
}
