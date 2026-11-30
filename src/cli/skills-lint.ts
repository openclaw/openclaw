import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { findMarkdownFileReferences } from "../../packages/markdown-core/src/file-references.js";
import { executeGitCommand, requireGitCommandOutput } from "../infra/git-exec.js";
import { findGitRoot } from "../infra/git-root.js";

type Finding = { file: string; line: number; target: string };

// Bare mentions in these trees normally name repository source. Other namespaces often
// describe runtime state or a generated artifact. Markdown links need no such inference.
const REPO_SOURCE_PATH =
  /^(?:\.agents|\.github|apps|docs|extensions|packages|scripts|src|test|ui)\//u;

function isMissingReference(
  root: string,
  dir: string,
  kind: "link" | "path",
  target: string,
): boolean {
  let name = target.split(/[?#]/u, 1)[0] ?? "";
  if (kind === "link") {
    try {
      name = decodeURIComponent(name);
    } catch {
      // An unescaped percent sign can be part of a local filename.
    }
  }
  const fromSkill = name.startsWith("{baseDir}/") || name.startsWith("../");
  name = name.replace(/^\{baseDir\}\//u, "");
  if (!name || /^(?:[a-z][a-z\d+.-]*:|[~/\\])|[<>*${}]/iu.test(name) || name.includes("\0")) {
    return false;
  }
  const local = path.resolve(dir, name);
  const candidates = [local];
  if (kind === "path" && !fromSkill) {
    // In skill instructions "./" can also be the shell's working directory.
    const relative = name.replace(/^\.\//u, "");
    const firstSlash = relative.indexOf("/");
    if (REPO_SOURCE_PATH.test(relative)) {
      candidates.push(path.resolve(root, relative));
    } else if (
      firstSlash < 0 ||
      !fs
        .statSync(path.join(dir, relative.slice(0, firstSlash)), { throwIfNoEntry: false })
        ?.isDirectory()
    ) {
      return false;
    }
  }
  return candidates.every(
    (candidate) =>
      isPathInside(root, candidate) && !fs.statSync(candidate, { throwIfNoEntry: false }),
  );
}

export async function lintSkillReferences(directory: string) {
  const root = findGitRoot(directory);
  if (!root) {
    throw new Error("Run skills lint in a Git working tree.");
  }
  const args = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--deduplicate",
    "--",
    ":(glob)**/SKILL.md",
  ];
  const listing = requireGitCommandOutput("git ls-files", await executeGitCommand(root, args));
  const findings: Finding[] = [];
  let skills = 0;
  for (const file of listing.split("\0").filter(Boolean).toSorted()) {
    const skill = path.join(root, file);
    // The index also lists files deleted from the working tree.
    if (!fs.lstatSync(skill, { throwIfNoEntry: false })?.isFile()) {
      continue;
    }
    skills++;
    const dir = path.dirname(skill);
    for (const { kind, target, line } of findMarkdownFileReferences(
      fs.readFileSync(skill, "utf8"),
    )) {
      if (isMissingReference(root, dir, kind, target)) {
        findings.push({ file, line, target });
      }
    }
  }
  return { skills, findings };
}
