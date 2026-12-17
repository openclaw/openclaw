import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isTest } from "./control-ui-solid-inventory.mts";

const PRODUCTION_ROOTS = ["ui/src", "src", "extensions", "packages"];
const PRODUCTION_EXCLUDES = [
  ":!**/*.test.ts",
  ":!**/*.test.tsx",
  ":!**/*.test-support.*",
  ":!**/test-helpers/**",
  ":!**/e2e/**",
  ":!**/*.stories.*",
];
const STRING_LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gu;
const CLASS_SELECTOR = /\.(-?[a-z][a-z0-9-]*__[a-z0-9][a-z0-9-]*[a-z0-9])(?![\w-])/gu;
const DATA_SELECTOR = /\[(data-[a-z0-9-]*[a-z0-9])(?![\w-])/gu;
const ABSENCE_MATCHER =
  /(?<!\.not)\.(?:toBeNull\(\)|toHaveCount\(0\)|toHaveLength\(0\)|toBeUndefined\(\))|\.count\(\)\)\.toBe\(0\)|\.not\.toBeInTheDocument\(\)/u;
const TEMPLATE_CLASS = /([a-z][a-z0-9-]*__[a-z0-9-]*)\$\{[^}]*\}([a-z0-9-]*)/gu;
const GUIDANCE =
  "An absence assertion on a selector the product never renders passes without testing anything. Delete it, or assert the element that replaced it.";

type DeadSelector = { file: string; line: number; selector: string };

function camelCase(value: string) {
  return value.replace(/-([a-z0-9])/gu, (_, char: string) => char.toUpperCase());
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function lineAt(source: string, index: number) {
  let line = 1;
  for (let cursor = source.indexOf("\n"); cursor !== -1 && cursor < index;) {
    line += 1;
    cursor = source.indexOf("\n", cursor + 1);
  }
  return line;
}

export function collectAbsenceSelectors(file: string, source: string) {
  const found: DeadSelector[] = [];
  for (const literal of source.matchAll(STRING_LITERAL)) {
    const start = literal.index ?? 0;
    const end = start + literal[0].length;
    const statementEnd = source.indexOf(";", end);
    const statement = source.slice(start, statementEnd === -1 ? end + 300 : statementEnd);
    if (!ABSENCE_MATCHER.test(statement)) {
      continue;
    }
    const selectors = new Set(
      [...literal[0].matchAll(CLASS_SELECTOR), ...literal[0].matchAll(DATA_SELECTOR)].flatMap(
        ([, selector]) => (selector ? [selector] : []),
      ),
    );
    for (const selector of selectors) {
      found.push({ file, line: lineAt(source, start), selector });
    }
  }
  return found;
}

export function isFixtureDefined(selector: string, source: string) {
  if (new RegExp(`(?<![.\\[\\w-])${escapeRegExp(selector)}(?![\\w-])`, "u").test(source)) {
    return true;
  }
  return (
    selector.startsWith("data-") &&
    new RegExp(`\\b${camelCase(selector.slice(5))}\\b`, "u").test(source)
  );
}

function gitGrep(root: string, args: string[]) {
  try {
    return execFileSync(
      "git",
      ["grep", "--no-color", ...args, "--", ...PRODUCTION_ROOTS, ...PRODUCTION_EXCLUDES],
      { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
  } catch (error) {
    if ((error as { status?: number }).status === 1) {
      return "";
    }
    throw error;
  }
}

function lines(output: string) {
  return output.split("\n").filter(Boolean);
}

export function createProductionIndex(root: string, selectors: Iterable<string>) {
  const names = new Set<string>();
  for (const selector of selectors) {
    names.add(selector);
    if (selector.startsWith("data-")) {
      names.add(`dataset.${camelCase(selector.slice(5))}`);
    }
  }
  const rendered = new Set<string>();
  if (names.size > 0) {
    const files = lines(gitGrep(root, ["-l", "-F", ...[...names].flatMap((name) => ["-e", name])]));
    const sources = files.map((file) => fs.readFileSync(path.join(root, file), "utf8"));
    for (const name of names) {
      const exact = new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, "u");
      if (sources.some((source) => source.includes(name) && exact.test(source))) {
        rendered.add(name);
      }
    }
  }
  const templates = lines(gitGrep(root, ["-h", "-E", "-e", "[a-z]__[a-z0-9-]*[$][{]"])).flatMap(
    (line) =>
      [...line.matchAll(TEMPLATE_CLASS)].map(
        ([, prefix = "", suffix = ""]) =>
          new RegExp(`^${escapeRegExp(prefix)}[a-z0-9-]+${escapeRegExp(suffix)}$`, "u"),
      ),
  );
  return (selector: string) =>
    rendered.has(selector) ||
    (selector.startsWith("data-") && rendered.has(`dataset.${camelCase(selector.slice(5))}`)) ||
    templates.some((template) => template.test(selector));
}

export function findDeadAbsenceSelectors(
  sources: ReadonlyMap<string, string>,
  isRendered: (selector: string) => boolean,
) {
  const dead: DeadSelector[] = [];
  for (const [file, source] of sources) {
    for (const found of collectAbsenceSelectors(file, source)) {
      if (!isRendered(found.selector) && !isFixtureDefined(found.selector, source)) {
        dead.push(found);
      }
    }
  }
  return dead.toSorted(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line,
  );
}

function readTestSources(root: string) {
  const files = execFileSync("git", ["ls-files", "--", "ui/src"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => /\.tsx?$/u.test(file) && isTest(file));
  return new Map(files.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));
}

export function main(root = process.cwd()) {
  const sources = readTestSources(root);
  const candidates = [...sources].flatMap(([file, source]) =>
    collectAbsenceSelectors(file, source),
  );
  const isRendered = createProductionIndex(
    root,
    candidates.map(({ selector }) => selector),
  );
  const dead = findDeadAbsenceSelectors(sources, isRendered);
  if (dead.length === 0) {
    console.log("Control UI test selectors: every absence assertion targets a rendered selector.");
    return 0;
  }
  console.error("Control UI tests assert the absence of selectors no production code renders:");
  for (const { file, line, selector } of dead) {
    console.error(`  ${file}:${line} ${selector}`);
  }
  console.error(GUIDANCE);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
