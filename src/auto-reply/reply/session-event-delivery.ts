import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import { checkExecReportRoute, resolveExecExitDelivery } from "./exec-exit-delivery.js";
import { endsResultRetries } from "./result-retry-policy.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "./session-event-contract.js";
import { getSessionEventRuntimeConfig } from "./session-event-target.js";
import { captureSteeredReplyPayloads, ownsSteeredReplyRoute } from "./steered-reply-completion.js";

type RouteReplyParams = Parameters<typeof import("./route-reply.js").routeReply>[0];
type SessionEventDeliveryParams = Pick<
  RouteReplyParams,
  | "cfg"
  | "agentId"
  | "sessionKey"
  | "payload"
  | "replyKind"
  | "abortSignal"
  | "beforeDeliver"
  | "assertCurrent"
>;

async function prepareSessionEventDelivery(
  route: DeliveryContext,
  assertCurrent: () => void,
): Promise<
  (params: SessionEventDeliveryParams) => ReturnType<typeof import("./route-reply.js").routeReply>
> {
  const { isRoutableChannel, routeReply, routePreparedReply } = await import("./route-reply.js");
  assertCurrent();
  if (!isRoutableChannel(route.channel) || !route.to) {
    throw new Error(
      "Session event has no original external delivery route; inspect the session result or choose a delivery destination",
    );
  }
  const { channel, to, accountId, threadId } = route;
  return async (params) => {
    const { payload, ...delivery } = params;
    const destination = { channel, to, accountId, threadId, mirror: false };
    if (params.replyKind !== "final") {
      return routeReply({ ...params, ...destination });
    }
    const { createStructuredOutboundPayloadPlan } =
      await import("../../infra/outbound/payloads.js");
    const [plan] = createStructuredOutboundPayloadPlan([payload]);
    if (!plan) {
      return { ok: true, delivered: false, suppressed: true };
    }
    return routePreparedReply({ ...delivery, ...destination, plan });
  };
}

