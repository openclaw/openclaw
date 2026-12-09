import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  callGatewayFromCli,
  isGatewayClientRequestError,
  isGatewayTransportError,
  isImplicitLocalGatewayTargetFromCli,
  redactSensitiveUrlLikeString,
} from "openclaw/plugin-sdk/gateway-runtime";
import {
  addTimerTimeoutGraceMs,
  clampTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
} from "openclaw/plugin-sdk/number-runtime";
import { resolvePluginServiceAcceptedCallWork } from "openclaw/plugin-sdk/realtime-voice";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CallBrief } from "./call-brief.js";
import { writeCliJson } from "./cli-command-io.js";
import type { VoiceCallConfig } from "./config.js";
import type { VoiceCallRuntime } from "./runtime.js";

type VoiceCallGatewayMethod =
  | "voicecall.initiate"
  | "voicecall.start"
  | "voicecall.continue.start"
  | "voicecall.continue.result"
  | "voicecall.steer"
  | "voicecall.speak"
  | "voicecall.dtmf"
  | "voicecall.end"
  | "voicecall.status";

type VoiceCallGatewayCallResult = { ok: true; payload: unknown } | { ok: false; error: unknown };

const VOICE_CALL_GATEWAY_DEFAULT_TIMEOUT_MS = 5000;
const VOICE_CALL_GATEWAY_OPERATION_TIMEOUT_MS = 30000;
const VOICE_CALL_GATEWAY_TRANSCRIPT_BUFFER_MS = 10000;
const VOICE_CALL_GATEWAY_POLL_INTERVAL_MS = 1000;

function isGatewayCredentialFailure(err: unknown): err is Error {
  return (
    err instanceof Error &&
    (err.name === "GatewayCredentialsRequiredError" ||
      err.name === "GatewayExplicitAuthRequiredError" ||
      err.name === "GatewaySecretRefUnavailableError")
  );
}

function gatewayOperationalError(err: unknown): Error {
  const message = formatErrorMessage(err);
  const detail = (() => {
    if (isGatewayClientRequestError(err)) {
      return `Gateway responded but voicecall failed: ${message}\nThe running Gateway owns the voice-call runtime; check \`openclaw gateway status\` or restart it.`;
    }
    if (isGatewayCredentialFailure(err)) {
      return `Gateway requires credentials: ${message}\nConfigure gateway.auth or pair this device with \`openclaw devices approve --latest\`.`;
    }
    if (isGatewayTransportError(err)) {
      const url = err.connectionDetails.url;
      if (err.kind === "timeout") {
        const timeout =
          err.timeoutMs === undefined ? "the configured timeout" : `${err.timeoutMs}ms`;
        return `Gateway at ${url} did not answer within ${timeout}: ${message}\nIt may be starting or wedged; check \`openclaw gateway status\`.`;
      }
      return `Gateway connection at ${url} failed: ${message}\nCheck gateway.auth and \`openclaw gateway status\`, then retry.`;
    }
    return `Gateway voicecall request failed: ${message}\nCheck \`openclaw gateway status\`, then retry.`;
  })();
  // Configured gateway URLs may embed userinfo/tokens, and close reasons are
  // remote-controlled text; redact once where the text becomes operator-visible.
  return new Error(redactSensitiveUrlLikeString(detail));
}

