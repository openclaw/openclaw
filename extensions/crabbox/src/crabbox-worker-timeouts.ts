type CrabboxProvisionTimeoutProfile = {
  provider: string;
  desktop?: boolean;
  setup?: string;
  warmImage?: boolean;
};

const CRABBOX_ACQUISITION_ENVELOPE_MS = 5 * 60_000;
const CRABBOX_BOOTSTRAP_TIMEOUT_MS = 20 * 60_000;
const CRABBOX_DESKTOP_BOOTSTRAP_TIMEOUT_MS = 45 * 60_000;
const CRABBOX_WARMUP_ATTEMPTS = 2;
export const CRABBOX_WARMUP_TIMEOUT_MS =
  CRABBOX_WARMUP_ATTEMPTS * (CRABBOX_ACQUISITION_ENVELOPE_MS + CRABBOX_BOOTSTRAP_TIMEOUT_MS);
export const CRABBOX_DESKTOP_WARMUP_TIMEOUT_MS =
  CRABBOX_WARMUP_ATTEMPTS *
  (CRABBOX_ACQUISITION_ENVELOPE_MS + CRABBOX_DESKTOP_BOOTSTRAP_TIMEOUT_MS);
const CRABBOX_COORDINATOR_READ_BUDGET_MS = 60_000;
const CRABBOX_LIFECYCLE_MARGIN_MS = 60_000;
export const CRABBOX_LIFECYCLE_TIMEOUT_MS =
  CRABBOX_COORDINATOR_READ_BUDGET_MS + CRABBOX_LIFECYCLE_MARGIN_MS;
export const CRABBOX_RETENTION_MUTATION_TIMEOUT_MS = 3 * 60_000 + CRABBOX_LIFECYCLE_MARGIN_MS;
export const CRABBOX_CONFIG_TIMEOUT_MS = 60_000;
export const CRABBOX_STOP_TIMEOUT_MS =
  2 * 10_000 + 35_000 + 2 * (5 * 60_000 + 20_000) + 5 * 60_000 + 10_000;
const CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS = 10_000;
export const CRABBOX_HEARTBEAT_TIMEOUT_MS = 150_000;

export const CRABBOX_MACHINE_CATALOG_TIMEOUT_MS = 5_000;
export const CRABBOX_DOCTOR_TIMEOUT_MS = 30_000;
export const WARM_IMAGE_COMMAND_TIMEOUT_MS = 60_000;
export const WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS = 180_000;
export const WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS = 45 * 60_000;

export function resolveCrabboxCheckpointCaptureTimeoutMs(provider: string): number {
  const sourceLifecycleMs =
    provider === "machine0" ? 30 * 60_000 : provider === "daytona" ? 180_000 : 0;
  return (
    WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS + WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS + sourceLifecycleMs
  );
}

export function resolveCrabboxWarmImageCaptureTimeoutMs(provider: string): number {
  return (
    8 * resolveCrabboxLifecycleTimeoutMs(provider) +
    CRABBOX_SETUP_TIMEOUT_MS +
    5 * WARM_IMAGE_COMMAND_TIMEOUT_MS +
    WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS +
    resolveCrabboxCheckpointCaptureTimeoutMs(provider) +
    7 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS
  );
}

const CRABBOX_MACHINE0_LIFECYCLE_TIMEOUT_MS =
  4 * CRABBOX_COORDINATOR_READ_BUDGET_MS + CRABBOX_LIFECYCLE_MARGIN_MS;
export const CRABBOX_SETUP_TIMEOUT_MS = 15 * 60_000;
export const CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS = 4 * CRABBOX_SETUP_TIMEOUT_MS;
const CRABBOX_NODE_ENROLLMENT_TIMEOUT_FLOOR_MS = 15 * 60_000;
export const CRABBOX_NODE_ENROLLMENT_DIAGNOSTIC_TIMEOUT_MS = 60_000;

export function resolveCrabboxNodeEnrollmentTimeoutMs(bootstrapTimeoutMs?: number): number {
  return Math.max(CRABBOX_NODE_ENROLLMENT_TIMEOUT_FLOOR_MS, bootstrapTimeoutMs ?? 0);
}

export const CRABBOX_MACHINE0_READY_WAIT_TIMEOUT = "4m";

export function resolveCrabboxReadyPollIntervalMs(provider: string): number {
  return provider === "machine0" ? 60_000 : 2_000;
}

export function resolveCrabboxLifecycleTimeoutMs(provider: string): number {
  return provider === "machine0"
    ? CRABBOX_MACHINE0_LIFECYCLE_TIMEOUT_MS
    : CRABBOX_LIFECYCLE_TIMEOUT_MS;
}

export function resolveCrabboxProvisionBaseTimeoutMs(
  profile: CrabboxProvisionTimeoutProfile,
): number {
  const warmupTimeoutMs = profile.desktop
    ? CRABBOX_DESKTOP_WARMUP_TIMEOUT_MS
    : CRABBOX_WARMUP_TIMEOUT_MS;
  const lifecycleTimeoutMs = resolveCrabboxLifecycleTimeoutMs(profile.provider);
  return warmupTimeoutMs + lifecycleTimeoutMs * (profile.provider === "machine0" ? 2 : 1);
}

export function countCrabboxProvisionSetupPhases(profile: CrabboxProvisionTimeoutProfile): number {
  return Number(Boolean(profile.desktop)) + Number(Boolean(profile.setup));
}

export function resolveCrabboxProvisionCallTimeoutMs(
  profile: CrabboxProvisionTimeoutProfile,
  nodeBootstrapTimeoutMs?: number,
): number {
  return (
    resolveCrabboxProvisionBaseTimeoutMs(profile) +
    countCrabboxProvisionSetupPhases(profile) * CRABBOX_SETUP_TIMEOUT_MS +
    2 * resolveCrabboxNodeEnrollmentTimeoutMs(nodeBootstrapTimeoutMs) +
    CRABBOX_NODE_ENROLLMENT_DIAGNOSTIC_TIMEOUT_MS +
    CRABBOX_STOP_TIMEOUT_MS +
    3 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS +
    (profile.warmImage === false
      ? 0
      : CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS +
        resolveCrabboxWarmImageCaptureTimeoutMs(profile.provider))
  );
}

export function resolveCrabboxDestroyTimeoutMs(
  profile: Pick<CrabboxProvisionTimeoutProfile, "provider" | "warmImage">,
): number {
  return (
    CRABBOX_STOP_TIMEOUT_MS +
    2 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS +
    (profile.warmImage === false ? 0 : resolveCrabboxWarmImageCaptureTimeoutMs(profile.provider))
  );
}
