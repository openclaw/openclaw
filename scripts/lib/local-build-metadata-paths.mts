import fs from "node:fs";
import path from "node:path";

export const BUILD_STAMP_FILE = ".buildstamp";
export const RUNTIME_POSTBUILD_STAMP_FILE = ".runtime-postbuildstamp";

/**
 * Dist paths that contain local build metadata and should not be packaged as source.
 * @internal Shared repository-script contract.
 */
export const LOCAL_BUILD_METADATA_DIST_PATHS = Object.freeze([
  `dist/${BUILD_STAMP_FILE}`,
  `dist/${RUNTIME_POSTBUILD_STAMP_FILE}`,
] as const);

const LOCAL_BUILD_METADATA_DIST_PATH_SET = new Set<string>(LOCAL_BUILD_METADATA_DIST_PATHS);

export function isLocalBuildMetadataDistPath(relativePath: string) {
  return LOCAL_BUILD_METADATA_DIST_PATH_SET.has(relativePath);
}

export function refreshLocalBuildStampTimes(
  params: { cwd?: string; fs?: typeof fs; now?: () => number } = {},
) {
  const fsImpl = params.fs ?? fs;
  const time = new Date((params.now ?? Date.now)());
  for (const file of LOCAL_BUILD_METADATA_DIST_PATHS) {
    try {
      fsImpl.utimesSync(path.join(params.cwd ?? process.cwd(), file), time, time);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}
