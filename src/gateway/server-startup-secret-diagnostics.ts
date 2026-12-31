import { formatRecoveryCommand } from "../cli/command-format.js";
import { isProviderScopedSecretResolutionError } from "../secrets/resolve-errors.js";
import {
  formatSecretDegradationRetryHint,
  redactSecretDegradationReason,
  type DegradedSecretOwner,
  type SecretDegradation,
  type SecretDegradationRetryContext,
} from "../secrets/runtime-degraded-state.js";
import type { GatewayStartupLog } from "./server-startup-config-helpers.js";

function logSecretDegradation(
  log: GatewayStartupLog,
  degradation: SecretDegradation,
  context?: SecretDegradationRetryContext | "database-owner",
): void {
  const mismatch = context === "database-owner";
  const reason = mismatch
    ? "agent database belongs to another agent"
    : redactSecretDegradationReason(degradation.reason);
  const retryHint = mismatch
    ? formatRecoveryCommand("openclaw doctor --lint --only core/doctor/agent-database-admission")
    : formatSecretDegradationRetryHint(reason, context);
  log.warn(
    `[SECRETS_DEGRADED] ${degradation.state} ${degradation.kind}:${degradation.id}: ` +
      `${reason}. ${mismatch ? "Inspect" : "Retry"}: ${retryHint}.`,
    {
      event: "secrets.degraded",
      ownerKind: degradation.kind,
      ownerId: degradation.id,
      reason,
      state: degradation.state,
      retryHint,
    },
  );
}

function logSecretProviderDegradation(
  log: GatewayStartupLog,
  providerFailure: NonNullable<DegradedSecretOwner["providerFailures"]>[number],
  degradations: SecretDegradation[],
  context?: SecretDegradationRetryContext,
): void {
  const reason = redactSecretDegradationReason(
    degradations[0]?.reason ?? "secret resolution failed",
  );
  const retryHint = formatSecretDegradationRetryHint(reason, context);
  const affectedOwners = degradations
    .map(({ kind, id, state }) => ({ ownerKind: kind, ownerId: id, state }))
    .toSorted(
      (left, right) =>
        left.ownerKind.localeCompare(right.ownerKind) || left.ownerId.localeCompare(right.ownerId),
    );
  const affectedOwnerSummary = affectedOwners
    .map((owner) => `${owner.state} ${owner.ownerKind}:${owner.ownerId}`)
    .join(", ");
  log.warn(
    `[SECRETS_PROVIDER_DEGRADED] ${providerFailure.source}:${providerFailure.provider}: ${reason}. ` +
      `Affected owners: ${affectedOwnerSummary}. Retry: ${retryHint}.`,
    {
      event: "secrets.provider_degraded",
      source: providerFailure.source,
      provider: providerFailure.provider,
      reason,
      affectedOwners,
      retryHint,
    },
  );
}

export function logPreparedSecretDegradations(
  log: GatewayStartupLog,
  owners: DegradedSecretOwner[],
): void {
  const providerDegradations = new Map<
    string,
    {
      providerFailure: NonNullable<DegradedSecretOwner["providerFailures"]>[number];
      degradations: SecretDegradation[];
    }
  >();
  for (const owner of owners) {
    const degradation: SecretDegradation = {
      kind: owner.ownerKind,
      id: owner.ownerId,
      reason: owner.reason,
      state: owner.degradationState ?? "cold",
      retryHint: formatSecretDegradationRetryHint(owner.reason),
    };
    if (!owner.providerFailures?.length) {
      logSecretDegradation(
        log,
        degradation,
        owner.databaseOwnershipMismatch ? "database-owner" : undefined,
      );
      continue;
    }
    if (owner.refFailureReason) {
      logSecretDegradation(log, { ...degradation, reason: owner.refFailureReason });
    }
    for (const providerFailure of owner.providerFailures) {
      const key = `${providerFailure.source}\0${providerFailure.provider}`;
      let group = providerDegradations.get(key);
      if (!group) {
        group = { providerFailure, degradations: [] };
        providerDegradations.set(key, group);
      }
      group.degradations.push({ ...degradation, reason: "secret provider failed" });
    }
  }
  for (const group of providerDegradations.values()) {
    logSecretProviderDegradation(log, group.providerFailure, group.degradations);
  }
}

export function logThrownSecretDegradations(
  log: GatewayStartupLog,
  error: unknown,
  degradations: SecretDegradation[],
  context?: SecretDegradationRetryContext,
): void {
  if (isProviderScopedSecretResolutionError(error)) {
    logSecretProviderDegradation(
      log,
      { source: error.source, provider: error.provider },
      degradations,
      context,
    );
    return;
  }
  for (const degradation of degradations) {
    logSecretDegradation(log, degradation, context);
  }
}
