import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { findMarkdownFileReferences } from "../../packages/markdown-core/src/file-references.js";
import { readBestEffortConfig } from "../config/config.js";
import { describeRootFileOpenFailure, openRootFileSync } from "../infra/boundary-file-read.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { findGitRoot } from "../infra/git-root.js";
import { resolveOpenClawPackageRootsSync } from "../infra/openclaw-root.js";
import { loadVisibleSkills } from "../skills/loading/workspace-skill-loader.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { resolveSkillsWorkspace } from "./skills-cli-gateway.js";

type Finding = { skill: string; file: string; line: number; target: string };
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
      !fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
}

/** Inspect the winning local file-backed catalog before prompt presentation limits. */
export async function lintAgentSkills(agentId?: string, directory?: string) {
  return withArtifactPreservingStateReads(async () => {
    const config = await readBestEffortConfig({ observe: false, pluginValidation: "core-only" });
    const workspace = await resolveSkillsWorkspace({ config, agentId, useSystemAgent: true });
    const project = path.resolve(directory ?? workspace.workspaceDir);
    if (directory && !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Cannot find the execution workspace directory: ${project}`);
    }
    const entries = loadVisibleSkills(workspace.workspaceDir, {
      config,
      agentId: workspace.agentId,
      executionWorkspaceDir: project,
    });
    const catalog = entries.map(({ skill }) => ({ skill, dir: fs.realpathSync(skill.baseDir) }));
    const skillDirs = new Map(catalog.map(({ skill, dir }) => [skill.name, dir]));
    const projectRoots = new Set([
      resolvePathViaExistingAncestorSync(project),
      resolvePathViaExistingAncestorSync(path.resolve(workspace.workspaceDir)),
      ...resolveOpenClawPackageRootsSync({
        moduleUrl: import.meta.url,
        argv1: process.argv[1],
        cwd: project,
      }).map(resolvePathViaExistingAncestorSync),
    ]);
    const findings: Finding[] = [];
    for (const { skill, dir } of catalog) {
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
    return { skills: entries.length, findings };
  });
}
