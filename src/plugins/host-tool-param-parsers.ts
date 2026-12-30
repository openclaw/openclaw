import {
  extractResolvedApplyPatchTargetPaths,
  type ApplyPatchPathExtractionOptions,
} from "../agents/apply-patch-paths.js";

type HostToolDerivedParams = {
  derivedPaths?: readonly string[];
};

export async function deriveToolParams(
  toolName: string,
  params: unknown,
  options?: ApplyPatchPathExtractionOptions,
): Promise<HostToolDerivedParams> {
  if (toolName !== "apply_patch") {
    return {};
  }
  const paths = await extractResolvedApplyPatchTargetPaths(params, options);
  return paths.length > 0 ? { derivedPaths: Object.freeze(paths) } : {};
}
