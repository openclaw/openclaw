import { setTimeout as sleep } from "node:timers/promises";
import { mutateConfigFileWithRetry } from "../../config/mutate.js";
import {
  hasRememberedNativeRuntimeConsent,
  rememberNativeRuntimeConsent,
} from "../../config/native-runtime-consent.js";
import { readRuntimeConfig } from "../../config/runtime-snapshot.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolvePluginApprovalTimeoutMs,
  PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
} from "../../infra/plugin-approvals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AdmittedRunContext } from "../admitted-run-context.js";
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
export async function offerNativeRuntimeConsent(params: {
  config: OpenClawConfig | undefined;
  harness: Readonly<{ id: string; label: string }>;
  ownerPluginId: string;
  agentId: string;
  sessionId: string;
  sessionKey: string;
  admittedRunContext: AdmittedRunContext;
  turnSource: Readonly<{
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  }>;
  assertActive: () => void;
  signal?: AbortSignal;
}): Promise<boolean> {
  const key = `${params.sessionId}\0${params.harness.id}`;
  if (asked.has(key)) {
    return false;
  }
  asked.add(key);
  const callerContext = await import("../tools/gateway-caller-context.js");
  const callerIdentity = callerContext.createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: params.admittedRunContext,
    receiptAuthority: params.assertActive,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    turnSourceChannel: params.turnSource.channel,
    turnSourceTo: params.turnSource.to,
    turnSourceAccountId: params.turnSource.accountId,
    turnSourceThreadId: params.turnSource.threadId,
  });
  const broker = createGatewayApprovalBroker({
    pluginId: params.ownerPluginId,
    assertActive: params.assertActive,
    withCaller: async (run, signal) =>
      await callerContext.withGatewayToolCallerIdentity(
        callerIdentity && signal
          ? { ...callerIdentity, approvalSignals: [signal] }
          : callerIdentity,
        run,
      ),
  });
  const agentName = params.config?.agents?.entries?.[params.agentId]?.name ?? params.agentId;
  let decision: string | null | undefined;
  try {
    const timeoutMs = resolvePluginApprovalTimeoutMs();
    const requested = await broker.requestApproval({
      title: nativeRuntimeConsentTitle(params.harness.label),
      description: nativeRuntimeConsentDescription(params.harness.label, agentName),
      severity: "warning",
      toolName: params.harness.id,
      allowedDecisions: ["allow-always", "deny"],
      timeoutMs,
      transportTimeoutMs: timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
      signal: params.signal,
    });
    decision = requested?.id
      ? (
          await broker.waitForApproval({
            approvalId: requested.id,
            timeoutMs,
            transportTimeoutMs: timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
            signal: params.signal,
          })
        )?.decision
      : requested?.decision;
  } catch (error) {
    params.signal?.throwIfAborted();
    log.warn(`${params.harness.label} permission consent was not requested: ${String(error)}`);
    return false;
  }
  params.assertActive();
  if (decision !== "allow-always") {
    return false;
  }
  await mutateConfigFileWithRetry({
    afterWrite: { mode: "auto" },
    mutate: (draft) => {
      draft.agents = rememberNativeRuntimeConsent(draft, params.agentId, params.harness.id).agents;
    },
  });
  // A Gateway applies saved config through its reloader shortly after the write; this
  // turn's preflight and dispatch checks read the runtime config, so wait for it.
  const deadline =
    Date.now() + resolveTimeoutMs("agents.native-consent-offer.activation", ACTIVATION_TIMEOUT_MS);
  while (
    !hasRememberedNativeRuntimeConsent(readRuntimeConfig(), params.agentId, params.harness.id)
  ) {
    if (Date.now() >= deadline) {
      log.warn(
        `${params.harness.label} permission consent was saved but is not active yet; it applies from the next turn.`,
      );
      return false;
    }
    await sleep(ACTIVATION_POLL_MS, undefined, { signal: params.signal });
    params.assertActive();
  }
  return true;
}
