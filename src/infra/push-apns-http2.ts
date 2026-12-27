import { once } from "node:events";
import http2 from "node:http2";
import tls from "node:tls";
import { decodeTextPrefix } from "@openclaw/normalization-core";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { openProxyConnectTunnel } from "@openclaw/proxyline";
import { monotonicNow } from "../shared/monotonic-time.js";
import { toErrorObject } from "./errors.js";
import {
  getActiveManagedProxyUrl,
  getActiveManagedProxyTlsOptions,
  type ActiveManagedProxyUrl,
} from "./net/proxy/active-proxy-state.js";
import type { ManagedProxyTlsOptions } from "./net/proxy/proxy-tls.js";
import { apnsSendInvalidatedError } from "./push-apns-send-current.js";

const APNS_AUTHORITIES = new Set([
  "https://api.push.apple.com",
  "https://api.sandbox.push.apple.com",
]);

type ApnsAuthority = "https://api.push.apple.com" | "https://api.sandbox.push.apple.com";

export const APNS_HTTP2_CANCEL_CODE = http2.constants.NGHTTP2_CANCEL;
const APNS_RESPONSE_BODY_MAX_BYTES = 8192;
const APNS_HTTP2_MIN_TIMEOUT_MS = 1000;

type ApnsResponseBodyCapture = {
  chunks: Buffer[];
  capturedBytes: number;
  truncated: boolean;
};

