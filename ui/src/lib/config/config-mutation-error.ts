import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import type { RuntimeConfigState } from "./config-state-model.ts";

export class ConfigDraftConflictError extends Error {}

export function isConfigMutationConflict(error: unknown): boolean {
  if (error instanceof ConfigDraftConflictError) {
    return true;
  }
  if (!(error instanceof GatewayRequestError) || error.gatewayCode !== ErrorCodes.INVALID_REQUEST) {
    return false;
  }
  const details = isRecord(error.details) ? error.details : null;
  return (
    details?.mutationAccepted !== true &&
    details?.publication === undefined &&
    details?.persistedConfig === undefined &&
    (details?.code === "CONFIG_MUTATION_CONFLICT" ||
      (details?.code === undefined &&
        /^(?:included )?config changed since last load(?:; re-run config.get and retry)?$/u.test(
          error.message,
        )))
  );
}

export function configMutationFailure(
  state: RuntimeConfigState,
  error: unknown,
  formattedMessage = formatUiError(error),
) {
  let message = formattedMessage;
  const details =
    error instanceof GatewayRequestError && isRecord(error.details) ? error.details : null;
  const hasRecoveryOutcome =
    details && (details.publication === "partial" || details.publication === "complete");
  if (hasRecoveryOutcome) {
    if (details.rollbackStatus !== "restored") {
      if (typeof details.configPath === "string") {
        message = t(
          details.rollbackStatus === "not-restored"
            ? "configView.recoveryNotRestored"
            : "configView.recoveryUnknown",
          { path: details.configPath },
        );
        if (typeof details.recoveryBackupPath === "string") {
          message += "\n" + t("configView.recoveryBackup", { path: details.recoveryBackupPath });
        }
      }
      state.configRecoveryError = message;
    }
    return { status: "error" as const, message };
  }
  if (details?.mutationAccepted === true) {
    return { status: "error" as const, message };
  }
  if (
    isConfigMutationConflict(error) &&
    (details?.code !== "CONFIG_MUTATION_CONFLICT" ||
      (error instanceof GatewayRequestError && error.retryable))
  ) {
    return { status: "conflict" as const, message };
  }
  if (
    error instanceof GatewayRequestError &&
    isGatewayProtocolResponseError(error) &&
    error.gatewayCode === ErrorCodes.INVALID_REQUEST &&
    details?.publication === undefined &&
    details?.persistedConfig === undefined &&
    Array.isArray(details?.issues) &&
    details.issues.length > 0 &&
    details.issues.every(
      (issue) =>
        isRecord(issue) && typeof issue.path === "string" && typeof issue.message === "string",
    )
  ) {
    return {
      status: "rejected" as const,
      message: message.replace(/^GatewayRequestError: /u, ""),
    };
  }
  return { status: "error" as const, message };
}

export function isDefinitiveConfigMutationRejection(err: unknown): boolean {
  if (!(err instanceof GatewayRequestError)) {
    return false;
  }
  const details = isRecord(err.details) ? err.details : null;
  if (details && (details.publication === "partial" || details.publication === "complete")) {
    return details.rollbackStatus === "restored";
  }
  if (details?.mutationAccepted === true) {
    return false;
  }
  return err.gatewayCode === ErrorCodes.INVALID_REQUEST || err.gatewayCode === ErrorCodes.FORBIDDEN;
}
