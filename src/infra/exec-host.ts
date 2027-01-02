import crypto from "node:crypto";
import {
  addTimerTimeoutGraceMs,
  asPositiveSafeInteger,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { NodePermissionDetails } from "../../packages/gateway-protocol/src/node-permissions.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { ExecApprovalPolicySnapshot, SystemRunApprovalFileOperand } from "./exec-approvals.js";
import { CWD_ARG_V2 } from "./exec-command-resolution.js";
import { EXEC_HOST_INVOKE_GRACE_MS, EXEC_HOST_RESPONSE_GRACE_MS } from "./exec-host-timeout.js";
import { requestJsonlSocket } from "./jsonl-socket.js";

const EXEC_HOST_MAX_REQUEST_BYTES = 1024 * 1024;

export type ExecHostRequest = {
  command: string[];
  requireNodeAllowlist?: boolean;
  requestedExecutables?: Record<number, string>;
  reviewedFiles?: {
    executables: SystemRunApprovalFileOperand[];
    script?: SystemRunApprovalFileOperand;
    device: string;
    inode: string;
  };
  lookupName?: string;
  rawCommand?: string | null;
  cwd?: string | null;
  env?: Record<string, string> | null;
  timeoutMs?: number | null;
  needsScreenRecording?: boolean | null;
  agentId?: string | null;
  sessionKey?: string | null;
  approvalDecision?: "allow-once" | "allow-always" | null;
  approvalSource?: "ask-fallback" | "auto-review" | null;
  policySnapshot?: ExecApprovalPolicySnapshot | null;
};

export type ExecHostRunResult = {
  exitCode?: number;
  timedOut: boolean;
  success: boolean;
  stdout: string;
  stderr: string;
  error?: string | null;
};

type ExecHostError = {
  code: string;
  message: string;
  reason?: string;
  details?: NodePermissionDetails;
};

export type ExecHostResponse =
  | { ok: true; payload: ExecHostRunResult }
  | { ok: false; error: ExecHostError };

function signedExecHostMessage(
  type: "exec" | "exec-approval-format",
  token: string,
  requestJson: string,
) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const ts = Date.now();
  const hmac = crypto
    .createHmac("sha256", token)
    .update(`${nonce}:${ts}:${requestJson}`)
    .digest("hex");
  return { type, id: crypto.randomUUID(), nonce, ts, hmac, requestJson };
}

export type ExecHostDeadline = { at: number; timeoutMs: number };

type ExecHostTiming = { timeoutMs?: number | null; companionInvokeReserveMs?: number };

function reservedExecTimeMs(timeoutMs: number, run: ExecHostTiming): number {
  const runMs = run.timeoutMs ?? 0;
  if (runMs <= 0) {
    return asPositiveSafeInteger(run.companionInvokeReserveMs) ?? 0;
  }
  if (timeoutMs <= runMs) {
    return 0;
  }
  if (timeoutMs > runMs + EXEC_HOST_INVOKE_GRACE_MS) {
    return runMs + EXEC_HOST_INVOKE_GRACE_MS;
  }
  return timeoutMs > runMs + EXEC_HOST_RESPONSE_GRACE_MS
    ? runMs + EXEC_HOST_RESPONSE_GRACE_MS
    : runMs;
}

type ExecHostApprovalFormats = {
  cwdArgvV2: boolean;
  reviewedFiles: boolean;
  callerAllowlist: boolean;
  lookupName: boolean;
  timedOut?: boolean;
  unanswered?: boolean;
};

