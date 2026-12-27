import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { JsxEmit, ModuleDetectionKind } from "typescript/proto";
import { API, type Checker } from "typescript/sync";
import { isTestOnlyPath } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { resolveInstalledNativeTypeScriptCompiler } from "./lib/native-typescript.mts";
import { loadRatchetSources, parseRatchetArgs, resolveRatchetBase } from "./lib/shrink-ratchet.mts";
import { getPropertyNameText, toLine, unwrapExpression } from "./lib/ts-guard-utils.mts";

const jsSource = /[.](?:[cm]?[jt]s|[jt]sx)$/u;
function nativeTimeouts(text: string) {
  const hits: { key: string; line: number }[] = [];
  const fixed =
    /\b(?:withTimeout(?:OrNull)?|timeoutInterval(?:ForRequest|ForResource)?|connectTimeout|readTimeout|writeTimeout|callTimeout|(?:connect_|read_|write_)?timeout|set(?:Read|Write|Connect)Timeout)\s*(?:[(:=]\s*|\s+)(?:Duration::from_(?:secs|millis)\s*\(\s*)?([0-9][0-9_.]*)(?:L|\.seconds|\.milliseconds)?(?=\s*(?:$|[),;{]|\\$))|(?:--(?:connect-timeout|max-time|timeout)|-TimeoutSec)\s+[1-9][0-9]*(?=\s|$)/gu;
  for (const [index, line] of text.split("\n").entries()) {
    if (/^\s*(?:#|\/\/|\*)/u.test(line)) {
      continue;
    }
    for (const hit of line.matchAll(fixed)) {
      if (hit[1] !== undefined && !(Number.parseFloat(hit[1].replaceAll("_", "")) > 0)) {
        continue;
      }
      hits.push({ key: hit[0].replaceAll(/\s+/gu, " "), line: index + 1 });
    }
  }
  return hits;
}

function isRuntimeSource(file: string) {
  return (
    (/^(?:src|packages|extensions|ui\/src|scripts|skills|apps|crates)\/.+\.(?:[cm]?[jt]s|[jt]sx|swift|kt|rs|py|sh|ps1)$/u.test(
      file,
    ) ||
      /^(?:openclaw|node-host-launcher|node-runtime-[a-z-]+|gateway-shutdown-budget|cli-parent-lifetime)\.mjs$/u.test(
        file,
      ) ||
      file === "Dockerfile") &&
    !/(?:Tests?\/|(?:Test|Tests)\.(?:swift|kt)$|\/test_[^/]+\.py$|\/(?:androidTest|testFixtures)\/)/u.test(
      file,
    ) &&
    !isTestOnlyPath(file) &&
    !/(?:^|\/)(?:__tests__|tests?|fixtures|test-utils|e2e)\/|\.(?:generated|fixture|e2e|d)\./u.test(
      file,
    )
  );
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

function staticMethod(callee: ts.Expression, owner: "Object" | "JSON") {
  const node = unwrapExpression(callee);
  return ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === owner
    ? node.name.text
    : undefined;
}

function inspectsData(callee: ts.Expression): boolean {
  const node = unwrapExpression(callee);
  if (!ts.isPropertyAccessExpression(node)) {
    return false;
  }
  const owner = node.expression;
  const method = node.name.text;
  if (ts.isIdentifier(owner)) {
    switch (owner.text) {
      case "Object":
        return /^(?:keys|entries|values|fromEntries|hasOwn|getOwnPropertyNames|getOwnPropertySymbols|is|isFrozen|isSealed|isExtensible)$/u.test(
          method,
        );
      case "JSON":
        return method === "stringify" || method === "parse";
      case "Reflect":
        return method === "ownKeys" || method === "has" || method === "isExtensible";
      case "console":
        return /^(?:log|info|warn|error|debug|dir|table|trace)$/u.test(method);
    }
  }
  return (
    method === "call" &&
    ts.isPropertyAccessExpression(owner) &&
    /^(?:hasOwnProperty|propertyIsEnumerable|isPrototypeOf|toString)$/u.test(owner.name.text) &&
    ts.isPropertyAccessExpression(owner.expression) &&
    owner.expression.name.text === "prototype" &&
    ts.isIdentifier(owner.expression.expression) &&
    owner.expression.expression.text === "Object"
  );
}

function entryFilter(predicate: ts.Expression | undefined): ((key: string) => boolean) | undefined {
  if (!predicate || !ts.isArrowFunction(predicate)) {
    return undefined;
  }
  const body = predicate.body;
  if (body.kind === ts.SyntaxKind.TrueKeyword || body.kind === ts.SyntaxKind.FalseKeyword) {
    return () => body.kind === ts.SyntaxKind.TrueKeyword;
  }
  const pattern = predicate.parameters[0]?.name;
  const binding = pattern && ts.isArrayBindingPattern(pattern) ? pattern.elements[0] : undefined;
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

type TimeoutHit = { key: string; line: number; advisory?: boolean };

function absentJsonTransform(argument: ts.Expression | undefined, checker: Checker): boolean {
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
  const requestProperties = new Set<ts.Node>();
  const otherProperties = new Set<ts.Node>();
  function collectOptions(
    value: ts.Expression,
    keys: Set<string>,
    seen: Set<ts.Node>,
    properties: Set<ts.Node>,
    include?: (key: string) => boolean,
    form: "options" | "entries" | "json" = "options",
  ) {
    const node = unwrapExpression(value);
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const initializer = constants.get(node.text);
      if (initializer) {
        collectOptions(initializer, keys, seen, properties, include, form);
      }
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const method = staticMethod(node.expression, "Object");
      const first = node.arguments?.[0];
      const jsonMethod = ts.isCallExpression(node) && staticMethod(node.expression, "JSON");
      if (
        first &&
        ((form === "options" && jsonMethod === "parse") ||
          (form === "json" && jsonMethod === "stringify")) &&
        absentJsonTransform(node.arguments?.[1], checker)
      ) {
        collectOptions(
          first,
          keys,
          seen,
          properties,
          include,
          form === "json" ? "options" : "json",
        );
        return;
      }
      if (
        first &&
        (method === "freeze" ||
          (form === "entries" &&
            ts.isNewExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "Map"))
      ) {
        collectOptions(first, keys, seen, properties, include, form);
      } else if (
        first &&
        ((form === "entries" && method === "entries") ||
          (form === "options" && method === "fromEntries"))
      ) {
        collectOptions(
          first,
          keys,
          seen,
          properties,
          include,
          form === "entries" ? "options" : "entries",
        );
      } else if (form === "entries" && ts.isPropertyAccessExpression(node.expression)) {
        const keep = node.expression.name.text === "filter" ? entryFilter(first) : undefined;
        collectOptions(
          node.expression.expression,
          keep ? keys : new Set(keys),
          new Set(seen),
          properties,
          keep && include ? (key) => keep(key) && include(key) : (keep ?? include),
          "entries",
        );
      }
    } else if (ts.isSatisfiesExpression(node)) {
      collectOptions(node.expression, keys, seen, properties, include, form);
    } else if (ts.isConditionalExpression(node)) {
      const left = new Set(keys);
      const right = new Set(keys);
      collectOptions(node.whenTrue, left, new Set(seen), properties, include, form);
      collectOptions(node.whenFalse, right, new Set(seen), properties, include, form);
      for (const key of left) {
        if (right.has(key)) {
          keys.add(key);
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
          keys.add(key.text);
          properties.add(pair);
        }
      }
    } else if (form === "options" && ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties.toReversed()) {
        if (ts.isSpreadAssignment(property)) {
          collectOptions(property.expression, keys, seen, properties, include, form);
        } else {
          const name = getPropertyNameText(property.name);
          if (name && !keys.has(name) && (!include || include(name))) {
            keys.add(name);
            properties.add(property);
          }
        }
      }
    }
  }
  function collectRequestObjects(node: ts.Node): void {
    const inspection = ts.isCallExpression(node) && inspectsData(node.expression);
    if (
      (ts.isCallExpression(node) && staticMethod(node.expression, "Object") !== "freeze") ||
      ts.isNewExpression(node)
    ) {
      const properties = inspection ? otherProperties : requestProperties;
      for (const argument of node.arguments ?? []) {
        collectOptions(argument, new Set(), new Set(), properties);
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
    if (resolveName && ts.isIdentifier(node)) {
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
      if (name && /^(?:timeout|[a-z]\w*Timeout)(?:Ms|Seconds)?$/u.test(name)) {
        if (ts.isArrayLiteralExpression(node)) {
          check(name, node.elements[1], advisory);
        } else if (ts.isPropertyAssignment(node)) {
          check(name, node.initializer, advisory);
        } else if (ts.isIdentifier(node.name)) {
          check(name, node.name, advisory);
        }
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

export function findNewFixedTimeouts(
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
    if (isRuntimeSource(file)) {
      files.set(file, status === "A" || !isRuntimeSource(previous) ? undefined : previous);
    }
  }
  if (!options.staged) {
    for (const file of git("ls-files", "-z", "--others", "--exclude-standard").filter(
      isRuntimeSource,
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
    const scan = (source: string): TimeoutHit[] => {
      if (!jsSource.test(file)) {
        return nativeTimeouts(source);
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
  const findings = findNewFixedTimeouts(process.cwd(), process.argv.slice(2), (message) =>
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
