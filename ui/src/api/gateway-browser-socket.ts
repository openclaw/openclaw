import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  type ErrorShape,
  type GatewayProtocolSocket,
  type GatewayProtocolSocketHandlers,
} from "@openclaw/gateway-client/browser";
import { isGatewayResponseFrame } from "@openclaw/gateway-protocol/frame-guards";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  MAX_SESSION_REPLY_BYTES,
  SESSION_REPLY_PART_BYTES,
  SESSION_REPLY_PARTS,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { beginForegroundActivity } from "../app/foreground-activity.ts";
import { hasEmbedderTransport } from "../app/remote-ingress.ts";
import { gatewayWebSocketTransportUrl, uiDevGatewayResourceUrl } from "../dev-gateway.ts";
import { t } from "../i18n/index.ts";
import { formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { listen } from "../lib/reactive/listener.ts";

declare global {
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

export async function probeGatewayReachability(
  url: string,
  signal: AbortSignal,
): Promise<"live" | "access-denied" | "unavailable"> {
  let finish: (() => void) | undefined;
  try {
    const page = new URL(window.location.href);
    const health = new URL("/healthz", new URL(url, page)).href.replace(/^ws/u, "http");
    const probe = new URL(uiDevGatewayResourceUrl(health), page);
    if (probe.origin !== page.origin || signal.aborted) {
      return "unavailable";
    }
    const release = beginForegroundActivity();
    const stop = listen(signal, "abort", release, { once: true });
    finish = () => {
      stop();
      release();
    };
    const response = await fetch(probe, {
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        "X-OpenClaw-Reachability-Probe": "1",
        "X-OpenClaw-Reachability-Probe-Page": "1",
      },
      redirect: "error",
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      return "access-denied";
    }
    if (response.ok) {
      const body: unknown = await response.json();
      if (isRecord(body) && body.ok === true && body.status === "live") {
        return "live";
      }
    }
  } catch {
    return "unavailable";
  } finally {
    if (!signal.aborted) {
      finish?.();
    }
  }
  return "unavailable";
}

export function startGatewayProbe(url: string, timeoutMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = setTimeout(abort, timeoutMs);
  return {
    abort,
    result: probeGatewayReachability(url, controller.signal).then((result) => {
      clearTimeout(timeout);
      return controller.signal.aborted ? "unavailable" : result;
    }),
  };
}

const prefix = `["${SESSION_REPLY_PARTS}",`;
const utf8 = new TextEncoder();

export class SessionReplyParts {
  confirmed = false;
  readonly #requests = new Set<string>();
  readonly #late = new Map<string, { next: number; total?: number } | null>();
  #current?: { id: string; total: number; next: number; text: string };

  constructor(private readonly onLatePart?: (progress: boolean) => void) {}

  receivingId() {
    return this.#current?.id;
  }

  track(id: string) {
    this.#requests.add(id);
    this.#late.delete(id);
  }

  dispose() {
    this.#requests.clear();
    this.#late.clear();
    this.#current = undefined;
  }

  consumeLateStatus(id: string) {
    const status = this.#late.get(id) === null;
    this.#late.delete(id);
    return status;
  }

  retire(id: string, drain = false) {
    if (drain) {
      const part = this.#current?.id === id ? this.#current : undefined;
      const cursor = { next: part?.next ?? 0, total: part?.total };
      this.#late.set(id, this.#requests.has(id) ? cursor : null);
      if (this.#late.size > 32) {
        this.#late.delete(this.#late.keys().next().value!);
      }
    }
    this.#requests.delete(id);
    if (this.#current?.id === id) {
      this.#current = undefined;
    }
  }

  receive(raw: string): string | false | undefined {
    if (!raw.startsWith(prefix)) {
      return raw;
    }
    if (!this.confirmed || raw.length > 2 * SESSION_REPLY_PART_BYTES + 1024) {
      return undefined;
    }
    try {
      const entry: unknown = JSON.parse(raw);
      if (!Array.isArray(entry) || entry.length !== 5) {
        return undefined;
      }
      const [, id, start, total, data]: unknown[] = entry;
      const current = this.#current;
      const active = typeof id === "string" && this.#requests.has(id);
      if (
        typeof id !== "string" ||
        typeof start !== "number" ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        typeof total !== "number" ||
        !Number.isSafeInteger(total) ||
        total <= SESSION_REPLY_PART_BYTES ||
        total > MAX_SESSION_REPLY_BYTES ||
        (active && start !== (current?.next ?? 0)) ||
        (active && current && (current.id !== id || current.total !== total)) ||
        typeof data !== "string" ||
        !data ||
        (!start && !data.startsWith("{")) ||
        !data.isWellFormed()
      ) {
        return undefined;
      }
      const size = utf8.encode(data).length;
      const next = start + size;
      if (size > SESSION_REPLY_PART_BYTES || next > total) {
        return undefined;
      }
      if (!active) {
        if (next === total || size >= SESSION_REPLY_PART_BYTES - 3) {
          const cursor = this.#late.get(id);
          const progress = cursor?.next === start && (cursor.total ?? total) === total;
          if (progress && next === total) {
            this.#late.delete(id);
          } else if (progress) {
            this.#late.set(id, { next, total });
          }
          this.onLatePart?.(progress);
        }
        return undefined;
      }
      const text = (current?.text ?? "") + data;
      if (next === total) {
        const reply: unknown = JSON.parse(text);
        if (isGatewayResponseFrame(reply) && reply.id === id && reply.ok) {
          this.retire(id);
          return text;
        }
      } else if (size >= SESSION_REPLY_PART_BYTES - 3) {
        this.#current = { id, total, next, text };
        return false;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}

export function createBrowserGatewaySocket(
  url: string,
  handlers: GatewayProtocolSocketHandlers,
  timeoutMs = DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
): GatewayProtocolSocket {
  const transportUrl = gatewayWebSocketTransportUrl(url);
  const socket =
    (hasEmbedderTransport()
      ? window["__openclawTransport"]?.createWebSocket(transportUrl)
      : undefined) ?? new WebSocket(transportUrl);
  const listeners = new AbortController();
  const listenerOptions = { signal: listeners.signal };
  let openingErrorReported = false;
  let openingTimer: ReturnType<typeof setTimeout> | undefined;
  const finishOpening = () => {
    clearTimeout(openingTimer);
    openingTimer = undefined;
  };
  const finishClose = (code: number, reason: string) => {
    if (listeners.signal.aborted) {
      return;
    }
    finishOpening();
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
      if (openingTimer !== undefined) {
        if (openingErrorReported) {
          return;
        }
        openingErrorReported = true;
      }
      handlers.error(new Error("websocket error"));
    },
    listenerOptions,
  );

  openingTimer = setTimeout(() => {
    openingTimer = undefined;
    const reason = t("runtimeErrors.socketTimeout", {
      milliseconds: String(timeoutMs),
    });
    try {
      if (!openingErrorReported) {
        handlers.error(new Error(reason));
      }
    } finally {
      try {
        if (!listeners.signal.aborted) {
          socket.close();
        }
      } catch (error) {
        try {
          console.warn(error);
        } catch {}
      }
      finishClose(1006, reason);
    }
  }, timeoutMs);

  return {
    isOpen: () => !listeners.signal.aborted && socket.readyState === WebSocket.OPEN,
    send: (data) => socket.send(data),
    close: (code, reason) => {
      if (listeners.signal.aborted) {
        return;
      }
      finishOpening();
      socket.close(code === 1008 ? 4008 : code, reason);
      finishClose(code ?? 1000, reason ?? "");
    },
  };
}
