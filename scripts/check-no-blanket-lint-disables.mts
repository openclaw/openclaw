import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type * as ts from "typescript/ast";
import { createNativeTypeScriptParser } from "./lib/native-typescript.mts";
import { loadRatchetSources, reportRatchetFailures } from "./lib/shrink-ratchet.mts";
import { collectTypeScriptCommentRanges } from "./lib/ts-guard-utils.mts";

const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const SOURCE_ROOTS = ["src", "ui/src", "packages", "extensions"];
const SOURCE_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
function listWorktreeAdditionalCandidates(root: string) {
  // Git grep trusts index kinds/flags and skips symlinks. Read those paths and
  // non-ignored untracked sources ourselves to preserve the whole-worktree check.
  const entries = execFileSync(
    "git",
    [
      "ls-files",
      "-v",
      "--stage",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...SOURCE_ROOTS,
    ],
    { cwd: root, maxBuffer: GIT_MAX_BUFFER },
  )
    .toString("utf8")
    .split("\0");
  const candidates: string[] = [];
  for (const entry of entries) {
    const indexed = entry.slice(2);
    const untracked = isGovernedSourcePath(indexed);
    const file = untracked ? indexed : indexed.slice(indexed.indexOf("\t") + 1);
    if (!isGovernedSourcePath(file)) {
      continue;
    }
    if (
      untracked ||
      entry[0] !== "H" ||
      indexed.startsWith("120000 ") ||
      fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      candidates.push(file);
    }
  }
  return candidates;
}

function isGovernedSourcePath(filePath: string) {
  const normalized = filePath.replaceAll("\\", "/");
  if (!SOURCE_ROOTS.some((root) => normalized === root || normalized.startsWith(root + "/"))) {
    return false;
  }
  if (!SOURCE_EXTENSIONS.has(path.posix.extname(normalized))) {
    return false;
  }
  return !(
    normalized.startsWith("ui/src/i18n/locales/") ||
    normalized.startsWith("src/wizard/i18n/locales/") ||
    /(?:^|\/)(?:__generated__|generated|protocol-gen|dist)(?:\/|$)/u.test(normalized) ||
    /\.generated\.[^/]+$/u.test(normalized)
  );
}

export function collectLintDisableDirectives(source: string, sourceFile: ts.SourceFile) {
  if (!source.includes("oxlint-disable") && !source.includes("eslint-disable")) {
    return [];
  }
  const directive = /^(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=$|\s)([\s\S]*)$/u;
  const directives: string[][] = [];
  for (const range of collectTypeScriptCommentRanges(sourceFile)) {
    const text = source.slice(range.pos, range.end);
    const comment = text.slice(2, text.startsWith("/*") ? -2 : undefined);
    const match = directive.exec(comment.trim());
    if (!match) {
      continue;
    }
    const directiveBody = match[1] ?? "";
    const reason = /--|(?<=\s)-(?=\s)/u.exec(directiveBody);
    const rules = (reason ? directiveBody.slice(0, reason.index) : directiveBody).trim();
    directives.push(rules === "" ? [] : rules.split(/[\s,]+/u));
  }
  return directives;
}

function listSuppressionCandidates(root: string, staged: boolean) {
  // Search tracked sources in the selected snapshot before reading and parsing them.
  // Bound parallel reads so this small guard does not oversubscribe other local checks.
  const result = spawnSync(
    "git",
    [
      "grep",
      "--threads=4",
      ...(staged ? ["--cached"] : []),
      "-z",
      "-l",
      "-e",
      "oxlint-disable",
      "-e",
      "eslint-disable",
      "--",
      ...SOURCE_ROOTS,
    ],
    { cwd: root, maxBuffer: GIT_MAX_BUFFER },
  );
  if (result.status === 1) {
    return [];
  }
  if (result.status !== 0) {
    throw new Error(result.stderr.toString("utf8").trim() || "git grep failed");
  }
  return result.stdout.toString("utf8").split("\0").filter(Boolean);
}

export function collectBlanketLintDisables(
  root = process.cwd(),
  options: { staged?: boolean } = {},
) {
  using parser = createNativeTypeScriptParser({ cwd: root });
  const staged = options.staged === true;
  const candidates = listSuppressionCandidates(root, staged);
  const filePaths = staged
    ? candidates
    : [...new Set([...candidates, ...listWorktreeAdditionalCandidates(root)])];
  const governedPaths = filePaths
    .filter(Boolean)
    .filter(isGovernedSourcePath)
    .filter((filePath) => staged || fs.existsSync(path.join(root, filePath)));
  const stagedSources = staged ? loadRatchetSources(root, governedPaths) : undefined;
  const allRules: string[] = [];
  // Small batches amortize native snapshot reloads while keeping peak RSS near a one-file scan.
  const batchSize = 2;
  for (let offset = 0; offset < governedPaths.length; offset += batchSize) {
    const sources = governedPaths
      .slice(offset, offset + batchSize)
      .map((fileName) => {
        const text = stagedSources
          ? stagedSources.get(fileName)!
          : fs.readFileSync(path.join(root, fileName), "utf8");
        return { fileName, text };
      })
      .filter(({ text }) => text.includes("oxlint-disable") || text.includes("eslint-disable"));
    for (const [index, sourceFile] of parser.parseSourceFiles(sources).entries()) {
      const { fileName, text } = sources[index]!;
      const directives = collectLintDisableDirectives(text, sourceFile);
      if (directives.some((rules) => rules.length === 0)) {
        allRules.push(fileName);
      }
    }
  }
  return allRules.toSorted((left, right) => left.localeCompare(right));
}

export function main(root = process.cwd(), staged = false) {
  return reportRatchetFailures([
    {
      entries: collectBlanketLintDisables(root, { staged }),
      title: "All-rule lint disables are forbidden; name only the required rules:",
    },
  ])
    ? 1
    : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--staged")) {
    throw new Error("Usage: pnpm check:no-blanket-lint-disables [--staged]");
  }
  process.exitCode = main(process.cwd(), args[0] === "--staged");
}
