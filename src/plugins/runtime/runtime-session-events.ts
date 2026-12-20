import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type {
  SessionEventOptions,
  SessionEventTarget as HostTarget,
} from "../../auto-reply/reply/session-event-contract.js";
import type { enqueueSessionEventForHost } from "../../auto-reply/reply/session-event-handoff.js";
import type { SessionEventInteraction } from "../../auto-reply/reply/session-event-target.js";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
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
  () => new WeakMap<SessionEventTarget, { target: HostTarget; owner?: ChannelInteractionOwner }>(),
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
  });
  assertCurrent?.();
  // SAFETY: This mint registers the fresh handle in the private WeakMap; redemption rejects copies and validates the host-captured target.
  const handle = Object.freeze({}) as SessionEventTarget;
  targets.set(handle, { target, owner: binding?.owner });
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
    /** Run ID of a completed owner assignment to review in its original coordinator chat. */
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
  let workerReview: SessionEventOptions["workerReview"];
  const resultId = options.workerRevisionAsUser;
  if (internal && expectedTarget && typeof resultId === "string" && resultId) {
    const gateway = scope?.resolveGatewayContext?.();
    const agentKey = `agent:${resultId}`;
    const key = gateway?.dedupe.has(agentKey) ? agentKey : `chat:${resultId}`;
    const receipt = gateway?.dedupe.get(key);
    const assignment = receipt?.workerResult;
    if (
      gateway &&
      receipt &&
      assignment &&
      gateway.isSessionOrchestrator?.(assignment.source.agentId) &&
      assignment.source.agentId === options.agentId &&
      assignment.source.sessionKey === options.sessionKey &&
      captureSessionEntryView(assignment.source, ["sessionId", "lifecycleRevision"]).matches(
        expectedTarget,
      )
    ) {
      workerReview = {
        resultId,
        assignment,
        consume: () => {
          if (gateway.dedupe.get(key) !== receipt || receipt.workerResult !== assignment) {
            return false;
          }
          delete receipt.workerResult;
          return true;
        },
      };
    }
  }
  return enqueueForHost(text, {
    agentId: options.agentId,
    sessionKey: options.sessionKey,
    source: "plugin",
    ...(internal
      ? { internalPluginId: scope?.pluginId, deliver: false, replyExpectation: "optional" }
      : {}),
    ...(workerReview ? { workerReview } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    contextKey: options.contextKey,
    deliveryContext: options.deliveryContext,
    groupSpace: options.groupSpace,
    groupParentId: options.groupParentId,
    groupChannel: options.groupChannel,
    abortSignal: options.abortSignal,
    expectedTarget,
    createIfMissing: options.createIfMissing,
    ...(assertCurrent ? { assertCurrent } : {}),
  });
}

export function createSessionEventEnqueuer(enqueueForHost: typeof enqueueSessionEventForHost) {
  return (text: string, options: Parameters<typeof enqueueSessionEvent>[1]) =>
    enqueueSessionEvent(text, options, enqueueForHost);
}
