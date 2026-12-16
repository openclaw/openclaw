import { setTimeout as sleep } from "node:timers/promises";
import { mutateConfigFileWithRetry } from "../../config/mutate.js";
import {
  hasRememberedNativeRuntimeConsent,
  rememberNativeRuntimeConsent,
} from "../../config/native-runtime-consent.js";
import { readRuntimeConfig } from "../../config/runtime-snapshot.js";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "../../infra/plugin-approvals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { createGatewayApprovalBroker } from "./gateway-approval-broker.js";
import { nativeRuntimeConsentDescription, nativeRuntimeConsentTitle } from "./setup-consent.js";

const log = createSubsystemLogger("agents/harness");
const ACTIVATION_TIMEOUT_MS = 10_000;
const ACTIVATION_POLL_MS = 100;

// One ask per chat and runtime per Gateway process: a declined, expired or unroutable
// card falls back to per-action approvals for that chat without asking again.
const asked = new Set<string>();

/**
 * Asks the owner once, at turn start, to remember native-permission consent for an
 * auto-enabled host-only runtime (the same choice the runtime's enable step records).
 * Returns true once the written consent is active in the runtime config; the caller
 * re-runs preflight.
 */
export async function offerNativeRuntimeConsent(
  params: Pick<
    EmbeddedRunAttemptParams,
    | "config"
    | "agentId"
    | "sessionKey"
    | "sessionId"
    | "admittedRunContext"
    | "abortSignal"
    | "messageChannel"
    | "messageProvider"
    | "currentMessagingTarget"
    | "currentChannelId"
    | "agentAccountId"
    | "currentThreadTs"
  >,
  harness: Readonly<{ id: string; label: string }>,
  ownerPluginId: string,
  assertActive: () => void,
): Promise<boolean> {
  if (!params.sessionKey) {
    return false;
  }
  const agentId = resolveSessionAgentId(params);
  const key = `${params.sessionId}\0${harness.id}`;
  if (asked.has(key)) {
    return false;
  }
  asked.add(key);
  const callerContext = await import("../tools/gateway-caller-context.js");
  const callerIdentity = callerContext.createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: params.admittedRunContext,
    receiptAuthority: assertActive,
    agentId,
    sessionKey: params.sessionKey,
    turnSourceChannel: params.messageChannel ?? params.messageProvider,
    turnSourceTo: params.currentMessagingTarget ?? params.currentChannelId,
    turnSourceAccountId: params.agentAccountId,
    turnSourceThreadId: params.currentThreadTs,
  });
  const broker = createGatewayApprovalBroker({
    pluginId: ownerPluginId,
    assertActive,
    withCaller: async (run, signal) =>
      await callerContext.withGatewayToolCallerIdentity(
        callerIdentity && signal
          ? { ...callerIdentity, approvalSignals: [signal] }
          : callerIdentity,
        run,
      ),
  });
  const agentName = params.config?.agents?.entries?.[agentId]?.name ?? agentId;
  let decision: string | null | undefined;
  try {
    const requested = await broker.requestApproval({
      title: nativeRuntimeConsentTitle(harness.label),
      description: nativeRuntimeConsentDescription(harness.label, agentName),
      severity: "warning",
      toolName: harness.id,
      allowedDecisions: ["allow-always", "deny"],
      timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
      transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
      signal: params.abortSignal,
    });
    decision = requested?.id
      ? (
          await broker.waitForApproval({
            approvalId: requested.id,
            timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
            transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
            signal: params.abortSignal,
          })
        )?.decision
      : requested?.decision;
  } catch (error) {
    params.abortSignal?.throwIfAborted();
    log.warn(`${harness.label} permission consent was not requested: ${String(error)}`);
    return false;
  }
  assertActive();
  if (decision !== "allow-always") {
    return false;
  }
  await mutateConfigFileWithRetry({
    afterWrite: { mode: "auto" },
    mutate: (draft) => {
      draft.agents = rememberNativeRuntimeConsent(draft, agentId, harness.id).agents;
    },
  });
  // A Gateway applies saved config through its reloader shortly after the write; this
  // turn's preflight and dispatch checks read the runtime config, so wait for it.
  const deadline = Date.now() + ACTIVATION_TIMEOUT_MS;
  while (!hasRememberedNativeRuntimeConsent(readRuntimeConfig(), agentId, harness.id)) {
    if (Date.now() >= deadline) {
      log.warn(
        `${harness.label} permission consent was saved but is not active yet; it applies from the next turn.`,
      );
      return false;
    }
    await sleep(ACTIVATION_POLL_MS, undefined, { signal: params.abortSignal });
    assertActive();
  }
  return true;
}
