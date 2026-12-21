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
    if (isPathStrictlyInside(targetDir, resolvePathViaExistingAncestorSync(input))) {
      return `source ${input} is inside the install directory ${params.targetDir}`;
    }
  }
  if (params.sourceDir === undefined) {
    return undefined;
  }
  const sourceDir = resolvePathViaExistingAncestorSync(params.sourceDir);
  if (isPathInside(sourceDir, resolvePathViaExistingAncestorSync(params.stageParentDir))) {
    return `source ${params.sourceDir} contains ${params.stageParentDir}, where the install is staged`;
  }
  return undefined;
}
