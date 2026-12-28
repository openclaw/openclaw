import { isStartupConfigRefusal } from "../../commands/doctor-startup-migration-refusal.js";
import { isInvalidConfigError } from "../../config/io.invalid-config.js";
import { isGatewayEffectiveConfigConflictError } from "../../gateway/server-runtime-config.js";
import { ClientCredentialProfileError } from "../../infra/client-credential-ipc.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage, readErrorName } from "../../infra/errors.js";
import { GatewayLockError } from "../../infra/gateway-lock.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { findStartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";
import { isTailscaleRouteOwnershipConflictError } from "../../infra/tailscale-route-ownership-error.js";
import { withoutFileLogging } from "../../logging/state.js";
import { defaultRuntime } from "../../runtime.js";
import { OpenClawDatabaseSchemaPreflightError } from "../../state/openclaw-database-preflight.messages.js";
import { reportLauncherUsageError } from "../../update/launcher-usage-error.js";
import { formatCliCommand, formatRecoveryCommand } from "../command-format.js";
import { dropInvalidCliProfileEnv } from "../profile.js";

export function isGatewayLockError(err: unknown): err is GatewayLockError {
  return err instanceof GatewayLockError || readErrorName(err) === "GatewayLockError";
}

export function resolveGatewayStartupFailureExitCode(err: unknown): number {
  return isInvalidConfigError(err) ||
    isTailscaleRouteOwnershipConflictError(err) ||
    isGatewayEffectiveConfigConflictError(err) ||
    isStartupConfigRefusal(err)
    ? 78
    : 1;
}

export function findClientCredentialProfileError(
  error: unknown,
): ClientCredentialProfileError | undefined {
  for (const candidate of collectNestedErrorCandidates(error)) {
    if (candidate instanceof ClientCredentialProfileError) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveGatewayStartupMaintenanceReason(error: unknown) {
  return findStartupMaintenanceRequiredError(error)?.reason;
}

export async function handleGatewayStartupMaintenance(error: unknown): Promise<boolean> {
  const profileError = findClientCredentialProfileError(error);
  if (profileError) {
    dropInvalidCliProfileEnv();
    withoutFileLogging(() => defaultRuntime.error(`[openclaw] ${profileError.message}`));
    reportLauncherUsageError(profileError.exitCode);
    defaultRuntime.exit(profileError.exitCode);
    return true;
  }
  const maintenance = findStartupMaintenanceRequiredError(error);
  if (!maintenance) {
    return false;
  }
  const reason = maintenance.reason;
  let refusal = maintenance;
  if (
    maintenance.kind === "newer-schema" &&
    !(maintenance instanceof OpenClawDatabaseSchemaPreflightError)
  ) {
    try {
      const { preflightOpenClawDatabaseSchemas } =
        await import("../../state/openclaw-database-preflight.js");
      const schemas = await preflightOpenClawDatabaseSchemas({ env: process.env });
      if (schemas.incompatible.length > 0) {
        refusal = new OpenClawDatabaseSchemaPreflightError(schemas.incompatible);
      }
    } catch {}
  }
  const stop = `Stop the service with ${formatCliCommand("openclaw gateway stop")} (or its service owner), then`;
  const guidance =
    reason === "a newer OpenClaw build"
      ? `${stop} restore your pre-update backup created with ${formatCliCommand("openclaw backup create")}, then start it again with ${formatCliCommand("openclaw gateway start")}. See https://docs.openclaw.ai/install/updating#rollback.`
      : `${stop} run ${formatCliCommand("openclaw doctor --fix")}, then start it again with ${formatCliCommand("openclaw gateway start")}.`;
  const report = (message: string) => withoutFileLogging(() => defaultRuntime.error(message));
  let parked = false;
  try {
    const { parkCurrentLaunchAgentForMaintenance } = await import("../../daemon/launchd.js");
    parked = await parkCurrentLaunchAgentForMaintenance();
  } catch (parkError) {
    report(`Failed to park the managed LaunchAgent: ${formatErrorMessage(parkError)}`);
  }
  const detail =
    refusal instanceof OpenClawDatabaseSchemaPreflightError
      ? formatErrorMessage(refusal)
      : `${formatErrorMessage(error)}. Gateway requires ${reason}. ${guidance}`;
  report(`Gateway failed to start: ${detail}${parked ? " Parked the managed LaunchAgent." : ""}`);
  defaultRuntime.exit(78);
  return true;
}

export async function handleGatewayLockFailure(
  err: GatewayLockError,
  port: number,
  exitCode: number,
): Promise<void> {
  const storageFailure =
    err.databasePath &&
    collectNestedErrorCandidates(err)
      .map((cause) => {
        if (
          hasErrnoCode(cause, "EACCES") ||
          hasErrnoCode(cause, "EPERM") ||
          hasErrnoCode(cause, "EROFS")
        ) {
          return "SQLITE_READONLY";
        }
        if (hasErrnoCode(cause, "EIO")) {
          return "SQLITE_IOERR";
        }
        return classifyGatewayStorageFailure(cause);
      })
      .find(
        (failure) =>
          failure === "SQLITE_READONLY" || failure === "SQLITE_FULL" || failure === "SQLITE_IOERR",
      );
  if (storageFailure) {
    const guidance =
      storageFailure === "SQLITE_READONLY"
        ? "The state database is read-only or not writable by this user. Fix ownership and permissions for this path and its parent directory, or remount the volume writable. If the file is immutable, clear its immutable flag (on macOS: chflags nouchg)."
        : storageFailure === "SQLITE_FULL"
          ? "The disk is full. Free up space on the volume containing this path."
          : "The state database could not be opened or written. Check access to this path and its parent directory, and check the volume for I/O errors.";
    defaultRuntime.error(
      `Gateway failed to start: storage failure at ${err.databasePath}. ${guidance} Run ${formatCliCommand("openclaw doctor")} for general diagnostics.`,
    );
    defaultRuntime.exit(exitCode);
    return;
  }
  const errMessage = formatErrorMessage(err);
  const portHint =
    err.message.startsWith("another gateway instance is already listening") &&
    hasErrnoCode(err.cause, "EADDRINUSE")
      ? `\nIf another program is using the port, stop it or use a different port: ${formatRecoveryCommand("openclaw gateway run --port <port>")}`
      : "";
  defaultRuntime.error(
    `Gateway failed to start: ${errMessage}\nIf the gateway is supervised, stop it with: ${formatRecoveryCommand("openclaw gateway stop")}${portHint}`,
  );
  try {
    const [{ formatPortDiagnostics }, { inspectPortUsage }] = await Promise.all([
      import("../../infra/ports-format.js"),
      import("../../infra/ports-inspect.js"),
    ]);
    const diagnostics = await inspectPortUsage(port);
    if (diagnostics.status === "busy") {
      for (const line of formatPortDiagnostics(diagnostics)) {
        defaultRuntime.error(line);
      }
    }
  } catch {}
  const { maybeExplainGatewayServiceStop } = await import("./shared.js");
  await maybeExplainGatewayServiceStop();
  defaultRuntime.exit(exitCode);
}
