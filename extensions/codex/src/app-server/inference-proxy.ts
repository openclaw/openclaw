import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  createDeferred,
  createPermitPool,
  runInDetachedAsyncContext,
} from "openclaw/plugin-sdk/concurrency-runtime";
import { createNodeProxyAgent } from "openclaw/plugin-sdk/fetch-runtime";
import {
  fetchWithSsrFGuard,
  isBlockedHostnameOrIp,
  resolvePinnedHostnameWithPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  rejectWebSocketUpgrade,
  WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { splitCacheRoute } from "./inference-cache-route.js";
import { createCodexInferenceContext } from "./inference-context.js";
import {
  authorizationFailure,
  requestTooLargeFailure,
  createCodexInferenceDispatch,
  isTerminalResponse,
  readProxyBody,
  type CodexInferenceModelExecution,
  type CodexInferenceModelRequest,
} from "./inference-dispatch.js";
import {
  OVERLOAD_BODY,
  OVERLOAD_HEADERS,
  REQUEST_TIMEOUT_MS,
  isCodexCatalogRequest,
  rejectBusyUpgrade,
  rejectUnsupportedHttpOperation,
  relayCodexCatalogRequest,
  relayHttpResponse,
  relayHeaders,
  logInferenceTransportFailure,
  type CodexInferenceTransportStage,
} from "./inference-proxy-http.js";
import { CODEX_INFERENCE_TRANSPORT_FAILURE as FAILURE } from "./inference-transport.js";
import {
  createUploadAdmission,
  MAX_BODY_BYTES,
  MAX_PENDING_REQUESTS,
  MAX_UPLOADS,
} from "./inference-upload.js";
import {
  createCodexInferenceUpstream,
  type CodexInferenceUpstreamOptions,
} from "./inference-upstream.js";
import { codexWebSocketDataToBuffer } from "./websocket-data.js";

const responsesObservationChannel = channel("openclaw.provider.responses");

function observeRequest(
  body: string,
  target: URL,
  headers: Record<string, string>,
  generation?: string,
  contextExcluded?: boolean,
): string | undefined {
  if (!responsesObservationChannel.hasSubscribers) {
    return undefined;
  }
  const id = randomUUID();
  const affinity = JSON.stringify({
    route: createHash("sha256")
      .update(
        JSON.stringify([
          target.origin.replace(/^wss:/u, "https:").replace(/^ws:/u, "http:") +
            target.pathname +
            target.search,
          headers["x-codex-routing-hint"] ?? null,
        ]),
      )
      .digest("hex"),
    headers: [
      "session-id",
      "session_id",
      "x-session-id",
      "x-session-affinity",
      "x-opencode-session",
      "chatgpt-account-id",
      "openai-organization",
      "openai-project",
    ].map((name) => [name, headers[name] ?? null]),
  });
  responsesObservationChannel.publish(
    Object.freeze({
      kind: "request",
      id,
      runtime: "codex",
      ...(generation ? { generation } : {}),
      ...(contextExcluded ? { parentContextExcluded: true } : {}),
      body,
      affinity,
    }),
  );
  return id;
}

function endObservation(id: string | undefined): void {
  if (id && responsesObservationChannel.hasSubscribers) {
    responsesObservationChannel.publish(Object.freeze({ kind: "end", id }));
  }
}

const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_WEBSOCKETS = 64;
// Preserve the former 64 WS + 16 HTTP envelope; uploads no longer own response slots.
const MAX_RESIDENTS = MAX_WEBSOCKETS + MAX_UPLOADS;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const IDLE_WEBSOCKET_MS = 60_000;

type ResidentTicket = {
  signal: AbortSignal;
  deadlineAtMs: number;
  pending: boolean;
  release: (() => void) | null;
  retiring: boolean;
};

/** Private, fixed-destination relay. Upstream credentials are never retained. */
export async function createCodexInferenceProxy(
  params: CodexInferenceUpstreamOptions & {
    configurationIdentity?: string;
    assertCurrent: () => void;
    bindModelExecution?: (
      request: CodexInferenceModelRequest,
    ) => Promise<CodexInferenceModelExecution> | CodexInferenceModelExecution;
  },
) {
  const {
    upstream,
    upstreamPath,
    pathPrefix,
    policy: upstreamPolicy,
  } = createCodexInferenceUpstream(params);
  const lifetime = new AbortController();
  const assertCurrent = () => {
    lifetime.signal.throwIfAborted();
    params.assertCurrent();
  };
  const context = createCodexInferenceContext(assertCurrent);
  const acquireUpload = createUploadAdmission();
  const connections = new Set<() => void>();
  const idleConnections = new Set<() => void>();
  const residents = createPermitPool(MAX_RESIDENTS);
  const tickets = new Set<ResidentTicket>();
  const reclaimIdle = () => {
    if (tickets.size < MAX_RESIDENTS || idleConnections.size === 0) {
      return;
    }
    let acquired = 0;
    let waiting = false;
    let retiring = false;
    // A logically closed connection still owns its ticket until transport cleanup settles.
    for (const ticket of tickets) {
      retiring ||= ticket.retiring;
      if (ticket.release) {
        acquired++;
      } else if (ticket.pending && !ticket.signal.aborted && Date.now() < ticket.deadlineAtMs) {
        waiting = true;
      }
    }
    if (!retiring && acquired === MAX_RESIDENTS && waiting) {
      idleConnections.values().next().value?.();
    }
  };
  const reserveResident = (socket: Duplex, signal: AbortSignal, deadlineAtMs: number) => {
    // Reserve synchronously: acquire() resolves even free grants asynchronously.
    // Cancelled waiters remain charged while their socket/owner is still closing.
    if (tickets.size >= MAX_RESIDENTS + MAX_PENDING_REQUESTS) {
      return null;
    }
    const ticket: ResidentTicket = {
      signal,
      deadlineAtMs,
      pending: true,
      release: null,
      retiring: false,
    };
    tickets.add(ticket);
    let finished = false;
    const settle = () => {
      if (!finished || !socket.closed || ticket.pending || !tickets.delete(ticket)) {
        return;
      }
      socket.off("close", settle);
      ticket.release?.();
      ticket.release = null;
      reclaimIdle();
    };
    socket.once("close", settle);
    const ready = residents.acquire({ signal, deadlineAtMs }).then((release) => {
      ticket.pending = false;
      if (release && signal.aborted) {
        release();
      } else {
        ticket.release = release;
      }
      settle();
      reclaimIdle();
      return ticket.release !== null;
    });
    reclaimIdle();
    return {
      ready,
      retireIdle() {
        ticket.retiring = true;
      },
      finish() {
        finished = true;
        settle();
      },
    };
  };
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BODY_BYTES,
    perMessageDeflate: false,
  });
  const handshakeHeaders = new WeakMap<IncomingMessage, Record<string, string>>();
  wss.on("headers", (headers, request) => {
    for (const [key, value] of Object.entries(handshakeHeaders.get(request) ?? {})) {
      if (!key.startsWith("sec-websocket-")) {
        headers.push(key + ": " + value);
      }
    }
    handshakeHeaders.delete(request);
  });
  const resolveTarget = (request: IncomingMessage) => {
    assertCurrent();
    // Raw prefix comparison authenticates the private route; URL normalization never broadens it.
    const route = request.url ? splitCacheRoute(request.url, pathPrefix) : undefined;
    if (request.headers.origin || !route || isBlockedHostnameOrIp(upstream.hostname)) {
      throw new Error(FAILURE);
    }
    const { suffix, cacheRoute } = route;
    const rawPath = suffix.split("?", 1)[0] ?? suffix;
    if (
      rawPath.startsWith("//") ||
      rawPath.includes("\\") ||
      /%2e|%2f|%5c|(?:^|\/)\.\.?(?:\/|$)/i.test(rawPath)
    ) {
      throw new Error(FAILURE);
    }
    const target = new URL(upstream);
    const incoming = new URL(suffix, "http://localhost");
    if (params.oauth && (incoming.pathname !== "/responses" || incoming.search)) {
      throw new Error(FAILURE);
    }
    target.pathname = upstreamPath + incoming.pathname;
    for (const [key, value] of incoming.searchParams) {
      target.searchParams.append(key, value);
    }
    return {
      target,
      path: incoming.pathname,
      query: incoming.searchParams,
      cacheRoute,
    };
  };
  const { prepare, prepareHttp } = createCodexInferenceDispatch({
    context,
    assertCurrent,
    bindModelExecution: params.bindModelExecution,
    requireAdmission: Boolean(params.oauth),
  });
  const server = createServer((req, res) => {
    const socket = req.socket;
    // Native creates a fresh HTTP transport per inference. Closing this response
    // avoids retaining uncharged keepalive sockets after resident admission ends.
    res.setHeader("Connection", "close");
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const deadlineAtMs = Date.now() + REQUEST_TIMEOUT_MS;
    let releasePermit: (() => void) | null = null;
    let resident: ReturnType<typeof reserveResident> = null;
    let upload: Awaited<ReturnType<typeof prepareHttp>> | undefined;
    let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>> | undefined;
    let stage: CodexInferenceTransportStage = "request";
    let observationId: string | undefined;
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    // A fresh request owns its admission, not the listener's closed startup lease.
    void runInDetachedAsyncContext(async () => {
      try {
        const { target, path, query, cacheRoute } = resolveTarget(req);
        // Discovery uses native account headers, but has no model execution or turn body.
        // Keep it separate from inference admission and host-held OAuth funding.
        const catalog = !params.oauth && isCodexCatalogRequest(req, path, query);
        if (!catalog && req.method !== "POST") {
          rejectUnsupportedHttpOperation(res);
          return;
        }
        stage = "admission";
        resident = reserveResident(socket, signal, deadlineAtMs);
        const admitted = resident && (await resident.ready);
        signal.throwIfAborted();
        assertCurrent();
        if (!admitted) {
          res.writeHead(503, OVERLOAD_HEADERS).end(OVERLOAD_BODY);
          return;
        }
        if (catalog) {
          stage = "upstream";
          await relayCodexCatalogRequest(req, res, target, upstreamPolicy, signal, assertCurrent);
          return;
        }
        releasePermit = await acquireUpload(signal, deadlineAtMs);
        signal.throwIfAborted();
        assertCurrent();
        if (!releasePermit) {
          res.writeHead(503, OVERLOAD_HEADERS).end(OVERLOAD_BODY);
          return;
        }
        stage = "prepare";
        upload = await prepareHttp(req, path, signal, releasePermit, Boolean(params.oauth));
        const preparedUpload = upload;
        let body = upload.body;
        for (let attempt = 0; attempt < (params.oauth ? 2 : 1); attempt++) {
          const headers: Record<string, string> = {
            ...relayHeaders(req.headers, cacheRoute),
            "content-length": String(upload.length),
          };
          stage = "authorization";
          const auth = await params.oauth?.resolve(attempt === 1);
          const assertAuthorized = () => {
            preparedUpload.assertCurrent();
            auth?.assertCurrent();
          };
          if (auth) {
            for (const key of [
              "authorization",
              "chatgpt-account-id",
              "openai-organization",
              "openai-project",
            ]) {
              delete headers[key];
            }
            headers.authorization = `Bearer ${auth.token}`;
            // Required by the OSS preview; remove when OpenAI retires this header.
            headers["x-openai-chatpass-test"] = "codex-direct";
          }
          const init: RequestInit & { duplex: "half" } = {
            method: "POST",
            headers,
            body,
            signal: upload.signal,
            duplex: "half",
          };
          stage = "upstream";
          guarded = await fetchWithSsrFGuard({
            url: target.toString(),
            init,
            signal: upload.signal,
            // Refresh and DNS/proxy preparation await; revalidate both owners at physical I/O.
            beforeRequest: () => {
              assertAuthorized();
              if (upload?.observation && responsesObservationChannel.hasSubscribers) {
                observationId = observeRequest(
                  upload.observation.body,
                  target,
                  headers,
                  upload.observation.generation,
                  upload.observation.contextExcluded,
                );
              }
            },
            requireHttps: true,
            maxRedirects: 0,
            capture: false,
            mode: "trusted_env_proxy",
            policy: upstreamPolicy,
            auditContext: "codex-parent-local-inference",
          });
          assertAuthorized();
          if (
            guarded.response.status === 401 &&
            observationId &&
            responsesObservationChannel.hasSubscribers
          ) {
            responsesObservationChannel.publish(
              Object.freeze({ kind: "rejected", id: observationId, status: 401 }),
            );
          }
          if (!upload.retry || guarded.response.status !== 401 || attempt === 1) {
            upload.commit?.();
            break;
          }
          await guarded.response.body?.cancel();
          endObservation(observationId);
          observationId = undefined;
          await guarded.release();
          guarded = undefined;
          body = upload.retry();
        }
        if (!guarded) {
          throw new Error(FAILURE);
        }
        upload.assertCurrent();
        stage = "response";
        const decoder = observationId ? new TextDecoder() : undefined;
        const response = guarded.response;
        if (observationId && response.status >= 500 && responsesObservationChannel.hasSubscribers) {
          responsesObservationChannel.publish({ kind: "error", id: observationId });
        }
        const observed =
          decoder && response.body
            ? new Response(
                response.body.pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    transform(bytes, streamController) {
                      if (responsesObservationChannel.hasSubscribers) {
                        responsesObservationChannel.publish(
                          Object.freeze({
                            kind: "response-chunk",
                            id: observationId,
                            chunk: decoder.decode(bytes, { stream: true }),
                          }),
                        );
                      }
                      streamController.enqueue(bytes);
                    },
                  }),
                ),
                { status: response.status, headers: response.headers },
              )
            : response;
        await relayHttpResponse(observed, res, upload.signal);
        const tail = decoder?.decode();
        if (tail && responsesObservationChannel.hasSubscribers) {
          responsesObservationChannel.publish(
            Object.freeze({ kind: "response-chunk", id: observationId, chunk: tail }),
          );
        }
      } catch (error) {
        // Errors can contain headers, bodies, or the private URL: never log/reflect them.
        const denied = authorizationFailure(error);
        const tooLarge = requestTooLargeFailure(error);
        // Native owns response cancellation, including closing as soon as it reads response.completed.
        const clientClosedResponse =
          stage === "response" && controller.signal.aborted && error === controller.signal.reason;
        if (!denied && !tooLarge && !clientClosedResponse) {
          logInferenceTransportFailure(stage, error, res.headersSent);
        }
        if (!res.headersSent && !res.destroyed) {
          if (denied) {
            res.writeHead(403, { "content-type": "application/json" }).end(denied);
          } else if (tooLarge) {
            res.writeHead(400, { "content-type": "application/json" }).end(tooLarge);
          } else {
            res.writeHead(502, { "content-type": "text/plain" }).end(FAILURE);
          }
        } else {
          res.destroy();
        }
      } finally {
        endObservation(observationId);
        upload?.settle();
        releasePermit?.();
        req.off("aborted", abort);
        res.off("close", abort);
        await guarded?.release().catch(() => undefined);
        upload?.releaseModelExecution();
        resident?.finish();
      }
    });
  });
  // Leave HTTP/failure-response headroom beyond the separately bounded WS pool.
  // This last-resort TCP ceiling must not be the normal inference admission limit.
  server.maxConnections = MAX_WEBSOCKETS + MAX_UPLOADS * 4;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HANDSHAKE_TIMEOUT_MS;
  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      let remote: WebSocket | undefined;
      let local: WebSocket | undefined;
      let proxyAgent: ReturnType<typeof createNodeProxyAgent>;
      let upstreamClosed = Promise.resolve();
      const { promise: setupSettled, resolve: finishSetup } = createDeferred();
      let resident: ReturnType<typeof reserveResident> = null;
      const controller = new AbortController();
      // Permit-pool admission uses epoch time; handshake timers and callbacks
      // share an elapsed-time deadline so wall-clock jumps cannot skew the budget.
      const deadlineAtMs = Date.now() + HANDSHAKE_TIMEOUT_MS;
      const deadlineAtMonotonicMs = performance.now() + HANDSHAKE_TIMEOUT_MS;
      let releasePermit: (() => void) | null = null;
      let framePending = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      let closing = false;
      let observationId: string | undefined;
      const finish = (status?: 502 | 504) => {
        if (closing) {
          return;
        }
        closing = true;
        endObservation(observationId);
        observationId = undefined;
        if (idleConnections.has(close)) {
          resident?.retireIdle();
        }
        clearTimeout(idleTimer);
        clearTimeout(handshakeTimer);
        socket.off("end", close);
        connections.delete(close);
        idleConnections.delete(close);
        controller.abort();
        remote?.terminate();
        local?.terminate();
        proxyAgent?.destroy();
        // A bare EOF before 101 hides the relay failure as "Handshake not finished"
        // in native Codex. Flush an HTTP failure, but never write HTTP after upgrade.
        if (status && !local && !socket.destroyed && !socket.writableEnded) {
          rejectWebSocketUpgrade(socket, {
            status,
            body: { contentType: "text/plain", text: FAILURE },
          });
        } else {
          socket.destroy();
        }
        // ws can emit close before a CONNECTING request's socket actually closes.
        // Keep residency until the public request/socket teardown has settled too.
        void setupSettled
          .then(() => upstreamClosed)
          .then(() => {
            releasePermit?.();
            releasePermit = null;
            resident?.finish();
          });
      };
      const close = () => finish();
      const failHandshake = () => finish(performance.now() >= deadlineAtMonotonicMs ? 504 : 502);
      try {
        const { target, path, cacheRoute } = resolveTarget(req);
        if (params.oauth) {
          throw new Error(FAILURE);
        }
        if (path !== "/responses" && path !== "/guardian" && path !== "/guardian-classifier") {
          throw new Error(FAILURE);
        }
        if (connections.size >= MAX_WEBSOCKETS) {
          // Prefer reclaiming the oldest proven-idle transport to rejecting new work.
          idleConnections.values().next().value?.();
        }
        if (connections.size >= MAX_WEBSOCKETS) {
          rejectBusyUpgrade(socket);
          return;
        }
        connections.add(close);
        socket.once("close", close);
        socket.once("error", close);
        // Raw HTTP upgrades stay half-open after FIN until ws owns the socket.
        // Cancel pending admission before it can dial for a disconnected caller.
        socket.once("end", close);
        const signal = AbortSignal.any([lifetime.signal, controller.signal]);
        resident = reserveResident(socket, signal, deadlineAtMs);
        const admitted = resident && (await resident.ready);
        signal.throwIfAborted();
        assertCurrent();
        if (!admitted) {
          rejectBusyUpgrade(socket);
          return;
        }
        // Admission precedes the upstream dial. Complete the real upstream handshake
        // before local 101 so native auth errors and negotiated headers stay intact.
        releasePermit = await acquireUpload(signal, deadlineAtMs);
        signal.throwIfAborted();
        assertCurrent();
        if (!releasePermit) {
          rejectBusyUpgrade(socket);
          return;
        }
        // Queueing, DNS and the remote handshake share one native-compatible deadline.
        handshakeTimer = setTimeout(
          () => finish(504),
          Math.max(1, deadlineAtMonotonicMs - performance.now()),
        );
        handshakeTimer.unref();
        const assertHandshakeCurrent = () => {
          assertCurrent();
          signal.throwIfAborted();
          if (performance.now() >= deadlineAtMonotonicMs) {
            throw new Error(FAILURE);
          }
        };
        // Trusted proxies own destination DNS; direct connections retain DNS pinning.
        proxyAgent = createNodeProxyAgent({ mode: "env", targetUrl: target.href });
        const lookup = proxyAgent
          ? undefined
          : (
              await resolvePinnedHostnameWithPolicy(target.hostname, {
                signal,
                policy: upstreamPolicy,
              })
            ).lookup;
        assertHandshakeCurrent();
        target.protocol = "wss:";
        const headers = relayHeaders(req.headers, cacheRoute);
        for (const key of Object.keys(headers)) {
          if (key.startsWith("sec-websocket-")) {
            delete headers[key];
          }
        }
        remote = new WebSocket(target, {
          headers,
          ...(proxyAgent ? { agent: proxyAgent } : { lookup }),
          followRedirects: false,
          perMessageDeflate: false,
          maxPayload: MAX_BODY_BYTES,
          handshakeTimeout: Math.max(1, deadlineAtMonotonicMs - performance.now()),
          finishRequest(request) {
            let socketClosed = Promise.resolve();
            request.once("socket", (upstreamSocket) => {
              socketClosed = new Promise<void>((resolve) => {
                upstreamSocket.once("close", () => resolve());
              });
            });
            upstreamClosed = new Promise<void>((resolve) => {
              request.once("close", () => {
                void socketClosed.then(resolve);
              });
            });
            // finishRequest replaces ws's default end(), including proxy-agent requests.
            request.end();
          },
        });
        remote.once("upgrade", (response) => {
          handshakeHeaders.set(req, relayHeaders(response.headers));
        });
        remote.once("error", failHandshake);
        remote.once("close", failHandshake);
        // Native auth/retry classification consumes the complete HTTP failure, not only status.
        remote.once("unexpected-response", (_request, response) => {
          void (async () => {
            try {
              const body = await readProxyBody(response, MAX_ERROR_BODY_BYTES);
              assertHandshakeCurrent();
              // The complete response won the deadline; allow its downstream flush.
              clearTimeout(handshakeTimer);
              const failureHeaders = Object.entries(relayHeaders(response.headers)).map(
                ([key, value]) => key + ": " + value,
              );
              failureHeaders.push("Connection: close", "Content-Length: " + body.length);
              const status =
                "HTTP/1.1 " +
                response.statusCode +
                " " +
                (response.statusMessage ?? "Upstream refused");
              socket.end(
                Buffer.concat([
                  Buffer.from(status + "\r\n" + failureHeaders.join("\r\n") + "\r\n\r\n"),
                  body,
                ]),
                close,
              );
            } catch {
              failHandshake();
            }
          })();
        });
        remote.once("open", () => {
          try {
            assertHandshakeCurrent();
            wss.handleUpgrade(req, socket, head, (accepted) => {
              clearTimeout(handshakeTimer);
              socket.off("end", close);
              local = accepted;
              accepted.once("error", close);
              accepted.once("close", close);
              let releaseFrame = () => {};
              let settleFrame = () => {};
              const idle = (reclaimable = true) => {
                framePending = false;
                idleConnections.delete(close);
                if (reclaimable) {
                  idleConnections.add(close);
                }
                clearTimeout(idleTimer);
                idleTimer = setTimeout(close, IDLE_WEBSOCKET_MS);
                idleTimer.unref();
                reclaimIdle();
              };
              releasePermit?.();
              releasePermit = null;
              // A fresh 101 still awaits native's first frame. Pressure may reclaim
              // cached completed responses, not the handshake it just admitted.
              idle(false);
              const forward = async (prepared: Awaited<ReturnType<typeof prepare>>) => {
                let releaseUpload: (() => void) | null = null;
                try {
                  releaseUpload = await acquireUpload(
                    prepared.signal,
                    Date.now() + REQUEST_TIMEOUT_MS,
                    prepared.bytes.length,
                  );
                  prepared.signal.throwIfAborted();
                  prepared.assertCurrent();
                  if (!releaseUpload) {
                    accepted.send(OVERLOAD_BODY, { binary: false }, close);
                    return;
                  }
                  if (
                    !remote ||
                    remote.readyState !== WebSocket.OPEN ||
                    remote.bufferedAmount + prepared.bytes.length > MAX_BODY_BYTES
                  ) {
                    throw new Error(FAILURE);
                  }
                  const release = releaseUpload;
                  if (path === "/responses" && responsesObservationChannel.hasSubscribers) {
                    observationId = observeRequest(
                      prepared.bytes.toString("utf8"),
                      target,
                      headers,
                      prepared.observationGeneration,
                      prepared.observationContextExcluded,
                    );
                  }
                  remote.send(prepared.bytes, { binary: false }, (error) => {
                    // Capture this frame's lease: terminal delivery can allow the next
                    // frame before an earlier send callback runs.
                    release();
                    if (error) {
                      close();
                    }
                  });
                } catch {
                  releaseUpload?.();
                  close();
                }
              };
              accepted.on("message", (data, binary) => {
                // Reserve before awaiting native admission; only one response.create may own it.
                if (framePending) {
                  close();
                  return;
                }
                framePending = true;
                clearTimeout(idleTimer);
                idleConnections.delete(close);
                releaseFrame();
                void (async () => {
                  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
                  try {
                    if (binary) {
                      throw new Error(FAILURE);
                    }
                    prepared = await prepare(
                      codexWebSocketDataToBuffer(data),
                      path,
                      req.headers,
                      signal,
                      "websocket",
                    );
                    prepared.assertCurrent();
                    const frame = prepared;
                    const onAbort = () => close();
                    frame.signal.addEventListener("abort", onAbort, { once: true });
                    frame.contextSignal?.addEventListener("abort", onAbort, { once: true });
                    const releaseModel = () => {
                      frame.signal.removeEventListener("abort", onAbort);
                      frame.release();
                    };
                    settleFrame = releaseModel;
                    releaseFrame = () => {
                      frame.contextSignal?.removeEventListener("abort", onAbort);
                      releaseModel();
                    };
                    frame.signal.throwIfAborted();
                    await forward(frame);
                  } catch (error) {
                    prepared?.release();
                    const refused = authorizationFailure(error) ?? requestTooLargeFailure(error);
                    if (refused && accepted.readyState === WebSocket.OPEN) {
                      accepted.send(refused, { binary: false }, close);
                    } else {
                      close();
                    }
                  }
                })();
              });
              accepted.once("close", () => releaseFrame());
              remote!.on("message", (data, binary) => {
                const bytes =
                  accepted.readyState === WebSocket.OPEN
                    ? codexWebSocketDataToBuffer(data)
                    : undefined;
                if (!bytes || accepted.bufferedAmount + bytes.length > MAX_BODY_BYTES) {
                  close();
                  return;
                }
                // Upload completion does not prove response quiescence. Only a
                // delivered terminal event makes this retained transport reclaimable.
                const terminal = !binary && isTerminalResponse(bytes);
                const releaseCompletedFrame = terminal ? settleFrame : undefined;
                if (!binary && observationId && responsesObservationChannel.hasSubscribers) {
                  responsesObservationChannel.publish({
                    kind: "response",
                    id: observationId,
                    body: bytes.toString("utf8"),
                  });
                }
                if (terminal && observationId) {
                  endObservation(observationId);
                  observationId = undefined;
                }
                accepted.send(data, { binary }, (error) => {
                  if (error) {
                    close();
                  } else if (releaseCompletedFrame && connections.has(close)) {
                    // Release completed work after delivery; its context still owns this socket.
                    releaseCompletedFrame();
                    idle();
                  }
                });
              });
            });
          } catch {
            failHandshake();
          }
        });
      } catch {
        if (connections.has(close)) {
          failHandshake();
        } else {
          close();
        }
      } finally {
        finishSetup();
      }
    })();
  });
  const close = () => {
    lifetime.abort();
    context.close();
    for (const closeConnection of connections) {
      closeConnection();
    }
    server.close();
    server.closeAllConnections();
    wss.close();
  };
  try {
    await runInDetachedAsyncContext(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        }),
    );
    assertCurrent();
    server.on("error", close);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error(FAILURE);
    }
    return {
      context,
      upstream: upstream.toString(),
      configurationIdentity: params.configurationIdentity ?? upstream.toString(),
      baseUrl: "http://127.0.0.1:" + address.port + pathPrefix,
      assertCurrent,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

export type CodexInferenceProxy = Awaited<ReturnType<typeof createCodexInferenceProxy>>;
