import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { ExecApprovalDecision, SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import {
  NODE_SYSTEM_RUN_ALLOWLIST_CAPABILITY,
  NODE_SYSTEM_RUN_PTY_CAPABILITY,
} from "../infra/node-commands.js";
import {
  buildSystemRunApprovalBinding,
  missingSystemRunApprovalBinding,
  matchSystemRunApprovalBinding,
  toSystemRunApprovalMismatchError,
} from "../infra/system-run-approval-binding.js";
import { resolveSystemRunApprovalRuntimeContext } from "../infra/system-run-approval-context.js";
import { resolveSystemRunCommandRequest } from "../infra/system-run-command.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";

type ApprovalLookup = {
  getSnapshot: (recordId: string) => Promise<ExecApprovalRecord | null>;
  consumeAllowOnce?: (recordId: string) => Promise<boolean>;
  consumeAskFallback?: (recordId: string) => boolean;
  projectDecisionIfActive?: (
    recordId: string,
    decision: ExecApprovalDecision | null,
  ) => ExecApprovalDecision | null;
};

type ApprovalClient = {
  connId?: string | null;
  isDeviceTokenAuth?: boolean;
  connect?: {
    scopes?: unknown;
    client?: { id?: string | null; mode?: string | null } | null;
    device?: { id?: string | null } | null;
  } | null;
};

const BACKEND_BRIDGEABLE_NO_DEVICE_REQUEST_CLIENT_IDS = new Set<string>([
  GATEWAY_CLIENT_NAMES.CONTROL_UI,
  GATEWAY_CLIENT_NAMES.WEBCHAT_UI,
  GATEWAY_CLIENT_NAMES.WEBCHAT,
  GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
]);

function systemRunApprovalGuardError(code: string, message: string, runId?: string) {
  return { ok: false as const, message, details: { code, ...(runId ? { runId } : {}) } };
}

function systemRunApprovalRequired(runId: string) {
  return systemRunApprovalGuardError("APPROVAL_REQUIRED", "approval required", runId);
}

function normalizeApprovalDecision(value: unknown): "allow-once" | "allow-always" | null {
  const s = normalizeNullableString(value);
  return s === "allow-once" || s === "allow-always" ? s : null;
}

function clientHasApprovals(client: ApprovalClient | null): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client?.connect?.scopes : [];
  return scopes.includes("operator.admin") || scopes.includes("operator.approvals");
}

function isTrustedBackendApprovalClient(client: ApprovalClient | null): boolean {
  return (
    clientHasApprovals(client) &&
    client?.connect?.client?.id === GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT &&
    client.connect.client.mode === GATEWAY_CLIENT_MODES.BACKEND &&
    client.isDeviceTokenAuth !== true
  );
}

function canBridgeNoDeviceApprovalFromBackend(params: {
  snapshot: ExecApprovalRecord;
  client: ApprovalClient | null;
}): boolean {
  const requestedByClientId = normalizeNullableString(params.snapshot.requestedByClientId);
  const request = params.snapshot.request;
  return (
    params.snapshot.requestedByDeviceId == null &&
    params.snapshot.requestedByDeviceTokenAuth !== true &&
    !hasChatApprovalReplayBinding(request) &&
    requestedByClientId !== null &&
    BACKEND_BRIDGEABLE_NO_DEVICE_REQUEST_CLIENT_IDS.has(requestedByClientId) &&
    isTrustedBackendApprovalClient(params.client)
  );
}

function hasChatApprovalReplayBinding(request: ExecApprovalRecord["request"]): boolean {
  return (
    normalizeComparableString(request.turnSourceChannel, { lowercase: true }) !== null ||
    normalizeComparableString(request.turnSourceTo) !== null ||
    normalizeComparableString(request.turnSourceAccountId) !== null ||
    normalizeComparableString(request.turnSourceThreadId) !== null
  );
}

function normalizeComparableString(
  value: unknown,
  opts: { lowercase?: boolean } = {},
): string | null {
  const normalized =
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : normalizeNullableString(value);
  if (!normalized) {
    return null;
  }
  return opts.lowercase ? normalized.toLowerCase() : normalized;
}

function matchesReplayBinding(
  expected: unknown,
  actual: unknown,
  options: { lowercase?: boolean; optional?: boolean } = {},
): boolean {
  const normalized = normalizeComparableString(expected, options);
  return normalized
    ? normalized === normalizeComparableString(actual, options)
    : options.optional === true;
}

