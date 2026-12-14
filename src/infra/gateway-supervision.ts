import {
  isDefaultInstallIdentity,
  isNamedProfile,
  resolveNativeServiceProfileConflict,
} from "../config/paths.js";
import {
  GATEWAY_SERVICE_KIND,
  resolveGatewayNativeServiceIdentityConflict,
  resolveGatewaySystemdServiceNameCandidates,
  resolveNodeSystemdServiceName,
} from "../daemon/constants.js";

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

export function formatExternalSupervisorActionRequired(action: string): string {
  return [
    `OpenClaw gateway lifecycle is managed by an external supervisor (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
    `Use that supervisor to ${action}.`,
  ].join(" ");
}

export function formatExternalSupervisorUpdateRequired(): string {
  return [
    `OpenClaw self-update is disabled while gateway lifecycle is managed by an external supervisor (${GATEWAY_SUPERVISOR_MODE_ENV}=external).`,
    "Use the external supervisor's update workflow so it can stop the gateway, update and finalize the runtime, then restart it safely.",
  ].join(" ");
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
  const [, legacy] = resolveGatewaySystemdServiceNameCandidates(env.OPENCLAW_PROFILE);
  return legacy && (unit === legacy || unit === `${legacy}.service`)
    ? { ...env, OPENCLAW_SYSTEMD_UNIT: undefined }
    : env;
}

export function assertGatewayServiceMutationAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
  checkDeadline?: () => void,
  systemdUserUnit?: SystemdUserUnitIdentity,
): void {
  if (isGatewayExternallySupervised(env)) {
    throw new Error(formatExternalSupervisorActionRequired(action));
  }
  const conflictingProfile = resolveNativeServiceProfileConflict(env);
  if (conflictingProfile) {
    if (conflictingProfile !== conflictingProfile.toLowerCase()) {
      const platformName = process.platform === "win32" ? "Windows" : "macOS";
      throw new Error(
        `service management skipped: ${platformName} profile "${conflictingProfile}" is not lowercase-safe for case-insensitive state and native-service paths. Use a lowercase profile name to ${action}, or keep this profile runtime-only without a native service.`,
      );
    }
    throw new Error(
      `service management skipped: macOS profile "${conflictingProfile}" conflicts with a reserved LaunchAgent identity. Choose a different profile name to ${action}.`,
    );
  }
  let identityEnv = env;
  if (process.platform === "linux" && systemdUserUnit && isNamedProfile(env)) {
    const { unitName, savedUnit } = systemdUserUnit;
    const name = unitName.replace(/\.service$/u, "");
    const selected = env.OPENCLAW_SYSTEMD_UNIT?.trim();
    const saved = savedUnit?.trim();
    if (
      (selected && selected !== name && selected !== unitName) ||
      (saved && saved !== name && saved !== unitName)
    ) {
      throw new Error(
        "The service names don't match. Correct OPENCLAW_SYSTEMD_UNIT in the service file and try again.",
      );
    }
    const kind = env.OPENCLAW_SERVICE_KIND?.trim();
    const ambiguous = name.startsWith(`${resolveNodeSystemdServiceName()}-`);
    if (kind === GATEWAY_SERVICE_KIND || (!kind && !ambiguous)) {
      identityEnv = resolveGatewayServiceInspectionIdentity(env);
    }
  }
  const serviceIdentityConflict = resolveGatewayNativeServiceIdentityConflict(identityEnv);
  if (serviceIdentityConflict) {
    const platformName =
      process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    throw new Error(
      `service management skipped: named profiles cannot override ${serviceIdentityConflict.envKey} for ${platformName} service management. Unset ${serviceIdentityConflict.envKey} so OpenClaw derives the native service identity from OPENCLAW_PROFILE to ${action}, or keep this profile runtime-only without a native service.`,
    );
  }
  if (!isDefaultInstallIdentity(identityEnv, undefined, undefined, checkDeadline)) {
    throw new Error(
      `${NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON}. Rerun with HOME set to the OS account home, OPENCLAW_HOME either unset or pointing at that same home, and OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH either unset or pointing at the canonical paths for that account home and profile to ${action}.`,
    );
  }
}

export function resolveGatewayServiceMutationError(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
  checkDeadline?: () => void,
): Error | null {
  try {
    assertGatewayServiceMutationAllowed(action, env, checkDeadline);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
