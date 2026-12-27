import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import type { LockPayload } from "./gateway-lock-payload.js";

export function isTransientStateSchemaOwner(
  holder: Pick<LockPayload, "role" | "stateOwnerKind"> | undefined,
): boolean {
  return holder?.role === "sqlite-maintenance" && holder.stateOwnerKind === "schema";
}

export type GatewayStateOwnerHolderLock =
  | "compatibility"
  | "verified-compatibility"
  | "unconfirmed";

const GATEWAY_STATE_PROCESS_OWNER_RETIRED_MESSAGE =
  "OpenClaw state process owner is no longer current";

export function createGatewayStateProcessOwnerRetiredError(): Error {
  return new Error(GATEWAY_STATE_PROCESS_OWNER_RETIRED_MESSAGE);
}

export const StateDatabaseAccessError = resolveGlobalSingleton(
  Symbol.for("openclaw.stateDatabaseAccessError"),
  () =>
    class extends Error {
      override name = "StateDatabaseAccessError";
    },
);
export type StateDatabaseAccessError = InstanceType<typeof StateDatabaseAccessError>;

export const GatewayStateOwnerContentionError = resolveGlobalSingleton(
  Symbol.for("openclaw.gatewayStateOwnerContentionError"),
  () =>
    class StateOwnerContentionError extends Error {
      constructor(
        public readonly databasePath: string,
        public override readonly cause?: unknown,
        public readonly holderDetail?: string,
        public readonly holder?: Pick<LockPayload, "pid" | "role" | "stateOwnerKind"> & {
          recovery?: string;
        },
        public readonly holderLock?: GatewayStateOwnerHolderLock,
      ) {
        super(
          holderLock === "unconfirmed" && holderDetail
            ? `OpenClaw state database is busy at ${databasePath}. ${holderDetail}`
            : `OpenClaw state database is busy at ${databasePath}. ${holderDetail ? `${holderDetail} ` : ""}Wait for the other OpenClaw process to finish, then retry. If it persists, run \`openclaw gateway status\` and check for other OpenClaw processes using the same state directory. A running Gateway can hold this ownership until it stops; stop it through its service manager or original terminal before retrying.`,
        );
        this.name = "GatewayStateOwnerContentionError";
      }

      transientSchemaRetry(
        remainingMs: number,
        pollIntervalMs: number,
      ): false | { delayMs: number } {
        return remainingMs > 0 &&
          (isTransientStateSchemaOwner(this.holder) ||
            (this.holderLock === "verified-compatibility" &&
              this.holder?.role === "agent-embedded" &&
              this.holder.stateOwnerKind === "schema"))
          ? { delayMs: Math.min(pollIntervalMs, remainingMs) }
          : false;
      }
    },
);
export type GatewayStateOwnerContentionError = InstanceType<
  typeof GatewayStateOwnerContentionError
>;

export function isUnconfirmedStateOwnerError(
  error: unknown,
): error is GatewayStateOwnerContentionError {
  return error instanceof GatewayStateOwnerContentionError && error.holderLock === "unconfirmed";
}

export function findUnconfirmedStateOwnerError(
  error: unknown,
): GatewayStateOwnerContentionError | undefined {
  return collectNestedErrorCandidates(error).find(isUnconfirmedStateOwnerError);
}

export const StateDatabaseMaintenanceScopeError = resolveGlobalSingleton(
  Symbol.for("openclaw.stateDatabaseMaintenanceScopeError"),
  () =>
    class extends StateDatabaseAccessError {
      override name = "StateDatabaseMaintenanceScopeError";

      constructor(databasePath: string) {
        super(
          `Internal state ownership error at ${databasePath}: this process holds maintenance ownership without an active schema lease or maintenance scope. Retry the command; if it persists, report this error.`,
        );
      }
    },
);

export const StateDatabaseAdmissionPendingError = resolveGlobalSingleton(
  Symbol.for("openclaw.stateDatabaseAdmissionPendingError"),
  () =>
    class extends StateDatabaseAccessError {
      constructor(
        readonly databasePath: string,
        message: string,
        readonly holderPid?: number,
        readonly localHolder?: boolean,
      ) {
        super(message);
      }
    },
);

export const StateDatabaseOfflineMaintenanceError = resolveGlobalSingleton(
  Symbol.for("openclaw.stateDatabaseOfflineMaintenanceError"),
  () =>
    class extends StateDatabaseAccessError {
      constructor(
        readonly databasePath: string,
        message: string,
        readonly holderPid?: number,
        readonly localHolder = false,
      ) {
        super(message);
      }
    },
);

export function isStateDatabaseAdmissionRefusal(error: unknown) {
  return (
    error instanceof StateDatabaseAdmissionPendingError ||
    error instanceof StateDatabaseOfflineMaintenanceError
  );
}
