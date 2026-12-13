import { GatewayPayloadLimitError } from "@openclaw/gateway-client/browser";
import { sleepWithAbort } from "@openclaw/retry";
import type {
  SessionPlacement,
  SessionsDispatchResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerNewSessionRuntimeEnglish } from "../../i18n/locales/en-new-session-runtime.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isAwaitingGatewayFailure } from "../../lib/gateway-availability.ts";
import { generateUUID } from "../../lib/uuid.ts";
import {
  CHAT_OUTBOX_RETRY_DEFAULT_MS,
  retryableGatewayDelayMs,
} from "../../pages/chat/chat-outbox-retry.ts";
import {
  formatTerminalChatSendAckError,
  isActiveLeafChangedError,
  isTerminalFailureChatSendAck,
  normalizeChatSendAck,
} from "../../pages/chat/chat-send-ack.ts";
import type { HumanMention } from "../chat/chat-types.ts";
import type { SessionCapability } from "./session-capability.ts";
import { readSessionPlacementPolicy } from "./session-placement-policy.ts";
import type {
  SessionPlacementStartMode,
  SessionPlacementTarget,
} from "./session-placement-recovery.ts";

registerNewSessionRuntimeEnglish();

type SessionPlacementRequests = {
  client: Pick<GatewayBrowserClient, "request"> | null;
  describe: SessionCapability["describe"];
};

type SessionPlacementStartOutcome =
  | { status: "started"; messageId: string }
  | { status: "cancelled" }
  | { status: "interrupted" }
  | { status: "cleanup-rejected"; error: string; messageId?: string }
  | { status: "dispatch-rejected"; error: string }
  | { status: "session-missing"; error: string }
  | { status: "send-not-started"; error: string; messageId: string }
  | { status: "send-definitive-rejected"; error: string; messageId: string }
  | { status: "send-rejected"; error: string; messageId: string; retryAfterMs: number };

type PlacementReadResult =
  | { status: "read"; placement?: SessionPlacement; sessionId?: string }
  | { status: "missing" }
  | { status: "rejected"; error: string }
  | { status: "awaiting-gateway" }
  | { status: "unavailable" };
type PlacementResolution = (
  | { status: "active"; placement: SessionPlacement }
  | { status: "queued"; placement: SessionPlacement }
  | { status: "dispatch" }
  | { status: "dispatch-rejected"; error: string }
  | { status: "cancelled" }
  | { status: "interrupted" }
  | { status: "cleanup-rejected"; error: string }
  | { status: "missing" }
  | { status: "rejected"; placement?: SessionPlacement }
) & { sessionId?: string };
const DISPATCH_RECONCILE_INTERVAL_MS = 250;
const DISPATCH_RECONCILE_ATTEMPTS = 1_200;
const PLACEMENT_LOOKUP_FAILURE_LIMIT = 4;
const EMPTY_PLACEMENT_LIMIT = 20;
const PENDING_PLACEMENT_STATES = new Set([
  "requested",
  "provisioning",
  "syncing",
  "starting",
  "draining",
  "reconciling",
]);

export function sessionPlacementDispatchParams(params: {
  key: string;
  agentId: string;
  target: SessionPlacementTarget;
}) {
  return {
    key: params.key,
    agentId: params.agentId,
    ...(params.target.kind === "profile"
      ? {
          profileId: params.target.profileId,
          ...(params.target.os ? { os: params.target.os } : {}),
          ...(params.target.machineClass ? { machineClass: params.target.machineClass } : {}),
        }
      : params.target.kind === "device"
        ? { deviceId: params.target.deviceId }
        : { autoDevice: true }),
  };
}

function isAmbiguousDispatchError(error: unknown): boolean {
  if (error instanceof GatewayRequestError) {
    return error.retryable || error.gatewayCode === "UNAVAILABLE";
  }
  return true;
}

