import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { isGatewayProtocolResponseError } from "../../../packages/gateway-client/src/protocol-request.js";
import {
  classifyGatewayConnectFailure,
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
} from "../../../packages/gateway-protocol/src/connect-error-details.js";
import type { HelloOk } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { OpenClawConfig } from "../../config/types.js";
import { resolveGatewayProbeTarget } from "../../gateway/probe-target.js";
import type { GatewayProbeAuthSummary, GatewayProbeServerSummary } from "../../gateway/probe.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { GatewayCrashRecord } from "../../infra/gateway-crash.js";
import { checkGatewayStartup, type GatewayStartupCheck } from "../gateway-start-hint.js";
import { withProgress } from "../progress.js";

const CONNECT_ERROR_DETAIL_CODE_VALUES: ReadonlySet<string> = new Set(
  Object.values(ConnectErrorDetailCodes),
);

function resolveProbeFailureMessage(result: {
  error?: string | null;
  close?: { code: number; reason: string } | null;
}): string {
  const closeHint = result.close
    ? `gateway closed (${result.close.code}): ${result.close.reason}`
    : null;
  if (closeHint && (!result.error || result.error === "timeout")) {
    return closeHint;
  }
  return result.error ?? closeHint ?? "gateway check failed";
}

function projectGatewayConnectFailure(params: {
  details?: unknown;
  message: string;
  reason?: string;
}) {
  const failure = classifyGatewayConnectFailure(params);
  const detailCode = readConnectErrorDetailCode(params.details);
  return {
    kind: failure.kind,
    ...(detailCode && CONNECT_ERROR_DETAIL_CODE_VALUES.has(detailCode) ? { detailCode } : {}),
  };
}

function readRecentCrashes(payload: unknown): GatewayCrashRecord[] | undefined {
  const crashes = asNonArrayRecord(payload).recentCrashes;
  if (!Array.isArray(crashes)) {
    return undefined;
  }
  return crashes.flatMap((value: unknown) => {
    const {
      bootId,
      pid,
      startedAtMs,
      detectedAtMs,
      reason,
      signal,
      exitCode,
      lastHeartbeatAtMs,
      uptimeMs,
      systemdInvocationId,
      version,
      commit,
      runtime,
      supervisor,
    } = asNonArrayRecord(value);
    if (
      typeof bootId !== "string" ||
      typeof pid !== "number" ||
      typeof startedAtMs !== "number" ||
      typeof detectedAtMs !== "number" ||
      !Number.isFinite(new Date(detectedAtMs).getTime())
    ) {
      return [];
    }
    const { kind, name } = asNonArrayRecord(supervisor);
    return [
      {
        bootId,
        pid,
        startedAtMs,
        detectedAtMs,
        ...(typeof reason === "string" ? { reason } : {}),
        ...(typeof signal === "string" ? { signal } : {}),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        ...(typeof lastHeartbeatAtMs === "number" ? { lastHeartbeatAtMs } : {}),
        ...(typeof uptimeMs === "number" ? { uptimeMs } : {}),
        ...(typeof systemdInvocationId === "string" ? { systemdInvocationId } : {}),
        ...(typeof version === "string" ? { version } : {}),
        ...(typeof commit === "string" ? { commit } : {}),
        ...(typeof runtime === "string" ? { runtime } : {}),
        ...((kind === "launchd" ||
          kind === "systemd" ||
          kind === "schtasks" ||
          kind === "external") &&
        (name === null || typeof name === "string")
          ? { supervisor: { kind, name } }
          : {}),
      },
    ];
  });
}

