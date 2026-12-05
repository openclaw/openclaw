import { fstatSync, statSync } from "node:fs";
import { createDedupeCache } from "../infra/dedupe.js";
import { hasErrnoCode } from "../infra/errno.js";
import { applyPrivateModeSync, applyPrivateModeToFdSync } from "../infra/private-mode.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const stateDbLog = createSubsystemLogger("state/db");

/** Targets already warned about, so chmod-less filesystems warn once per path. */
const chmodWarnedTargets = createDedupeCache({
  ttlMs: 0,
  maxSize: 4096,
});

// Permission hardening is best-effort only on filesystems that cannot apply
// it: the database stays usable without the chmod, and crashing at open would
// take the gateway down on Azure Files/NFS/Docker volumes. Unexpected
// chmod failures on owned paths still throw so credentials-adjacent hardening stays loud.
export function applyBestEffortPrivateStateMode(target: string, mode: number, fd?: number): void {
  let result: ReturnType<typeof applyPrivateModeSync>;
  try {
    // Restore an admitted object through its descriptor, never by resolving its name again.
    result =
      fd === undefined
        ? applyPrivateModeSync(target, mode)
        : applyPrivateModeToFdSync(fd, target, mode);
  } catch (error) {
    if (
      !hasErrnoCode(error, "EPERM") ||
      !process.getuid ||
      (fd === undefined ? statSync(target) : fstatSync(fd)).uid === process.getuid()
    ) {
      throw error;
    }
    // Group/ACL-writable shared volumes need not grant permission to chmod their owner's files.
    // The actual database open/write still decides whether this process can use the store.
    result = { applied: false, error };
  }
  if (result.applied || chmodWarnedTargets.check(target)) {
    return;
  }
  stateDbLog.warn(`skipped permission hardening for ${target}: ${String(result.error)}`);
}

export function warnSkippedStatePermissionRestore(
  target: string,
  reason: string,
  once = false,
): void {
  if (!once || !chmodWarnedTargets.check(target)) {
    stateDbLog.warn(`skipped permission restore for ${target}: ${reason}`);
  }
}
