import {
  prepareCommandOwnerAuthority,
  type PreparedCommandOwnerAuthority,
} from "../../auto-reply/command-owner-facts.js";
import {
  assertSessionWriterDeliveryAuthorized,
  prepareSessionWriterDeliveryAuthority,
} from "../../auto-reply/reply/session-writer-delivery-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { GatewayOperatorAccessDeniedError } from "../../gateway/operator-access-policy.js";
import { parseCommandOwnerReference } from "../../state/user-channel-authorization-reference.js";
import {
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "../delivery-queue-sqlite.js";
import type { InternalDeliverOutboundPayloadsParams } from "./deliver-contracts.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { preparePluginNoticeOwnerCheck } from "./delivery-completion.js";
import { projectQueuedDeliveryOptions } from "./delivery-queue-projection.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

export async function buildRecoveryDeliverParams(
  entry: QueuedDelivery,
  cfg: OpenClawConfig,
  stateDir?: string,
  producerClaimId?: string,
  stateContext?: DeliveryQueueStateContext,
) {
  const conversationCompletion =
    entry.deliveryCompletion?.kind === "conversation" ? entry.deliveryCompletion : undefined;
  const pendingFinal =
    entry.deliveryCompletion?.kind === "pending-final" ? entry.deliveryCompletion : undefined;
  const pluginNotice =
    entry.deliveryCompletion?.kind === "plugin-notice" ? entry.deliveryCompletion : undefined;
  const assertPluginOwner = pluginNotice
    ? await preparePluginNoticeOwnerCheck(pluginNotice.pluginId)
    : undefined;
  const rejection = (error: unknown) =>
    new PlatformMessageNotDispatchedError(
      "Original channel owner authorization could not be checked",
      { cause: error, retryable: !(error instanceof GatewayOperatorAccessDeniedError) },
    );
  if (pendingFinal?.commandOwnerReference !== undefined) {
    let owner: PreparedCommandOwnerAuthority;
    const reference = parseCommandOwnerReference(pendingFinal.commandOwnerReference);
    if (!reference) {
      throw rejection(new GatewayOperatorAccessDeniedError());
    }
    try {
      owner = await prepareCommandOwnerAuthority(cfg, reference, {
        env: resolveDeliveryQueueStateEnv(stateDir, stateContext),
      });
    } catch (error) {
      throw new PlatformMessageNotDispatchedError(
        "Original channel owner preparation interrupted",
        { cause: error },
      );
    }
    if (!owner.source) {
      throw rejection(new GatewayOperatorAccessDeniedError());
    }
    try {
      if (!owner.isCurrent(cfg)) {
        throw new Error("Original channel owner capture changed during delivery");
      }
    } catch (error) {
      throw rejection(error);
    }
  }
  const writer = await prepareSessionWriterDeliveryAuthority(
    pendingFinal?.sessionWriterDeliveryAuthority,
    pendingFinal?.storePath,
    resolveDeliveryQueueStateEnv(stateDir, stateContext),
  );
  const assertCurrent = () => {
    assertSessionWriterDeliveryAuthorized(writer.authority);
    try {
      assertPluginOwner?.();
    } catch (error) {
      throw new PlatformMessageNotDispatchedError("Posting plugin is no longer active", {
        cause: error,
        retryable: false,
      });
    }
  };
  return {
    release: writer.release,
    cfg,
    ...projectQueuedDeliveryOptions(entry),
    ...(entry.queuePolicy !== undefined ? { queuePolicy: entry.queuePolicy } : {}),
    ...(entry.requireUnknownSendReconciliation === true
      ? { requireUnknownSendReconciliation: true }
      : {}),
    payloads: preparedOutboundPayloads(entry.preparedBatch),
    preparedBatch: entry.preparedBatch,
    reply: entry.reply,
    ...(conversationCompletion
      ? {
          conversationDeliveryAttemptAuthority: {
            agentId: conversationCompletion.agentId,
            operationId: conversationCompletion.operationId,
            ...(conversationCompletion.roomHandoff ? { roomHandoff: true as const } : {}),
            ...(conversationCompletion.storePath
              ? { storePath: conversationCompletion.storePath }
              : {}),
            ...(conversationCompletion.routeFingerprint
              ? { routeFingerprint: conversationCompletion.routeFingerprint }
              : {}),
          },
        }
      : {}),
    ...(pendingFinal || pluginNotice
      ? {
          onDirectAdapterHandoff: async () => assertCurrent(),
          assertDirectAdapterHandoff: assertCurrent,
          onPlatformSendDispatch: async () => assertCurrent(),
        }
      : {}),
    deliveryQueueId: entry.id,
    deliveryQueueStateDir: stateDir,
    ...(producerClaimId ? { deliveryProducerClaimId: producerClaimId } : {}),
    ...(entry.requiresProducerClaim === true ? { deliveryProducerLeaseRequired: true } : {}),
    skipQueue: true,
    deferredDeliveryAdmissionPassed: true,
    deferCommitHooks: true,
  } satisfies InternalDeliverOutboundPayloadsParams & { release: () => void };
}
