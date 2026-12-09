import type {
  AcceptedCallExecutionContext,
  PluginServiceAcceptedCallWork,
} from "openclaw/plugin-sdk/realtime-voice";
import type { VoiceCallConfig } from "./config.js";
import type { CallManager } from "./manager.js";
import { isCallAdmitted } from "./manager/events.js";
import type { VoiceCallProvider } from "./providers/base.js";
import { TerminalStates, type CallRecord } from "./types.js";

/** Bind positive provider verification to the serialized, live voice owner. */
export function bindAcceptedVoiceCallProvider(params: {
  owner: PluginServiceAcceptedCallWork;
  manager: CallManager;
  provider: VoiceCallProvider;
  config: VoiceCallConfig;
}) {
  const { owner, manager, provider, config } = params;
  const binding = owner.bindVoiceProvider({
    providerId: provider.name,
    verifyWebhook: (request: Parameters<VoiceCallProvider["verifyWebhook"]>[0]) => {
      const verified = provider.verifyWebhook(request);
      return {
        ...verified,
        authenticated: verified.ok && !config.skipSignatureVerification && provider.name !== "mock",
      };
    },
    parseWebhookEvent: provider.parseWebhookEvent.bind(provider),
    independentInboundAllowed: (from) =>
      isCallAdmitted(config, { direction: "inbound", from, isCallback: false }),
    captureLiveCall: (identity, providerCallId) =>
      manager.captureAcceptedCallExecution(identity, providerCallId),
    captureRetainedCall: (identity) => manager.captureAcceptedCallCompletion(identity),
  });
  manager.acceptedCalls = owner;
  manager.providerAdmission = binding;
  return binding;
}

/** Every new inherited or independent model wake resolves the canonical core admission. */
export async function withAcceptedVoiceCallExecution<T>(
  owner: PluginServiceAcceptedCallWork | undefined,
  callId: string,
  run: (execution: AcceptedCallExecutionContext) => Promise<T>,
): Promise<T> {
  if (!owner) {
    throw new Error(
      "Voice call source owner is unavailable; start an authenticated voice-call request to recover this work.",
    );
  }
  const identity = await owner.lookupCall(callId);
  if (!identity) {
    throw new Error(
      "This call has no recoverable requester custody. Keep its history and recover the accepted work through an authenticated voice-call request.",
    );
  }
  const result = await owner.withCurrentExecution(identity, run);
  if (result.status === "unavailable") {
    throw new Error(result.reason);
  }
  return result.value;
}

/** Carrier/delivery facts close existing obligations; this operation grants no model authority. */
export async function settleAcceptedVoiceCall(params: {
  owner: PluginServiceAcceptedCallWork;
  manager: CallManager;
  callId: string;
  hasUnsettledDelivery: (call: CallRecord) => boolean;
}): Promise<void> {
  const identity = await params.owner.lookupCall(params.callId);
  if (!identity) {
    return;
  }
  let selected: CallRecord | undefined;
  await params.owner.withSettlementClaim(
    identity,
    (exact, consume) =>
      params.manager.withAcceptedCallRecoverySelection(exact, async (selection) => {
        selected = selection.kind === "not-retained" ? undefined : selection.call;
        return consume({ kind: selection.kind, identity: selection.identity });
      }),
    async (claim) => {
      if (!selected) {
        if (claim.retention === "not-retained") {
          await claim.confirmEligible();
        }
        return;
      }
      for (const obligation of claim.obligations) {
        if (
          obligation.kind === "placement" &&
          (selected.providerCallId || TerminalStates.has(selected.state))
        ) {
          await claim.settle({
            obligationId: obligation.id,
            outcome: selected.providerCallId ? "completed" : "uncertain",
          });
        } else if (obligation.kind === "delivery" && TerminalStates.has(selected.state)) {
          await claim.settle({
            obligationId: obligation.id,
            outcome: params.hasUnsettledDelivery(selected) ? "uncertain" : "completed",
          });
        }
      }
    },
  );
}
