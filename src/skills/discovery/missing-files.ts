import fs from "node:fs";
import path from "node:path";
import { isPathInside, safeRealpathSync } from "@openclaw/fs-safe/path";
import { findMarkdownFileReferences } from "../../../packages/markdown-core/src/file-references.js";
import { describeRootFileOpenFailure, openRootFileSync } from "../../infra/boundary-file-read.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { findGitRoot } from "../../infra/git-root.js";
import { resolveOpenClawPackageRootsSync } from "../../infra/openclaw-root.js";
import type { Skill } from "../loading/skill-contract.js";

export type MissingSkillFile = { skill: string; file: string; line: number; target: string };
type Reference = ReturnType<typeof findMarkdownFileReferences>[number];

// Unanchored mentions of source files can assume the project or the OpenClaw installation.
const SOURCE_PATH = /^(?:\.agents|\.github|apps|docs|extensions|packages|scripts|src|test|ui)\//u;

function isInScope(candidate: string, roots: readonly string[]): boolean {
  if (!roots.some((root) => isPathInside(root, candidate))) {
    return false;
  }
  const physical = resolvePathViaExistingAncestorSync(candidate);
  return roots.some((root) => isPathInside(root, physical));
}

function isMissingReference(
  ref: Reference,
  baseDir: string,
  dir: string,
  collection: string,
  projectRoots: ReadonlySet<string>,
  skillDirs: ReadonlyMap<string, string>,
): boolean {
  let name = ref.target;
  if (ref.kind === "link") {
    name = name.split(/[?#]/u, 1)[0] ?? "";
    try {
      name = decodeURIComponent(name);
    } catch {
      // An unescaped percent sign can be part of a local filename.
    }
  }
  const anchored = name.startsWith("{baseDir}/") || name.startsWith("../");
  name = name.replace(/^\{baseDir\}\//u, "");
  if (!name || /^(?:[a-z][a-z\d+.-]*:|[~/\\])|[<>*${}]/iu.test(name) || name.includes("\0")) {
    return false;
  }
  // A trailing slash names a folder; every other target must be a file, even where a folder exists.
  const expected = name.endsWith("/") ? "isDirectory" : "isFile";
  const owner =
    !anchored && ref.kind === "path" && ref.owner ? skillDirs.get(ref.owner) : undefined;
  const boundaries = owner
    ? [owner]
    : [path.dirname(baseDir), path.dirname(dir), collection, ...projectRoots];
  const candidates = new Set([path.resolve(owner ?? baseDir, name)]);
  if (name.startsWith("../")) {
    candidates.add(path.resolve(dir, name));
  }
  if (ref.kind === "path" && !anchored && !owner) {
    if (ref.checkout || SOURCE_PATH.test(name)) {
      for (const root of projectRoots) {
        candidates.add(path.resolve(root, name));
      }
    } else if (!name.startsWith("./")) {
      const resourceDir = path.join(dir, name.slice(0, name.indexOf("/")));
      if (
        !isInScope(resourceDir, [dir]) ||
        !fs.statSync(resourceDir, { throwIfNoEntry: false })?.isDirectory()
      ) {
        return false;
      }
    }
  }

  return [...candidates].every(
    (candidate) =>
      isInScope(candidate, boundaries) &&
      !fs.statSync(candidate, { throwIfNoEntry: false })?.[expected](),
  );
}

/** References in each skill file to files that are not there, resolved as the agent reads them. */
export function findMissingSkillFiles(
  skills: readonly Skill[],
  projectDirs: readonly string[],
  mode: "lint" | "status" = "lint",
): MissingSkillFile[] {
  const catalog = skills.flatMap((skill) => {
    const dir =
      mode === "status" ? safeRealpathSync(skill.baseDir) : fs.realpathSync(skill.baseDir);
    return dir ? [{ skill, dir }] : [];
  });
  const skillDirs = new Map(catalog.map(({ skill, dir }) => [skill.name, dir]));
  const projectRoots = new Set([
    ...projectDirs.map((dir) => resolvePathViaExistingAncestorSync(path.resolve(dir))),
    ...resolveOpenClawPackageRootsSync({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: projectDirs[0],
    }).map(resolvePathViaExistingAncestorSync),
  ]);
  const findings: MissingSkillFile[] = [];
  function scanSkill(skill: Skill, dir: string) {
    const file = skill.filePath;
    const opened = openRootFileSync({
      absolutePath: file,
      rootPath: skill.baseDir,
      rootRealPath: dir,
      boundaryLabel: "skill directory",
      symlinks: "follow-within-root",
      rejectHardlinks: false,
    });
    if (!opened.ok) {
      throw new Error(
        describeRootFileOpenFailure({
          failure: opened,
          subject: "Skill file",
          boundaryLabel: "skill directory",
          filePath: file,
        }),
      );
    }
    let content: string;
    try {
      content = fs.readFileSync(opened.fd, "utf8");
    } finally {
      fs.closeSync(opened.fd);
    }
    const roots = new Set([
      ...projectRoots,
      ...resolveOpenClawPackageRootsSync({ cwd: path.dirname(dir) }).map(
        resolvePathViaExistingAncestorSync,
      ),
    ]);
    const sourceRoot = findGitRoot(dir);
    if (sourceRoot) {
      roots.add(sourceRoot);
    }
    const collection = skill.discoveryRoot
      ? resolvePathViaExistingAncestorSync(skill.discoveryRoot.path)
      : path.dirname(dir);
    for (const ref of findMarkdownFileReferences(content)) {
      if (isMissingReference(ref, skill.baseDir, dir, collection, roots, skillDirs)) {
        findings.push({ skill: skill.name, file, line: ref.line, target: ref.target });
      }
    }
  }
  for (const { skill, dir } of catalog) {
    try {
      scanSkill(skill, dir);
    } catch (error) {
      if (mode === "lint") {
        throw error;
      }
      // Status can still report other skills if this skill changed after discovery.
    }
  }
  return findings;
}
