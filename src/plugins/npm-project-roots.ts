import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { tryReadJsonSync } from "../infra/json-files.js";
import { isNotFoundPathError } from "../infra/path-guards.js";
import {
  isPluginNpmProjectDir,
  resolvePluginNpmProjectsDir,
  validatePluginId,
} from "./install-paths.js";

function sortPaths(paths: string[]): string[] {
  return paths.toSorted((left, right) => left.localeCompare(right));
}

export function listPluginNpmProjectCandidatesSync(npmRoot: string): string[] {
  const projectsDir = resolvePluginNpmProjectsDir(npmRoot);
  try {
    return sortPaths(
      fs
        .readdirSync(projectsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(projectsDir, entry.name)),
    );
  } catch (error) {
    if (isNotFoundPathError(error)) {
      return [];
    }
    throw error;
  }
}

export function listManagedPluginNpmProjectsSync(npmRoot: string) {
  return listPluginNpmProjectCandidatesSync(npmRoot).flatMap((projectRoot) => {
    const manifest = tryReadJsonSync(path.join(projectRoot, "package.json"));
    if (!isRecord(manifest) || !isRecord(manifest.dependencies)) {
      return [];
    }
    const managed = Object.keys(manifest.dependencies).some(
      (packageName) =>
        validatePluginId(packageName) === null &&
        isPluginNpmProjectDir({ packageName, projectDir: projectRoot, npmDir: npmRoot }),
    );
    return managed ? [{ projectRoot, manifest }] : [];
  });
}

export function listManagedPluginNpmRootsSync(npmRoot: string): string[] {
  return [
    npmRoot,
    ...listManagedPluginNpmProjectsSync(npmRoot).map(({ projectRoot }) => projectRoot),
  ];
}
