import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionOperationEvent,
  type SessionsPatchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveDevicePlacementRuntimeSwitchError } from "../worker-environments/device-placement-eligibility.js";
import {
  resolveWorkerPlacementCapabilities,
  resolveWorkerPlacementRuntimeChangeError,
} from "../worker-environments/placement-capabilities.js";
import { prepareWorkerPlacementSessionRuntime } from "../worker-environments/placement-session-runtime-preparation.js";
import {
  type readSessionWorkerPlacementAsync,
  resolveWorkerPlacementArchiveRestoreError,
  type SessionWorkerPlacementContext,
} from "../worker-environments/session-placement-lifecycle.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

export { sessionLog } from "../session-log.js";

export async function prepareSessionWorkerPlacementPatchValidation(
  params: Parameters<typeof resolveSessionWorkerPlacementPatchError>[0] & {
    previousEntry?: SessionEntry;
  },
) {
  const validatesRuntime =
    params.validateModelRuntime &&
    (params.patch.model !== undefined ||
      params.patch.agentRuntime !== undefined ||
      params.patch.nativeRuntimeConsent !== undefined);
  if (params.patch.archived !== false && !("permissionMode" in params.patch) && !validatesRuntime) {
    return { validate: () => undefined, release() {} };
  }
  const entry = params.entry;
  const placement = entry?.sessionId
    ? await params.context.workerSessionPlacementService?.prepareSessionPlacement?.(entry.sessionId)
    : undefined;
  try {
    const currentPlacement = placement?.current();
    const runtime =
      currentPlacement && currentPlacement.state !== "local" && entry?.sessionId && validatesRuntime
        ? await prepareWorkerPlacementSessionRuntime({
            cfg: params.cfg,
            entry,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
          })
        : undefined;
    const nextRuntimeId = runtime && entry ? runtime(params.cfg, entry) : undefined;
    const previousEntry = params.previousEntry;
    const attachedEnvironmentId =
      currentPlacement?.state === "active" ? currentPlacement.environmentId : undefined;
    const previousRuntime =
      nextRuntimeId && previousEntry && attachedEnvironmentId
        ? await prepareWorkerPlacementSessionRuntime({
            cfg: params.cfg,
            entry: previousEntry,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
          })
        : undefined;
    const deviceSwitchError =
      nextRuntimeId && previousRuntime && previousEntry && attachedEnvironmentId
        ? await resolveDevicePlacementRuntimeSwitchError({
            environment: params.context.workerEnvironmentService?.get(attachedEnvironmentId),
            environmentService: params.context.workerEnvironmentService,
            previousRuntimeId: previousRuntime(params.cfg, previousEntry),
            runtimeId: nextRuntimeId,
            requirement: resolveWorkerPlacementCapabilities(nextRuntimeId).devicePlacement,
            config: params.cfg,
            sessionLabel: `Session ${params.key}`,
          })
        : undefined;
    return {
      validate: () => {
        if (runtime && entry && nextRuntimeId && runtime(params.cfg, entry) !== nextRuntimeId) {
          return `Session ${params.key} runtime changed during validation; retry.`;
        }
        return (
          deviceSwitchError ??
          resolveSessionWorkerPlacementPatchError(params, {
            placement: placement?.current(),
            readRuntime:
              runtime && entry
                ? () => resolveWorkerPlacementCapabilities(runtime(params.cfg, entry))
                : undefined,
          })
        );
      },
      release: () => {
        placement?.release();
      },
    };
  } catch (error) {
    placement?.release();
    throw error;
  }
}

function resolveSessionWorkerPlacementPatchError(
  params: {
    agentId: string;
    cfg: OpenClawConfig;
    context: SessionWorkerPlacementContext;
    entry: SessionEntry | undefined;
    key: string;
    patch: SessionsPatchParams;
    sessionKey: string;
    validateModelRuntime: boolean;
  },
  prepared: {
    placement: Awaited<ReturnType<typeof readSessionWorkerPlacementAsync>>;
    readRuntime?: () => ReturnType<typeof resolveWorkerPlacementCapabilities>;
  },
): string | undefined {
  const placement = prepared.placement;
  if (!placement || placement.state === "local") {
    return undefined;
  }
  if (
    "permissionMode" in params.patch &&
    placement.executionMode === "worker-turn" &&
    placement.turnClaim
  ) {
    return "This remote worker cannot apply permissions while active. Stop the worker run, then change permissions.";
  }
  if (params.patch.archived === false) {
    const restoreError = resolveWorkerPlacementArchiveRestoreError({
      context: params.context,
      key: params.key,
      placement,
    });
    if (restoreError) {
      return restoreError;
    }
  }
  if (
    !params.validateModelRuntime ||
    (params.patch.model === undefined &&
      params.patch.agentRuntime === undefined &&
      params.patch.nativeRuntimeConsent === undefined) ||
    !params.entry?.sessionId
  ) {
    return undefined;
  }
  const runtime = prepared.readRuntime?.();
  if (!runtime) {
    throw new Error("Session worker placement runtime validation was not prepared");
  }
  return resolveWorkerPlacementRuntimeChangeError(
    placement,
    runtime,
    `Session ${params.key}`,
    params.entry?.deviceFolder !== undefined,
    placement.state === "active" && placement.environmentId
      ? params.context.workerEnvironmentService?.get(placement.environmentId)
      : undefined,
  );
}

export function requireSessionKey(key: unknown, respond: RespondFn): string | null {
  const normalized = normalizeOptionalString(
    typeof key === "string" || typeof key === "number" || typeof key === "bigint"
      ? String(key)
      : undefined,
  );
  if (!normalized) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "key required"));
    return null;
  }
  return normalized;
}

export function emitSessionOperation(
  context: Pick<GatewayRequestContext, "broadcastToConnIds" | "getSessionEventSubscriberConnIds">,
  payload: Omit<SessionOperationEvent, "ts">,
) {
  const connIds = context.getSessionEventSubscriberConnIds();
  if (connIds.size === 0) {
    return;
  }
  context.broadcastToConnIds(
    "session.operation",
    {
      ...payload,
      ts: Date.now(),
    } satisfies SessionOperationEvent,
    connIds,
    { dropIfSlow: true },
  );
}

export function isWorkerDispatchInputError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = error.code;
  return code === "invalid_profile" || code === "profile_not_found" || code === "invalid_state";
}

export function isAgentMainSessionKey(cfg: OpenClawConfig, sessionKey: string): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return false;
  }
  return sessionKey === resolveAgentMainSessionKey({ cfg, agentId: parsed.agentId });
}

export function resolveProtectedSessionVisibilityError(
  cfg: OpenClawConfig,
  canonicalKey: string,
  action: "archive" | "snooze",
): ErrorShape | undefined {
  if (canonicalKey === "unknown") {
    return errorShape(ErrorCodes.INVALID_REQUEST, `Cannot ${action} the unknown session sentinel.`);
  }
  if (canonicalKey === "global" || isAgentMainSessionKey(cfg, canonicalKey)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `Cannot ${action} an agent's main session.`);
  }
  return undefined;
}
