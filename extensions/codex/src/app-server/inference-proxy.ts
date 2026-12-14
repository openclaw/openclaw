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

const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_WEBSOCKETS = 64;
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
    res.setHeader("Connection", "close");
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const deadlineAtMs = Date.now() + REQUEST_TIMEOUT_MS;
    let releasePermit: (() => void) | null = null;
    let resident: ReturnType<typeof reserveResident> = null;
    let upload: Awaited<ReturnType<typeof prepareHttp>> | undefined;
    let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>> | undefined;
    let stage: CodexInferenceTransportStage = "request";
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    void runInDetachedAsyncContext(async () => {
      try {
        const { target, path, query, cacheRoute } = resolveTarget(req);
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
          const send = (beforeRequest: () => void) =>
            fetchWithSsrFGuard({
              url: target.toString(),
              init,
              signal: preparedUpload.signal,
              beforeRequest,
              requireHttps: true,
              maxRedirects: 0,
              capture: false,
              mode: "trusted_env_proxy",
              policy: upstreamPolicy,
              auditContext: "codex-parent-local-inference",
            });
          const binding = preparedUpload.boundedModel;
          if (binding) {
            const notSent = new Error(FAILURE);
            try {
              guarded = await send(() => {
                if (binding.pending()) {
                  throw notSent;
                }
                assertAuthorized();
              });
            } catch (error) {
              if (error !== notSent) {
                throw error;
              }
              const assertRemaining = () => {
                preparedUpload.signal.throwIfAborted();
                if (Date.now() >= deadlineAtMs) {
                  throw new Error(FAILURE, { cause: error });
                }
              };
              assertRemaining();
              auth?.assertCurrent();
              await binding.confirm();
              const assertRetryCurrent = () => {
                assertRemaining();
                assertAuthorized();
              };
              assertRetryCurrent();
              guarded = await send(assertRetryCurrent);
            }
            if (binding.pending()) {
              await binding.confirm();
            }
          } else {
            guarded = await send(assertAuthorized);
          }
          assertAuthorized();
          if (!upload.retry || guarded.response.status !== 401 || attempt === 1) {
            upload.commit?.();
            break;
          }
          await guarded.response.body?.cancel();
          await guarded.release();
          guarded = undefined;
          body = upload.retry();
        }
        if (!guarded) {
          throw new Error(FAILURE);
        }
        upload.assertCurrent();
        stage = "response";
        await relayHttpResponse(guarded.response, res, upload.signal);
      } catch (error) {
        const denied = authorizationFailure(error);
        const tooLarge = requestTooLargeFailure(error);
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
      const deadlineAtMs = Date.now() + HANDSHAKE_TIMEOUT_MS;
      const deadlineAtMonotonicMs = performance.now() + HANDSHAKE_TIMEOUT_MS;
      let releasePermit: (() => void) | null = null;
      let framePending = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      let closing = false;
      const finish = (status?: 502 | 504) => {
        if (closing) {
          return;
        }
        closing = true;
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
        if (status && !local && !socket.destroyed && !socket.writableEnded) {
          rejectWebSocketUpgrade(socket, {
            status,
            body: { contentType: "text/plain", text: FAILURE },
          });
        } else {
          socket.destroy();
        }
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
          idleConnections.values().next().value?.();
        }
        if (connections.size >= MAX_WEBSOCKETS) {
          rejectBusyUpgrade(socket);
          return;
        }
        connections.add(close);
        socket.once("close", close);
        socket.once("error", close);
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
        releasePermit = await acquireUpload(signal, deadlineAtMs);
        signal.throwIfAborted();
        assertCurrent();
        if (!releasePermit) {
          rejectBusyUpgrade(socket);
          return;
        }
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
            request.end();
          },
        });
        remote.once("upgrade", (response) => {
          handshakeHeaders.set(req, relayHeaders(response.headers));
        });
        remote.once("error", failHandshake);
        remote.once("close", failHandshake);
        remote.once("unexpected-response", (_request, response) => {
          void (async () => {
            try {
              const body = await readProxyBody(response, MAX_ERROR_BODY_BYTES);
              assertHandshakeCurrent();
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
              idle(false);
              const forward = async (prepared: Awaited<ReturnType<typeof prepare>>) => {
                let releaseUpload: (() => void) | null = null;
                try {
                  releaseUpload = await acquireUpload(
                    prepared.signal,
                    Date.now() + REQUEST_TIMEOUT_MS,
                    prepared.bytes.length,
                  );
                  if (prepared.boundedModel?.pending()) {
                    await prepared.boundedModel.confirm();
                  }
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
                  remote.send(prepared.bytes, { binary: false }, (error) => {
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
                    if (prepared.boundedModel?.pending()) {
                      await prepared.boundedModel.confirm();
                    }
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
                const releaseCompletedFrame =
                  !binary && isTerminalResponse(bytes) ? settleFrame : undefined;
                accepted.send(data, { binary }, (error) => {
                  if (error) {
                    close();
                  } else if (releaseCompletedFrame && connections.has(close)) {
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
