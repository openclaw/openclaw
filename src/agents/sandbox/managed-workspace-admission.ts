import type { SandboxFsBridge } from "./fs-bridge.types.js";

type ManagedWorkspaceAdmission = {
  sessionKey: string;
  projectedRoot: string;
  projectedCwd: string;
  canonicalCwd: string;
};

// This records path provenance only. Every subsequent write needs a fresh owner and bridge.
const admissions = new WeakMap<SandboxFsBridge, ManagedWorkspaceAdmission>();

export function bindManagedWorkspaceAdmission(
  bridge: SandboxFsBridge,
  admission: ManagedWorkspaceAdmission,
): void {
  admissions.set(bridge, admission);
}

export function resolveManagedWorkspaceAdmission(
  bridge: SandboxFsBridge,
  sessionKey: string | undefined,
  projectedRoot: string,
  workspaceDir?: string,
): string | undefined {
  const admission = admissions.get(bridge);
  if (
    admission &&
    admission.sessionKey === sessionKey &&
    admission.projectedRoot === projectedRoot &&
    admission.projectedCwd === workspaceDir
  ) {
    return admission.canonicalCwd;
  }
  return undefined;
}
