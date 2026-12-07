/**
 * The bounded operator grant a continuation delegate dispatches under (#1271).
 *
 * A delegate elected by a Gateway operator connection (k6, CLI `agent`, webchat) used to
 * dispatch under whatever request scope armed its timer: the electing connection, which an
 * ordinary disconnect closes, or none after a restart. Election now captures that operator's
 * durable source (principal and scope ceiling) with the record; dispatch restores it through
 * the shared operator-recovery owner, which still fails closed on device revocation and a
 * changed profile, and refuses a source whose current scopes no longer cover the grant.
 * Delegates elected without a Gateway operator (channel and internal turns) carry no grant and
 * dispatch as before.
 *
 * A Gateway that cannot answer yet has not refused anything: the same delegate stays queued
 * and retries on the dispatch hedge, and the grant's expiry is what ends that wait.
 */

import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { decodeQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "../../gateway/operator-run-recovery.js";
import { runOutsideOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { GatewayDispatchUnavailableError } from "../../infra/restart-recovery-errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";
import type { ContinuationDelegateDispatchGrant } from "./types.js";

const log = createSubsystemLogger("continuation/delegate-dispatch");

/**
 * A grant outlives its delegate's due time by this much: room for hedge retries, busy
 * re-arms and a Gateway restart, but an operator's hour-old authorization never fires.
 */
const CONTINUATION_DELEGATE_GRANT_SLACK_MS = 60 * 60 * 1000;

export const DELEGATE_GRANT_RESTORE_RETRY_PHASE = "Waiting for the Gateway to restore its grant";

/** The grant's Gateway is briefly unavailable; only definitive authority loss refuses it. */
export function isRetryableDelegateGrantFailure(error: unknown): boolean {
  return error instanceof GatewayDispatchUnavailableError && error.retryable;
}

function grantRefused(reason: string, cause?: unknown): Error {
  const detail = cause instanceof Error ? `: ${cause.message}` : "";
  return new Error(`Continuation delegate operator dispatch grant ${reason}${detail}.`, {
    cause,
  });
}

/**
 * The electing run's Gateway operator, or nothing when no operator elected. A run's admitted
 * authority outlives its request's connection, so callers outside a tool pass it explicitly.
 */
export async function captureContinuationDelegateDispatchGrant(params: {
  ownerSessionKey: string;
  dueAt: number;
  electingOperatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<ContinuationDelegateDispatchGrant | undefined> {
  const ambient = params.electingOperatorAuthority
    ? { authority: params.electingOperatorAuthority, release: undefined }
    : await captureAmbientGatewayOperatorAuthority({
        missingBindingError: () =>
          new Error("Continuation delegate election requires the operator's Gateway binding."),
      });
  try {
    const source = captureQueuedOperatorRecoverySource(ambient.authority);
    // Channel principals are bound to their channel turn, not to a Gateway connection. A source
    // the recovery owner cannot retain keeps its live authority, as before (accepted edge).
    if (source?.kind !== "gateway") {
      if (source?.kind === "unavailable") {
        log.info(
          `[continuation:delegate-grant-unavailable] session=${params.ownerSessionKey} dispatches under its arming request`,
        );
      }
      return undefined;
    }
    return {
      source,
      ownerSessionKey: params.ownerSessionKey,
      expiresAt: params.dueAt + CONTINUATION_DELEGATE_GRANT_SLACK_MS,
    };
  } finally {
    ambient.release?.();
  }
}

/**
 * Run a delegate's spawn under its grant. The restored source replaces the arming request's
 * scope: neither the electing connection nor whoever armed the timer authorizes the child.
 */
export async function runUnderContinuationDelegateDispatchGrant<T>(
  params: {
    grant: ContinuationDelegateDispatchGrant | undefined;
    ownerSessionKey: string;
    resolveGatewayContext?: GatewayContextResolver;
  },
  run: () => Promise<T>,
): Promise<T> {
  const { grant } = params;
  if (!grant) {
    return await run();
  }
  if (grant.ownerSessionKey !== params.ownerSessionKey) {
    throw grantRefused("belongs to another session");
  }
  if (Date.now() > grant.expiresAt) {
    throw grantRefused("expired");
  }
  const resolveGatewayContext =
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext ?? params.resolveGatewayContext;
  const context = getInProcessGatewayRequestContext(resolveGatewayContext);
  if (!resolveGatewayContext || !context) {
    throw grantRefused("has no Gateway to restore it");
  }
  let restored: Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>>;
  try {
    restored = await restoreGatewayQueuedOperatorRecovery({
      source: grant.source,
      // The child starts under the owner session's agent; a role that no longer admits it refuses.
      agentId: parseAgentSessionKey(grant.ownerSessionKey)?.agentId,
      context,
      assertCurrent: () => {
        if (resolveGatewayContext() !== context) {
          throw new Error("the Gateway instance changed");
        }
      },
    });
  } catch (error) {
    if (isRetryableDelegateGrantFailure(error)) {
      throw error;
    }
    throw grantRefused("was revoked", error);
  }
  try {
    const { authority } = restored;
    // A start narrows a restored source to its current scopes (#202513); the grant is the ceiling.
    const granted = decodeQueuedOperatorRecoverySource(grant.source);
    if (
      granted.kind === "gateway" &&
      !roleScopesAllow({
        role: "operator",
        requestedScopes: granted.snapshot.scopes,
        allowedScopes: authority.scopes,
      })
    ) {
      throw grantRefused("was revoked", new Error("its operator scopes narrowed below the grant"));
    }
    const client = createSyntheticPluginRuntimeClient({
      operatorRoleActor: { kind: "operator", profileId: authority.profileId },
      operatorRunAuthority: authority,
      scopes: [...authority.scopes],
    });
    return await withoutGatewayToolCallerIdentity(() =>
      runOutsideOperatorToolGatewayAuthority(() =>
        withPluginRuntimeGatewayRequestScope(
          { context, resolveGatewayContext, client, isWebchatConnect: () => false },
          run,
        ),
      ),
    );
  } finally {
    restored.release();
  }
}
