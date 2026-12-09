import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../i18n/index.ts";
import { formatConnectionError } from "../lib/connection-error.ts";
import { listen } from "../lib/reactive/listener.ts";
import type {
  ChallengeMessage,
  NativeGatewayAuthorization,
} from "./native-gateway-authorization.runtime.ts";

export type NativeGatewayConnectAuth = (challenge: {
  gatewayUrl: string;
  nonce: string;
  signedAt: number;
  signal: AbortSignal;
}) => Promise<NativeGatewayAuthorization>;

// A current native grant can become available again after the app reconnects.
// Retry through that same owner; malformed proofs and route violations stay terminal.
export class NativeGatewayAuthUnavailableError extends Error {
  retryAfterMs?: number;
}

type NativeAuthHost = Window & {
  OpenClawNativeGatewayAuth?: {
    postMessage(message: string): void | Promise<unknown>;
    onmessage?: ((event: { data: string }) => void) | null;
  };
  webkit?: {
    messageHandlers?: {
      OpenClawNativeGatewayAuth?: { postMessage(message: ChallengeMessage): Promise<unknown> };
    };
  };
};

/** Adapts native challenge signing; the app remains the sole credential and grant owner. */
export function createNativeGatewayConnectAuth(
  gatewayUrl: string,
  options: { messagePort?: boolean } = {},
): NativeGatewayConnectAuth {
  // SAFETY: This only adds optional app bridge properties; presence and responses are validated below.
  const host = window as NativeAuthHost;
  const bridge = host.OpenClawNativeGatewayAuth;
  const webkit = host.webkit?.messageHandlers?.OpenClawNativeGatewayAuth;
  if (webkit) {
    host.dispatchEvent(new Event("openclaw:native-gateway-auth-ready"));
  }
  const pending = new Map<string, (reply: Record<string, unknown>) => void>();
  const waitingForPort = new Map<string, string>();
  let port: MessagePort | undefined;
  let stopPortMessage: (() => void) | undefined;
  let retired = false;
  const accept = (raw: unknown) => {
    let reply: unknown = raw;
    if (typeof raw === "string") {
      try {
        reply = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (isRecord(reply) && typeof reply.id === "string") {
      pending.get(reply.id)?.(reply);
    }
  };
  if (bridge) {
    // AndroidX WebMessageListener exposes a JavaScriptReplyProxy, not an EventTarget.
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    bridge.onmessage = (event) => accept(event.data);
  }
  if (options.messagePort && host.top === host) {
    const receivePort = (event: MessageEvent) => {
      const incomingPort = event.ports[0];
      // Android postWebMessage has no source window or source origin. Ordinary
      // page/iframe postMessage cannot impersonate that native transfer.
      if (
        retired ||
        port ||
        event.source !== null ||
        event.origin !== "" ||
        event.ports.length !== 1 ||
        !incomingPort
      ) {
        return;
      }
      let value: unknown;
      try {
        value = typeof event.data === "string" ? JSON.parse(event.data) : undefined;
      } catch {
        return;
      }
      if (
        !isRecord(value) ||
        value.type !== "openclaw.native-control-auth" ||
        typeof value.gatewayUrl !== "string" ||
        gatewayCredentialScope(value.gatewayUrl) !== gatewayCredentialScope(gatewayUrl)
      ) {
        return;
      }
      port = incomingPort;
      stopPortMessage = listen(port, "message", (reply) => accept(reply.data));
      port.start();
      stopPortHandshake();
      for (const [id, message] of waitingForPort) {
        try {
          // MessagePort has a fixed peer, not a Window target origin.
          port.postMessage(message);
        } catch (error) {
          void formatConnectionError(error).then((detail) => accept({ id, error: detail }));
        }
      }
      waitingForPort.clear();
    };
    const stopPortHandshake = listen(host, "message", receivePort);
    listen(
      host,
      "pagehide",
      () => {
        retired = true;
        stopPortHandshake();
        stopPortMessage?.();
        port?.close();
        for (const id of pending.keys()) {
          accept({ id, error: t("runtimeErrors.nativeClosed") });
        }
        waitingForPort.clear();
      },
      { once: true },
    );
  }

  const transport = {
    available: () =>
      !retired && host.top === host && Boolean(bridge || webkit || options.messagePort),
    pending,
    finish(id: string) {
      if (!pending.delete(id)) {
        return false;
      }
      waitingForPort.delete(id);
      return true;
    },
    send(request: ChallengeMessage) {
      // Native app bridges are not Window.postMessage; their host owns origin checks.
      if (bridge) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        return bridge.postMessage(JSON.stringify(request));
      }
      if (webkit) {
        return webkit.postMessage(request);
      }
      const message = JSON.stringify(request);
      if (port) {
        port.postMessage(message);
      } else {
        waitingForPort.set(request.id, message);
      }
    },
    accept,
  };
  let connect: NativeGatewayConnectAuth | undefined;
  return async (challenge) => {
    // Keep the native port listener synchronous; load only challenge processing on demand.
    const { createNativeGatewayChallengeHandler } =
      await import("./native-gateway-authorization.runtime.ts");
    return await (connect ??= createNativeGatewayChallengeHandler(gatewayUrl, transport))(
      challenge,
    );
  };
}
