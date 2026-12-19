import type { HealthCheck, HealthFinding } from "./health-checks.js";

const REGISTRY = new Map<string, HealthCheck>();

class HealthCheckRegistrationError extends Error {
  readonly code = "OC_DOCTOR_DUPLICATE_CHECK";
  constructor(readonly checkId: string) {
    super(`health check already registered: ${checkId}`);
    this.name = "HealthCheckRegistrationError";
  }
}

export function registerHealthCheck(check: HealthCheck): void {
  if (REGISTRY.has(check.id)) {
    throw new HealthCheckRegistrationError(check.id);
  }
  REGISTRY.set(check.id, check);
}

export function listHealthChecks(): readonly HealthCheck[] {
  return [...REGISTRY.values()];
}

export function listExtensionHealthChecksForDoctor(
  coreChecks: readonly Pick<HealthCheck, "id">[],
  unavailablePlugins: readonly HealthFinding[] = [],
): readonly HealthCheck[] {
  const coreIds = new Set(coreChecks.map((check) => check.id));
  const registeredChecks = listHealthChecks();
  for (const check of registeredChecks) {
    if (check.id.startsWith("core/doctor/") || coreIds.has(check.id)) {
      throw new HealthCheckRegistrationError(check.id);
    }
  }
  const checks: HealthCheck[] = [];
  for (const check of registeredChecks) {
    if (check.kind === "core") {
      continue;
    }
    const unavailable = unavailablePlugins.find(
      (finding) => finding.source !== undefined && finding.source === check.source,
    );
    checks.push(
      unavailable
        ? {
            ...check,
            detect: async () => [{ ...unavailable, checkId: check.id }],
            repair: undefined,
          }
        : check,
    );
  }
  return checks;
}

export function getHealthCheck(id: string): HealthCheck | undefined {
  return REGISTRY.get(id);
}

export function clearHealthChecksForTest(): void {
  REGISTRY.clear();
}
