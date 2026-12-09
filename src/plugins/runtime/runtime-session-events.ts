import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  decodeConversationRestrictionFacts,
  type ConversationRestrictionFacts,
} from "../../agents/requester-origin.js";
import type { SessionEventTarget as HostTarget } from "../../auto-reply/reply/session-event-contract.js";
import type { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";

declare const capturedTarget: unique symbol;
export type SessionEventTarget = { readonly [capturedTarget]: true };

// Source and built runtime copies redeem the same opaque handles.
const targets = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSessionEventTargets"),
  () => new WeakMap<SessionEventTarget, HostTarget>(),
);
const restrictionBinder = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSessionEventRestrictionBinder"),
  (): {
    bind?: typeof import("../../auto-reply/reply/session-event-target.js").restrictSessionEventTargetForHost;
  } => ({}),
);

const loadCaptureSessionEventTarget = createLazyRuntimeNamedExport(
  () => import("../../auto-reply/reply/session-event-target.js"),
  "captureSessionEventTargetForHost",
);
const loadRestrictSessionEventTarget = createLazyRuntimeNamedExport(
  () => import("../../auto-reply/reply/session-event-target.js"),
  "restrictSessionEventTargetForHost",
);

/** Capture the original destination before asynchronous plugin work. */
export async function captureSessionEventTarget(
  agentId: string,
  sessionKey: string,
): Promise<SessionEventTarget> {
  const assertCurrent = getPluginRuntimeGatewayRequestScope()?.assertSystemOwnerCurrent;
  assertCurrent?.();
  const captureSessionEventTargetForHost = await loadCaptureSessionEventTarget();
  assertCurrent?.();
  const target = await captureSessionEventTargetForHost(agentId, sessionKey, { assertCurrent });
  assertCurrent?.();
  // SAFETY: This mint registers the fresh handle in the private WeakMap; redemption rejects copies and validates the host-captured target.
  const handle = Object.freeze({}) as SessionEventTarget;
  restrictionBinder.bind ??= await loadRestrictSessionEventTarget();
  targets.set(handle, target);
  return handle;
}

/** Admit a bounded internal follow-up through the destination's normal session queue. */
function enqueueSessionEvent(
  text: string,
  options: {
    agentId: string;
    sessionKey: string;
    contextKey?: string;
    /** Stable within this plugin; acknowledges input committed in the admitted transcript. */
    idempotencyKey?: string;
    deliveryContext?: DeliveryContext;
    abortSignal?: AbortSignal;
    expectedTarget?: SessionEventTarget;
    /** Verified channel facts used only to narrow the event's current policy. */
    conversationRestrictions?: readonly ConversationRestrictionFacts[];
    /** Explicit fresh ingress may initialize an absent session after authorization. */
    createIfMissing?: true;
  },
  enqueueForHost: typeof enqueueSessionEventForHost,
) {
  const scope = getPluginRuntimeGatewayRequestScope();
  const assertCurrent = scope?.assertSystemOwnerCurrent;
  assertCurrent?.();
  let expectedTarget = options.expectedTarget ? targets.get(options.expectedTarget) : undefined;
  if (options.expectedTarget && !expectedTarget) {
    throw new Error(
      "Session event target was not captured by this runtime; capture it before asynchronous work",
    );
  }
  const restrictions = decodeConversationRestrictionFacts(options.conversationRestrictions);
  if (restrictions?.length) {
    if (
      !expectedTarget ||
      !restrictionBinder.bind ||
      !scope?.pluginId ||
      restrictions.some(
        (fact) =>
          !scope.pluginRegistry?.channels.some(
            (channel) =>
              channel.pluginId === scope.pluginId && channel.plugin.id === fact.messageProvider,
          ),
      )
    ) {
      throw new Error(
        "Conversation restrictions require their registered channel and captured event target",
      );
    }
    expectedTarget = restrictionBinder.bind(expectedTarget, restrictions);
  }
  let sourceTurnId: string | undefined;
  if (options.idempotencyKey !== undefined) {
    const pluginId = scope?.pluginId;
    if (
      !pluginId ||
      !expectedTarget?.sessionId ||
      typeof options.idempotencyKey !== "string" ||
      !options.idempotencyKey.trim()
    ) {
      throw new Error(
        "A stable plugin event requires its plugin identity, captured session, and nonempty key",
      );
    }
    sourceTurnId = `plugin-event:${sha256Hex(JSON.stringify([pluginId, options.idempotencyKey]))}`;
  }
  return enqueueForHost(text, {
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    source: "plugin",
    ...(sourceTurnId ? { sourceTurnId } : {}),
    contextKey: options.contextKey,
    deliveryContext: options.deliveryContext,
    abortSignal: options.abortSignal,
    expectedTarget,
    createIfMissing: options.createIfMissing,
    ...(assertCurrent ? { assertCurrent } : {}),
  });
}

/** Keep synchronous receipt admission behind the host's existing native runtime loader. */
export function createSessionEventEnqueuer(enqueueForHost: typeof enqueueSessionEventForHost) {
  return (text: string, options: Parameters<typeof enqueueSessionEvent>[1]) =>
    enqueueSessionEvent(text, options, enqueueForHost);
}