async function readPlacement(
  requests: SessionPlacementRequests & { client: Pick<GatewayBrowserClient, "request"> },
  key: string,
): Promise<PlacementReadResult> {
  try {
    const described = await requests.describe({ key }, { refresh: true, client: requests.client });
    if (described?.session === null) {
      return { status: "missing" };
    }
    const sessionId = described?.session?.sessionId;
    return {
      status: "read",
      placement: described?.session?.placement,
      ...(sessionId?.trim() ? { sessionId } : {}),
    };
  } catch (error) {
    if (isAwaitingGatewayFailure(error, null)) {
      return { status: "awaiting-gateway" };
    }
    if (!isAmbiguousDispatchError(error)) {
      return {
        status: "rejected",
        error: formatUiError(error),
      };
    }
    return { status: "unavailable" };
  }
}

async function reclaimSessionPlacement(
  client: Pick<GatewayBrowserClient, "request">,
  params: { key: string; agentId: string },
): Promise<string | undefined> {
  // Reclaim owns cancellation, terminal persistence, and draining before workspace teardown.
  try {
    await client.request("sessions.reclaim", { key: params.key, agentId: params.agentId });
    return undefined;
  } catch (error) {
    return formatUiError(error);
  }
}

async function cancelSessionPlacement(
  client: Pick<GatewayBrowserClient, "request">,
  params: { key: string; agentId: string },
  cleanupOnCancellation: () => boolean,
  messageId?: string,
) {
  if (!cleanupOnCancellation()) {
    return { status: "interrupted" } as const;
  }
  const error = await reclaimSessionPlacement(client, params);
  return error
    ? {
        status: "cleanup-rejected" as const,
        error,
        ...(messageId !== undefined ? { messageId } : {}),
      }
    : ({ status: "cancelled" } as const);
}

export async function deleteSessionPlacementDraft(
  requests: SessionPlacementRequests,
  key: string,
  agentId: string,
  recovered = false,
): Promise<string | undefined> {
  const { client } = requests;
  if (!client) {
    return "gateway unavailable during draft cleanup";
  }
  const existing = await readPlacement({ ...requests, client }, key);
  if (existing.status === "missing") {
    return undefined;
  }
  if (existing.status === "rejected") {
    return existing.error;
  }
  if (existing.status === "unavailable" || existing.status === "awaiting-gateway") {
    return recovered
      ? "session placement could not be verified"
      : "placement draft session could not be verified";
  }
  if (recovered && existing.placement) {
    const cleanupError = await reclaimSessionPlacement(client, { key, agentId });
    if (cleanupError) {
      return cleanupError;
    }
  }
  if (!existing.sessionId) {
    return "placement draft session identity is unavailable";
  }
  const target = { key, agentId, expectedSessionId: existing.sessionId };
  try {
    await client.request("sessions.patch", {
      ...target,
      archived: true,
    });
  } catch (error) {
    return formatUiError(error);
  }
  try {
    const deleted = await client.request<{ deleted?: boolean }>("sessions.delete", {
      ...target,
      deleteTranscript: true,
      archivedOnly: true,
    });
    if (deleted.deleted !== true) {
      throw new Error("placement draft session was not deleted");
    }
    return undefined;
  } catch (error) {
    const deleteError = formatUiError(error);
    try {
      await client.request("sessions.patch", {
        ...target,
        archived: false,
      });
    } catch (restoreError) {
      return `${deleteError}; restoring the placement draft failed: ${formatUiError(restoreError)}`;
    }
    return deleteError;
  }
}