export function createSessionEventReplyDelivery(params: {
  options: SessionEventOptions;
  agentId: string;
  sessionKey: string;
  signal: AbortSignal;
  target: () => SessionEventTarget | undefined;
  route: () => DeliveryContext | undefined;
  prepareCurrent: () => Promise<void>;
  assertCurrent: () => void;
  assertEffectCurrent: () => void;
  errorReason?: () => SessionEventOutcome["errorReason"];
  joinedReplyOwed?: () => boolean;
  shouldSuppressFinal: (payload: ReplyPayload) => boolean;
  operation?: () => ReplyOperation | undefined;
  onDelivered?: () => void;
}) {
  const job = params.options.scheduledAutomation?.job;
  const runStartedAt = job?.state.runningAtMs ?? Date.now();
  let labeled = false;
  let report: "alone" | "joined" | undefined;
  const conversation = () => {
    const target = params.target();
    if (
      params.options.deliver === false ||
      params.options.execDelivery !== undefined ||
      target?.deliver === false
    ) {
      return undefined;
    }
    const route = params.route() ?? target?.deliveryContext;
    return { route: route?.channel === INTERNAL_MESSAGE_CHANNEL ? undefined : route };
  };
  const state: {
    delivered: boolean;
    deliveryAttempted: boolean;
    deliveryAmbiguous: boolean;
    answerConfirmed?: boolean;
    answerMayArrive?: boolean;
    deliveryError?: string;
    precedingDeliveryFailure?: Error;
    summary?: string;
    readonly channelRoute: DeliveryContext | undefined;
    readonly shownInSession: boolean;
    deliver: (
      payload: ReplyPayload,
      kind: "tool" | "block" | "final",
      replyPayloadHooked?: boolean,
    ) => Promise<unknown>;
  } = {
    delivered: false,
    deliveryAttempted: false,
    deliveryAmbiguous: false,
    get channelRoute() {
      const route = conversation()?.route;
      return route?.channel ? route : undefined;
    },
    get shownInSession() {
      const current = conversation();
      return current !== undefined && !current.route?.channel;
    },
    async deliver(payload, kind, replyPayloadHooked = false) {
      await params.prepareCurrent();
      if (
        kind === "final" &&
        payload.text &&
        !payload.isReasoning &&
        (!payload.isStatusNotice || payload.isError)
      ) {
        state.summary ??= truncateUtf16Safe(payload.text, 2000);
      }
      let route: DeliveryContext | undefined;
      const metadata = getReplyPayloadMetadata(payload);
      const answer =
        kind !== "tool" &&
        isReplyPayloadTerminalContent(payload) &&
        payload.isError !== true &&
        (!isHostNoticePayload(payload) || metadata?.commandReply === true) &&
        !metadata?.runFailureReply &&
        !metadata?.terminalProviderError &&
        !metadata?.continuationStatus;
      const currentInputAnswer = answer && !metadata?.precedingInputAnswer;
      const terminalAnswer = kind === "final" && currentInputAnswer;
      const saved = params.options.execDelivery;
      const operation = params.operation?.();
      if (saved?.reportRoute !== undefined) {
        const target = params.target();
        if (
          !terminalAnswer ||
          isHostNoticePayload(payload) ||
          !target ||
          metadata?.precedingInputAnswer
        ) {
          return undefined;
        }
        route = resolveExecExitDelivery(
          params.options,
          target,
          params.route() ?? target.deliveryContext,
        ).destination;
        if (
          params.shouldSuppressFinal(payload) &&
          (!route || !ownsSteeredReplyRoute(operation, route))
        ) {
          params.onDelivered?.();
          return undefined;
        }
        if (
          !route ||
          !(await checkExecReportRoute(target, saved.reportRoute, params.assertEffectCurrent))
        ) {
          state.deliveryError =
            "Background command update withheld because the original conversation or its delivery policy changed.";
          return undefined;
        }
      } else {
        route = state.channelRoute;
      }
      if (!route) {
        if (
          terminalAnswer &&
          state.shownInSession &&
          params.options.source === "cron_failure_repair" &&
          (metadata?.assistantTranscriptOwned || metadata?.assistantMessageIndex !== undefined)
        ) {
          state.delivered = true;
        }
        if (
          terminalAnswer &&
          !saved &&
          params.options.deliver !== false &&
          params.target()?.deliver !== false &&
          metadata?.localTranscriptDeliveryConfirmed === true &&
          !metadata.pendingFinalDeliveryCompletion
        ) {
          params.assertEffectCurrent();
          params.onDelivered?.();
        }
        return undefined;
      }
      if (
        (params.options.source === "cron_failure_repair" && payload.isCompactionNotice === true) ||
        (params.options.suppressErrorDelivery &&
          payload.isError === true &&
          !(params.options.execResultStored && endsResultRetries(params.errorReason?.())))
      ) {
        return undefined;
      }
      const callbackOwned = kind !== "tool" && ownsSteeredReplyRoute(operation, route, payload);
      if (kind === "block" && callbackOwned) {
        return { visibleReplySent: false };
      }
      if (kind === "final" && params.shouldSuppressFinal(payload) && !callbackOwned) {
        return undefined;
      }
      const deliverReply = await prepareSessionEventDelivery(route, params.assertCurrent);
      state.deliveryAttempted ||= !callbackOwned;
      const afterReport = report === "joined" && !metadata?.beforeFirstInput;
      const firstReport = metadata?.beforeFirstInput
        ? report !== "joined"
        : !report && !params.joinedReplyOwed?.();
      if (job && answer && firstReport) {
        report = metadata?.beforeFirstInput ? "joined" : "alone";
        state.delivered = state.deliveryAmbiguous = false;
        state.deliveryError = undefined;
      }
      let stale: string | undefined;
      if (job?.payload.kind === "agentTurn") {
        const { resolveStaleCronDeliveryError } =
          await import("../../cron/isolated-agent/delivery-dispatch-policy.js");
        stale = resolveStaleCronDeliveryError({
          job,
          runStartedAt,
        });
        state.deliveryError = stale ?? state.deliveryError;
        if (stale && (!params.joinedReplyOwed?.() || metadata?.beforeFirstInput)) {
          return undefined;
        }
      }
      const assertDeliveryCurrent = () => {
        params.assertEffectCurrent();
        params.options.scheduledAutomation?.assertDeliveryCurrent?.();
      };
      const replyToId =
        params.options.source === "restart" ? params.options.restartReplyToId : undefined;
      const routedPayload = replyToId
        ? setReplyPayloadMetadata(
            copyReplyPayloadMetadata(payload, { ...payload, replyToId, replyToCurrent: undefined }),
            { replyToIdExplicit: true },
          )
        : payload;
      let deliveryPayload = routedPayload;
      if (job && !labeled) {
        const { labelCronDeliveryPayloads } =
          await import("../../cron/isolated-agent/delivery-payload-normalization.js");
        [deliveryPayload = routedPayload] = labelCronDeliveryPayloads(
          [routedPayload],
          job,
          getSessionEventRuntimeConfig(),
        );
        labeled = deliveryPayload !== routedPayload;
      }
      if (callbackOwned) {
        await params.options.scheduledAutomation?.beforeDeliver?.();
        assertDeliveryCurrent();
        const result = await captureSteeredReplyPayloads(operation, route)(
          [deliveryPayload],
          replyPayloadHooked ? "reply-hooked" : "raw",
        );
        assertDeliveryCurrent();
        const confirm = (receipt: { visibleReplySent: boolean }) => {
          if (!afterReport) {
            state.delivered ||= receipt.visibleReplySent && !stale;
          }
          if (terminalAnswer) {
            state.answerConfirmed = state.answerConfirmed !== false && receipt.visibleReplySent;
            if (receipt.visibleReplySent) {
              params.onDelivered?.();
            }
          }
          return receipt;
        };
        if ("finalization" in result) {
          return { ...result, finalization: result.finalization.then(confirm) };
        }
        confirm(result);
        return result;
      }
      const result = await deliverReply({
        cfg: getSessionEventRuntimeConfig(),
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        payload: deliveryPayload,
        replyKind: kind,
        abortSignal: params.signal,
        beforeDeliver: async () => {
          await params.options.scheduledAutomation?.beforeDeliver?.();
          assertDeliveryCurrent();
        },
        assertCurrent: assertDeliveryCurrent,
      });
      if (!afterReport) {
        state.delivered ||= result.delivered && !stale;
        state.deliveryAmbiguous ||= result.ambiguous === true;
      }
      if (currentInputAnswer) {
        state.answerMayArrive ||=
          result.delivered || result.ambiguous === true || result.queueCustody === "held";
      }
      if (terminalAnswer) {
        const confirmed = result.ok && result.delivered && !result.ambiguous;
        state.answerConfirmed = state.answerConfirmed !== false && confirmed;
        if (confirmed) {
          params.onDelivered?.();
        }
      }
      if (!result.ok) {
        const error = result.error ?? "Session event delivery failed";
        if (!afterReport) {
          state.deliveryError = error;
        } else if (!state.deliveryAmbiguous) {
          state.deliveryError ??= error;
        }
        if (!params.options.scheduledAutomation) {
          const failure = new Error(error);
          if (metadata?.precedingInputAnswer) {
            state.precedingDeliveryFailure ??= failure;
            const finalization = Promise.reject(failure);
            void finalization.catch(() => {});
            return { visibleReplySent: false, finalization };
          }
          throw failure;
        }
      }
      return undefined;
    },
  };
  return state;
}