type ConnectApnsHttp2SessionParams = {
  authority: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

type ProbeApnsHttp2ReachabilityViaProxyParams = {
  authority: string;
  proxyUrl: string;
  proxyTls?: ManagedProxyTlsOptions;
  timeoutMs: number;
};

type ProbeApnsHttp2ReachabilityViaProxyResult = {
  status: number;
  body: string;
  responseHeaders: Record<string, string>;
};

function assertApnsAuthority(authority: string): ApnsAuthority {
  let parsed: URL;
  try {
    parsed = new URL(authority);
  } catch {
    throw new Error(`Unsupported APNs authority: ${authority}`);
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    !APNS_AUTHORITIES.has(parsed.origin)
  ) {
    throw new Error(`Unsupported APNs authority: ${authority}`);
  }
  return parsed.origin as ApnsAuthority;
}

function normalizeConnectProxyUrl(proxyUrl: URL): URL {
  const normalized = new URL(proxyUrl);
  normalized.pathname = "/";
  normalized.search = "";
  normalized.hash = "";
  try {
    decodeURIComponent(normalized.username);
    decodeURIComponent(normalized.password);
  } catch (err) {
    const detail =
      err instanceof URIError ? "URI malformed" : err instanceof Error ? err.message : String(err);
    throw new Error(`Proxy CONNECT failed via ${normalized.origin}: ${detail}`, { cause: err });
  }
  return normalized;
}

async function openApnsTlsTunnel(params: {
  proxyUrl: URL;
  proxyTls?: ManagedProxyTlsOptions;
  targetHost: string;
  targetPort: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<tls.TLSSocket> {
  const proxyUrl = normalizeConnectProxyUrl(params.proxyUrl);
  const deadline = monotonicNow() + params.timeoutMs;
  const proxySocket = await openProxyConnectTunnel({
    proxyUrl,
    ...(params.proxyTls ? { proxyTls: params.proxyTls } : {}),
    targetHost: params.targetHost,
    targetPort: params.targetPort,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  const abortController = new AbortController();
  const abortFromCaller = () => {
    if (params.signal) {
      abortController.abort(apnsSendInvalidatedError(params.signal));
    }
  };
  params.signal?.addEventListener("abort", abortFromCaller, { once: true });
  if (params.signal?.aborted) {
    abortFromCaller();
  }
  let targetTlsSocket: tls.TLSSocket | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    targetTlsSocket = tls.connect({
      socket: proxySocket,
      servername: params.targetHost,
      ALPNProtocols: ["h2"],
    });
    timeout = setTimeout(
      () =>
        abortController.abort(
          new Error(
            `APNs connection timed out after ${params.timeoutMs}ms during the target TLS handshake`,
          ),
        ),
      Math.max(1, deadline - monotonicNow()),
    ).unref();
    await Promise.race([
      once(targetTlsSocket, "secureConnect", { signal: abortController.signal }),
      once(targetTlsSocket, "close", { signal: abortController.signal }).then(() => {
        throw new Error("APNs TLS tunnel closed before secureConnect");
      }),
    ]);
    if (targetTlsSocket.alpnProtocol !== "h2") {
      throw new Error(
        `APNs TLS tunnel negotiated ${targetTlsSocket.alpnProtocol || "no ALPN protocol"} instead of h2`,
      );
    }
    return targetTlsSocket;
  } catch (err) {
    targetTlsSocket?.destroy();
    proxySocket.destroy();
    const failure = abortController.signal.aborted ? abortController.signal.reason : err;
    throw new Error(
      `APNs TLS handshake failed via ${proxyUrl.origin}: ${failure instanceof Error ? failure.message : String(failure)}`,
      { cause: err },
    );
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    params.signal?.removeEventListener("abort", abortFromCaller);
    abortController.abort();
  }
}

async function openProxiedApnsHttp2Session(params: {
  authority: ApnsAuthority;
  proxyUrl: ActiveManagedProxyUrl;
  proxyTls?: ManagedProxyTlsOptions;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<http2.ClientHttp2Session> {
  const apnsHost = new URL(params.authority).hostname;
  const tlsSocket = await openApnsTlsTunnel({
    proxyUrl: params.proxyUrl,
    ...(params.proxyTls ? { proxyTls: params.proxyTls } : {}),
    targetHost: apnsHost,
    targetPort: 443,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
  });

  if (params.signal?.aborted) {
    tlsSocket.destroy();
    throw apnsSendInvalidatedError(params.signal);
  }

  return http2.connect(params.authority, {
    createConnection: () => tlsSocket,
  });
}

export async function connectApnsHttp2Session(
  params: ConnectApnsHttp2SessionParams,
): Promise<http2.ClientHttp2Session> {
  const authority = assertApnsAuthority(params.authority);
  const timeoutMs = resolveApnsHttp2TimeoutMs(params.timeoutMs);
  const proxyUrl = getActiveManagedProxyUrl();
  if (!proxyUrl) {
    if (params.signal?.aborted) {
      throw apnsSendInvalidatedError(params.signal);
    }
    return http2.connect(authority);
  }

  return await openProxiedApnsHttp2Session({
    authority,
    proxyUrl,
    proxyTls: getActiveManagedProxyTlsOptions(),
    timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

function resolveApnsHttp2TimeoutMs(timeoutMs: number): number {
  return resolveTimerTimeoutMs(timeoutMs, APNS_HTTP2_MIN_TIMEOUT_MS, APNS_HTTP2_MIN_TIMEOUT_MS);
}

export function createApnsResponseBodyCapture(): ApnsResponseBodyCapture {
  return { chunks: [], capturedBytes: 0, truncated: false };
}

export function appendApnsResponseBodyCapture(
  capture: ApnsResponseBodyCapture,
  chunk: unknown,
): void {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  const remaining = APNS_RESPONSE_BODY_MAX_BYTES - capture.capturedBytes;
  if (remaining <= 0) {
    capture.truncated = capture.truncated || buffer.byteLength > 0;
    return;
  }
  const slice = buffer.byteLength > remaining ? buffer.subarray(0, remaining) : buffer;
  capture.chunks.push(Buffer.from(slice));
  capture.capturedBytes += slice.byteLength;
  if (slice.byteLength < buffer.byteLength) {
    capture.truncated = true;
  }
}

export function getApnsResponseBodyCaptureText(capture: ApnsResponseBodyCapture): string {
  return decodeTextPrefix(Buffer.concat(capture.chunks, capture.capturedBytes), {
    truncated: capture.truncated,
  });
}

export async function probeApnsHttp2ReachabilityViaProxy(
  params: ProbeApnsHttp2ReachabilityViaProxyParams,
): Promise<ProbeApnsHttp2ReachabilityViaProxyResult> {
  const authority = assertApnsAuthority(params.authority);
  const timeoutMs = resolveApnsHttp2TimeoutMs(params.timeoutMs);
  const session = await openProxiedApnsHttp2Session({
    authority,
    proxyUrl: new URL(params.proxyUrl),
    ...(params.proxyTls ? { proxyTls: params.proxyTls } : {}),
    timeoutMs,
  });

  try {
    return await new Promise<ProbeApnsHttp2ReachabilityViaProxyResult>((resolve, reject) => {
      let settled = false;
      const body = createApnsResponseBodyCapture();
      let status: number | undefined;
      let responseHeaders: Record<string, string> = {};
      const timeout = setTimeout(() => {
        fail(new Error(`APNs reachability check timed out after ${timeoutMs}ms`));
      }, timeoutMs).unref();

      const cleanup = () => {
        clearTimeout(timeout);
        session.off("error", fail);
      };

      const fail = (err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        session.destroy(err instanceof Error ? err : new Error(String(err)));
        reject(toErrorObject(err, "Non-Error rejection"));
      };

      const request = session.request({
        ":method": "POST",
        ":path": `/3/device/${"0".repeat(64)}`,
        authorization: "bearer intentionally.invalid.openclaw.proxy.validation",
        "apns-topic": "ai.openclaw.ios",
        "apns-push-type": "alert",
        "apns-priority": "10",
      });

      session.once("error", fail);
      request.on("response", (headers) => {
        const rawStatus = headers[":status"];
        status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus);
        responseHeaders = Object.fromEntries(
          Object.entries(headers)
            .filter(([k]) => !k.startsWith(":"))
            .map(([k, v]) => [k, String(v)]),
        );
      });
      request.on("data", (chunk) => {
        appendApnsResponseBodyCapture(body, chunk);
      });
      request.once("error", fail);
      request.once("end", () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (status === undefined || !Number.isFinite(status)) {
          reject(new Error("APNs reachability check ended without an HTTP/2 status"));
          return;
        }
        resolve({ status, body: getApnsResponseBodyCaptureText(body), responseHeaders });
      });
      request.end(JSON.stringify({ aps: { alert: "OpenClaw APNs proxy validation" } }));
    });
  } finally {
    if (!session.closed && !session.destroyed) {
      session.close();
    }
  }
}
