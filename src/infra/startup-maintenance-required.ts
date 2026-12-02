import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { formatErrorMessage } from "./errors.js";

export const GATEWAY_STARTUP_MAINTENANCE_REQUIRED_REASON = "gateway.maintenance_required";

const maintenanceReasons = {
  "state-migrations": "state migration",
  "older-schema": "database schema migration",
  "newer-schema": "a newer OpenClaw build",
  "agent-media": "offline media migration",
  "audit-events-v2": "state database schema migration",
  "legacy-workshop-review-index": "state database schema migration",
  "legacy-cron-run-logs": "cron run history migration",
  "legacy-workspace": "workspace setup state migration",
  "legacy-session-store": "session store migration",
} as const;

export type StartupMaintenanceKind = keyof typeof maintenanceReasons;

export type StartupMaintenanceStore = {
  kind: "agent" | "state";
  foundVersion: number;
  supportedVersion: number;
};

export type StartupMaintenanceDetails = {
  version: 1;
  direction: "older" | "newer" | "unknown";
  stores: readonly StartupMaintenanceStore[];
  action: "repair" | "upgrade" | "diagnostics";
};

export class StartupMaintenanceRequiredError extends Error {
  readonly code = GATEWAY_STARTUP_MAINTENANCE_REQUIRED_REASON;
  readonly stores: readonly StartupMaintenanceStore[];

  constructor(
    readonly kind: StartupMaintenanceKind,
    message: string,
    options?: ErrorOptions & { stores?: readonly StartupMaintenanceStore[] },
  ) {
    super(message, options);
    this.name = "StartupMaintenanceRequiredError";
    this.stores = options?.stores ?? [];
  }

  get reason(): string {
    return maintenanceReasons[this.kind];
  }
}

export function serializeStartupMaintenanceRequiredError(error: StartupMaintenanceRequiredError) {
  const direction =
    error.kind === "newer-schema" ? "newer" : error.kind === "older-schema" ? "older" : "unknown";
  const maintenance: StartupMaintenanceDetails = {
    version: 1,
    direction,
    stores: error.stores.map(({ kind, foundVersion, supportedVersion }) => ({
      kind,
      foundVersion,
      supportedVersion,
    })),
    action: direction === "newer" ? "upgrade" : direction === "older" ? "repair" : "diagnostics",
  };
  return {
    code: error.code,
    kind: error.kind,
    message: formatErrorMessage(error.message),
    maintenance,
  };
}

export function findStartupMaintenanceRequiredError(
  error: unknown,
): StartupMaintenanceRequiredError | undefined {
  const failures = collectNestedErrorCandidates(error).filter(
    (candidate): candidate is StartupMaintenanceRequiredError =>
      candidate instanceof StartupMaintenanceRequiredError,
  );
  // A repairable failure must not hide a database this build cannot open.
  return failures.find((failure) => failure.kind === "newer-schema") ?? failures[0];
}
