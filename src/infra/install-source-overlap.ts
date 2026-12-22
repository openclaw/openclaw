import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { isPathInside, isPathStrictlyInside } from "./path-guards.js";

// A source nested inside the target would be deleted with the backup after publish.
// The target itself is a safe source because it is staged before it moves.
// The source also must not contain stageParentDir, which receives the staged copy.
export function describeInstallSourceOverlap(params: {
  sourceDir?: string;
  sourceArchivePath?: string;
  targetDir: string;
  stageParentDir: string;
}): string | undefined {
  const targetDir = resolvePathViaExistingAncestorSync(params.targetDir);
  const inputs = [params.sourceDir, params.sourceArchivePath].filter(
    (input) => input !== undefined,
  );
  for (const input of inputs) {
    // Protect both the link entry (including through an aliased parent) and its referent.
    if (
      isPathStrictlyInside(params.targetDir, input) ||
      isPathStrictlyInside(targetDir, resolvePathViaExistingAncestorSync(input)) ||
      isPathStrictlyInside(
        targetDir,
        path.join(resolvePathViaExistingAncestorSync(path.dirname(input)), path.basename(input)),
      )
    ) {
      return `source ${input} is inside the install directory ${params.targetDir}`;
    }
  }
  return describeInstallStagingOverlap(params.sourceDir, params.stageParentDir);
}

// Both target discovery and the transaction can create the staging parent.
export function describeInstallStagingOverlap(
  sourceDir: string | undefined,
  parent: string,
): string | undefined {
  if (
    sourceDir !== undefined &&
    isPathInside(
      resolvePathViaExistingAncestorSync(sourceDir),
      resolvePathViaExistingAncestorSync(parent),
    )
  ) {
    return `source ${sourceDir} contains ${parent}, where the install is staged`;
  }
  return undefined;
}
