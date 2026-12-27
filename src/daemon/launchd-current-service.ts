import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getCliParentPid } from "../../cli-parent-lifetime.mjs";
import {
  getSelfAndAncestorPidsSync,
  inspectSelfAndAncestorPidsSync,
} from "../infra/restart-stale-pids.js";
import { probeLaunchAgentState, resolveLaunchAgentGuiDomain } from "./launchd-runtime.js";
import { ServiceInspectionError } from "./service-inspection-error.js";
import {
  inspectServiceProcessMembershipSync,
  resolveServiceProcessMembershipBlock,
} from "./service-process-membership.js";

export function isCurrentProcessLaunchdServiceLabel(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    [env.LAUNCH_JOB_LABEL, env.LAUNCH_JOB_NAME, env.XPC_SERVICE_NAME].some(
      (value) => normalizeOptionalString(value) === label,
    ) ||
    (normalizeOptionalString(env.OPENCLAW_LAUNCHD_LABEL) === label &&
      normalizeOptionalString(env.OPENCLAW_SERVICE_MARKER) === "openclaw" &&
      Boolean(normalizeOptionalString(env.OPENCLAW_SERVICE_KIND)))
  );
}

export async function isCurrentProcessInsideLaunchdService(label: string): Promise<boolean> {
  const probe = await probeLaunchAgentState(`${resolveLaunchAgentGuiDomain()}/${label}`);
  if (probe.state === "running" && probe.runtime.pid !== undefined) {
    const ancestors = getSelfAndAncestorPidsSync();
    if (ancestors.has(probe.runtime.pid)) {
      return true;
    }
    const block = resolveServiceProcessMembershipBlock(
      inspectServiceProcessMembershipSync(probe.runtime.pid, "darwin"),
      ancestors.has(1),
      "darwin",
    );
    if (block === "inside-gateway-service") {
      return true;
    }
    if (block) {
      throw new ServiceInspectionError(block);
    }
    return false;
  }
  if (probe.state === "unknown" || probe.state === "running") {
    throw new ServiceInspectionError("service-membership-unverified");
  }
  return false;
}

// Stopping a service from anywhere inside its process tree is unsafe. Disabling it
// for maintenance needs the opposite proof: this invocation is the managed Gateway.
export async function canParkCurrentLaunchAgent(serviceTarget: string): Promise<boolean> {
  const probe = await probeLaunchAgentState(serviceTarget);
  if (probe.state === "unknown" || (probe.state === "running" && !probe.runtime.pid)) {
    throw new ServiceInspectionError("service-membership-unverified");
  }
  if (probe.state !== "running" || !probe.runtime.pid || probe.runtime.pid <= 1) {
    return false;
  }
  const pid = probe.runtime.pid;
  if (pid === process.pid) {
    return true;
  }
  const parent = process.ppid;
  const respawned = getCliParentPid() === parent;
  if (respawned && pid === parent) {
    return true;
  }
  if (process.env.OPENCLAW_LAUNCHER_IPC !== "1" || !process.connected || !process.send) {
    return false;
  }

  // Runtime recovery may relay the resident launcher's IPC through one bound
  // parent. Neither a deeper descendant nor a shared launchd coalition owns it.
  if (pid !== parent) {
    if (!respawned || parent <= 1) {
      return false;
    }
    const { complete, pids } = inspectSelfAndAncestorPidsSync(undefined, {
      requireVerifiedParent: true,
      throughPid: pid,
    });
    const [, relay, launcher] = pids;
    if (!complete || relay !== parent || launcher !== pid) {
      return false;
    }
  }
  const { canParkReleaseLauncher } = await import("./launchd-maintenance.js");
  return canParkReleaseLauncher(serviceTarget, pid, parent);
}
