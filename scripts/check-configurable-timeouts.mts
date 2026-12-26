import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript/ast";
import { isTestOnlyPath } from "./lib/changed-path-facts.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { createNativeTypeScriptParser } from "./lib/native-typescript.mts";
import { loadRatchetSources, parseRatchetArgs, resolveRatchetBase } from "./lib/shrink-ratchet.mts";
import { getPropertyNameText, toLine, unwrapExpression } from "./lib/ts-guard-utils.mts";

function isRuntimeSource(file: string) {
  return (
    /^(?:src|packages|extensions|ui\/src)\/.+\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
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

function fixedTimeouts(source: ts.SourceFile) {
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
  const hits: { key: string; line: number }[] = [];
  function check(name: string, value: ts.Expression | undefined) {
    const fixed = value && fixedValue(value);
    if (value && fixed) {
      hits.push({ key: name + ": " + fixed, line: toLine(source, value) });
    }
  }
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = getPropertyNameText(node.name);
      if (name && /^(?:timeout|[a-z]\w*Timeout)(?:Ms|Seconds)?$/u.test(name)) {
        if (ts.isPropertyAssignment(node)) {
          check(name, node.initializer);
        } else if (ts.isIdentifier(node.name)) {
          check(name, node.name);
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      if (callee === "AbortSignal.timeout") {
        check(callee, node.arguments[0]);
      } else if (callee === "raceWithTimeout" || callee === "raceWithTimeoutResult") {
        check(callee, node.arguments[1]);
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

export function findNewFixedTimeouts(root: string, argv: string[]) {
  const options = parseRatchetArgs(argv);
  const base = resolveRatchetBase(root, options);
  if (!base || options.prune) {
    throw new Error("Timeout checks need a Git base, not a stored baseline.");
  }
  const roots = ["--", "src", "packages", "extensions", "ui/src"];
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
  using parser = createNativeTypeScriptParser({ cwd: root });
  for (const [file, previous] of files) {
    const path = join(root, file);
    if (!after && !lstatSync(path).isFile()) {
      continue;
    }
    const text = after?.get(file) ?? readFileSync(path, "utf8");
    if (!/timeout/iu.test(text)) {
      continue;
    }
    const prior = previous && before.get(previous);
    const existing = prior
      ? fixedTimeouts(parser.parseSourceFile(file, prior)).map((hit) => hit.key)
      : [];
    for (const hit of fixedTimeouts(parser.parseSourceFile(file, text))) {
      const index = existing.indexOf(hit.key);
      if (index === -1) {
        findings.push(file + ":" + hit.line + " fixed " + hit.key);
      } else {
        existing.splice(index, 1);
      }
    }
  }
  return findings;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const findings = findNewFixedTimeouts(process.cwd(), process.argv.slice(2));
  if (findings.length) {
    console.error(findings.join("\n"));
    console.error(
      "Pass the user's timeout through; keep numbers as defaults only. See CONTRIBUTING.md#configurable-timeouts.",
    );
    process.exitCode = 1;
  }
}
