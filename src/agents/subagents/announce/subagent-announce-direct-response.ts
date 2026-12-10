import { getChannelPlugin } from "../../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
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

function toAbortError(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error(typeof reason === "string" && reason ? reason : "aborted");
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return await promise;
  }
  if (signal.aborted) {
    throw toAbortError(signal.reason);
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(toAbortError(err));
      },
    );
  });
}

function hasConfirmedFinalDelivery(decision: AnnounceResponseDecision): boolean {
  return (
    !("action" in decision) &&
    decision.delivered &&
    decision.requesterVisibleFinalDelivered === true
  );
}

function exactDirectPeerId(route: OutboundSessionRoute | null): string | undefined {
  return route?.recipientSessionExact === true && route.peer.kind === "direct" && route.peer.id
    ? route.peer.id
    : undefined;
}

async function resolveEquivalentSourceDeliveryTargets(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  response: unknown;
  deliveryTarget: DirectAnnounceResponseContext["deliveryTarget"] | undefined;
  signal?: AbortSignal;
  existingMatched?: ReadonlySet<unknown>;
  isSatisfied?: (matched: ReadonlySet<unknown>) => boolean;
}): Promise<{ matched?: ReadonlySet<unknown>; performedLookup: boolean }> {
  const { cfg, agentId, response, deliveryTarget, signal } = params;
  const result = getGatewayAgentResult(response);
  const targets =
    result &&
    hasMessagingToolDeliveryEvidence(result) &&
    Array.isArray(result.messagingToolSentTargets)
      ? result.messagingToolSentTargets
      : [];
  const channel = deliveryTarget?.channel?.trim().toLowerCase();
  const plugin = channel ? getChannelPlugin(channel) : undefined;
  const expectedChatType =
    channel && deliveryTarget?.to
      ? inferDeliveryTargetChatType({ channel, to: deliveryTarget.to })
      : undefined;
  if (
    !cfg ||
    !agentId ||
    !channel ||
    !deliveryTarget?.to ||
    targets.length === 0 ||
    !plugin?.messaging?.resolveOutboundSessionRoute ||
    (expectedChatType && expectedChatType !== "direct")
  ) {
    return { performedLookup: false };
  }
  const expectedAccountId = normalizeAccountId(deliveryTarget.accountId);
  const expectedThreadId = stringifyRouteThreadId(deliveryTarget.threadId);
  const routeCache = new Map<string, Promise<OutboundSessionRoute | null>>();
  let performedLookup = false;
  const resolveRoute = async (targetTo: string): Promise<OutboundSessionRoute | null> => {
    performedLookup = true;
    let pending = routeCache.get(targetTo);
    if (!pending) {
      pending = resolveOutboundSessionRoute({
        cfg,
        channel,
        agentId,
        accountId: deliveryTarget.accountId ?? undefined,
        target: targetTo,
        plugin,
      }).catch(() => null);
      routeCache.set(targetTo, pending);
    }
    return await awaitWithAbort(pending, signal);
  };

  const records = targets.filter(
    (t): t is SentTargetRecord => Boolean(t) && typeof t === "object" && !Array.isArray(t),
  );
  const ordered = [
    ...records.filter((r) => r.sourceReplyFinal !== false),
    ...records.filter((r) => r.sourceReplyFinal === false),
  ];

  let matched: Set<unknown> | undefined;
  for (const record of ordered) {
    const rawTo = typeof record.to === "string" ? record.to.trim() : "";
    const provider = record.provider?.trim().toLowerCase();
    const explicitThread = stringifyRouteThreadId(record.threadId);
    const threadMatches =
      !expectedThreadId && !explicitThread
        ? true
        : expectedThreadId && !explicitThread
          ? record.threadImplicit === true && record.threadSuppressed !== true
          : expectedThreadId === explicitThread;
    if (
      !rawTo ||
      sourceDeliveryTargetsMatch(record, deliveryTarget) ||
      (provider && provider !== "message" && provider !== channel) ||
      normalizeAccountId(record.accountId) !== expectedAccountId ||
      !threadMatches
    ) {
      continue;
    }
    const peerId = exactDirectPeerId(await resolveRoute(rawTo));
    if (!peerId) {
      continue;
    }
    let matchesExpected = sourceDeliveryTargetsMatch({ ...record, to: peerId }, deliveryTarget);
    if (!matchesExpected) {
      const expectedPeerId = exactDirectPeerId(await resolveRoute(deliveryTarget.to.trim()));
      if (expectedPeerId) {
        matchesExpected = sourceDeliveryTargetsMatch(
          { ...record, to: peerId },
          { ...deliveryTarget, to: expectedPeerId },
        );
      }
    }
    if (matchesExpected) {
      matched ??= new Set(params.existingMatched);
      matched.add(record);
      if (params.isSatisfied?.(matched)) {
        break;
      }
    }
  }
  return { matched, performedLookup };
}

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
    const initialDecision = resolveDirectAnnounceResponse(context, response);
    if (isGatewayAgentRunPending(response) || hasConfirmedFinalDelivery(initialDecision)) {
      return await executeAnnounceResponseDecision(
        initialDecision,
        context.tryTextCompletionDirectDelivery,
      );
    }
    const expectedTarget = context.parentOnly
      ? context.params.requesterIsSubagent
        ? undefined
        : context.effectiveDirectOrigin
      : context.deliveryTarget;
    let lookup: { matched?: ReadonlySet<unknown>; performedLookup: boolean };
    try {
      lookup = await resolveEquivalentSourceDeliveryTargets({
        cfg: context.cfg,
        agentId: context.requesterAgentId,
        response,
        deliveryTarget: expectedTarget,
        signal: context.signal,
        existingMatched: context.equivalentSourceTargets,
        isSatisfied: (matched) =>
          hasConfirmedFinalDelivery(
            resolveDirectAnnounceResponse(
              { ...context, equivalentSourceTargets: matched },
              response,
            ),
          ),
      });
    } catch {
      lookup = { performedLookup: true };
    }
    if (lookup.performedLookup) {
      if (context.signal?.aborted) {
        return {
          delivered: false,
          path: "none",
          error: summarizeDeliveryError(context.signal.reason),
        };
      }
      if (context.isDeliveryAllowed?.() === false) {
        return { delivered: false, path: "none", reason: "source_owner_changed" };
      }
    }
    const decision = lookup.matched
      ? resolveDirectAnnounceResponse(
          { ...context, equivalentSourceTargets: lookup.matched },
          response,
        )
      : initialDecision;
    return await executeAnnounceResponseDecision(decision, context.tryTextCompletionDirectDelivery);
  };
}
