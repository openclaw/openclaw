import { createManagedHandoffBootIdentityReader } from "../infra/update-managed-service-handoff-boot.js";
import {
  getFileLockProcessStartTime,
  getProcessStartTime,
  isPidDefinitelyDead,
} from "../shared/pid-alive.js";

let bootIdentity: string | null | undefined;

export function getNodeWorkerBootIdentity(): string | null {
  if (bootIdentity === undefined) {
    try {
      const boot = createManagedHandoffBootIdentityReader(process.env)();
      bootIdentity = `${boot.platform}:${boot.identity}`;
    } catch {
      bootIdentity = null;
    }
  }
  return bootIdentity;
}

export type NodeWorkerProcessIdentity = {
  pid: number;
  startTime: number;
};

type NodeWorkerProcessIdentityState = "live" | "dead" | "reused" | "unknown";

export function requireNodeWorkerProcessIdentity(pid: number): NodeWorkerProcessIdentity {
  const startTime = getFileLockProcessStartTime(pid);
  if (startTime === null) {
    throw new Error(`cannot establish PID-reuse-safe identity for process ${pid}`);
  }
  return { pid, startTime };
}

export function inspectNodeWorkerProcessIdentity(
  identity: NodeWorkerProcessIdentity,
): NodeWorkerProcessIdentityState {
  const observedStartTime = getFileLockProcessStartTime(identity.pid);
  if (observedStartTime !== null) {
    if (observedStartTime !== identity.startTime) {
      return "reused";
    }
    return isPidDefinitelyDead(identity.pid) ? "dead" : "live";
  }
  return isPidDefinitelyDead(identity.pid) ? "dead" : "unknown";
}

export function nodeWorkerProcessPredatesPidNamespace(
  identity: NodeWorkerProcessIdentity,
): boolean {
  const namespaceStartTime = getProcessStartTime(1);
  return namespaceStartTime !== null && identity.startTime < namespaceStartTime;
}