export async function startSessionPlacementInitialTurn(
  requests: SessionPlacementRequests & { client: Pick<GatewayBrowserClient, "request"> },
  params: {
    key: string;
    sessionId?: string;
    agentId: string;
    target: SessionPlacementTarget;
    message: string;
    mentions?: readonly HumanMention[];
    attachments?: unknown[];
    messageId?: string;
    mode: SessionPlacementStartMode;
    cleanupOnCancellation?: () => boolean;
    signal?: AbortSignal;
  },
  isCurrent: () => boolean,
  beforeSend: (sessionId: string) => boolean = () => true,
): Promise<SessionPlacementStartOutcome> {
  const { client } = requests;
  const message = params.message;
  const mentions = params.mentions;
  const cleanupOnCancellation = params.cleanupOnCancellation ?? (() => true);
  let dispatchReply: PlacementReadResult | undefined;
  let dispatchFailure: { error: unknown } | undefined;
  let dispatchCompletion: Promise<void> | undefined;
  let dispatchError = "";
  const resolvePlacement = async (
    mode: SessionPlacementStartMode,
    initial?: PlacementReadResult,
  ): Promise<PlacementResolution> => {
    const target = { key: params.key, agentId: params.agentId };
    const expectedSessionId = params.sessionId;
    const { client: placementClient } = requests;
    let next = initial;
    let lookupFailures = 0;
    let emptyPlacements = 0;
    let placementPending = false;
    for (let attempt = 0; attempt < DISPATCH_RECONCILE_ATTEMPTS; attempt += 1) {
      const observed = next ?? dispatchReply ?? (await readPlacement(requests, target.key));
      const result = dispatchReply ?? observed;
      dispatchReply = undefined;
      if (dispatchFailure) {
        dispatchError = formatUiError(dispatchFailure.error);
        if (!isAmbiguousDispatchError(dispatchFailure.error)) {
          return { status: "dispatch-rejected", error: dispatchError };
        }
      }
      placementPending =
        result.status === "read" &&
        result.placement !== undefined &&
        PENDING_PLACEMENT_STATES.has(result.placement.state);
      next = undefined;
      if (result.status === "missing") {
        // A concurrent read can precede dispatch's session publication.
        // Settle that write before treating its target as missing.
        if (dispatchCompletion) {
          await dispatchCompletion;
          dispatchCompletion = undefined;
          next = result;
          continue;
        }
        return { status: "missing" };
      }
      if (result.status === "rejected") {
        return { status: "cleanup-rejected", error: result.error };
      }
      if (result.status === "unavailable" || result.status === "awaiting-gateway") {
        // A planned Gateway interruption says nothing about the worker's health.
        lookupFailures = result.status === "awaiting-gateway" ? 0 : lookupFailures + 1;
        const submissionCancelled = !isCurrent();
        if (submissionCancelled) {
          return cancelSessionPlacement(placementClient, target, cleanupOnCancellation);
        }
        if (lookupFailures >= PLACEMENT_LOOKUP_FAILURE_LIMIT) {
          const cleanupError = await reclaimSessionPlacement(placementClient, target);
          const placementError = "session placement could not be verified";
          return {
            status: "cleanup-rejected",
            error: cleanupError
              ? `${placementError}; cleanup failed: ${cleanupError}`
              : placementError,
          };
        }
        await sleepWithAbort(DISPATCH_RECONCILE_INTERVAL_MS);
        continue;
      }
      lookupFailures = 0;
      if (result.status === "read") {
        if (expectedSessionId && result.sessionId && expectedSessionId !== result.sessionId) {
          return {
            status: "cleanup-rejected",
            error: "The selected session changed. Review this message before trying again.",
          };
        }
        const placement = result.placement;
        if (!placement) {
          emptyPlacements += 1;
          if (emptyPlacements >= EMPTY_PLACEMENT_LIMIT) {
            return {
              status: "cleanup-rejected",
              error: "session placement could not be verified",
            };
          }
        } else {
          emptyPlacements = 0;
        }
        if (!isCurrent()) {
          return cancelSessionPlacement(placementClient, target, cleanupOnCancellation);
        } else if (placement?.state === "active") {
          return { status: "active", placement, sessionId: result.sessionId };
        } else if (
          placement &&
          ["requested", "provisioning", "syncing", "starting"].includes(placement.state)
        ) {
          // The Gateway stages chat.send durably and waits on this dispatch owner.
          return { status: "queued", placement, sessionId: result.sessionId };
        } else if (
          mode === "retry" &&
          (!placement ||
            placement.state === "local" ||
            placement.state === "reclaimed" ||
            placement.state === "failed")
        ) {
          // Explicit Retry may allocate again; the Gateway still owns failed-worker cleanup gates.
          return { status: "dispatch", sessionId: result.sessionId };
        } else if (placement && !PENDING_PLACEMENT_STATES.has(placement.state)) {
          if (placement.state === "failed") {
            const cleanupError = await reclaimSessionPlacement(placementClient, target);
            if (cleanupError) {
              return { status: "cleanup-rejected", error: cleanupError };
            }
          }
          return { status: "rejected", placement };
        }
      }
      await sleepWithAbort(DISPATCH_RECONCILE_INTERVAL_MS);
    }
    if (!isCurrent()) {
      return cancelSessionPlacement(placementClient, target, cleanupOnCancellation);
    }
    return {
      status: "cleanup-rejected",
      error: t(
        placementPending
          ? "newSession.placementStillStarting"
          : "newSession.placementCompletionUnconfirmed",
      ),
    };
  };
  let resolution: PlacementResolution = { status: "dispatch" };
  let initialPlacement: Promise<PlacementReadResult> | undefined;
  const requiredTarget =
    params.target.kind === "profile" && params.target.required ? params.target : undefined;
  // An attempted send must reach duplicate admission even after its worker has settled.
  if (params.mode !== "resend" && requiredTarget) {
    // A recovered draft carries intent, not authority. Policy still gates turn admission.
    try {
      const policyRequest = readSessionPlacementPolicy(client);
      initialPlacement = readPlacement(requests, params.key);
      const policy = await policyRequest;
      if (!isCurrent()) {
        return cancelSessionPlacement(client, params, cleanupOnCancellation);
      }
      if (policy.requiredProfile?.id !== requiredTarget.profileId) {
        return { status: "dispatch-rejected", error: t("newSession.requiredWorkerChanged") };
      }
      if (!policy.requiredProfile.providerId) {
        return { status: "dispatch-rejected", error: t("newSession.requiredWorkerUnavailable") };
      }
    } catch (error) {
      if (!isCurrent()) {
        return cancelSessionPlacement(client, params, cleanupOnCancellation);
      }
      return { status: "dispatch-rejected", error: formatUiError(error) };
    }
  }
  if (params.mode !== "resend" && (params.mode !== "dispatch" || requiredTarget)) {
    resolution = await resolvePlacement(params.mode, initialPlacement && (await initialPlacement));
    if (resolution.status === "dispatch" && !isCurrent()) {
      return cancelSessionPlacement(client, params, cleanupOnCancellation);
    }
  }
  // Creation already starts mandatory placement. Explicit Retry of a stopped/failed
  // required worker is admitted by chat.send, never by the admin dispatch API.
  if (params.mode !== "resend" && !requiredTarget && resolution.status === "dispatch") {
    // Keep dispatch's completion contract; input custody need only wait for its
    // recorded destination, never for the worker to become active.
    dispatchCompletion = (async () => {
      try {
        const dispatched = await client.request<SessionsDispatchResult>(
          "sessions.dispatch",
          sessionPlacementDispatchParams(params),
        );
        dispatchReply = dispatched.placement
          ? { status: "read", placement: dispatched.placement, sessionId: dispatched.sessionId }
          : undefined;
      } catch (error) {
        dispatchFailure = { error };
      }
    })();
    resolution = await resolvePlacement("recover");
  }
  if (!cleanupOnCancellation() && !isCurrent()) {
    return { status: "interrupted" };
  }
  if (
    resolution.status === "cancelled" ||
    resolution.status === "interrupted" ||
    resolution.status === "dispatch-rejected" ||
    resolution.status === "cleanup-rejected"
  ) {
    return resolution;
  }
  if (resolution.status === "missing") {
    return { status: "session-missing", error: "placement draft session no longer exists" };
  }
  if (resolution.status === "rejected") {
    const state = typeof resolution.placement?.state === "string" ? resolution.placement.state : "";
    const placementError =
      resolution.placement?.state === "failed" ? resolution.placement.recoveryError : undefined;
    return {
      status: "dispatch-rejected",
      error: placementError || dispatchError || (state ? `session placement became ${state}` : ""),
    };
  }
  if (!isCurrent()) {
    return cancelSessionPlacement(client, params, cleanupOnCancellation);
  }
  const messageId = params.messageId ?? generateUUID();
  const sessionId = params.sessionId ?? resolution.sessionId;
  if (!sessionId) {
    return {
      status: "send-not-started",
      messageId,
      error: "Session identity is unavailable. Retry.",
    };
  }
  // A device folder belongs to the session the Gateway created, not to a refused message.
  // Reclaim addresses the key, so it runs only for this session confirmed without a folder;
  // a replacement, a moved placement or an inconclusive read keeps the session.
  const keepsRefusedPlacement = async () => {
    if (params.target.kind !== "device") {
      return false;
    }
    try {
      const session = (await requests.describe({ key: params.key }, { refresh: true, client }))
        ?.session;
      return session?.sessionId !== sessionId || Boolean(session.deviceFolder);
    } catch {
      return true;
    }
  };
  const rejectBeforeDelivery = async (
    error: string,
    status: "send-not-started" | "send-definitive-rejected",
    refused = false,
  ): Promise<SessionPlacementStartOutcome> => {
    const cleanupError =
      params.mode === "resend" || (refused && (await keepsRefusedPlacement()))
        ? undefined
        : await reclaimSessionPlacement(client, params);
    return {
      status,
      messageId,
      error: cleanupError ? `${error}; cleanup failed: ${cleanupError}` : error,
    };
  };
  if (!beforeSend(sessionId)) {
    return rejectBeforeDelivery("placement recovery storage is unavailable", "send-not-started");
  }
  try {
    const sent = await client.request(
      "chat.send",
      {
        sessionKey: params.key,
        sessionId,
        expectedLeafEntryId: null,
        agentId: params.agentId,
        message,
        ...(mentions?.length ? { mentions } : {}),
        attachments: params.attachments,
        idempotencyKey: messageId,
      },
      {
        timeoutMs: GATEWAY_STARTUP_ADMISSION_WAIT_MS,
        signal: params.signal,
        retainSentResultOnAbort: true,
      },
    );
    if (!isCurrent()) {
      return await cancelSessionPlacement(client, params, cleanupOnCancellation, messageId);
    }
    const ack = normalizeChatSendAck(sent, messageId);
    if (isTerminalFailureChatSendAck(ack)) {
      return rejectBeforeDelivery(
        formatTerminalChatSendAckError(ack, "chat"),
        "send-definitive-rejected",
      );
    }
    return {
      status: "started",
      messageId,
    };
  } catch (error) {
    if (isActiveLeafChangedError(error)) {
      // A rejected physical binding cannot authorize reclaiming its replacement.
      return { status: "send-definitive-rejected", messageId, error: formatUiError(error) };
    }
    if (!isCurrent()) {
      return cancelSessionPlacement(client, params, cleanupOnCancellation, messageId);
    }
    // protocol-client rejects this exact error before socket.send; payload
    // limits likewise fail in the browser transport before any bytes are sent.
    if (
      error instanceof GatewayPayloadLimitError ||
      (error instanceof Error &&
        !(error instanceof GatewayRequestError) &&
        error.message === "gateway not connected")
    ) {
      return rejectBeforeDelivery(formatUiError(error), "send-not-started");
    }
    if (!isAmbiguousDispatchError(error)) {
      return rejectBeforeDelivery(formatUiError(error), "send-definitive-rejected", true);
    }
    return {
      status: "send-rejected",
      retryAfterMs: retryableGatewayDelayMs(error) ?? CHAT_OUTBOX_RETRY_DEFAULT_MS,
      error: formatUiError(error),
      messageId,
    };
  }
}
