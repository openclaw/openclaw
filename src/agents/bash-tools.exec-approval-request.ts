import {
  asDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as parseString } from "@openclaw/normalization-core/string-coerce";
import { isApprovalNotFoundError } from "../infra/approval-errors.js";
import { isUnsupportedShellWrapperArgv } from "../infra/command-explainer/format.js";
import { captureDiagnosticToolExecutionAwaiting } from "../infra/diagnostic-tool-execution-liveness.js";
import { DEFAULT_EXEC_APPROVAL_TIMEOUT_MS } from "../infra/exec-approvals-core.js";
import type {
  ExecApprovalCommandSpan,
  ExecApprovalUnavailableDecision,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import { createLazyPromise } from "../shared/lazy-runtime.js";
import { normalizeToolApprovalNote } from "../shared/tool-approval-reviews.js";
import { markToolDecisionRecorded } from "./agent-tools.before-tool-call.decision.js";
import type { ExecHostCommandParams } from "./bash-tools.exec-types.js";
import type { ExecApprovalRegistration, ExecApprovalTransport } from "./exec-approval-transport.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { callGatewayTool } from "./tools/gateway.js";

const APPROVAL_REQUEST_TIMEOUT_MS = DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + 10_000;

const loadExecApprovalCommandSpansRuntime = createLazyPromise(
  () => import("./bash-tools.exec-approval-request.runtime.js"),
  { cacheRejections: true },
);

type RequestExecApprovalDecisionParams = {
  id: string;
  command?: string;
  commandArgv?: string[];
  systemRunPlan?: SystemRunApprovalPlan;
  env?: Record<string, string>;
  cwd: string | undefined;
  nodeId?: string;
  host: "gateway" | "node";
  security: ExecSecurity;
  ask: ExecAsk;
  acceptsNote?: boolean;
  warningText?: string;
  commandSpans?: ExecApprovalCommandSpan[];
  unavailableDecisions?: readonly ExecApprovalUnavailableDecision[];
  agentId?: string;
  resolvedPath?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  toolCallId?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  approvalReviewerDeviceIds?: string[];
  requireDeliveryRoute?: boolean;
  suppressDelivery?: boolean;
  deliverToApprovalClientsOnly?: boolean;
};

type ExecApprovalRequestToolParams = RequestExecApprovalDecisionParams & {
  timeoutMs: number;
  twoPhase: true;
};

type ParsedDecision = { present: boolean; value: string | null };

function parseDecision(
  value: unknown,
  approvalDetails?: ExecHostCommandParams["approvalDetails"],
): ParsedDecision {
  if (!isRecord(value) || !Object.hasOwn(value, "decision")) {
    return { present: false, value: null };
  }
  const { decision, note } = value;
  if (approvalDetails && note) {
    approvalDetails.approvalNote = normalizeToolApprovalNote({ decision, text: note });
  }
  return { present: true, value: typeof decision === "string" ? decision : null };
}

function resolveDefaultExecApprovalExpiresAtMs(): number {
  return resolveExpiresAtMsFromDurationMs(DEFAULT_EXEC_APPROVAL_TIMEOUT_MS) ?? 0;
}

class ExecApprovalRunAbortedError extends Error {
  constructor() {
    super("Exec approval cancelled because its run was aborted");
    this.name = "ExecApprovalRunAbortedError";
  }
}

export function isExecApprovalRunAbortedError(error: unknown): boolean {
  return error instanceof ExecApprovalRunAbortedError;
}

async function registerExecApprovalRequest(
  params: ExecApprovalRequestToolParams,
  transport?: ExecApprovalTransport,
  approvalDetails?: ExecHostCommandParams["approvalDetails"],
): Promise<ExecApprovalRegistration> {
  if (transport) {
    const registration = await transport.request(params);
    markToolDecisionRecorded();
    return registration;
  }
  const registrationResult = await callGatewayTool(
    "exec.approval.request",
    { timeoutMs: APPROVAL_REQUEST_TIMEOUT_MS },
    params,
    { expectFinal: false },
  );
  markToolDecisionRecorded();
  const decision = parseDecision(registrationResult, approvalDetails);
  const id = parseString(registrationResult?.id) ?? params.id;
  const expiresAtMs =
    asDateTimestampMs(registrationResult?.expiresAtMs) ?? resolveDefaultExecApprovalExpiresAtMs();
  if (decision.present) {
    return { id, expiresAtMs, finalDecision: decision.value };
  }
  const hasAlternateDeliveryRoute =
    registrationResult?.status === "accepted" &&
    (registrationResult.deliveryRoute === "approval-client" ||
      registrationResult.deliveryRoute === "forwarder");
  return { id, expiresAtMs, ...(hasAlternateDeliveryRoute ? { hasAlternateDeliveryRoute } : {}) };
}

export async function resolveRegisteredExecApprovalDecision(params: {
  approvalDetails?: ExecHostCommandParams["approvalDetails"];
  approvalTransport?: ExecApprovalTransport;
  approvalId: string;
  expiresAtMs?: number;
  preResolvedDecision: string | null | undefined;
}): Promise<string | null> {
  if (params.preResolvedDecision !== undefined) {
    return params.preResolvedDecision ?? null;
  }
  const releaseAwaiting = captureDiagnosticToolExecutionAwaiting()(() => [
    { kind: "exec", phase: "waiting-approval", deadlineSource: "none" },
  ]);
  const wait =
    params.expiresAtMs === undefined
      ? undefined
      : getGatewayToolCallerIdentity()?.watchdogAttempt?.beginWait({
          kind: "approval",
          deadlineAtMs: params.expiresAtMs,
          isCurrent: () => true,
        });
  try {
    const decisionResult = params.approvalTransport
      ? await params.approvalTransport.waitDecision({ id: params.approvalId })
      : await callGatewayTool<{ decision: string }>(
          "exec.approval.waitDecision",
          { timeoutMs: APPROVAL_REQUEST_TIMEOUT_MS },
          { id: params.approvalId },
        );
    if (
      decisionResult &&
      typeof decisionResult === "object" &&
      (decisionResult as { terminalReason?: unknown }).terminalReason === "run-aborted"
    ) {
      throw new ExecApprovalRunAbortedError();
    }
    return parseDecision(decisionResult, params.approvalDetails).value;
  } catch (err) {
    if (isApprovalNotFoundError(err)) {
      return null;
    }
    throw err;
  } finally {
    releaseAwaiting?.();
    wait?.close();
  }
}

type HostExecApprovalParams = Omit<
  RequestExecApprovalDecisionParams,
  "id" | "cwd" | "deliverToApprovalClientsOnly"
> & {
  approvalDetails?: ExecHostCommandParams["approvalDetails"];
  approvalTransport?: ExecApprovalTransport;
  approvalId: string;
  workdir: string | undefined;
  commandHighlighting?: boolean;
  trigger?: string;
};

type ExecApprovalTurnSourceContext = {
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
};

export function buildExecApprovalTurnSourceContext(
  params: ExecApprovalTurnSourceContext,
): ExecApprovalTurnSourceContext {
  return {
    turnSourceChannel: params.turnSourceChannel,
    turnSourceTo: params.turnSourceTo,
    turnSourceAccountId: params.turnSourceAccountId,
    turnSourceThreadId: params.turnSourceThreadId,
  };
}

async function resolveCommandSpans(
  command: string | undefined,
): Promise<ExecApprovalCommandSpan[] | undefined> {
  if (!command) {
    return undefined;
  }
  try {
    const { resolveExecApprovalCommandSpans } = await loadExecApprovalCommandSpansRuntime();
    return await resolveExecApprovalCommandSpans(command);
  } catch {
    return undefined;
  }
}

function shouldSkipGeneratedCommandSpans(params: HostExecApprovalParams): boolean {
  if (params.host === "gateway" && process.platform === "win32") {
    return true;
  }
  const argv = params.commandArgv?.length ? params.commandArgv : params.systemRunPlan?.argv;
  return argv?.length ? isUnsupportedShellWrapperArgv(argv) : false;
}

async function buildHostApprovalDecisionParams(
  params: HostExecApprovalParams,
): Promise<ExecApprovalRequestToolParams> {
  const commandSpans =
    params.commandHighlighting === true
      ? (params.commandSpans ??
        (shouldSkipGeneratedCommandSpans(params)
          ? undefined
          : await resolveCommandSpans(params.command ?? params.systemRunPlan?.commandText)))
      : undefined;
  return {
    id: params.approvalId,
    ...(params.command ? { command: params.command } : {}),
    ...(params.commandArgv ? { commandArgv: params.commandArgv } : {}),
    systemRunPlan: params.systemRunPlan,
    env: params.env,
    cwd: params.workdir,
    nodeId: params.nodeId,
    host: params.host,
    security: params.security,
    ask: params.ask,
    ...(params.approvalDetails ? { acceptsNote: true } : {}),
    warningText: params.warningText,
    commandSpans,
    ...(params.unavailableDecisions?.length
      ? { unavailableDecisions: params.unavailableDecisions }
      : {}),
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    resolvedPath: params.resolvedPath,
    sessionId: params.sessionId,
    runId: params.runId,
    toolCallId: params.toolCallId,
    requireDeliveryRoute: params.requireDeliveryRoute,
    suppressDelivery:
      params.suppressDelivery === true || (params.trigger === "cron" && params.host !== "gateway")
        ? true
        : undefined,
    deliverToApprovalClientsOnly:
      params.trigger === "cron" && params.host === "gateway" ? true : undefined,
    approvalReviewerDeviceIds: params.approvalReviewerDeviceIds,
    ...buildExecApprovalTurnSourceContext(params),
    timeoutMs: DEFAULT_EXEC_APPROVAL_TIMEOUT_MS,
    twoPhase: true,
  };
}

export async function registerExecApprovalRequestForHostOrThrow(
  params: HostExecApprovalParams,
): Promise<ExecApprovalRegistration> {
  try {
    return await registerExecApprovalRequest(
      await buildHostApprovalDecisionParams(params),
      params.approvalTransport,
      params.approvalDetails,
    );
  } catch (err) {
    throw new Error(`Exec approval registration failed: ${String(err)}`, { cause: err });
  }
}
