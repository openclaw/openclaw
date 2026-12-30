import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import {
  GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS,
  GATEWAY_SERVICE_STOP_TIMEOUT_MS,
} from "../../infra/gateway-shutdown-budget.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { UPDATE_ACTIVATION_TIMEOUT_REASON } from "../../shared/update-outcome.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";

export class UpdateActivationTimeoutError extends UpdateCommandRecoveryPendingError {
  readonly reason = UPDATE_ACTIVATION_TIMEOUT_REASON;
  constructor(
    readonly root: string,
    readonly timeoutMs: number,
  ) {
    super(`Update activation exceeded its ${timeoutMs / 1000}-second budget.`);
    this.name = "UpdateActivationTimeoutError";
  }
}

export function assertWindowsPackageActivationBudget(
  remainingMs: number | undefined,
  retainedRuntimeDurationMs: number | undefined,
): void {
  const minimumMs =
    (retainedRuntimeDurationMs ?? 0) +
    resolveTimeoutMs("gateway.service-stop", GATEWAY_SERVICE_STOP_TIMEOUT_MS) +
    resolveTimeoutMs("gateway.restart-replacement", GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS);
  if (remainingMs !== undefined && remainingMs < minimumMs) {
    throw new UpdatePreMutationError(
      "insufficient-activation-budget",
      `Only ${Math.floor(remainingMs / 1_000)}s remain; this Windows package update needs at least ${Math.ceil(minimumMs / 1_000)}s before stopping the Gateway. The running installation was left unchanged. Retry without --timeout or with a longer overall timeout.`,
    );
  }
}
