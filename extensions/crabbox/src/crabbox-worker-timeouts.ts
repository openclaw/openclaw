import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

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
const WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS = 45 * 60_000;

export const CRABBOX_SETUP_TIMEOUT_MS = 15 * 60_000;
const CRABBOX_NODE_ENROLLMENT_TIMEOUT_FLOOR_MS = 15 * 60_000;
export const CRABBOX_NODE_ENROLLMENT_DIAGNOSTIC_TIMEOUT_MS = 60_000;

export function resolveCrabboxWarmupTimeoutMs(desktop?: boolean): number {
  return desktop
    ? resolveTimeoutMs("plugin.crabbox.desktop-warmup", CRABBOX_DESKTOP_WARMUP_TIMEOUT_MS)
    : resolveTimeoutMs("plugin.crabbox.warmup", CRABBOX_WARMUP_TIMEOUT_MS);
}

export function resolveCrabboxStopTimeoutMs(): number {
  return resolveTimeoutMs("plugin.crabbox.stop", CRABBOX_STOP_TIMEOUT_MS);
}

export function resolveCrabboxSetupTimeoutMs(): number {
  return resolveTimeoutMs("plugin.crabbox.setup", CRABBOX_SETUP_TIMEOUT_MS);
}

export function resolveCrabboxProjectPreparationTimeoutMs(): number {
  return resolveTimeoutMs("plugin.crabbox.project-preparation", 4 * resolveCrabboxSetupTimeoutMs());
}

export function resolveCrabboxMachineCatalogTimeoutMs(): number {
  return resolveTimeoutMs("plugin.crabbox.machine-catalog", CRABBOX_MACHINE_CATALOG_TIMEOUT_MS);
}

function resolveCrabboxWarmImageCommandTimeoutMs(): number {
  return resolveTimeoutMs("plugin.crabbox.warm-image-command", WARM_IMAGE_COMMAND_TIMEOUT_MS);
}

export function resolveCrabboxWarmImageCommandRoundTripTimeoutMs(): number {
  return resolveTimeoutMs(
    "plugin.crabbox.warm-image-command-round-trip",
    WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS,
  );
}

function checkpointSourceLifecycleMs(provider: string): number {
  return provider === "machine0" ? 30 * 60_000 : provider === "daytona" ? 180_000 : 0;
}

function resolveCrabboxWarmImageNativeWaitMs(): number {
  return resolveTimeoutMs(
    "plugin.crabbox.warm-image-native-wait",
    WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS,
  );
}

export function resolveCrabboxCheckpointCaptureBudget(provider: string) {
  const nativeWaitMs = resolveCrabboxWarmImageNativeWaitMs();
  const overheadMs =
    resolveCrabboxWarmImageCommandRoundTripTimeoutMs() + checkpointSourceLifecycleMs(provider);
  const captureMs = resolveTimeoutMs(
    "plugin.crabbox.checkpoint-capture",
    overheadMs + nativeWaitMs,
  );
  return {
    captureMs,
    nativeWaitMs,
    blockingWaitMs: Math.min(nativeWaitMs, captureMs - overheadMs),
  };
}

export function requiredCrabboxCaptureSourceWindowMs(
  provider: string,
  preparationMs: number,
): number {
  const roundTrip = Math.max(
    WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS,
    resolveCrabboxWarmImageCommandRoundTripTimeoutMs(),
  );
  const nativeWait = Math.max(
    WARM_IMAGE_NATIVE_WAIT_TIMEOUT_MS,
    resolveCrabboxWarmImageNativeWaitMs(),
  );
  return (
    (preparationMs > 0 ? Math.max(CRABBOX_NODE_ENROLLMENT_TIMEOUT_FLOOR_MS, preparationMs) : 0) +
    roundTrip +
    Math.max(
      roundTrip + nativeWait + checkpointSourceLifecycleMs(provider),
      resolveCrabboxCheckpointCaptureBudget(provider).captureMs,
    )
  );
}

export function crabboxCaptureExtensionReserveMs(provider: string): number {
  const lifecycleFloor =
    provider === "machine0"
      ? 4 * CRABBOX_COORDINATOR_READ_BUDGET_MS + CRABBOX_LIFECYCLE_MARGIN_MS
      : CRABBOX_LIFECYCLE_TIMEOUT_MS;
  return 4 * Math.max(lifecycleFloor, resolveCrabboxLifecycleTimeoutMs(provider));
}

