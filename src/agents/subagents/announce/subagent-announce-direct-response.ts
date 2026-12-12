import { getChannelPlugin } from "../../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import {
  resolveOutboundSessionRoute,
  type OutboundSessionRoute,
} from "../../../infra/outbound/outbound-session.js";
import { sourceDeliveryTargetsMatch } from "../../../infra/outbound/source-delivery-plan.js";
import type { SourceDeliveryMessageToolTarget } from "../../../infra/outbound/source-delivery-plan.types.js";
import { stringifyRouteThreadId } from "../../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../../routing/account-id.js";
import {
  getGatewayAgentResult,
  hasMessagingToolDeliveryEvidence,
} from "../../embedded-agent-runner/delivery-evidence.js";
import { summarizeDeliveryError } from "./subagent-announce-delivery-retry.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";
import {
  isGatewayAgentRunPending,
  resolveDirectAnnounceResponse,
  type AnnounceResponseDecision,
  type DirectAnnounceResponseContext,
} from "./subagent-announce-obligation.js";
import { inferDeliveryTargetChatType } from "./subagent-announce-origin.js";

type TextCompletionTransport = (agentResult?: {
  payloads?: unknown;
}) => Promise<SubagentAnnounceDeliveryResult | undefined>;
type SentTargetRecord = SourceDeliveryMessageToolTarget & { sourceReplyFinal?: boolean };

const isFinal = (decision: AnnounceResponseDecision) =>
  !("action" in decision) && decision.delivered && decision.requesterVisibleFinalDelivered === true;

const exactDirectPeer = (route: OutboundSessionRoute | null) =>
  route?.recipientSessionExact === true && route.peer.kind === "direct" && route.peer.id
    ? route.peer.id
    : undefined;

/** Execute only the fallback selected by the completion obligation. */
export async function executeAnnounceResponseDecision(
  decision: AnnounceResponseDecision,
  sendText: TextCompletionTransport,
): Promise<SubagentAnnounceDeliveryResult> {
  let next = decision;
  while ("action" in next) {
    const delivery = await sendText(next.agentResult);
    if (delivery) {
      return delivery;
    }
    next = next.unavailable;
  }
  return next;
}

export function createDirectAnnounceResponseClassifier(
  context: DirectAnnounceResponseContext & {
    tryTextCompletionDirectDelivery: TextCompletionTransport;
    cfg?: OpenClawConfig;
    requesterAgentId?: string;
    signal?: AbortSignal;
    isDeliveryAllowed?: () => boolean;
  },
) {
  return async (response: unknown): Promise<SubagentAnnounceDeliveryResult> => {
    let decision = resolveDirectAnnounceResponse(context, response);
    if (isGatewayAgentRunPending(response) || isFinal(decision)) {
      return await executeAnnounceResponseDecision(
        decision,
        context.tryTextCompletionDirectDelivery,
      );
    }
    const target = context.parentOnly
      ? context.params.requesterIsSubagent
        ? undefined
        : context.effectiveDirectOrigin
      : context.deliveryTarget;
    const result = getGatewayAgentResult(response);
    const channel = target?.channel?.trim().toLowerCase();
    const plugin = channel ? getChannelPlugin(channel) : undefined;
    const expectedChatType =
      channel && target?.to ? inferDeliveryTargetChatType({ channel, to: target.to }) : undefined;
    const rawTargets =
      result &&
      hasMessagingToolDeliveryEvidence(result) &&
      Array.isArray(result.messagingToolSentTargets)
        ? result.messagingToolSentTargets
        : [];
    if (
      context.cfg &&
      context.requesterAgentId &&
      channel &&
      target?.to &&
      rawTargets.length > 0 &&
      plugin?.messaging?.resolveOutboundSessionRoute &&
      (!expectedChatType || expectedChatType === "direct")
    ) {
      const { cfg, requesterAgentId: agentId } = context;
      const expectedAccountId = normalizeAccountId(target.accountId);
      const expectedThreadId = stringifyRouteThreadId(target.threadId);
      const routeCache = new Map<string, Promise<OutboundSessionRoute | null>>();
      let performedLookup = false;
      const resolveRoute = async (to: string): Promise<OutboundSessionRoute | null> => {
        performedLookup = true;
        let pending = routeCache.get(to);
        if (!pending) {
          pending = resolveOutboundSessionRoute({
            cfg,
            channel,
            agentId,
            accountId: target.accountId ?? undefined,
            target: to,
            plugin,
          }).catch(() => null);
          routeCache.set(to, pending);
        }
        return await racePromiseWithAbortSignal(pending, context.signal);
      };
      const records = rawTargets.filter(
        (t): t is SentTargetRecord => Boolean(t) && typeof t === "object" && !Array.isArray(t),
      );
      const ordered = [
        ...records.filter((r) => r.sourceReplyFinal !== false),
        ...records.filter((r) => r.sourceReplyFinal === false),
      ];
      let matched: Set<unknown> | undefined;
      try {
        for (const record of ordered) {
          const rawTo = typeof record.to === "string" ? record.to.trim() : "";
          const provider = record.provider?.trim().toLowerCase();
          const explicitThread = stringifyRouteThreadId(record.threadId);
          const threadOk =
            !expectedThreadId && !explicitThread
              ? true
              : expectedThreadId && !explicitThread
                ? record.threadImplicit === true && record.threadSuppressed !== true
                : expectedThreadId === explicitThread;
          if (
            !rawTo ||
            sourceDeliveryTargetsMatch(record, target) ||
            (provider && provider !== "message" && provider !== channel) ||
            normalizeAccountId(record.accountId) !== expectedAccountId ||
            !threadOk
          ) {
            continue;
          }
          const peerId = exactDirectPeer(await resolveRoute(rawTo));
          if (!peerId) {
            continue;
          }
          const peerRecord = { ...record, to: peerId };
          let eq = sourceDeliveryTargetsMatch(peerRecord, target);
          if (!eq) {
            const expectedPeer = exactDirectPeer(await resolveRoute(target.to.trim()));
            eq = Boolean(
              expectedPeer &&
              sourceDeliveryTargetsMatch(peerRecord, { ...target, to: expectedPeer }),
            );
          }
          if (eq) {
            matched ??= new Set(context.equivalentSourceTargets);
            matched.add(record);
            decision = resolveDirectAnnounceResponse(
              { ...context, equivalentSourceTargets: matched },
              response,
            );
            if (isFinal(decision)) {
              break;
            }
          }
        }
      } catch {
        performedLookup = true;
      }
      if (performedLookup && context.signal?.aborted) {
        return {
          delivered: false,
          path: "none",
          error: summarizeDeliveryError(context.signal.reason),
        };
      }
      if (performedLookup && context.isDeliveryAllowed?.() === false) {
        return { delivered: false, path: "none", reason: "source_owner_changed" };
      }
    }
    return await executeAnnounceResponseDecision(decision, context.tryTextCompletionDirectDelivery);
  };
}
