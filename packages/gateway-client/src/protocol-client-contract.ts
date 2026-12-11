// Wire-client contract types shared by GatewayProtocolClient and its adapters.
import type { ErrorShape, EventFrame, HelloOk } from "@openclaw/gateway-protocol";
import type { GatewayClientMode, GatewayClientName } from "@openclaw/gateway-protocol/client-info";
import type { GatewayProtocolRequestTiming } from "./pending-request.js";
import type { GatewayProtocolRequestError } from "./protocol-request.js";

export type GatewayClientCloseInfo = {
  phase: "pre-hello" | "post-hello";
  socketOpened: boolean;
  transportValidated: boolean;
  connectRequestSent?: boolean;
  transientPreHelloCleanClose: boolean;
  connectError?: Error;
};

export type GatewayClientConnectionMetadata = {
  clientName?: GatewayClientName;
  hasDeviceIdentity: boolean;
  mode?: GatewayClientMode;
  preauthHandshakeTimeoutMs?: number;
};

export type GatewayProtocolSocket = {
  isOpen: () => boolean;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};
export type GatewayProtocolSocketHandlers = {
  open: () => void;
  message: (data: string) => void;
  close: (code: number, reason: string) => void;
  error: (error: Error) => void;
};
export type GatewayProtocolConnectAuthority = {
  signal: AbortSignal;
  assertCurrent: () => void;
};
type GatewayProtocolConnectContext<TPlan> = GatewayProtocolConnectAuthority & {
  generation: number;
  nonce: string | null;
  challengeTs: number | null | undefined;
  plan: TPlan;
};
export type GatewayProtocolCloseContext = {
  code: number;
  reason: string;
  generation: number;
  socketOpened: boolean;
  helloReceived: boolean;
  connectRequestSent: boolean;
  connectFailure?: { error: Error; reconnectDelayMs?: number };
};

export function describeGatewayClientClose(
  context: GatewayProtocolCloseContext,
  transportValidated: boolean,
  error = context.connectFailure?.error,
): GatewayClientCloseInfo {
  return {
    phase: context.helloReceived ? "post-hello" : "pre-hello",
    socketOpened: context.socketOpened,
    transportValidated,
    connectRequestSent: context.connectRequestSent,
    transientPreHelloCleanClose:
      !context.helloReceived && context.code === 1000 && context.reason === "",
    ...(error ? { connectError: error } : {}),
  };
}

type GatewayProtocolConnectDecision = {
  closeCode: number;
  closeReason: string;
  reconnectDelayMs?: number;
  stop?: boolean;
  keepOpen?: boolean;
  error?: Error;
};
type GatewayProtocolCloseDecision = {
  retry: boolean;
  notify: boolean;
  reconnectDelayMs?: number;
  pendingError?: Error;
};
export type GatewayProtocolTiming<TPlan> = {
  phase:
    | "socket-open"
    | "challenge"
    | "fallback"
    | "device-identity-ready"
    | "connect-plan-ready"
    | "request-sent"
    | "hello"
    | "failed";
  generation: number;
  durationMs: number;
  phaseDurationMs: number;
  hasChallenge: boolean;
  usedFallback: boolean;
  plan?: TPlan;
  detail?: unknown;
};
export type GatewayProtocolClientOptions<TPlan> = {
  pipelineStartupHistory?: boolean;
  createSocket: (handlers: GatewayProtocolSocketHandlers) => GatewayProtocolSocket;
  createRequestId: () => string;
  connectHelloTimeoutMs?: number;
  createRequestError?: (error: Partial<ErrorShape>) => GatewayProtocolRequestError;
  createRequestTimeoutError?: (method: string, timeoutMs: number, requestSent: boolean) => Error;
  createRequestAbortError?: (method: string) => Error;
  buildConnectPlan: (
    params: GatewayProtocolConnectAuthority & {
      nonce: string | null;
      challengeTs: number | null | undefined;
      serverCapabilities: readonly string[];
      generation: number;
    },
  ) => TPlan | Promise<TPlan>;
  buildConnectParams: (plan: TPlan) => unknown;
  onConnectPlanError?: (error: Error) => GatewayProtocolConnectDecision;
  onConnectHello?: (hello: HelloOk, context: GatewayProtocolConnectContext<TPlan>) => unknown;
  onHello?: (hello: HelloOk) => void;
  onConnectFailure?: (
    error: GatewayProtocolRequestError,
    context: GatewayProtocolConnectContext<TPlan>,
  ) => GatewayProtocolConnectDecision | Promise<GatewayProtocolConnectDecision>;
  resolveClose: (context: GatewayProtocolCloseContext) => GatewayProtocolCloseDecision;
  onClose?: (context: GatewayProtocolCloseContext, decision: GatewayProtocolCloseDecision) => void;
  notifyStoppedClose?: boolean;
  onConnectError?: (error: Error) => void;
  onSocketFactoryError?: (error: Error) => void;
  onReconnectStopped?: (error: Error) => void;
  onReconnectScheduled?: (delayMs: number, signal: AbortSignal) => void;
  onParseError?: (error: unknown) => void;
  onEvent?: (event: EventFrame) => void;
  onGap?: (info: { expected: number; received: number }) => void;
  onActivity?: () => void;
  onTiming?: (timing: GatewayProtocolTiming<TPlan>) => void;
  onRequestTiming?: (timing: GatewayProtocolRequestTiming) => void;
  onCallbackError?: (label: string, error: unknown) => void;
  handshake:
    | { mode: "fallback"; timeoutMs: number }
    | {
        mode: "require-challenge";
        timeoutMs: number;
        timeoutMessage?: (elapsedMs: number) => string;
      };
  reconnect: { initialMs: number; multiplier: number; maxMs: number };
  /** Fixed budget for connect preparation and hello, independent of the challenge wait. */
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  nowMs?: () => number;
  shouldRetrySocketFactoryError?: (error: Error) => boolean;
  rethrowSocketFactoryError?: (error: Error) => boolean;
};
export type ConnectTimingState = {
  generation: number;
  startedAtMs: number;
  lastAtMs: number;
  hasChallenge: boolean;
  usedFallback: boolean;
};
export type CloseSnapshot = Omit<GatewayProtocolCloseContext, "code" | "reason">;
