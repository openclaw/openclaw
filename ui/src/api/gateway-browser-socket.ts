import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  type ErrorShape,
  type GatewayProtocolSocket,
  type GatewayProtocolSocketHandlers,
} from "@openclaw/gateway-client/browser";
import { hasEmbedderTransport } from "../app/remote-ingress.ts";
import { gatewayWebSocketTransportUrl, uiDevGatewayResourceUrl } from "../dev-gateway.ts";
import { t } from "../i18n/index.ts";
import { formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { listen } from "../lib/reactive/listener.ts";

declare global {
  /**
   * Transport installed by an embedding loader (the OpenClaw ID claw loader's
   * /_loader/inject.js). It returns a WebSocket-compatible socket for Gateway
   * URLs it carries over its tunnel, or undefined to use the browser WebSocket.
   */
  interface Window {
    ["__openclawTransport"]?: { createWebSocket(url: string): WebSocket | undefined };
  }
}

const BROWSER_WEBSOCKET_CONSTRUCTOR_ERROR_CODE = "BROWSER_WEBSOCKET_CONSTRUCTOR_ERROR";
export const BROWSER_WEBSOCKET_SECURITY_ERROR_CODE = "BROWSER_WEBSOCKET_SECURITY_ERROR";

export function formatBrowserWebSocketConstructorError(err: unknown, url: string): ErrorShape {
  const name = err && typeof err === "object" && "name" in err ? err.name : undefined;
  const browserErrorName = typeof name === "string" && name.trim() ? name : undefined;
  const browserMessage = formatConnectionErrorSummary(err);
  const message = browserMessage.toLowerCase();
  const securityError =
    browserErrorName?.toLowerCase() === "securityerror" ||
    message.includes("security error") ||
    message.includes("mixed content") ||
    message.includes("insecure websocket");
  const isPlaintextWs = url.trim().toLowerCase().startsWith("ws://");
  const code = securityError
    ? BROWSER_WEBSOCKET_SECURITY_ERROR_CODE
    : BROWSER_WEBSOCKET_CONSTRUCTOR_ERROR_CODE;
  return {
    code,
    message: securityError
      ? t(isPlaintextWs ? "runtimeErrors.socketInsecure" : "runtimeErrors.socketRefused")
      : t("runtimeErrors.socketCreateFailed", { message: browserMessage }),
    details: { code, browserErrorName, browserMessage },
  };
}

/** The Gateway answers `/healthz` before any auth, so a 401/403 there comes from in front of it. */
export async function probeGatewayReachability(
  url: string,
  signal: AbortSignal,
): Promise<"live" | "access-denied" | "unavailable"> {
  try {
    const gateway = new URL(url, window.location.href);
    gateway.protocol = gateway.protocol.replace(/^ws/u, "http");
    const probe = new URL(
      uiDevGatewayResourceUrl(new URL("/healthz", gateway).href),
      window.location.href,
    );
    if (probe.origin !== new URL(window.location.href).origin) {
      return "unavailable";
    }
    const response = await fetch(probe, {
      cache: "no-store",
      credentials: "same-origin",
      headers: { "X-OpenClaw-Reachability-Probe": "1" },
      redirect: "error",
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      return "access-denied";
    }
    if (!response.ok) {
      return "unavailable";
    }
    const body: unknown = await response.json();
    return body !== null &&
      typeof body === "object" &&
      "ok" in body &&
      body.ok === true &&
      "status" in body &&
      body.status === "live"
      ? "live"
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function createBrowserGatewaySocket(
  url: string,
  handlers: GatewayProtocolSocketHandlers,
  onLocalClose?: (code?: number, reason?: string, openingTimeout?: boolean) => void,
  preferSlowCompression = false,
  openingTimeoutMs = DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
): GatewayProtocolSocket {
  const transportUrl = gatewayWebSocketTransportUrl(url);
  const embedded = hasEmbedderTransport();
  let browserUrl = transportUrl;
  if (preferSlowCompression && !embedded && transportUrl.startsWith("wss:")) {
    const endpoint = new URL(transportUrl);
    endpoint.searchParams.set("slowCompression", "1");
    browserUrl = endpoint.href;
  }
  const socket =
    (embedded ? window["__openclawTransport"]?.createWebSocket(transportUrl) : undefined) ??
    new WebSocket(browserUrl);
  const listeners = new AbortController();
  const listenerOptions = { signal: listeners.signal };
  let opening = true;
  let openingTimer: ReturnType<typeof setTimeout> | undefined;
  const finishOpening = () => {
    opening = false;
    if (openingTimer !== undefined) {
      clearTimeout(openingTimer);
      openingTimer = undefined;
    }
  };
  const finishClose = (code: number, reason: string) => {
    if (listeners.signal.aborted) {
      return;
    }
    finishOpening();
    // The protocol owner can reconnect synchronously from this terminal callback.
    listeners.abort();
    handlers.close(code, reason);
  };

  listen(
    socket,
    "open",
    () => {
      finishOpening();
      handlers.open();
    },
    listenerOptions,
  );
  listen(socket, "message", (event) => handlers.message(String(event.data ?? "")), listenerOptions);
  listen(socket, "close", (event) => finishClose(event.code, event.reason), listenerOptions);
  listen(
    socket,
    "error",
    () => {
      // Some transports emit error without close. Leave the opening deadline armed.
      handlers.error(new Error("websocket error"));
    },
    listenerOptions,
  );

  // The protocol challenge timer starts after `open`. Bound the browser's
  // opening phase to the same default preauth budget used by the Node client.
  openingTimer = setTimeout(() => {
    openingTimer = undefined;
    if (!opening) {
      return;
    }
    opening = false;
    const reason = t("runtimeErrors.socketTimeout", {
      milliseconds: String(openingTimeoutMs),
    });
    try {
      handlers.error(new Error(reason));
    } finally {
      try {
        onLocalClose?.(undefined, undefined, true);
        socket.close();
      } finally {
        finishClose(1006, reason);
      }
    }
  }, openingTimeoutMs);

  return {
    isOpen: () => !listeners.signal.aborted && socket.readyState === WebSocket.OPEN,
    send: (data) => socket.send(data),
    close: (code, reason) => {
      if (listeners.signal.aborted) {
        return;
      }
      finishOpening();
      // Browser-initiated closes reject the shared protocol's 1008 policy code.
      onLocalClose?.(code, reason);
      socket.close(code === 1008 ? 4008 : code, reason);
      // A dead peer may never finish the native closing handshake. Retire locally,
      // preserving the owner's code rather than the browser-only wire translation.
      finishClose(code ?? 1000, reason ?? "");
    },
  };
}
