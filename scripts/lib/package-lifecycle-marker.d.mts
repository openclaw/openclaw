export const PACKAGE_LIFECYCLE_MARKER_CONTRACT_RELATIVE_PATH: string;
export const PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH: string;
export const LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH: string;
export function resolvePackageLifecycleTimeoutMs(
  key: string,
  fallbackMs: number,
  env?: NodeJS.ProcessEnv,
): number;
