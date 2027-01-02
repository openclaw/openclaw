import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayCallDeviceAuthOptions } from "./call-device-auth.js";
import type { GatewayClientOptions, GatewayClientRequestOptions } from "./client.js";
import type { OperatorScope } from "./method-scopes.js";

export type GatewayRequestFunction = <T = Record<string, unknown>>(
  method: string,
  params?: unknown,
  opts?: GatewayClientRequestOptions,
) => Promise<T>;

export type GatewayCallBinding = { readonly kind: "gateway-call-binding" };

export type CallGatewayBaseOptions = Pick<
  GatewayClientOptions,
  "caps" | "onEvent" | "traceRequest"
> &
  GatewayCallDeviceAuthOptions & {
    url?: string;
    expectUrl?: string;
    token?: string;
    password?: string;
    tlsFingerprint?: string;
    preauthHandshakeTimeoutMs?: number;
    config?: OpenClawConfig;
    method: string;
    params?: unknown;
    expectFinal?: boolean;
    timeoutMs?: number | null;
    startupDeadlineMs?: number;
    signal?: AbortSignal;
    assertConnectionCurrent?: () => void;
    prepareDispatchCurrent?: () => Promise<void>;
    assertDispatchCurrent?: () => void;
    /** Internal target constraint; supported only by in-process Gateway dispatch. */
    expectedSessionMutationTarget?: import("./session-sharing-authorization.js").ExpectedSessionMutationTarget;
    /** Synchronous bookkeeping after the final guard, when dispatch may begin. */
    onDispatch?: () => void;
    onAccepted?: GatewayClientRequestOptions["onAccepted"];
    onSignalAbort?: (request: GatewayRequestFunction) => Promise<void> | void;
    clientDisplayName?: string;
    clientVersion?: string;
    platform?: string;
    requiredStoredDeviceAuthScopes?: OperatorScope[];
    boundTo?: GatewayCallBinding;
    skipImplicitAuth?: boolean;
    onHelloOk?: GatewayClientOptions["onHelloOk"];
    instanceId?: string;
    minProtocol?: number;
    maxProtocol?: number;
    requiredCapabilities?: string[];
    requiredMethods?: string[];
    configPath?: string;
    localPortOverride?: number;
    ignoreEnvUrlOverride?: boolean;
    serviceTargetUrl?: string;
  };

export type CallGatewayCliOptions<T = unknown> = CallGatewayOptions<T>;

export type CallGatewayResponseOptions<T> = CallGatewayBaseOptions & {
  onResponse?: (
    request: GatewayRequestFunction,
    signal: AbortSignal,
    result: NoInfer<T>,
    refreshTimeout?: () => void,
  ) => Promise<void>;
};

export type CallGatewayOptions<T = unknown> = CallGatewayResponseOptions<T> & {
  scopes?: OperatorScope[];
};
