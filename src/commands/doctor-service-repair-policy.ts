import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { isContainerEnvironment } from "../infra/container-environment.js";
import { isTruthyEnvValue } from "../infra/env.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
  resolveGatewayPlatformSupervisor,
} from "../infra/gateway-supervision.js";
import { resolveExternalSupervisorGuidance } from "../plugins/supervisor-guidance-runtime.js";
import type { SupervisorDisplayGuidance } from "../plugins/supervisor-guidance.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import {
  UPDATE_IN_PROGRESS_ENV,
  UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION_ENV,
} from "./doctor/shared/update-phase.js";

type ServiceRepairPolicy = "auto" | "external" | "update";
const GATEWAY_SERVICE_MANAGER_TIMEOUT_MS = 5_000;

export const SERVICE_REPAIR_POLICY_ENV = "OPENCLAW_SERVICE_REPAIR_POLICY";

const EXTERNAL_SERVICE_REPAIR_NOTE =
  "Gateway service is managed externally; skipped service install/start repair. Start or repair the gateway through your supervisor.";

export function assertDoctorServiceSelection(
  env: NodeJS.ProcessEnv,
  serviceEnv: NodeJS.ProcessEnv,
): void {
  const selection = (candidate: NodeJS.ProcessEnv) => {
    const stateDir = resolveStateDir(candidate);
    return [stateDir, resolveConfigPath(candidate, stateDir)].map((value) =>
      resolvePathViaExistingAncestorSync(value),
    );
  };
  const before = selection(env);
  if (selection(serviceEnv).some((value, index) => value !== before[index])) {
    throw new Error(
      "Doctor and the managed Gateway select different config or state directories. Run doctor with the Gateway's installation and profile; the service was left unchanged.",
    );
  }
}

export function resolveUpdateParentGatewayActivation(env: NodeJS.ProcessEnv): boolean | undefined {
  const policy = env[UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION_ENV];
  return policy === undefined ? undefined : isTruthyEnvValue(policy);
}

export async function hasOperatorDisabledGateway(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (process.platform === "win32") {
    const [{ resolveTaskName }, { probeScheduledTaskState }] = await Promise.all([
      import("../daemon/schtasks-layout.js"),
      import("../daemon/schtasks-state-probe.js"),
    ]);
    const task = probeScheduledTaskState(resolveTaskName(env));
    return task.status === "found" && task.enabled === false;
  }
  if (process.platform !== "darwin") {
    return false;
  }
  const { isLaunchAgentOperatorDisabled } = await import("../daemon/launchd-operator-disable.js");
  return isLaunchAgentOperatorDisabled(env);
}

export async function shouldManageGatewayService(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (resolveGatewayPlatformSupervisor(env)) {
    return false;
  }
  if (!isContainerEnvironment()) {
    return true;
  }
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const { findInstalledSystemdGatewayScope } = await import("../daemon/systemd.js");
    if ((await findInstalledSystemdGatewayScope(env))?.scope !== "user") {
      return false;
    }
    const { resolveGatewayService } = await import("../daemon/service.js");
    await resolveGatewayService().isLoaded({ env, timeoutMs: GATEWAY_SERVICE_MANAGER_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

export function resolveServiceRepairPolicy(
  env: NodeJS.ProcessEnv = process.env,
): ServiceRepairPolicy {
  if (isGatewayExternallySupervised(env)) {
    return "external";
  }
  if (isTruthyEnvValue(env[UPDATE_IN_PROGRESS_ENV])) {
    return "update";
  }
  return env[SERVICE_REPAIR_POLICY_ENV]?.trim().toLowerCase() === "external" ? "external" : "auto";
}

export function isServiceRepairExternallyManaged(
  policy?: ServiceRepairPolicy,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (policy ?? env[SERVICE_REPAIR_POLICY_ENV]?.trim().toLowerCase()) === "external" ||
    isGatewayExternallySupervised(env)
  );
}

export function isServiceRepairDeferred(
  policy: ServiceRepairPolicy = resolveServiceRepairPolicy(),
): boolean {
  return policy === "update" || isServiceRepairExternallyManaged(policy);
}

export function formatServiceRepairDeferredNote(
  policy: ServiceRepairPolicy = resolveServiceRepairPolicy(),
  guidance?: SupervisorDisplayGuidance,
): string {
  return policy === "update"
    ? "Gateway service repair deferred to update finalization; Doctor left its definition and activation unchanged."
    : guidance
      ? `${EXTERNAL_SERVICE_REPAIR_NOTE} ${formatExternalSupervisorActionRequired("repair the gateway service", guidance)}`
      : EXTERNAL_SERVICE_REPAIR_NOTE;
}

export async function resolveServiceRepairDeferredNote(options?: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  return formatServiceRepairDeferredNote(
    undefined,
    await resolveExternalSupervisorGuidance("repair", options),
  );
}

export async function confirmDoctorServiceRepair(
  prompter: DoctorPrompter,
  params: Parameters<DoctorPrompter["confirmRuntimeRepair"]>[0],
  policy: ServiceRepairPolicy = resolveServiceRepairPolicy(),
): Promise<boolean> {
  return !isServiceRepairDeferred(policy) && (await prompter.confirmRuntimeRepair(params));
}
