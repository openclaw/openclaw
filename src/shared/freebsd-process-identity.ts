import { loadFreeBsdProcessIdentityNative } from "./freebsd-process-identity-native.ts";

export function readFreeBsdProcessStartTime(pid: number): number | null {
  if (process.platform !== "freebsd" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return null;
  }
  try {
    return (
      loadFreeBsdProcessIdentityNative().readProcessIdentity(pid)?.startTimeSinceBootMicros ?? null
    );
  } catch {
    return null;
  }
}
