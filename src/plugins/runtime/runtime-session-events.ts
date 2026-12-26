import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { SessionEventTarget as HostTarget } from "../../auto-reply/reply/session-event-contract.js";
import type { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import type { SessionEventInteraction } from "../../auto-reply/reply/session-event-target.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createLazyRuntimeNamedExport } from "../../shared/lazy-runtime.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { PluginRecord } from "../registry-types.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";

declare const capturedTarget: unique symbol;
export type SessionEventTarget = { readonly [capturedTarget]: true };

export type ChannelInteractionOwner = Pick<
  PluginRecord,
  "id" | "origin" | "trustedOfficialInstall"
> & {
  assertCurrent: () => void;
};

const targets = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSessionEventTargets"),
  () =>
    new WeakMap<
      SessionEventTarget,
      {
        target: HostTarget;
        owner?: ChannelInteractionOwner;
        pin?: Pick<HostTarget, "sessionId" | "lifecycleRevision">;
      }
    >(),
);

const loadCaptureSessionEventTarget = createLazyRuntimeNamedExport(
  () => import("../../auto-reply/reply/session-event-target.js"),
  "captureSessionEventTargetForHost",
);

export function matchesInteractionProducer(
  scope: NonNullable<ReturnType<typeof getPluginRuntimeGatewayRequestScope>>,
  owner: ChannelInteractionOwner,
) {
  return (
    scope.pluginId === owner.id &&
    scope.pluginOrigin === owner.origin &&
    Boolean(scope.pluginTrustedOfficialInstall) === Boolean(owner.trustedOfficialInstall)
  );
}

export function assertInteractionProducer(
  scope: ReturnType<typeof getPluginRuntimeGatewayRequestScope>,
  owner: ChannelInteractionOwner,
) {
  if (!scope?.assertSystemOwnerCurrent || !matchesInteractionProducer(scope, owner)) {
    throw new Error("A channel interaction requires its registered channel owner");
  }
  owner.assertCurrent();
}

export function captureSessionEventTarget(
  agentId: string,
  sessionKey: string,
): Promise<SessionEventTarget> {
  return captureTarget(agentId, sessionKey);
}

export function capturePinnedSessionEventTargetV1(
  agentId: string,
  sessionKey: string,
  sessionId: string,
): Promise<SessionEventTarget> {
  if (!sessionId?.trim()) {
    throw new Error("Pinned events require an existing requesting session");
  }
  return captureTarget(agentId, sessionKey, undefined, sessionId);
}

export type ChannelInteractionBindingV1 = {
  canReportChannelInteractionRefusalV1: (
    destination: Pick<SessionEventInteraction, "bindingPluginId">,
  ) => boolean;
  captureChannelInteractionTargetV1: (
    agentId: string,
    sessionKey: string,
    interaction: SessionEventInteraction,
  ) => Promise<SessionEventTarget>;
};

export async function captureChannelInteractionTargetV1(
  owner: ChannelInteractionOwner,
  agentId: string,
  sessionKey: string,
  interaction: SessionEventInteraction,
): Promise<SessionEventTarget> {
  assertInteractionProducer(getPluginRuntimeGatewayRequestScope(), owner);
  if (!interaction || typeof interaction.reauthorize !== "function") {
    throw new Error("Channel interaction requires a current access check");
  }
  return captureTarget(agentId, sessionKey, { interaction, owner });
}

async function captureTarget(
  agentId: string,
  sessionKey: string,
  binding?: { interaction: SessionEventInteraction; owner: ChannelInteractionOwner },
  pinnedSessionId?: string,
): Promise<SessionEventTarget> {
  const assertSystemCurrent = getPluginRuntimeGatewayRequestScope()?.assertSystemOwnerCurrent;
  const assertCurrent = binding
    ? () => {
        assertSystemCurrent?.();
        binding.owner.assertCurrent();
      }
    : assertSystemCurrent;
  assertCurrent?.();
  const captureSessionEventTargetForHost = await loadCaptureSessionEventTarget();
  assertCurrent?.();
  const target = await captureSessionEventTargetForHost(agentId, sessionKey, {
    assertCurrent,
    interaction: binding?.interaction,
    ...(pinnedSessionId ? { pinnedSessionId } : {}),
  });
  assertCurrent?.();
  // SAFETY: This mint registers the fresh handle in the private WeakMap; redemption rejects copies and validates the host-captured target.
  const handle = Object.freeze({}) as SessionEventTarget;
  targets.set(handle, {
    target,
    owner: binding?.owner,
    pin: pinnedSessionId
      ? { sessionId: pinnedSessionId, lifecycleRevision: target.lifecycleRevision }
      : undefined,
  });
  return handle;
}

function enqueueSessionEvent(
  text: string,
  options: {
    agentId: string;
    sessionKey: string;
    contextKey?: string;
    idempotencyKey?: string;
    deliveryContext?: DeliveryContext;
    groupSpace?: string;
    groupParentId?: string;
    groupChannel?: string;
    abortSignal?: AbortSignal;
    expectedTarget?: SessionEventTarget;
    createIfMissing?: true;
    presentation?: "internal";
    /** @deprecated Ignored. The trusted coordinator can always message its workers as the owner. */
    workerRevisionAsUser?: string;
  },
  enqueueForHost: typeof enqueueSessionEventForHost,
) {
  const scope = getPluginRuntimeGatewayRequestScope();
  const assertCurrent = scope?.assertSystemOwnerCurrent;
  assertCurrent?.();
  const captured = options.expectedTarget ? targets.get(options.expectedTarget) : undefined;
  if (captured?.owner) {
    assertInteractionProducer(scope, captured.owner);
  }
  const expectedTarget = captured?.target;
  if (options.expectedTarget && !expectedTarget) {
    throw new Error(
      "Session event target was not captured by this runtime; capture it before asynchronous work",
    );
  }
  const transcriptPin = captured?.pin;
  if (transcriptPin && options.createIfMissing) {
    throw new Error("Pinned events require a captured existing session without creation");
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
  const internal = options.presentation === "internal";
  if (internal && (!sourceTurnId || options.createIfMissing || options.deliveryContext)) {
    throw new Error(
      "Internal plugin events require a captured existing session and idempotency key, without a delivery override",
    );
  }
  return enqueueForHost(text, {
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    source: "plugin",
    ...(internal
      ? { internalPluginId: scope?.pluginId, deliver: false, replyExpectation: "optional" }
      : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    contextKey: options.contextKey,
    deliveryContext: options.deliveryContext,
    groupSpace: options.groupSpace,
    groupParentId: options.groupParentId,
    groupChannel: options.groupChannel,
    abortSignal: options.abortSignal,
    expectedTarget,
    ...(transcriptPin ? { transcriptPin } : {}),
    createIfMissing: options.createIfMissing,
    ...(assertCurrent ? { assertCurrent } : {}),
  });
}

export function createSessionEventEnqueuer(enqueueForHost: typeof enqueueSessionEventForHost) {
  return (text: string, options: Parameters<typeof enqueueSessionEvent>[1]) =>
    enqueueSessionEvent(text, options, enqueueForHost);
}
