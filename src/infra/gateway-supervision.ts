import {
  isDefaultInstallIdentity,
  isNamedProfile,
  resolveNativeServiceProfileConflict,
} from "../config/paths.js";
import {
  GATEWAY_SERVICE_KIND,
  resolveGatewayNativeServiceIdentityConflict,
  resolveLegacyGatewayProfileUnit,
} from "../daemon/constants.js";
import type { SupervisorDisplayGuidance } from "../plugins/supervisor-guidance.js";

const GATEWAY_SUPERVISOR_MODE_ENV = "OPENCLAW_SUPERVISOR_MODE";
export const EXTERNAL_SUPERVISOR_UPDATE_REQUIRED_REASON = "external-supervisor-update-required";
export const NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON =
  "service management skipped: non-default state dir or config path";

export function isGatewayExternallySupervised(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GATEWAY_SUPERVISOR_MODE_ENV]?.trim().toLowerCase() === "external";
}

export function resolveGatewayPlatformSupervisor(
  env: NodeJS.ProcessEnv = process.env,
): "external" | "kubernetes" | undefined {
  if (isGatewayExternallySupervised(env)) {
    return "external";
  }
  return env.KUBERNETES_SERVICE_HOST?.trim() && env.KUBERNETES_SERVICE_PORT?.trim()
    ? "kubernetes"
    : undefined;
}

export function formatExternalSupervisorActionRequired(
  action: string,
  guidance?: SupervisorDisplayGuidance,
): string {
  if (guidance) {
    return [
      `OpenClaw gateway lifecycle is managed by ${guidance.name} (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
      formatSupervisorCommand(guidance),
    ].join("\n");
  }
  return [
    `OpenClaw gateway lifecycle is managed by an external supervisor (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
    `Use that supervisor to ${action}.`,
  ].join(" ");
}

export function formatExternalSupervisorUpdateRequired(
  guidance?: SupervisorDisplayGuidance,
): string {
  if (guidance) {
    return [
      `OpenClaw self-update is disabled while gateway lifecycle is managed by ${guidance.name} (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
      formatSupervisorCommand(guidance),
    ].join("\n");
  }
  return [
    `OpenClaw self-update is disabled while gateway lifecycle is managed by an external supervisor (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
    "Use the external supervisor's update workflow so it can stop the gateway, update and finalize the runtime, then restart it safely.",
  ].join(" ");
}

export class GatewayServiceMutationRefusalError extends Error {}

export class SystemdProfileConflictError extends GatewayServiceMutationRefusalError {
  constructor(
    readonly problem: string,
    readonly nextAction: string,
  ) {
    super(`${problem} ${nextAction}`);
  }
}

export type SystemdUserUnitIdentity = {
  unitName: string;
  savedUnit: string | undefined;
};

export function resolveGatewayServiceInspectionIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const unit = env.OPENCLAW_SYSTEMD_UNIT?.trim();
  if (process.platform !== "linux" || !unit || !isNamedProfile(env)) {
    return env;
  }
  const legacy = resolveLegacyGatewayProfileUnit(env.OPENCLAW_PROFILE);
  return legacy && (unit === legacy || `${unit}.service` === legacy)
    ? { ...env, OPENCLAW_SYSTEMD_UNIT: undefined }
    : env;
}

export function assertGatewayServiceMutationAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
  guidance?: SupervisorDisplayGuidance,
  checkDeadline?: () => void,
  systemdUserUnit?: SystemdUserUnitIdentity,
): void {
  if (isGatewayExternallySupervised(env)) {
    throw new GatewayServiceMutationRefusalError(
      formatExternalSupervisorActionRequired(action, guidance),
    );
  }
  const conflictingProfile = resolveNativeServiceProfileConflict(env);
  if (conflictingProfile) {
    if (conflictingProfile !== conflictingProfile.toLowerCase()) {
      const platformName = process.platform === "win32" ? "Windows" : "macOS";
      throw new GatewayServiceMutationRefusalError(
        `service management skipped: ${platformName} profile "${conflictingProfile}" is not lowercase-safe for case-insensitive state and native-service paths. Use a lowercase profile name to ${action}, or keep this profile runtime-only without a native service.`,
      );
    }
    throw new GatewayServiceMutationRefusalError(
      `service management skipped: macOS profile "${conflictingProfile}" conflicts with a reserved LaunchAgent identity. Choose a different profile name to ${action}.`,
    );
  }
  let identityEnv = env;
  if (process.platform === "linux" && systemdUserUnit && isNamedProfile(env)) {
    const { unitName, savedUnit } = systemdUserUnit;
    const name = unitName.replace(/\.service$/u, "");
    const selected = env.OPENCLAW_SYSTEMD_UNIT?.trim();
    const saved = savedUnit?.trim();
    if (saved && saved !== name && saved !== unitName) {
      throw new GatewayServiceMutationRefusalError(
        "The saved service name doesn't match the installed service. Correct OPENCLAW_SYSTEMD_UNIT in the service file and try again.",
      );
    }
    if (selected && selected !== name && selected !== unitName) {
      throw new SystemdProfileConflictError(
        "The service name in your shell doesn't match the installed service.",
        "Unset OPENCLAW_SYSTEMD_UNIT in your shell and try again.",
      );
    }
    const kind = env.OPENCLAW_SERVICE_KIND?.trim();
    if (!kind || kind === GATEWAY_SERVICE_KIND) {
      identityEnv = resolveGatewayServiceInspectionIdentity(env);
    }
  }
  const serviceIdentityConflict = resolveGatewayNativeServiceIdentityConflict(identityEnv);
  if (serviceIdentityConflict) {
    const platformName =
      process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    throw new GatewayServiceMutationRefusalError(
      `service management skipped: named profiles cannot override ${serviceIdentityConflict.envKey} for ${platformName} service management. Unset ${serviceIdentityConflict.envKey} so OpenClaw derives the native service identity from OPENCLAW_PROFILE to ${action}, or keep this profile runtime-only without a native service.`,
    );
  }
  if (!isDefaultInstallIdentity(identityEnv, undefined, undefined, checkDeadline)) {
    throw new GatewayServiceMutationRefusalError(
      `${NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON}. Rerun with HOME set to the OS account home, OPENCLAW_HOME either unset or pointing at that same home, and OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH either unset or pointing at the canonical paths for that account home and profile to ${action}.`,
    );
  }
}

export function resolveGatewayServiceMutationError(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
  guidance?: SupervisorDisplayGuidance,
  checkDeadline?: () => void,
): Error | null {
  try {
    assertGatewayServiceMutationAllowed(action, env, guidance, checkDeadline);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function formatSupervisorCommand(guidance: SupervisorDisplayGuidance): string {
  const action = guidance.action.charAt(0).toUpperCase() + guidance.action.slice(1);
  const location = guidance.runFrom ? ` (${guidance.runFrom})` : "";
  return `${action}${location}: ${guidance.command}`;
}
