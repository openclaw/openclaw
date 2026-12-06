import { ErrorCodes, validateWakeParams } from "../../../packages/gateway-protocol/src/index.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope-config.js";
import { captureSessionEventTargetForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { isSubagentSessionKey, normalizeAgentId } from "../../routing/session-key.js";
import {
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
  resolveAgentHarnessSessionStoreEntryError,
} from "../../sessions/agent-harness-session-key.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { acceptGatewayDeviceSourceAuthority } from "../device-revocation.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../operator-role-enforcement.js";
import {
  resolveOperatorRolePolicy,
  authorizeGatewaySessionCreation,
} from "../operator-role-policy.js";
import { captureManualWakeRequester } from "../operator-run-recovery.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { readCronCallerScope } from "./cron-caller-scope.js";
import { respondRefusedCronAgent } from "./cron-job-access.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandler } from "./types.js";
import { assertValidParams } from "./validation.js";

export const cronWakeHandler: GatewayRequestHandler = async ({
  params,
  respond,
  context,
  client,
  hasCurrentClientAuthority,
  signal,
  sessionMutationCommitGuard,
}) => {
  if (!assertValidParams(params, validateWakeParams, "wake", respond)) {
    return;
  }
  // Caller-supplied sessionKey / agentId thread through to `cron.wake` so
  // multi-session deployments wake the originating conversation lane
  // instead of the heartbeat / main default. Empty strings are dropped
  // (schema permits omission; presence with empty payload should not
  // override the default).
  const p = params;
  const sessionKey = p.sessionKey?.trim() || undefined;
  const agentId = p.agentId?.trim() || undefined;
  const callerScope = readCronCallerScope(client);
  const sessionKeyAgentId = sessionKey ? parseAgentSessionKey(sessionKey)?.agentId : undefined;
  if (callerScope && agentId && normalizeAgentId(agentId) !== callerScope.agentId) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "wake agentId outside caller scope");
    return;
  }
  if (agentId && sessionKeyAgentId && agentId.toLowerCase() !== sessionKeyAgentId) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      `agent "${agentId}" does not match session key agent "${sessionKeyAgentId}"`,
    );
    return;
  }
  const requestedOwner = sessionKey
    ? resolveRequestedSessionAgentId(
        context.getRuntimeConfig(),
        sessionKey,
        agentId ?? callerScope?.agentId,
      )
    : undefined;
  if (requestedOwner && !requestedOwner.ok) {
    respond(false, undefined, requestedOwner.error);
    return;
  }
  if (
    respondRefusedCronAgent(
      requestedOwner?.agentId ??
        callerScope?.agentId ??
        agentId ??
        tryResolveAmbientOwnerAgentId(context.getRuntimeConfig()),
      respond,
    )
  ) {
    return;
  }
  const resolvedAgentId = requestedOwner?.agentId ?? callerScope?.agentId ?? agentId;
  if (sessionKey && isAgentHarnessSessionKey(sessionKey)) {
    const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: context.getRuntimeConfig(),
      key: sessionKey,
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      assertActive: sessionMutationCommitGuard,
    });
    const harnessSessionError = loaded.entry
      ? resolveAgentHarnessSessionStoreEntryError(loaded.canonicalKey, loaded.entry)
      : AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE;
    if (harnessSessionError) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, harnessSessionError);
      return;
    }
  }
  if (sessionKey && isSubagentSessionKey(sessionKey)) {
    // Wake requests resume user-visible sessions only; subagent sessions are
    // internal task execution targets and should not receive operator wakes.
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "wake sessionKey cannot target a subagent session",
    );
    return;
  }
  const wakeConfig = context.getRuntimeConfig();
  // Resolving a default wake agent can fail; role-free requests must retain their existing path.
  if (
    isNamedOperatorRoleEnforcementEnabled(wakeConfig) ||
    resolveOperatorRolePolicy(client, wakeConfig) !== undefined
  ) {
    const knownWakeAgentId = resolvedAgentId ?? context.cron.getDefaultAgentId();
    const wakeAgent = knownWakeAgentId
      ? { ok: true as const, agentId: knownWakeAgentId }
      : resolveRequestedSessionAgentId(wakeConfig, sessionKey ?? "main");
    if (!wakeAgent.ok) {
      respond(false, undefined, wakeAgent.error);
      return;
    }
    const wakeAccessError = authorizeGatewaySessionCreation({
      cfg: wakeConfig,
      client,
      agentId: wakeAgent.agentId,
    });
    if (wakeAccessError) {
      respond(false, undefined, wakeAccessError);
      return;
    }
  }
  // Gateway becomes request-ready before scheduled services start; load the
  // wake owner first so an early operator event cannot disappear on cold start.
  await context.cron.prepareWake?.();
  let releaseRequester: (() => void) | undefined;
  try {
    const result = await context.cron.wake({
      mode: p.mode,
      text: p.text,
      commitGuard: () => {
        sessionMutationCommitGuard?.();
      },
      ...(client?.connId && !client.internal?.syntheticClient && !callerScope
        ? {
            captureImmediateTarget: async (targetAgentId, targetSessionKey) => {
              const requester = await captureManualWakeRequester({
                client,
                context,
                agentId: targetAgentId,
                hasCurrentClientAuthority,
                signal,
              });
              releaseRequester = requester.release;
              return captureSessionEventTargetForHost(targetAgentId, targetSessionKey, {
                operatorAuthority: requester.authority,
                requiredQueuedStartScope: "operator.write",
                assertCaptureCurrent: sessionMutationCommitGuard,
                assertCurrent: requester.assertCurrent,
              });
            },
          }
        : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      // An operator wake is a notice and its prompt offers NO_REPLY, as the heartbeat wake it
      // replaced did; silence is a complete answer, not an empty_response that runs fallbacks.
      replyExpectation: "optional",
    });
    if (result.ok && releaseRequester) {
      // Only a committed, explicitly attributed wake may outlive its submitting socket.
      acceptGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
    }
    respond(true, result, undefined);
  } finally {
    releaseRequester?.();
  }
};
