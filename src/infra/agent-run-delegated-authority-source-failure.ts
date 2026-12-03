// Diagnostic retention + logging for delegated-authority source checks that refused.
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";
import { formatErrorMessage, readErrorName } from "./errors.js";

const log = createSubsystemLogger("gateway/agent-run-registry");

const delegatedAuthorityFailures = new WeakMap<AgentRunDelegatedAuthority, { cause: unknown }>();
/**
 * A derived approval lease is a sibling authority carrying the parent's run and lifecycle
 * generation, so a later lookup (`refuseOwner` holds the lease) cannot find the parent's
 * retained cause by object identity. This second key reaches under the parent authority.
 * Diagnostic text only; bounded so a long-lived gateway cannot retain every failed run.
 */
const delegatedAuthorityFailuresByRunGeneration = new Map<string, { cause: unknown }>();
const DELEGATED_AUTHORITY_FAILURE_RETENTION = 512;

function delegatedAuthorityFailureKey(runId: string, lifecycleGeneration: string): string {
  return `${runId}\u0000${lifecycleGeneration}`;
}

/** Diagnostic only: a retained failure never restores a released claim. */
export function readAgentRunDelegatedAuthorityFailure(
  authority: AgentRunDelegatedAuthority,
): { cause: unknown } | undefined {
  return (
    delegatedAuthorityFailures.get(authority) ??
    delegatedAuthorityFailuresByRunGeneration.get(
      delegatedAuthorityFailureKey(
        authority.operationalRunInstance.runId,
        authority.lifecycleGeneration,
      ),
    )
  );
}

/**
 * Diagnostic only: retain the first source-throw cause for an authority and name it in the
 * gateway log, so a later `worker turn authority changed` abort stays attributable. The
 * retained cause never restores a released claim; no behavior change.
 */
export function recordDelegatedAuthoritySourceFailure(
  authority: AgentRunDelegatedAuthority,
  error: unknown,
): void {
  if (delegatedAuthorityFailures.has(authority)) {
    return;
  }
  delegatedAuthorityFailures.set(authority, { cause: error });
  log.warn(
    `agent run delegated authority source check failed ` +
      `(run ${authority.operationalRunInstance.runId}, claim ${authority.claimId}, ` +
      `generation ${authority.lifecycleGeneration}): ` +
      `${readErrorName(error)}: ${formatErrorMessage(error)}`,
  );
  const key = delegatedAuthorityFailureKey(
    authority.operationalRunInstance.runId,
    authority.lifecycleGeneration,
  );
  if (delegatedAuthorityFailuresByRunGeneration.has(key)) {
    return;
  }
  delegatedAuthorityFailuresByRunGeneration.set(key, { cause: error });
  while (delegatedAuthorityFailuresByRunGeneration.size > DELEGATED_AUTHORITY_FAILURE_RETENTION) {
    const oldest = delegatedAuthorityFailuresByRunGeneration.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    delegatedAuthorityFailuresByRunGeneration.delete(oldest);
  }
}
