import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayCallDeviceAuthOptions } from "./call-device-auth.js";
import type { GatewayClientOptions, GatewayClientRequestOptions } from "./client.js";
import type { OperatorScope } from "./method-scopes.js";

export type GatewayRequestFunction = <T = Record<string, unknown>>(
  method: string,
  params?: unknown,
  opts?: GatewayClientRequestOptions,
) => Promise<T>;

export type CallGatewayBaseOptions = Pick<GatewayClientOptions, "caps" | "onEvent"> &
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
    signal?: AbortSignal;
    assertConnectionCurrent?: () => void;
    prepareDispatchCurrent?: () => Promise<void>;
    assertDispatchCurrent?: () => void;
    /** Internal target constraint; supported only by in-process Gateway dispatch. */
    expectedSessionMutationTarget?: import("./session-sharing-authorization.js").ExpectedSessionMutationTarget;
    /** Synchronous bookkeeping after the final guard, when dispatch may begin. */
    onDispatch?: () => void;
    onAccepted?: GatewayClientRequestOptions["onAccepted"];
    onAcceptedRequest?: (request: GatewayRequestFunction, payload: unknown) => void;
    onSignalAbort?: (request: GatewayRequestFunction) => Promise<void> | void;
    onResponse?: (
      request: GatewayRequestFunction,
      signal: AbortSignal,
      result: unknown,
    ) => Promise<void>;
    clientDisplayName?: string;
    clientVersion?: string;
    platform?: string;
    requiredStoredDeviceAuthScopes?: OperatorScope[];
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

export type CallGatewayCliOptions = CallGatewayOptions;

export type CallGatewayOptions = CallGatewayBaseOptions & {
  scopes?: OperatorScope[];
};
