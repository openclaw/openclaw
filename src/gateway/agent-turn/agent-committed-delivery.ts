import { preDeliveryFailureStatus } from "../../agents/command/delivery-result.js";
import { deliverAgentCommandResult } from "../../agents/command/delivery.js";
import { persistPendingFinalDeliveryMarker } from "../../agents/pending-final-delivery-marker.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { clearPendingFinalDeliveryAfterSuccess } from "../../auto-reply/reply/dispatch-from-config.pending-final.js";
import { recordAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import type { agentCommandFromGatewayIngress } from "../../commands/agent.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  readAgentReplyDelivery,
  resolveAgentReplyDeliveryIds,
} from "../../infra/outbound/agent-reply-delivery.js";
import { buildOutboundSessionContext } from "../../infra/outbound/session-context.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { RpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { sleep } from "../../utils/sleep.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import type { readCommittedAgentReply } from "./agent-committed-reply.js";
import type { AgentTurnContext } from "./types.js";

const DELIVERY_POLL_MS = 250;
const DEFAULT_DELIVERY_WAIT_SECONDS = 30;

export async function deliverCommittedAgentReply(params: {
  saved: Awaited<ReturnType<typeof readCommittedAgentReply>>;
  identity: RpcSourceIdentity;
  opts: Parameters<typeof agentCommandFromGatewayIngress>[0];
  context: AgentTurnContext;
  runtime: RuntimeEnv;
  signal: AbortSignal;
  assertCurrent: () => void;
}): ReturnType<typeof agentCommandFromGatewayIngress> {
  const { identity, opts, signal, assertCurrent } = params;
  const { result, runId, complete } = params.saved;
  const payloads = result.payloads;
  if (opts.deliver !== true || payloads.length === 0) {
    return result;
  }
  const replies: ReplyPayload[] = payloads.map(({ text }) => ({ text }));
  const { agentId = "", sessionId, sessionKey, storePath = "" } = identity;
  const source = { agentId, sessionId, sessionKey, runId };
  const ids = resolveAgentReplyDeliveryIds(source);
  const deadline =
    Date.now() +
    resolveAgentTimeoutMs({
      overrideSeconds: opts.timeout ? Number(opts.timeout) : DEFAULT_DELIVERY_WAIT_SECONDS,
    });
  const settleDelivery = async () => {
    let current = await readAgentReplyDelivery(source);
    while ((current === "pending" || current === "started") && Date.now() < deadline) {
      await sleep(DELIVERY_POLL_MS, signal);
      assertCurrent();
      current = await readAgentReplyDelivery(source);
    }
    return current;
  };
  let delivery = await settleDelivery();
  let resendError: string | undefined;
  if (delivery === "none" && complete) {
    const cfg = params.context.getRuntimeConfig();
    const { entry } = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg,
      key: sessionKey,
      agentId,
      assertActive: assertCurrent,
    });
    const pending = entry?.pendingFinalDelivery;
    const route = pending?.context;
    const unsent =
      pending?.deliveries?.length === 1 &&
      [ids.resendable, ids.resend].includes(pending.deliveries[0]?.id ?? "") &&
      pending.deliveries[0]?.state === "prepared";
    const marker =
      entry && unsent && route?.channel && route.to
        ? await persistPendingFinalDeliveryMarker({
            sourceRunId: runId,
            deliveryId: ids.resend,
            agentId,
            deliver: true,
            sessionStore: { [sessionKey]: entry },
            sessionKey,
            storePath,
            suppressVisibleSessionEffects: false,
            sessionReboundDuringRun: false,
            payloads: replies,
            deliveryContext: route,
            runOwnedSessionId: sessionId,
            assertCurrent,
          })
        : undefined;
    if (marker?.pendingFinalDeliveryMarkerPersisted) {
      try {
        const resent = await deliverAgentCommandResult({
          cfg,
          deps: params.context.deps,
          runtime: params.runtime,
          opts: {
            ...opts,
            replyChannel: route?.channel,
            replyTo: route?.to,
            replyAccountId: route?.accountId,
            threadId: route?.threadId,
            deliveryTargetMode: "explicit",
          },
          outboundSession: buildOutboundSessionContext({ cfg, agentId, sessionKey }),
          sessionEntry: marker.sessionEntry,
          result: { ...result, payloads: undefined },
          payloads: replies,
          assertDeliveryCurrent: assertCurrent,
        });
        const intentId = marker.pendingFinalDeliveryIntentId;
        if (resent?.deliverySucceeded !== true) {
          throw new Error(resent?.deliveryStatus?.errorMessage ?? "The channel send failed.");
        }
        if (intentId) {
          await clearPendingFinalDeliveryAfterSuccess({
            agentId,
            storePath,
            sessionKey,
            sessionId,
            intentId,
            deliveryId: ids.resend,
          });
        }
        return resent;
      } catch (error) {
        assertCurrent();
        delivery = await settleDelivery();
        resendError = formatErrorMessage(error);
      }
    }
  }
  if (delivery === "sent") {
    return {
      ...result,
      deliveryStatus: { requested: true, attempted: true, status: "sent", succeeded: true },
    };
  }
  let reason = "delivery_unknown";
  let errorMessage = "It is not known whether this reply was delivered. It was not sent again.";
  if (delivery === "pending") {
    reason = "delivery_pending";
    errorMessage =
      "The delivery of this reply is not confirmed yet. The Gateway is still working on it.";
  } else if (delivery === "none" && resendError) {
    reason = "delivery_failed";
    errorMessage = `This reply was not delivered: ${resendError}`;
  }
  return recordAgentRunTerminalOutcome(
    {
      ...result,
      payloads: [...payloads, { text: errorMessage, mediaUrl: null }],
      deliveryStatus: {
        ...preDeliveryFailureStatus(reason),
        attempted: true,
        errorMessage,
      },
    },
    "failed",
  );
}
