export const PACKAGE_LIFECYCLE_MARKER_CONTRACT_RELATIVE_PATH =
  "scripts/lib/package-lifecycle-marker.mjs";
export const PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH = ".openclaw-lifecycle-pending";
export const LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH = "dist/openclaw-install-guard";

export function resolvePackageLifecycleTimeoutMs(key, fallbackMs, env = process.env) {
  if (!env.OPENCLAW_TIMEOUTS) {
    return fallbackMs;
  }
  try {
    const values = JSON.parse(env.OPENCLAW_TIMEOUTS);
    const ms =
      values &&
      typeof values === "object" &&
      !Array.isArray(values) &&
      Object.hasOwn(values, key) &&
      values[key];
    return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_000_000 ? ms : fallbackMs;
  } catch {
    return fallbackMs;
  }
}