export async function probeGatewayStatus(opts: {
  url: string;
  urlOverride?: string;
  localPortOverride?: number;
  token?: string;
  password?: string;
  config?: OpenClawConfig;
  checkLocalStartup?: (signal?: AbortSignal) => Promise<GatewayStartupCheck>;
  tlsFingerprint?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  preauthHandshakeTimeoutMs?: number;
  json?: boolean;
  requireRpc?: boolean;
  allowRpcConfigCredentials?: boolean;
  configPath?: string;
  onRecentCrashes?: (crashes: readonly GatewayCrashRecord[]) => void;
}) {
  const kind = opts.requireRpc ? "read" : "connect";
  const localTarget =
    !opts.urlOverride &&
    (opts.localPortOverride !== undefined || opts.url !== process.env.OPENCLAW_GATEWAY_URL?.trim());
  const deadlineMs = performance.now() + opts.timeoutMs;
  const startupTarget = async (
    code: string | undefined,
    reached?: boolean,
    dispatched?: boolean,
  ): Promise<{
    connectSocketCode?: string;
    requestDispatched?: boolean;
    localTarget?: boolean;
    startupRecovery?: string;
  }> => {
    if (!code) {
      return {};
    }
    const failure = {
      connectSocketCode: code,
      ...(dispatched !== undefined ? { requestDispatched: dispatched } : {}),
      localTarget: false,
    };
    if (
      !localTarget ||
      code !== "ECONNREFUSED" ||
      reached ||
      dispatched ||
      opts.json ||
      opts.signal?.aborted ||
      performance.now() >= deadlineMs
    ) {
      return failure;
    }
    if (!opts.checkLocalStartup && resolveGatewayProbeTarget(opts.config ?? {}).mode === "remote") {
      return failure;
    }
    const checked = await checkGatewayStartup({
      deadlineMs,
      signal: opts.signal,
      checkLaunch: opts.checkLocalStartup,
    });
    opts.signal?.throwIfAborted();
    if (!checked) {
      return failure;
    }
    return {
      ...failure,
      localTarget: true,
      ...(checked === true ? {} : { startupRecovery: checked.recovery }),
    };
  };
  let auth: GatewayProbeAuthSummary | undefined;
  let server: GatewayProbeServerSummary | undefined;
  let eventLoop: HelloOk["snapshot"]["health"]["eventLoop"] | undefined;
  let gatewayReached = false;
  const publishCrashes = (payload: unknown) => {
    if (opts.onRecentCrashes) {
      const crashes = readRecentCrashes(payload);
      if (crashes) {
        opts.onRecentCrashes(crashes);
      }
    }
  };
  try {
    opts.signal?.throwIfAborted();
    const result = await withProgress(
      {
        label: "Checking gateway status...",
        indeterminate: true,
        enabled: opts.json !== true,
      },
      async () => {
        if (opts.requireRpc) {
          const allowRpcConfigCredentials = opts.allowRpcConfigCredentials !== false;
          if (!allowRpcConfigCredentials && !opts.token && !opts.password) {
            throw new Error(
              "gateway status RPC skipped because configured gateway credentials are disabled for this status request",
            );
          }
          const { resolveProbeAuthSummary } = await import("../../gateway/probe.js");
          const { callGateway } = await import("../../gateway/call.js");
          const status = await callGateway({
            ...(opts.urlOverride ? { url: opts.urlOverride } : { serviceTargetUrl: opts.url }),
            localPortOverride: opts.localPortOverride,
            token: opts.token,
            password: opts.password,
            tlsFingerprint: opts.tlsFingerprint,
            preauthHandshakeTimeoutMs: opts.preauthHandshakeTimeoutMs,
            ...(allowRpcConfigCredentials && opts.config ? { config: opts.config } : {}),
            method: "status",
            timeoutMs: opts.timeoutMs,
            ...(opts.signal ? { signal: opts.signal } : {}),
            sharedStateMode: "read-only",
            skipImplicitAuth: true,
            ...(opts.configPath ? { configPath: opts.configPath } : {}),
            onHelloOk: (hello) => {
              gatewayReached = true;
              auth = resolveProbeAuthSummary({
                role: hello.auth.role,
                scopes: hello.auth.scopes,
                authMetadataPresent: true,
              });
              server = hello.server;
              eventLoop = hello.snapshot?.health?.eventLoop;
            },
          });
          publishCrashes(status);
          return { ok: true as const, auth, server };
        }
        const { probeGateway } = await import("../../gateway/probe.js");
        const probe = await probeGateway({
          url: opts.url,
          configuredRemote:
            !opts.urlOverride &&
            opts.localPortOverride === undefined &&
            opts.url !== process.env.OPENCLAW_GATEWAY_URL?.trim() &&
            resolveGatewayProbeTarget(opts.config ?? {}).mode === "remote",
          ...(opts.urlOverride ||
          (opts.localPortOverride === undefined &&
            (resolveGatewayProbeTarget(opts.config ?? {}).mode === "remote" ||
              opts.url === process.env.OPENCLAW_GATEWAY_URL?.trim()))
            ? { originScopedDeviceAuth: true }
            : {}),
          ...(opts.config ? { config: opts.config } : {}),
          auth: {
            token: opts.token,
            password: opts.password,
          },
          tlsFingerprint: opts.tlsFingerprint,
          ...(opts.preauthHandshakeTimeoutMs !== undefined
            ? { preauthHandshakeTimeoutMs: opts.preauthHandshakeTimeoutMs }
            : {}),
          timeoutMs: opts.timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.onRecentCrashes ? { detailLevel: "health" } : { includeDetails: false }),
        });
        publishCrashes(probe.health);
        return probe;
      },
    );
    opts.signal?.throwIfAborted();
    auth = result.auth;
    server = result.server;
    const serverSummary = server ? { server } : {};
    const version = server?.version ?? null;
    if (result.ok) {
      return {
        ok: true,
        kind,
        capability:
          kind === "read"
            ? auth?.capability && auth.capability !== "unknown"
              ? auth.capability
              : "read_only"
            : auth?.capability,
        auth,
        ...serverSummary,
        ...(version != null ? { version } : {}),
      } as const;
    }
    const error = redactSensitiveUrlLikeString(resolveProbeFailureMessage(result));
    return {
      ok: false,
      kind,
      ...(result.gatewayReached ? { gatewayReached: true as const } : {}),
      ...(await startupTarget(result.connectSocketCode, result.gatewayReached)),
      ...(result.error === "timeout" && !result.close ? { timedOut: true as const } : {}),
      capability: auth?.capability,
      auth,
      ...serverSummary,
      ...(version != null ? { version } : {}),
      connectFailure: projectGatewayConnectFailure({
        details: result.connectErrorDetails,
        message: error,
        reason: result.close?.reason,
      }),
      error,
    } as const;
  } catch (err) {
    if (opts.signal?.aborted && (err === opts.signal.reason || isAbortError(err))) {
      throw opts.signal.reason;
    }
    const error = redactSensitiveUrlLikeString(formatErrorMessage(err));
    return {
      ok: false,
      kind,
      ...(gatewayReached || isGatewayProtocolResponseError(err)
        ? { gatewayReached: true as const }
        : {}),
      ...(isGatewayTransportError(err) && err.kind === "timeout"
        ? { timedOut: true as const }
        : {}),
      ...(isGatewayTransportError(err)
        ? await startupTarget(err.socketCode, gatewayReached, err.requestDispatched)
        : {}),
      ...(auth ? { auth, capability: auth.capability } : {}),
      ...(server ? { server, ...(server.version != null ? { version: server.version } : {}) } : {}),
      ...(eventLoop ? { eventLoop } : {}),
      connectFailure: projectGatewayConnectFailure({
        message: error,
        ...(isGatewayProtocolResponseError(err) ? { details: err.details } : {}),
      }),
      error,
    } as const;
  }
}
