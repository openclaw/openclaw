import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  gatewayCredentialScope,
  type ConnectParams,
} from "@openclaw/gateway-client/browser";
import {
  normalizeGatewayClientId,
  normalizeGatewayClientMode,
} from "@openclaw/gateway-protocol/client-info";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { t } from "../i18n/index.ts";
import { registerLocalErrorsEnglish } from "../i18n/locales/en-local-errors.ts";
import { formatConnectionError, formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import { generateUUID } from "../lib/uuid.ts";
import {
  NativeGatewayAuthUnavailableError,
  type NativeGatewayConnectAuth,
} from "./native-gateway-auth.ts";

registerLocalErrorsEnglish();

export type NativeGatewayAuthorization = {
  client: ConnectParams["client"];
  scopes: string[];
  auth:
    | { deviceToken: string; token?: never; password?: never }
    | { token: string; deviceToken?: never; password?: never }
    | { password: string; token?: never; deviceToken?: never }
    | { deviceToken?: never; token?: never; password?: never };
  device: NonNullable<ConnectParams["device"]>;
};

export type ChallengeMessage = { id: string; nonce: string; signedAt: number };

// Transient refusals recover within the normal backoff. A document the app keeps
// refusing still retries, but no longer every 15 seconds for hours. The count belongs
// to the document, so a replaced client (page activation, Retry) does not reset it.
const NATIVE_AUTH_FAST_REFUSALS = 10;
const NATIVE_AUTH_REFUSED_RETRY_MS = 5 * 60_000;

export function createNativeGatewayChallengeHandler(
  gatewayUrl: string,
  transport: {
    available(): boolean;
    pending: Map<string, (reply: Record<string, unknown>) => void>;
    finish(id: string): boolean;
    send(request: ChallengeMessage): void | Promise<unknown>;
    accept(reply: unknown): void;
  },
): NativeGatewayConnectAuth {
  let refusals = 0;
  return async ({ gatewayUrl: target, nonce, signedAt, signal }) => {
    if (gatewayCredentialScope(target) !== gatewayCredentialScope(gatewayUrl)) {
      throw new Error(t("runtimeErrors.nativeGateway"));
    }
    if (!transport.available()) {
      throw new Error(t("runtimeErrors.nativeUnavailable"));
    }
    // Match the supported native challenge representation before dispatch. A
    // malformed challenge cannot recover when the native connection reconnects.
    if (
      !/[^\p{White_Space}\p{Control}\ufeff]/u.test(nonce) ||
      new TextEncoder().encode(nonce).length > 512 ||
      nonce.includes("|") ||
      !Number.isSafeInteger(signedAt) ||
      signedAt <= 0
    ) {
      throw new Error(t("runtimeErrors.nativeChallenge"));
    }
    signal.throwIfAborted();
    const request = { id: generateUUID(), nonce, signedAt };
    return await new Promise<NativeGatewayAuthorization>((resolve, reject) => {
      const finish = (error?: Error, authorization?: NativeGatewayAuthorization) => {
        if (!transport.finish(request.id)) {
          return;
        }
        clearTimeout(timer);
        stopAbort();
        if (
          error instanceof NativeGatewayAuthUnavailableError &&
          ++refusals >= NATIVE_AUTH_FAST_REFUSALS
        ) {
          error.retryAfterMs = NATIVE_AUTH_REFUSED_RETRY_MS;
        }
        if (error !== undefined) {
          reject(error);
        } else if (authorization) {
          refusals = 0;
          resolve(authorization);
        }
      };
      const failBridge = (error: unknown) =>
        formatConnectionError(error).then((message) =>
          finish(new NativeGatewayAuthUnavailableError(message, { cause: error })),
        );
      const abort = () =>
        finish(
          new Error(
            formatConnectionErrorSummary(
              signal.reason ?? "Native Gateway authorization cancelled.",
            ),
          ),
        );
      const timer = setTimeout(
        () => finish(new NativeGatewayAuthUnavailableError(t("runtimeErrors.nativeTimeout"))),
        // Leave half the preauth budget for sending the signed connect and receiving hello.
        DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS / 2,
      );
      transport.pending.set(request.id, (reply) => {
        try {
          if (typeof reply.error === "string") {
            throw new NativeGatewayAuthUnavailableError(reply.error);
          }
          finish(undefined, readAuthorization(reply.result, request));
        } catch (error) {
          finish(error instanceof Error ? error : new Error(formatConnectionErrorSummary(error)));
        }
      });
      const stopAbort = listen(signal, "abort", abort, { once: true });
      try {
        const result = transport.send(request);
        if (result) {
          void result.then(transport.accept, failBridge);
        }
      } catch (error) {
        void failBridge(error);
      }
    });
  };
}

function readNativeCredential(value: unknown): NativeGatewayAuthorization["auth"] {
  // Preserve the accepted native method. In particular, role-configured Gateways
  // distinguish shared-owner token/password auth from device-token authentication.
  if (!isRecord(value)) {
    throw new Error("The app returned an invalid Gateway credential. Reconnect in the app.");
  }
  const keys = Object.keys(value);
  // Ingress-authenticated sessions sign device proof without a reusable Gateway credential.
  if (keys.length === 0) {
    return {};
  }
  if (keys.length === 1) {
    const credential = value[keys[0]!];
    if (typeof credential === "string" && credential) {
      switch (keys[0]) {
        case "deviceToken":
          return { deviceToken: credential };
        case "token":
          return { token: credential };
        case "password":
          return { password: credential };
        default:
          break;
      }
    }
  }
  throw new Error(t("runtimeErrors.nativeCredential"));
}

function readAuthorization(
  value: unknown,
  challenge: ChallengeMessage,
): NativeGatewayAuthorization {
  const result = isRecord(value) ? value : {};
  const client = isRecord(result.client) ? result.client : {};
  const device = isRecord(result.device) ? result.device : {};
  const id = normalizeGatewayClientId(typeof client.id === "string" ? client.id : undefined);
  const mode = normalizeGatewayClientMode(
    typeof client.mode === "string" ? client.mode : undefined,
  );
  if (
    !id ||
    !mode ||
    typeof client.version !== "string" ||
    typeof client.platform !== "string" ||
    !isStringArray(result.scopes) ||
    typeof device.id !== "string" ||
    typeof device.publicKey !== "string" ||
    typeof device.signature !== "string" ||
    device.nonce !== challenge.nonce ||
    device.signedAt !== challenge.signedAt
  ) {
    throw new Error(t("runtimeErrors.nativeAuthorization"));
  }
  return {
    client: {
      id,
      mode,
      version: client.version,
      platform: client.platform,
      ...(typeof client.deviceFamily === "string" ? { deviceFamily: client.deviceFamily } : {}),
      ...(typeof client.instanceId === "string" ? { instanceId: client.instanceId } : {}),
    },
    scopes: result.scopes,
    auth: readNativeCredential(result.auth),
    device: {
      id: device.id,
      publicKey: device.publicKey,
      signature: device.signature,
      nonce: challenge.nonce,
      signedAt: challenge.signedAt,
    },
  };
}