function canBridgeNoDeviceChatApprovalFromBackend(params: {
  snapshot: ExecApprovalRecord;
  rawParams: Record<string, unknown>;
  client: ApprovalClient | null;
}): boolean {
  if (
    params.snapshot.requestedByDeviceId != null ||
    params.snapshot.requestedByDeviceTokenAuth === true ||
    !isTrustedBackendApprovalClient(params.client)
  ) {
    return false;
  }

  const request = params.snapshot.request;
  const plan = request.systemRunPlan ?? null;
  return (
    matchesReplayBinding(request.turnSourceChannel, params.rawParams.turnSourceChannel, {
      lowercase: true,
    }) &&
    matchesReplayBinding(request.turnSourceTo, params.rawParams.turnSourceTo, { optional: true }) &&
    matchesReplayBinding(plan?.sessionKey ?? request.sessionKey, params.rawParams.sessionKey) &&
    matchesReplayBinding(plan?.agentId ?? request.agentId, params.rawParams.agentId, {
      optional: true,
    }) &&
    matchesReplayBinding(request.turnSourceAccountId, params.rawParams.turnSourceAccountId, {
      optional: true,
    }) &&
    matchesReplayBinding(request.turnSourceThreadId, params.rawParams.turnSourceThreadId, {
      optional: true,
    })
  );
}

function pickSystemRunParams(raw: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const key of [
    "command",
    "rawCommand",
    "systemRunPlan",
    "cwd",
    "env",
    "executionContext",
    "timeoutMs",
    "needsScreenRecording",
    "agentId",
    "sessionKey",
    "runId",
    "suppressNotifyOnExit",
  ]) {
    if (key in raw) {
      next[key] = raw[key];
    }
  }
  return next;
}

function resolveForwardedRawCommand(plan: SystemRunApprovalPlan): string {
  const preview = normalizeNullableString(plan.commandPreview);
  if (!preview) {
    return plan.commandText;
  }
  const resolved = resolveSystemRunCommandRequest({
    command: plan.argv,
    rawCommand: preview,
  });
  return resolved.ok && resolved.previewText === preview ? preview : plan.commandText;
}

export async function sanitizeSystemRunParamsForForwarding(opts: {
  nodeId?: string | null;
  caps?: readonly string[];
  rawParams: unknown;
  client: ApprovalClient | null;
  execApprovalManager?: ApprovalLookup;
}): Promise<
  | {
      ok: true;
      params: unknown;
      approvalAuthority?: { recordId: string; decision: "allow-once" | "allow-always" };
    }
  | { ok: false; message: string; details?: Record<string, unknown> }
