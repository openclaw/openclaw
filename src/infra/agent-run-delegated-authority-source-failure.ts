// Diagnostic retention + logging for delegated-authority source checks that refused.
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";
import { formatErrorMessage, readErrorName } from "./errors.js";

const log = createSubsystemLogger("gateway/agent-run-registry");

/**
 * Diagnostic only: retain the first source-throw cause for an authority and name it in the
 * gateway log, so a later `worker turn authority changed` abort stays attributable. The
 * retained cause never restores a released claim; no behavior change.
 */
export function recordDelegatedAuthoritySourceFailure(
  failures: WeakMap<AgentRunDelegatedAuthority, { cause: unknown }>,
  authority: AgentRunDelegatedAuthority,
  error: unknown,
): void {
  if (failures.has(authority)) {
    return;
  }
  failures.set(authority, { cause: error });
  log.warn(
    `agent run delegated authority source check failed ` +
      `(run ${authority.operationalRunInstance.runId}, claim ${authority.claimId}, ` +
      `generation ${authority.lifecycleGeneration}): ` +
      `${readErrorName(error)}: ${formatErrorMessage(error)}`,
  );
}
