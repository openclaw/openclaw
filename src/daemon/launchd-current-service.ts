import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getCliParentPid } from "../../cli-parent-lifetime.mjs";
import {
  getSelfAndAncestorPidsSync,
  inspectSelfAndAncestorPidsSync,
} from "../infra/restart-stale-pids.js";
import {
  probeLaunchAgentState,
  readLoadedLaunchAgentState,
  resolveLaunchAgentGuiDomain,
} from "./launchd-runtime.js";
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
  return (await readEnclosingLaunchdServicePid(label)) !== undefined;
}

export async function readEnclosingLaunchdServicePid(label: string): Promise<number | undefined> {
  const probe = await probeLaunchAgentState(`${resolveLaunchAgentGuiDomain()}/${label}`);
  if (probe.state === "running" && probe.runtime.pid !== undefined) {
    const ancestors = getSelfAndAncestorPidsSync();
    if (ancestors.has(probe.runtime.pid)) {
      return probe.runtime.pid;
    }
    const block = resolveServiceProcessMembershipBlock(
      inspectServiceProcessMembershipSync(probe.runtime.pid, "darwin"),
      ancestors.has(1),
      "darwin",
    );
    if (block === "inside-gateway-service") {
      return probe.runtime.pid;
    }
    if (block) {
      throw new ServiceInspectionError(block);
    }
    return undefined;
  }
  if (probe.state === "unknown" || probe.state === "running") {
    throw new ServiceInspectionError("service-membership-unverified");
  }
  return undefined;
}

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
  const wrapper = normalizeOptionalString(process.env.OPENCLAW_WRAPPER);
  const launcherIpc = process.env.OPENCLAW_LAUNCHER_IPC === "1";
  if (!launcherIpc && wrapper && pid === parent) {
    const loaded = await readLoadedLaunchAgentState(process.env);
    return (
      loaded.launchAgent?.target === serviceTarget &&
      loaded.runtime?.pid === pid &&
      loaded.command?.programArguments[0] === wrapper &&
      loaded.command.environment?.OPENCLAW_WRAPPER === wrapper &&
      process.ppid === parent
    );
  }
  if (!launcherIpc || !process.connected || !process.send) {
    return false;
  }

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