export async function callVoiceCallGateway(
  method: VoiceCallGatewayMethod,
  params?: Record<string, unknown>,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<VoiceCallGatewayCallResult> {
  try {
    opts?.signal?.throwIfAborted();
    const timeoutMs =
      typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
        ? Math.max(1, Math.ceil(opts.timeoutMs))
        : VOICE_CALL_GATEWAY_DEFAULT_TIMEOUT_MS;
    const payload = await callGatewayFromCli(
      method,
      { json: true, timeout: String(timeoutMs) },
      params,
      { progress: false, ...(opts?.signal ? { signal: opts.signal } : {}) },
    );
    return { ok: true, payload };
  } catch (err) {
    if (opts?.signal?.aborted && err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    if (
      isGatewayTransportError(err) &&
      err.kind === "closed" &&
      (err.code === undefined || err.code === 1006)
    ) {
      return { ok: false, error: err };
    }
    throw gatewayOperationalError(err);
  }
}

export function resolveOperationTimeout(config: VoiceCallConfig): number {
  return Math.max(
    VOICE_CALL_GATEWAY_OPERATION_TIMEOUT_MS,
    addTimerTimeoutGraceMs(config.ringTimeoutMs) ?? 1,
  );
}

export function resolveContinueTimeout(config: VoiceCallConfig): number {
  return (
    clampTimerTimeoutMs(
      config.transcriptTimeoutMs +
        VOICE_CALL_GATEWAY_OPERATION_TIMEOUT_MS +
        VOICE_CALL_GATEWAY_TRANSCRIPT_BUFFER_MS,
    ) ?? 1
  );
}

export async function pollContinueGateway(
  payload: unknown,
  fallbackTimeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  if (!isRecord(payload) || typeof payload.operationId !== "string") {
    return payload;
  }
  if (!payload.operationId) {
    throw new Error("voicecall gateway response missing operationId");
  }
  const operationId = payload.operationId;
  const timeoutMs =
    typeof payload.pollTimeoutMs === "number"
      ? (clampTimerTimeoutMs(payload.pollTimeoutMs) ?? fallbackTimeoutMs)
      : fallbackTimeoutMs;
  const deadlineMs = performance.now() + (clampTimerTimeoutMs(timeoutMs) ?? MAX_TIMER_TIMEOUT_MS);

  for (;;) {
    signal?.throwIfAborted();
    // Sleep already clamps to remaining budget; the gateway RPC must too.
    // Otherwise the final poll can overrun the continue deadline by a full RPC timeout.
    const remainingMs = deadlineMs - performance.now();
    if (remainingMs <= 0) {
      break;
    }
    const gateway = await callVoiceCallGateway(
      "voicecall.continue.result",
      { operationId },
      { timeoutMs: Math.min(VOICE_CALL_GATEWAY_DEFAULT_TIMEOUT_MS, remainingMs), signal },
    );
    if (!gateway.ok) {
      throw new Error(
        `gateway unavailable while waiting for voicecall continue result: ${formatErrorMessage(
          gateway.error,
        )}`,
      );
    }
    const result = gateway.payload;
    if (!isRecord(result)) {
      throw new Error("voicecall gateway response missing operation status");
    }
    if (result.status === "failed") {
      throw new Error(typeof result.error === "string" ? result.error : "continue failed");
    }
    if (result.status !== "pending" && result.status !== "completed") {
      throw new Error("voicecall gateway response has unknown operation status");
    }
    signal?.throwIfAborted();
    if (result.status === "completed") {
      return result.result;
    }
    const sleepMs = Math.min(VOICE_CALL_GATEWAY_POLL_INTERVAL_MS, deadlineMs - performance.now());
    if (sleepMs <= 0) {
      break;
    }
    await sleepWithAbort(sleepMs, signal);
  }

  throw new Error("voicecall continue timed out waiting for gateway operation");
}

async function ensureStandaloneRuntime(params: {
  config: VoiceCallConfig;
  ensureRuntime: () => Promise<VoiceCallRuntime>;
}): Promise<VoiceCallRuntime> {
  try {
    return await params.ensureRuntime();
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EADDRINUSE") {
      throw new Error(
        `Voice-call webhook port ${params.config.serve.port} is already in use. A running Gateway probably already serves it; operational commands route through that Gateway. Check \`openclaw gateway status\` and retry.`,
        { cause: err },
      );
    }
    throw err;
  }
}

export async function runGatewayManagerCommand(params: {
  config: VoiceCallConfig;
  ensureRuntime: () => Promise<VoiceCallRuntime>;
  gatewayCall: () => Promise<VoiceCallGatewayCallResult>;
  resolveGatewayPayload?: (payload: unknown) => Promise<unknown>;
  managerFallback: (
    manager: VoiceCallRuntime["manager"],
  ) => Promise<{ success: boolean; error?: string }>;
  failureLabel: string;
  /** Existing model-capable command, reattached to this accepted call. */
  acceptedCallId?: string;
  signal?: AbortSignal;
}): Promise<void> {
  params.signal?.throwIfAborted();
  const gateway = await params.gatewayCall();
  params.signal?.throwIfAborted();
  if (gateway.ok) {
    const payload = params.resolveGatewayPayload
      ? await params.resolveGatewayPayload(gateway.payload)
      : gateway.payload;
    params.signal?.throwIfAborted();
    writeCliJson(payload);
    return;
  }

  if (!(await isImplicitLocalGatewayTargetFromCli({}))) {
    throw gatewayOperationalError(gateway.error);
  }
  const owner = params.acceptedCallId
    ? await resolvePluginServiceAcceptedCallWork("voicecall")
    : undefined;
  const invocation = await owner?.captureFreshExecution();
  try {
    const runtime = await ensureStandaloneRuntime(params);
    params.signal?.throwIfAborted();
    const result = await (async () => {
      if (!owner || !invocation || !params.acceptedCallId) {
        return params.managerFallback(runtime.manager);
      }
      const call =
        runtime.manager.getCall(params.acceptedCallId) ??
        runtime.manager.getCallByProviderCallId(params.acceptedCallId);
      const identity = await owner.lookupCall(call?.callId ?? params.acceptedCallId);
      if (!identity) {
        throw new Error(
          "This call has no recoverable requester custody. Keep its history and recover it through an authenticated voice-call request.",
        );
      }
      const admitted = await invocation.run(identity, () =>
        params.managerFallback(runtime.manager),
      );
      if (admitted.status === "unavailable") {
        throw new Error(admitted.reason);
      }
      return admitted.value;
    })();
    if (!result.success) {
      throw new Error(result.error || `${params.failureLabel} failed`);
    }
    params.signal?.throwIfAborted();
    writeCliJson(result);
  } finally {
    invocation?.release();
  }
}

function readGatewayCallId(payload: unknown, invalidCallIdMessage?: string): string {
  if (isRecord(payload) && typeof payload.callId === "string") {
    if (!invalidCallIdMessage || payload.callId) {
      return payload.callId;
    }
  }
  if (invalidCallIdMessage) {
    throw new Error(invalidCallIdMessage);
  }
  if (isRecord(payload) && typeof payload.error === "string") {
    throw new Error(payload.error);
  }
  throw new Error("voicecall gateway response missing callId");
}

export async function initiateVoiceCall(params: {
  ensureRuntime: () => Promise<VoiceCallRuntime>;
  config: VoiceCallConfig;
  method: "voicecall.initiate" | "voicecall.start";
  to?: string;
  message?: string;
  mode?: string;
  defaultMode?: "notify" | "conversation";
  failureMessage?: string;
  brief?: CallBrief;
}): Promise<string> {
  const mode =
    params.mode === "notify" || params.mode === "conversation" ? params.mode : params.defaultMode;
  const gateway = await callVoiceCallGateway(
    params.method,
    {
      ...(params.to ? { to: params.to } : {}),
      ...(params.message ? { message: params.message } : {}),
      ...(mode ? { mode } : {}),
      ...(params.brief ? { brief: params.brief } : {}),
    },
    {
      timeoutMs: resolveOperationTimeout(params.config),
    },
  );
  if (gateway.ok) {
    return readGatewayCallId(gateway.payload, params.failureMessage);
  }

  if (!(await isImplicitLocalGatewayTargetFromCli({}))) {
    throw gatewayOperationalError(gateway.error);
  }
  return (await resolvePluginServiceAcceptedCallWork("voicecall")).preparePlacement(
    async (acceptedPlacement) => {
      const runtime = await ensureStandaloneRuntime(params);
      const to = params.to ?? runtime.config.toNumber;
      if (!to) {
        throw new Error("Missing --to and no toNumber configured");
      }
      const result = await runtime.manager.initiateCall(to, undefined, {
        acceptedPlacement,
        message: params.message,
        brief: params.brief,
        mode,
      });
      if (!result.success) {
        throw new Error(result.error || params.failureMessage || "initiate failed");
      }
      if (params.failureMessage && !result.callId) {
        throw new Error(params.failureMessage);
      }
      return result.callId;
    },
  );
}
