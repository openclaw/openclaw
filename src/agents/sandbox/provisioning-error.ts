import {
  collectNestedErrorCandidates,
  formatErrorMessage as formatSharedErrorMessage,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { formatErrorMessage } from "../../infra/errors.js";
import { POSTGRES_QUERY_CANCELED_ERROR_NAME } from "../../infra/postgres-sync/protocol.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerErrorCode,
  retainSqliteWorkerErrorCode,
} from "../../infra/sqlite-worker-error.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isTrustedSecretSurfaceUnavailableError,
  SECRET_DEGRADATION_RETRY_HINT,
} from "../../secrets/runtime-degraded-state.js";
import { AgentRunTerminalNoticeError } from "../agent-run-terminal-notice-error.js";

const SANDBOX_PROVISIONING_ERROR_CODE = "sandbox_provisioning";
const log = createSubsystemLogger("sandbox");
const SANDBOX_WORKSPACE_RECOVERY_NOTICE =
  "This sandbox workspace needs attention. Ask a Gateway administrator to check Files or the Gateway log for recovery details.";

export class SandboxWorkspaceRecoveryError extends AgentRunTerminalNoticeError {
  readonly #administratorError: unknown;

  constructor(administratorError: unknown) {
    super(SANDBOX_WORKSPACE_RECOVERY_NOTICE);
    this.#administratorError = administratorError;
    const uncertain = collectNestedErrorCandidates(administratorError).find((candidate) =>
      hasSqliteWorkerErrorCode(candidate, "outcome-unknown"),
    );
    if (uncertain) {
      retainSqliteWorkerErrorCode(this, uncertain);
    } else {
      const storage = classifyGatewayStorageFailure(administratorError);
      if (storage) {
        Object.assign(this, {
          code: storage,
          ...(storage === "unavailable" ? { errorType: "SqliteWorkerError" } : {}),
          ...(storage === "57014" ? { errorType: POSTGRES_QUERY_CANCELED_ERROR_NAME } : {}),
        });
      }
    }
    log.error(`Sandbox recovery failed: ${formatErrorMessage(administratorError)}`);
  }

  get administratorError(): unknown {
    return this.#administratorError;
  }
}

export class SandboxRuntimeRetiredError extends Error {
  constructor(readonly runtimeId: string) {
    super(`Sandbox runtime "${runtimeId}" has been permanently released.`);
    this.name = "SandboxRuntimeRetiredError";
  }
}

class SandboxProvisioningError extends Error {
  readonly code = SANDBOX_PROVISIONING_ERROR_CODE;
  readonly backendId: string;

  constructor(message: string, params: { backendId: string; cause?: unknown }) {
    super(message, { cause: params.cause });
    this.name = "SandboxProvisioningError";
    this.backendId = params.backendId;
  }
}

export function formatSandboxProvisioningMessage(
  error: unknown,
  options?: { includeCode?: boolean },
) {
  return formatSharedErrorMessage(error, {
    ...options,
    readCauses: (current) => {
      try {
        if (current instanceof SandboxProvisioningError) {
          return [];
        }
      } catch {}
      return readErrorCauses(current);
    },
    replacer: (key, value) =>
      key === "code" && value === SANDBOX_PROVISIONING_ERROR_CODE ? undefined : value,
    redact: redactSensitiveText,
  });
}

export function toSandboxProvisioningError(error: unknown, backendId: string) {
  if (error instanceof SandboxProvisioningError) {
    return error;
  }
  const detail =
    formatSandboxProvisioningMessage(error, {
      includeCode: !(error instanceof AgentRunTerminalNoticeError),
    }) || `Sandbox backend "${backendId}" provisioning failed.`;
  const message = isTrustedSecretSurfaceUnavailableError(error)
    ? `${detail} Fix the referenced secret, run \`${SECRET_DEGRADATION_RETRY_HINT}\`, then retry.`
    : detail;
  return new SandboxProvisioningError(message, { backendId, cause: error });
}

export function isSandboxProvisioningError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some((candidate) => {
    try {
      return (
        candidate instanceof SandboxProvisioningError ||
        (candidate !== null &&
          typeof candidate === "object" &&
          "name" in candidate &&
          candidate.name === "SandboxProvisioningError" &&
          "code" in candidate &&
          candidate.code === SANDBOX_PROVISIONING_ERROR_CODE)
      );
    } catch {
      return false;
    }
  });
}
