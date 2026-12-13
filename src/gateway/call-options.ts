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
    onAccepted?: GatewayClientRequestOptions["onAccepted"];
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
    /**
     * Treat explicit `scopes` as a ceiling: requested whole when the stored
     * device grant covers them, otherwise the method's least-privilege scopes,
     * so the call never files a scope-upgrade request.
     */
    grantCeiling?: boolean;
    /** Keep caller-resolved token/password authoritative, including an empty result. */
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
