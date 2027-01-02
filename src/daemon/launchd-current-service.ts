import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getSelfAndAncestorPidsSync } from "../infra/restart-stale-pids.js";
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