> {
  const p = asNullableRecord(opts.rawParams);
  if (!p) {
    return { ok: true, params: opts.rawParams };
  }

  const approved = p.approved === true;
  const requestedDecision = normalizeApprovalDecision(p.approvalDecision);
  const hasApprovalSource = p.approvalSource != null;
  const restrictedFallback = p.approvalSource === "ask-fallback-allowlist";
  if (hasApprovalSource && !restrictedFallback && p.approvalSource !== "ask-fallback") {
    return systemRunApprovalGuardError("INVALID_APPROVAL_SOURCE", "approval source invalid");
  }
  const approvalSource = hasApprovalSource ? "ask-fallback" : null;
  if (approvalSource !== null && (p.approved !== undefined || p.approvalDecision !== undefined)) {
    return systemRunApprovalGuardError(
      "APPROVAL_SOURCE_MISMATCH",
      "approval source cannot be combined with explicit approval",
    );
  }
  const wantsApprovalOverride = approved || requestedDecision !== null || approvalSource !== null;

  const next = pickSystemRunParams(p);
  const plan = asNullableRecord(p.systemRunPlan);
  if (plan?.allowlist !== undefined && wantsApprovalOverride) {
    return systemRunApprovalGuardError(
      "APPROVAL_SOURCE_MISMATCH",
      "allowlist plan cannot be combined with approval",
    );
  }
  const requireAllowlist =
    restrictedFallback ||
    p.requireNodeAllowlist === true ||
    plan?.requireNodeAllowlist === true ||
    plan?.allowlist !== undefined;
  const supportsAllowlist = opts.caps?.includes(NODE_SYSTEM_RUN_ALLOWLIST_CAPABILITY);
  const unsupported = () =>
    systemRunApprovalGuardError(
      "NODE_ALLOWLIST_REQUIRED",
      "The connected node cannot enforce the caller's allowlist. Update the node and prepare the command again.",
    );
  if (requireAllowlist && !supportsAllowlist) {
    return unsupported();
  }
  if (p.requireNodeAllowlist === true) {
    next.requireNodeAllowlist = true;
  }
  if (p.pty === true && opts.caps?.includes(NODE_SYSTEM_RUN_PTY_CAPABILITY)) {
    next.pty = true;
  }
  const paramsForDispatch = (needsProbe: boolean) => {
    if (needsProbe && p.timeoutMs === 0) {
      const reserve = asPositiveSafeInteger(p.companionInvokeReserveMs);
      if (reserve !== undefined) {
        next.companionInvokeReserveMs = reserve;
      }
    }
    return next;
  };

  if (!wantsApprovalOverride) {
    const cmdTextResolution = resolveSystemRunCommandRequest({
      command: p.command,
      rawCommand: p.rawCommand,
    });
    if (!cmdTextResolution.ok) {
      return {
        ok: false,
        message: cmdTextResolution.message,
        details: cmdTextResolution.details,
      };
    }
    return { ok: true, params: paramsForDispatch(requireAllowlist || plan !== null) };
  }

  const runId = normalizeNullableString(p.runId);
  if (!runId) {
    return systemRunApprovalGuardError("MISSING_RUN_ID", "approval override requires params.runId");
  }

  const manager = opts.execApprovalManager;
  if (!manager) {
    return systemRunApprovalGuardError("APPROVALS_UNAVAILABLE", "exec approvals unavailable");
  }

  const snapshot = await manager.getSnapshot(runId);
  if (!snapshot) {
    return systemRunApprovalGuardError(
      "UNKNOWN_APPROVAL_ID",
      "unknown or expired approval id",
      runId,
    );
  }
  const recordedResolutionSource = snapshot.resolutionSource ?? "operator";
  if (recordedResolutionSource !== "operator" && recordedResolutionSource !== "auto-review") {
    return systemRunApprovalGuardError(
      "INVALID_APPROVAL_SOURCE",
      "approval record source invalid",
      runId,
    );
  }
  if (recordedResolutionSource === "auto-review" && snapshot.decision !== "allow-once") {
    if (snapshot.consumedDecision === "allow-once") {
      return systemRunApprovalRequired(runId);
    }
    return systemRunApprovalGuardError(
      "APPROVAL_SOURCE_MISMATCH",
      "auto-review source does not match approval decision",
      runId,
    );
  }

  const timedOut =
    snapshot.resolvedAtMs !== undefined &&
    snapshot.decision === undefined &&
    snapshot.consumedDecision === undefined &&
    snapshot.askFallbackConsumed !== true;

  const targetNodeId = normalizeNullableString(opts.nodeId);
  if (!targetNodeId) {
    return systemRunApprovalGuardError("MISSING_NODE_ID", "node.invoke requires nodeId", runId);
  }
  const approvalNodeId = normalizeNullableString(snapshot.request.nodeId);
  if (!approvalNodeId) {
    return systemRunApprovalGuardError(
      "APPROVAL_NODE_BINDING_MISSING",
      "approval id missing node binding",
      runId,
    );
  }
  if (approvalNodeId !== targetNodeId) {
    return systemRunApprovalGuardError(
      "APPROVAL_NODE_MISMATCH",
      "approval id not valid for this node",
      runId,
    );
  }

  const snapshotDeviceId = snapshot.requestedByDeviceId ?? null;
  const clientDeviceId = opts.client?.connect?.device?.id ?? null;
  if (snapshotDeviceId) {
    if (snapshotDeviceId !== clientDeviceId) {
      return systemRunApprovalGuardError(
        "APPROVAL_DEVICE_MISMATCH",
        "approval id not valid for this device",
        runId,
      );
    }
  } else if (
    snapshot.requestedByConnId &&
    snapshot.requestedByConnId !== (opts.client?.connId ?? null) &&
    !canBridgeNoDeviceApprovalFromBackend({ snapshot, client: opts.client }) &&
    !canBridgeNoDeviceChatApprovalFromBackend({ snapshot, rawParams: p, client: opts.client })
  ) {
    return systemRunApprovalGuardError(
      "APPROVAL_CLIENT_MISMATCH",
      "approval id not valid for this client",
      runId,
    );
  }

  const runtimeContext = resolveSystemRunApprovalRuntimeContext({
    plan: snapshot.request.systemRunPlan ?? null,
    command: p.command,
    rawCommand: p.rawCommand,
    cwd: p.cwd,
    agentId: p.agentId,
    sessionKey: p.sessionKey,
  });
  if (!runtimeContext.ok) {
    return {
      ok: false,
      message: runtimeContext.message,
      details: runtimeContext.details,
    };
  }
  if (runtimeContext.plan) {
    next.command = [...runtimeContext.plan.argv];
    next.systemRunPlan = runtimeContext.plan;
    next.rawCommand = resolveForwardedRawCommand(runtimeContext.plan);
    for (const key of ["cwd", "agentId", "sessionKey"] as const) {
      if (runtimeContext[key]) {
        next[key] = runtimeContext[key];
      } else {
        delete next[key];
      }
    }
  }

  const approvalRequest = snapshot.request;
  if (approvalRequest.host !== "node") {
    return toSystemRunApprovalMismatchError({
      runId,
      match: {
        ok: false,
        code: "APPROVAL_REQUEST_MISMATCH",
        message: "approval id does not match request",
      },
    });
  }
  const actualBinding = buildSystemRunApprovalBinding({
    argv: runtimeContext.argv,
    cwd: runtimeContext.cwd,
    agentId: runtimeContext.agentId,
    sessionKey: runtimeContext.sessionKey,
    env: p.env,
  });
  const expectedBinding = approvalRequest.systemRunBinding;
  const approvalMatch = expectedBinding
    ? matchSystemRunApprovalBinding({
        expected: expectedBinding,
        actual: actualBinding.binding,
        actualEnvKeys: actualBinding.envKeys,
      })
    : missingSystemRunApprovalBinding({
        actualEnvKeys: actualBinding.envKeys,
      });
  if (!approvalMatch.ok) {
    return toSystemRunApprovalMismatchError({ runId, match: approvalMatch });
  }

  const decision = manager.projectDecisionIfActive
    ? manager.projectDecisionIfActive(runId, snapshot.decision ?? null)
    : (snapshot.decision ?? null);
  if (
    (snapshot.decision === "allow-once" || snapshot.decision === "allow-always") &&
    decision !== snapshot.decision
  ) {
    return systemRunApprovalRequired(runId);
  }

  const approvalDecision = snapshot.decision;
  if (approvalDecision === "allow-once" || approvalDecision === "allow-always") {
    if (approvalSource !== null) {
      return systemRunApprovalGuardError(
        "APPROVAL_SOURCE_MISMATCH",
        "approval source does not match approval record",
        runId,
      );
    }
    if (
      approvalDecision === "allow-once" &&
      recordedResolutionSource === "auto-review" &&
      !runtimeContext.plan
    ) {
      return systemRunApprovalGuardError(
        "APPROVAL_PLAN_REQUIRED",
        "auto-review approval requires an approved execution plan",
        runId,
      );
    }
    if (
      approvalDecision === "allow-once" &&
      (typeof manager.consumeAllowOnce !== "function" || !(await manager.consumeAllowOnce(runId)))
    ) {
      return systemRunApprovalRequired(runId);
    }
    if (approvalDecision === "allow-once" && recordedResolutionSource === "auto-review") {
      next.approvalSource = "auto-review";
    } else {
      next.approved = true;
      next.approvalDecision = approvalDecision;
    }
    return {
      ok: true,
      params: paramsForDispatch(requireAllowlist || approvalDecision === "allow-always"),
      approvalAuthority: { recordId: runId, decision: approvalDecision },
    };
  }

  if (
    timedOut &&
    approvalSource === "ask-fallback" &&
    !approved &&
    requestedDecision === null &&
    clientHasApprovals(opts.client)
  ) {
    if (!runtimeContext.plan) {
      return systemRunApprovalGuardError(
        "APPROVAL_PLAN_REQUIRED",
        "ask fallback requires an approved execution plan",
        runId,
      );
    }
    const restricted = requireAllowlist || approvalRequest.security === "allowlist";
    if (restricted && !supportsAllowlist) {
      return unsupported();
    }
    if (typeof manager.consumeAskFallback !== "function" || !manager.consumeAskFallback(runId)) {
      return systemRunApprovalRequired(runId);
    }
    next.approvalSource = restricted ? "ask-fallback-allowlist" : "ask-fallback";
    return {
      ok: true,
      params: paramsForDispatch(restricted),
      approvalAuthority: { recordId: runId, decision: "allow-once" },
    };
  }

  return systemRunApprovalRequired(runId);
}
