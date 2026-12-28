import fs from "node:fs";
import path from "node:path";
import {
  assertDirectoryIdentitySync,
  resolvePathViaExistingAncestorSync,
} from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { isPathInside } from "@openclaw/fs-safe/path";
import { root as createRoot } from "@openclaw/fs-safe/root";
import { areBundledPluginsDisabled, resolveBundledPluginsDir } from "../../plugins/bundled-dir.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import { pluginCacheRealpathSync } from "../../plugins/plugin-cache-files.js";
import type { Skill } from "../loading/skill-contract.js";
import { resolveSkillTelemetrySource } from "../loading/source.js";
import { SKILL_READ_CHANGED_MESSAGE, SKILL_READ_UNAVAILABLE_MESSAGE } from "../skill-read-error.js";

export type SkillReadRoot = Readonly<{
  directoryPath: string;
  identity: Readonly<NonNullable<Skill["resourceRootIdentity"]>>;
}>;
export type SkillReadPath = SkillReadRoot & {
  readonly relativePath: string;
  readonly hardlinks?: "allow";
};

export function isStandaloneSkill(skill: Pick<Skill, "resourceScope">): boolean {
  return skill.resourceScope === "file";
}

export function resolveAdmittedSkillInstructionPath(
  skill: Pick<Skill, "filePath" | "fileHost" | "resourceScope" | "resourceRootIdentity">,
): string | undefined {
  const identity = skill.resourceRootIdentity;
  return isStandaloneSkill(skill) &&
    skill.fileHost !== "workspace" &&
    identity &&
    !("error" in identity)
    ? path.join(identity.realPath, path.basename(skill.filePath))
    : undefined;
}

export function allowsShippedSkillHardlinks(
  skill: Parameters<typeof resolveSkillTelemetrySource>[0],
  rootRealPath: string,
): boolean {
  if (resolveSkillTelemetrySource(skill) === "bundled") {
    return true;
  }
  const bundledPluginsDir = areBundledPluginsDisabled() ? undefined : resolveBundledPluginsDir();
  if (
    bundledPluginsDir &&
    isPathInside(pluginCacheRealpathSync(bundledPluginsDir) ?? bundledPluginsDir, rootRealPath)
  ) {
    return true;
  }
  return !shouldRejectHardlinkedPluginFiles({ origin: "workspace", rootDir: rootRealPath });
}

export function prepareSkillReadRoot(
  directoryPath: string,
  identity: NonNullable<Skill["resourceRootIdentity"]>,
): SkillReadRoot {
  return Object.freeze({
    directoryPath,
    identity: Object.freeze(
      "error" in identity
        ? { error: identity.error }
        : { realPath: identity.realPath, dev: identity.dev, ino: identity.ino },
    ),
  });
}

function relativeSkillReadPath(directoryPath: string, filePath: string): string | undefined {
  if (!isPathInside(directoryPath, filePath)) {
    return undefined;
  }
  const separators = process.platform === "win32" ? /[\\/]/g : /\//g;
  const rootLength = path.parse(filePath).root.length;
  for (const match of filePath.matchAll(separators)) {
    const prefix = filePath.slice(0, Math.max(rootLength, match.index));
    if (path.isAbsolute(prefix) && path.relative(directoryPath, prefix) === "") {
      return `.${path.sep}${filePath.slice(Math.max(rootLength, match.index + 1))}`;
    }
  }
  return path.relative(directoryPath, filePath) === "" ? "." : undefined;
}

export function createSkillReadPathResolver(
  roots: readonly SkillReadRoot[],
  workspaceRoots: readonly string[],
): (filePath: string) => SkillReadPath | undefined {
  const workspaces = [...new Set(workspaceRoots)].map((directoryPath) => ({
    directoryPath: path.resolve(directoryPath),
    realPath: resolvePathViaExistingAncestorSync(directoryPath),
  }));
  const aliases = roots
    .flatMap((root) => {
      const paths = new Set([root.directoryPath]);
      if (!("error" in root.identity)) {
        paths.add(root.identity.realPath);
        for (const workspace of workspaces) {
          const prefix = workspace.realPath.endsWith(path.sep)
            ? workspace.realPath
            : workspace.realPath + path.sep;
          const relative =
            root.identity.realPath === workspace.realPath
              ? ""
              : root.identity.realPath.startsWith(prefix)
                ? root.identity.realPath.slice(prefix.length)
                : undefined;
          if (relative !== undefined) {
            paths.add(path.resolve(workspace.directoryPath, relative));
          }
        }
      }
      return [...paths].map((directoryPath) => ({ root, directoryPath }));
    })
    .toSorted((a, b) => b.directoryPath.length - a.directoryPath.length);
  return (filePath) => {
    for (const alias of aliases) {
      const relativePath = relativeSkillReadPath(alias.directoryPath, filePath);
      if (relativePath !== undefined) {
        return { ...alias.root, relativePath };
      }
    }
    return undefined;
  };
}

export function captureSkillReadRoot(directoryPath: string): SkillReadRoot {
  try {
    const directory = `${directoryPath}${path.sep}.`;
    const realPath = fs.realpathSync.native(directory);
    const stat = fs.statSync(realPath, { bigint: true });
    assertDirectoryIdentitySync(directory, { dev: stat.dev, ino: stat.ino, realPath });
    return prepareSkillReadRoot(directoryPath, {
      realPath,
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
    });
  } catch (error) {
    return prepareSkillReadRoot(directoryPath, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function openSkillReadRoot(admission: SkillReadRoot) {
  if ("error" in admission.identity) {
    throw new Error(SKILL_READ_UNAVAILABLE_MESSAGE);
  }
  let resource;
  let admitted;
  try {
    resource = await createRoot(admission.directoryPath);
    admitted = await resource.stat(".");
  } catch (error) {
    throw new Error(SKILL_READ_UNAVAILABLE_MESSAGE, { cause: error });
  }
  if (
    resource.rootReal !== admission.identity.realPath ||
    admitted.exactIdentity?.dev.toString() !== admission.identity.dev ||
    admitted.exactIdentity.ino.toString() !== admission.identity.ino
  ) {
    throw new FsSafeError("path-mismatch", SKILL_READ_CHANGED_MESSAGE);
  }
  return resource;
}