export function resolveCrabboxWarmImageCaptureTimeoutMs(provider: string): number {
  return resolveTimeoutMs(
    "plugin.crabbox.warm-image-capture",
    8 * resolveCrabboxLifecycleTimeoutMs(provider) +
      resolveCrabboxSetupTimeoutMs() +
      5 * resolveCrabboxWarmImageCommandTimeoutMs() +
      resolveCrabboxWarmImageCommandRoundTripTimeoutMs() +
      resolveCrabboxCheckpointCaptureBudget(provider).captureMs +
      7 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS,
  );
}

export function resolveCrabboxNodeEnrollmentTimeoutMs(bootstrapTimeoutMs?: number): number {
  return Math.max(
    resolveTimeoutMs("plugin.crabbox.node-enrollment", CRABBOX_NODE_ENROLLMENT_TIMEOUT_FLOOR_MS),
    bootstrapTimeoutMs ?? 0,
  );
}

export function resolveCrabboxMachine0ReadyWaitMs(): number {
  return resolveTimeoutMs(
    "plugin.crabbox.machine0-ready-wait",
    4 * CRABBOX_COORDINATOR_READ_BUDGET_MS,
  );
}

export function resolveCrabboxReadyPollIntervalMs(provider: string): number {
  return provider === "machine0" ? 60_000 : 2_000;
}

export function resolveCrabboxLifecycleTimeoutMs(provider: string): number {
  return provider === "machine0"
    ? resolveTimeoutMs(
        "plugin.crabbox.machine0-lifecycle",
        resolveCrabboxMachine0ReadyWaitMs() + CRABBOX_LIFECYCLE_MARGIN_MS,
      )
    : resolveTimeoutMs("plugin.crabbox.lifecycle", CRABBOX_LIFECYCLE_TIMEOUT_MS);
}

export function resolveCrabboxProvisionBaseTimeoutMs(
  profile: CrabboxProvisionTimeoutProfile,
): number {
  return resolveTimeoutMs(
    "plugin.crabbox.provision-allocation",
    resolveCrabboxWarmupTimeoutMs(profile.desktop) +
      resolveCrabboxLifecycleTimeoutMs(profile.provider) *
        (profile.provider === "machine0" ? 2 : 1),
  );
}

export function countCrabboxProvisionSetupPhases(profile: CrabboxProvisionTimeoutProfile): number {
  return Number(Boolean(profile.desktop)) + Number(Boolean(profile.setup));
}

export function resolveCrabboxProvisionCallTimeoutMs(
  profile: CrabboxProvisionTimeoutProfile,
  nodeBootstrapTimeoutMs?: number,
): number {
  return resolveTimeoutMs(
    "plugin.crabbox.provision",
    resolveCrabboxProvisionBaseTimeoutMs(profile) +
      countCrabboxProvisionSetupPhases(profile) * resolveCrabboxSetupTimeoutMs() +
      2 * resolveCrabboxNodeEnrollmentTimeoutMs(nodeBootstrapTimeoutMs) +
      resolveTimeoutMs(
        "plugin.crabbox.node-enrollment-diagnostics",
        CRABBOX_NODE_ENROLLMENT_DIAGNOSTIC_TIMEOUT_MS,
      ) +
      resolveCrabboxStopTimeoutMs() +
      3 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS +
      (profile.warmImage === false
        ? 0
        : resolveCrabboxProjectPreparationTimeoutMs() +
          resolveCrabboxWarmImageCaptureTimeoutMs(profile.provider)),
  );
}

export function resolveCrabboxDestroyTimeoutMs(
  profile: Pick<CrabboxProvisionTimeoutProfile, "provider" | "warmImage">,
): number {
  return resolveTimeoutMs(
    "plugin.crabbox.destroy",
    resolveCrabboxStopTimeoutMs() +
      2 * CRABBOX_COMMAND_SETTLEMENT_TIMEOUT_MS +
      (profile.warmImage === false ? 0 : resolveCrabboxWarmImageCaptureTimeoutMs(profile.provider)),
  );
}