export async function readExecHostApprovalFormats(
  { socketPath, token }: { socketPath: string; token: string },
  signal?: AbortSignal,
  deadline?: ExecHostDeadline,
  run?: ExecHostTiming,
): Promise<ExecHostApprovalFormats | null> {
  const remainingMs = Math.floor((deadline?.at ?? Infinity) - performance.now());
  const reservedMs = deadline && run ? reservedExecTimeMs(deadline.timeoutMs, run) : 0;
  const timeoutMs = Math.min(
    resolveTimeoutMs("exec.companion-probe", 1_000),
    Math.floor(remainingMs / 2),
    remainingMs - reservedMs,
  );
  if (!socketPath || !token) {
    return null;
  }
  const unconfirmed = {
    cwdArgvV2: false,
    reviewedFiles: false,
    callerAllowlist: false,
    lookupName: false,
  };
  const timedOut = { ...unconfirmed, timedOut: true };
  if (timeoutMs <= 0) {
    return timedOut;
  }
  const unanswered = { ...unconfirmed, unanswered: true };
  const query = signedExecHostMessage("exec-approval-format", token, JSON.stringify(CWD_ARG_V2));
  const supported = await requestJsonlSocket<ExecHostApprovalFormats>({
    socketPath,
    requestLine: JSON.stringify(query),
    timeoutMs,
    signal,
    onTimeout: () => timedOut,
    onResponseLost: () => unanswered,
    accept: (value) =>
      isRecord(value) && value.type === "exec-approval-format-res" && value.id === query.id
        ? {
            cwdArgvV2: value.ok === true,
            reviewedFiles: value.reviewedFiles === true,
            callerAllowlist: value.callerAllowlist === true,
            lookupName: value.lookupName === true,
          }
        : unanswered,
  });
  return !deadline || performance.now() < deadline.at - reservedMs ? supported : timedOut;
}

export async function requestExecHostViaSocket(params: {
  socketPath: string;
  token: string;
  request: ExecHostRequest;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ExecHostResponse | null> {
  const { socketPath, token, request } = params;
  if (!socketPath || !token) {
    return null;
  }
  const timeoutMs =
    params.timeoutMs ??
    (request.timeoutMs !== undefined && (request.timeoutMs ?? 0) === 0
      ? 0
      : addTimerTimeoutGraceMs(request.timeoutMs, EXEC_HOST_RESPONSE_GRACE_MS)) ??
    EXEC_HOST_RESPONSE_GRACE_MS;
  const dispatch = request.requireNodeAllowlist
    ? { allowlist: request }
    : request.reviewedFiles
      ? { reviewed: request }
      : request;
  const payload = JSON.stringify(signedExecHostMessage("exec", token, JSON.stringify(dispatch)));
  const payloadBytes = Buffer.byteLength(payload);
  if (payloadBytes > EXEC_HOST_MAX_REQUEST_BYTES) {
    return {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        reason: "too-large",
        message: `INVALID_REQUEST: macOS app exec host request is ${payloadBytes} bytes (limit ${EXEC_HOST_MAX_REQUEST_BYTES}); write long scripts or data to a file and run that instead`,
      },
    };
  }

  return await requestJsonlSocket<ExecHostResponse>({
    socketPath,
    requestLine: payload,
    timeoutMs,
    signal: params.signal,
    accept: (value) => {
      const msg = value as { type?: string; ok?: boolean; payload?: unknown; error?: unknown };
      if (msg?.type !== "exec-res") {
        return undefined;
      }
      if (msg.ok === true && msg.payload) {
        return { ok: true, payload: msg.payload as ExecHostRunResult };
      }
      if (msg.ok === false && msg.error) {
        if (
          (request.requireNodeAllowlist || request.reviewedFiles) &&
          isRecord(msg.error) &&
          msg.error.code === "INVALID_REQUEST" &&
          msg.error.reason === "json"
        ) {
          return {
            ok: false,
            error: {
              code: msg.error.code,
              reason: msg.error.reason,
              message: request.requireNodeAllowlist
                ? "The companion could not enforce the caller's allowlist. Update the macOS app and prepare the command again."
                : "The companion could not read the reviewed program identities. Update the macOS app and prepare the command again.",
            },
          };
        }
        return { ok: false, error: msg.error as ExecHostError };
      }
      return undefined;
    },
    onTimeout: () => ({
      ok: false,
      error: {
        code: "TIMEOUT",
        reason: "timeout",
        message: "TIMEOUT: macOS app exec host response timed out; execution outcome is unknown",
      },
    }),
    onResponseLost: () => ({
      ok: false,
      error: {
        code: "UNKNOWN",
        reason: "response-lost",
        message: "UNKNOWN: macOS app exec host response was lost; execution outcome is unknown",
      },
    }),
  });
}
