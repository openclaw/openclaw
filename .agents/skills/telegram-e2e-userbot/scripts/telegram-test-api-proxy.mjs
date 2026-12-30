#!/usr/bin/env node

import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";

// grammY supports client.environment="test", but OpenClaw does not expose it
// through Telegram config. Keep this adapter until that runtime seam exists.

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const TELEGRAM_PROXY_ERROR_CODE =
  /^(?:ABORT_ERR|EAI_AGAIN|E(?:CONNREFUSED|CONNRESET|HOSTUNREACH|NETUNREACH|NOTFOUND|PIPE|TIMEDOUT)|UND_ERR_(?:ABORTED|BODY_TIMEOUT|CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET))$/u;

export function telegramTestApiPath(pathname) {
  const match = pathname.match(/^((?:\/file)?\/bot[^/]+)(\/.*)$/u);
  if (!match) throw new Error("Telegram Test Server proxy received an invalid Bot API path.");
  return `${match[1]}/test${match[2]}`;
}

function requestHeaders(headers) {
  const filtered = {};
  for (const [key, value] of Object.entries(headers)) {
    // Fetch owns framing after this proxy buffers or streams the incoming body.
    if (
      value !== undefined &&
      key !== "host" &&
      key !== "content-length" &&
      !HOP_BY_HOP_HEADERS.has(key)
    ) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function responseHeaders(headers) {
  const filtered = {};
  for (const [key, value] of headers.entries()) {
    if (!HOP_BY_HOP_HEADERS.has(key) && key !== "content-encoding" && key !== "content-length") {
      filtered[key] = value;
    }
  }
  return filtered;
}

function telegramApiMethod(pathname) {
  return pathname.match(/^\/bot[^/]+\/([^/?]+)/u)?.[1];
}

// Error messages, URLs, and arbitrary names/codes can contain bot tokens. Diagnostics emit
// only fixed phases, allowlisted atoms, and integers so retained QA logs remain safe to publish.
function safeErrorAtoms(error) {
  let current = error;
  let errorCode;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    if (typeof current.code === "string" && TELEGRAM_PROXY_ERROR_CODE.test(current.code)) {
      errorCode = current.code;
      break;
    }
    current = current.cause;
  }
  return {
    errorClass:
      error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "unknown",
    errorCode: errorCode ?? (error?.name === "TimeoutError" ? "TIMEOUT" : "unknown"),
  };
}

function reportProxyFailure(error, phase, method) {
  const safeMethod =
    typeof method === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(method) ? method : "unknown";
  const atoms = safeErrorAtoms(error);
  console.error(
    JSON.stringify({
      event: "telegram_test_api_proxy_failure",
      phase,
      method: safeMethod,
      ...atoms,
    }),
  );
  return atoms.errorCode;
}

const safeInteger = (value) => (Number.isSafeInteger(value) ? value : undefined);

// Stale-update draining runs once per scenario transport setup, right after earlier scenarios
// may have left Telegram flood control (429), a releasing long poll (409), or a transient
// upstream failure behind. The budget is wall-clock and sized for slow CI runners; each
// attempt keeps its own abort so one hung request cannot consume the whole budget.
const DRAIN_BUDGET_MS = 120_000;
const DRAIN_ATTEMPT_TIMEOUT_MS = 15_000;
const DRAIN_INITIAL_BACKOFF_MS = 1_000;
const DRAIN_MAX_BACKOFF_MS = 10_000;

function sleepUntilStopped(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const stopped = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stopped);
      resolve();
    }, ms);
    signal.addEventListener("abort", stopped, { once: true });
  });
}

async function drainTelegramTestUpdates(apiRoot, token, { sleep, stopSignal, assertLeaseHealthy }) {
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  let offset = 0;
  let attempt = 0;
  let backoffMs = DRAIN_INITIAL_BACKOFF_MS;
  let lastResult = "no failed attempt";
  const failed = (reason) =>
    new Error(
      `Telegram Test Bot API getUpdates failed while draining stale updates after ${attempt} attempt(s); last result ${lastResult}${reason}. Check telegram_test_api_drain_failure log lines and confirm no other process polls this bot.`,
    );
  for (;;) {
    assertLeaseHealthy();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw failed(` within the ${DRAIN_BUDGET_MS / 1_000}s retry budget`);
    attempt += 1;
    let status;
    let telegramErrorCode;
    let retryAfterMs;
    let failure;
    try {
      const response = await fetch(`${apiRoot}/bot${token}/getUpdates`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          offset,
          timeout: 0,
          allowed_updates: ["message", "edited_message"],
        }),
        // Proxy teardown cancels the attempt; the remaining budget caps how long it may hang.
        signal: AbortSignal.any([
          stopSignal,
          AbortSignal.timeout(Math.min(DRAIN_ATTEMPT_TIMEOUT_MS, remainingMs)),
        ]),
      });
      status = response.status;
      const payload = await response.json().catch(() => undefined);
      if (response.ok && payload?.ok === true && Array.isArray(payload.result)) {
        if (payload.result.length === 0) return;
        const updateId = payload.result.at(-1)?.update_id;
        if (!Number.isSafeInteger(updateId)) {
          throw new Error("Telegram Test Bot API getUpdates returned an invalid update.");
        }
        offset = updateId + 1;
        backoffMs = DRAIN_INITIAL_BACKOFF_MS;
        continue;
      }
      telegramErrorCode = safeInteger(payload?.error_code);
      const retryAfter = safeInteger(payload?.parameters?.retry_after);
      if (retryAfter !== undefined && retryAfter > 0) retryAfterMs = retryAfter * 1_000;
    } catch (error) {
      if (status !== undefined) throw error;
      // Network failures and per-attempt timeouts never reached a Bot API status.
      failure = error;
    }
    // A revoked lease or closed proxy fails every later attempt; stop instead of spending the budget.
    assertLeaseHealthy();
    const retryable = status === undefined || status === 409 || status === 429 || status >= 500;
    console.error(
      JSON.stringify({
        event: "telegram_test_api_drain_failure",
        attempt,
        status: status ?? "none",
        telegramErrorCode: telegramErrorCode ?? "none",
        retryAfterSeconds: retryAfterMs === undefined ? "none" : retryAfterMs / 1_000,
        retryable,
        ...(failure === undefined ? {} : safeErrorAtoms(failure)),
      }),
    );
    lastResult =
      status === undefined
        ? `no HTTP response (${safeErrorAtoms(failure).errorCode})`
        : `HTTP ${status}${telegramErrorCode === undefined ? "" : `, error_code ${telegramErrorCode}`}`;
    if (!retryable) throw failed(" (not retryable)");
    const delayMs = retryAfterMs ?? backoffMs;
    if (Date.now() + delayMs >= deadline) {
      throw failed(` within the ${DRAIN_BUDGET_MS / 1_000}s retry budget`);
    }
    await sleep(delayMs, stopSignal);
    if (retryAfterMs === undefined) backoffMs = Math.min(backoffMs * 2, DRAIN_MAX_BACKOFF_MS);
  }
}

// IPv6 loopback, or (`dualStackLoopback`) the client's address family, so a
// rejection can fault one route of the Gateway's IPv6/IPv4 transport ladder.
function socketFamily(socket) {
  const address = socket.remoteAddress ?? "";
  return address.includes(":") && !address.startsWith("::ffff:") ? "ipv6" : "ipv4";
}

export async function startTelegramTestApiProxy({
  host = "127.0.0.1",
  // Serve `localhost` on both ::1 and 127.0.0.1 so the Gateway's auto-select
  // route connects over IPv6 and its IPv4-only fallback over IPv4.
  dualStackLoopback = false,
  port = 0,
  upstream = "https://api.telegram.org",
  fetchImpl = fetch,
  leaseHealth,
  sleep = sleepUntilStopped,
} = {}) {
  let responseHold;
  let requestRejection;
  let heldResponse;
  let leaseError;
  const upstreamControllers = new Set();
  const holdEvents = [];
  const rejectionEvents = [];
  const requestLog = [];
  const polls = {
    empty: 0,
    nonempty: 0,
    updates: 0,
    http409: 0,
    rateLimited: 0,
    other4xx: 0,
    http5xx: 0,
    invalid: 0,
    fetchFailed: 0,
  };
  const methodOrdinals = new Map();
  const heldWaiters = new Set();
  const sockets = new Set();
  const requests = new Set();
  let closing;

  const assertLeaseHealthy = () => {
    if (leaseError) throw leaseError;
    leaseHealth?.assertHealthy();
  };

  const stopController = new AbortController();
  const stop = (error) => {
    leaseError ??= error;
    stopController.abort(leaseError);
    responseHold = undefined;
    requestRejection = undefined;
    heldResponse?.release.resolve();
    for (const waiter of heldWaiters) waiter.reject(error);
    for (const controller of upstreamControllers) controller.abort(error);
    for (const socket of sockets) socket.destroy();
  };
  leaseHealth?.whenUnhealthy.then(stop);

  const claimResponseHold = (method, ordinal) => {
    if (!responseHold || responseHold.method !== method) return undefined;
    if (responseHold.skip > 0) {
      responseHold.skip -= 1;
      return undefined;
    }
    const event = { method, ordinal, upstreamAcceptedAt: Date.now(), heldAt: Date.now() };
    const release = Promise.withResolvers();
    heldResponse = { event, release };
    responseHold = undefined;
    holdEvents.push(event);
    for (const waiter of heldWaiters) {
      if (waiter.method === method) waiter.resolve(event);
    }
    return release.promise;
  };

  const server = http.createServer((request, response) => {
    const work = handleRequest(request, response);
    requests.add(work);
    work.then(
      () => requests.delete(work),
      () => requests.delete(work),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  async function handleRequest(request, response) {
    let logged;
    let method;
    let failurePhase = "request";
    let resetAfterForward = false;
    let resetMidBody = false;
    const family = socketFamily(request.socket);
    const recordDoneAt = () => {
      if (logged) {
        logged.doneAt ??= Date.now();
      }
    };
    const upstreamController = new AbortController();
    upstreamControllers.add(upstreamController);
    const abortUpstream = () => upstreamController.abort();
    request.once("aborted", abortUpstream);
    response.once("close", abortUpstream);
    try {
      failurePhase = "lease";
      assertLeaseHealthy();
      failurePhase = "request";
      const incoming = new URL(request.url || "/", `http://${host}`);
      const upstreamUrl = new URL(upstream);
      upstreamUrl.pathname = telegramTestApiPath(incoming.pathname);
      upstreamUrl.search = incoming.search;
      method = telegramApiMethod(incoming.pathname);
      const loggedMethod =
        method ?? (incoming.pathname.startsWith("/file/bot") ? "file" : undefined);
      const ordinal = (methodOrdinals.get(method) ?? 0) + 1;
      // File rows are timing facts only; controls still match the Bot API method.
      logged = loggedMethod ? { method: loggedMethod, family, at: Date.now() } : undefined;
      if (logged) {
        if (method !== "getUpdates") {
          requestLog.push(logged);
        }
        response.once("finish", recordDoneAt);
        response.once("close", recordDoneAt);
      }
      methodOrdinals.set(method, ordinal);
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      let body = hasBody ? request : undefined;
      const readBody = async () => {
        if (Buffer.isBuffer(body) || !hasBody) return;
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        body = Buffer.concat(chunks);
      };
      // Log only the chat kind (private or group), never the chat id, so cross-chat
      // flood proof can tell deliveries apart. JSON bodies are small text calls.
      if (
        logged &&
        method !== "getUpdates" &&
        String(request.headers["content-type"] ?? "").includes("application/json")
      ) {
        await readBody();
        try {
          const chatId = Number(JSON.parse(body.toString("utf8")).chat_id);
          if (Number.isFinite(chatId) && chatId !== 0) {
            logged.chat = chatId < 0 ? "group" : "private";
          }
        } catch {
          // Non-JSON or bodiless calls keep method and timing only.
        }
      }
      const rejection = requestRejection;
      // "file" matches file downloads, which have no Bot API method.
      if (
        rejection &&
        rejection.method === loggedMethod &&
        (rejection.family === undefined || rejection.family === family)
      ) {
        if (rejection.bodyIncludes !== undefined) await readBody();
        const matches =
          requestRejection === rejection &&
          (rejection.bodyIncludes === undefined ||
            (Buffer.isBuffer(body) && body.includes(rejection.bodyIncludes)));
        if (matches && rejection.skip > 0) {
          rejection.skip -= 1;
        } else if (matches && rejection.reset) {
          failurePhase = "lease";
          assertLeaseHealthy();
          rejection.times -= 1;
          if (rejection.times <= 0) requestRejection = undefined;
          if (rejection.reset === "hang") {
            // Models a server that accepts the request and never answers: only the
            // client's own timeout ends it (or proxy shutdown).
            rejectionEvents.push({
              method: loggedMethod,
              ordinal,
              rejectedAt: Date.now(),
              upstreamForwarded: false,
              hang: true,
            });
            await readBody();
            if (logged) logged.status = "hang";
            await new Promise((resolve) => {
              const done = () => {
                stopController.signal.removeEventListener("abort", done);
                resolve();
              };
              response.once("close", done);
              stopController.signal.addEventListener("abort", done, { once: true });
            });
            request.socket.destroy();
            return;
          }
          resetAfterForward = rejection.reset === "after-forward";
          resetMidBody = rejection.reset === "mid-body";
          if (rejection.reset === "before-forward") {
            // Models a request lost on the way: Telegram never sees it.
            rejectionEvents.push({
              method: loggedMethod,
              family,
              ordinal,
              rejectedAt: Date.now(),
              upstreamForwarded: false,
              reset: true,
            });
            await readBody();
            if (logged) logged.status = "reset";
            request.socket.resetAndDestroy();
            return;
          }
        } else if (matches) {
          failurePhase = "lease";
          assertLeaseHealthy();
          rejection.times -= 1;
          if (rejection.times <= 0) requestRejection = undefined;
          const flood = rejection.retryAfter !== undefined;
          const errorCode = flood ? 429 : 400;
          rejectionEvents.push({
            method: loggedMethod,
            ordinal,
            rejectedAt: Date.now(),
            upstreamForwarded: false,
            errorCode,
            ...(flood ? { retryAfter: rejection.retryAfter } : {}),
          });
          request.resume();
          if (logged) logged.status = errorCode;
          response.writeHead(errorCode, { "content-type": "application/json" });
          response.end(
            JSON.stringify(
              flood
                ? {
                    ok: false,
                    error_code: 429,
                    // retryAfter 0 models a bare 429 without parameters.retry_after.
                    ...(rejection.retryAfter > 0
                      ? {
                          description: `Too Many Requests: retry after ${rejection.retryAfter}`,
                          parameters: { retry_after: rejection.retryAfter },
                        }
                      : { description: "Too Many Requests" }),
                  }
                : {
                    ok: false,
                    error_code: 400,
                    description:
                      rejection.description ?? "Bad Request: synthetic Telegram E2E rejection",
                  },
            ),
          );
          return;
        }
      }
      failurePhase = "upstream-fetch";
      const result = await fetchImpl(upstreamUrl, {
        method: request.method,
        headers: requestHeaders(request.headers),
        ...(hasBody ? { body, duplex: "half" } : {}),
        signal: upstreamController.signal,
      });
      if (logged) logged.status = result.status;
      if (resetAfterForward) {
        // Models the 08:38 incident: Telegram accepted the send, then the
        // connection reset before its response reached the Gateway (read ECONNRESET).
        await result.arrayBuffer();
        rejectionEvents.push({
          method: loggedMethod,
          ordinal,
          rejectedAt: Date.now(),
          upstreamForwarded: true,
          upstreamStatus: result.status,
          reset: true,
        });
        request.socket.resetAndDestroy();
        return;
      }
      if (resetMidBody) {
        // Models a download that drops mid-file: headers and part of the body
        // reach the Gateway, then the connection resets.
        const body = Buffer.from(await result.arrayBuffer());
        rejectionEvents.push({
          method: loggedMethod,
          family,
          ordinal,
          rejectedAt: Date.now(),
          upstreamForwarded: true,
          upstreamStatus: result.status,
          reset: "mid-body",
          bytesSent: Math.floor(body.length / 2),
        });
        if (logged) logged.status = "reset-mid-body";
        response.writeHead(result.status, responseHeaders(result.headers));
        await new Promise((resolve) =>
          response.write(body.subarray(0, Math.floor(body.length / 2)), resolve),
        );
        request.socket.resetAndDestroy();
        return;
      }
      failurePhase = "lease";
      assertLeaseHealthy();
      failurePhase = "response-stream";
      const hold = method ? claimResponseHold(method, ordinal) : undefined;
      if (method === "getUpdates") {
        const pollText = await result
          .clone()
          .text()
          .catch(() => undefined);
        let payload;
        if (pollText !== undefined) {
          try {
            payload = JSON.parse(pollText);
          } catch {
            payload = undefined;
          }
        }
        if (Array.isArray(payload?.result) && payload.result.length > 0) {
          logged.updates = payload.result.length;
          requestLog.push(logged);
        }
        if (pollText === undefined) {
          if (!upstreamController.signal.aborted) {
            polls.fetchFailed++;
          }
        } else if (result.status === 409) {
          polls.http409++;
        } else if (result.status === 429) {
          polls.rateLimited++;
        } else if (result.status >= 500) {
          polls.http5xx++;
        } else if (result.status >= 400) {
          polls.other4xx++;
        } else if (!result.ok || payload?.ok !== true || !Array.isArray(payload.result)) {
          polls.invalid++;
        } else if (payload.result.length === 0) {
          polls.empty++;
        } else {
          polls.nonempty++;
          polls.updates += payload.result.length;
        }
      }
      if (hold) {
        const body = result.body ? Buffer.from(await result.arrayBuffer()) : undefined;
        response.writeHead(result.status, responseHeaders(result.headers));
        response.write(" ");
        const heartbeat = setInterval(() => response.write(" "), 30_000);
        heartbeat.unref?.();
        response.once("close", () => {
          if (heldResponse && !heldResponse.event.releasedAt) {
            heldResponse.event.clientClosedAt = Date.now();
          }
        });
        try {
          await hold;
        } finally {
          clearInterval(heartbeat);
        }
        failurePhase = "lease";
        assertLeaseHealthy();
        failurePhase = "response-stream";
        heldResponse.event.releasedAt = Date.now();
        heldResponse = undefined;
        response.end(body);
        return;
      }
      failurePhase = "lease";
      assertLeaseHealthy();
      failurePhase = "response-stream";
      response.writeHead(result.status, responseHeaders(result.headers));
      if (!result.body) {
        response.end();
        return;
      }
      await new Promise((resolve, reject) => {
        const readable = Readable.fromWeb(result.body);
        const cleanup = () => {
          readable.off("error", failed);
          response.off("finish", finished);
          response.off("close", finished);
        };
        const failed = (error) => {
          cleanup();
          reject(error);
        };
        const finished = () => {
          cleanup();
          resolve();
        };
        readable.once("error", failed);
        response.once("finish", finished);
        response.once("close", finished);
        readable.pipe(response);
      });
    } catch (error) {
      recordDoneAt();
      if (
        method === "getUpdates" &&
        failurePhase === "upstream-fetch" &&
        !upstreamController.signal.aborted
      ) {
        polls.fetchFailed++;
      }
      // Teardown and downstream disconnects cancel polls; they are not upstream failures.
      const code = upstreamController.signal.aborted
        ? undefined
        : reportProxyFailure(error, failurePhase, method);
      const upstreamSendFailure =
        failurePhase === "upstream-fetch" && method === "sendMessage" && code && code !== "unknown";
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "application/json" });
      }
      response.end(
        JSON.stringify({
          ok: false,
          description: upstreamSendFailure
            ? "Telegram Test Server proxy upstream sendMessage failed."
            : "Telegram Test Server proxy failed.",
        }),
      );
    } finally {
      request.off("aborted", abortUpstream);
      response.off("close", abortUpstream);
      upstreamControllers.delete(upstreamController);
    }
  }
  const listen = (target, listenHost, listenPort) =>
    new Promise((resolve, reject) => {
      target.once("error", reject);
      target.listen(listenPort, listenHost, () => {
        target.off("error", reject);
        resolve();
      });
    });
  await listen(server, dualStackLoopback ? "::1" : host, port);
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Telegram Test Server proxy did not bind a TCP port.");
  }
  let ipv4Listener;
  if (dualStackLoopback) {
    ipv4Listener = net.createServer((socket) => server.emit("connection", socket));
    try {
      await listen(ipv4Listener, "127.0.0.1", address.port);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  const apiRoot = `http://${dualStackLoopback ? "localhost" : host}:${address.port}`;
  return {
    apiRoot,
    getPollingCounts: () => ({ ...polls }),
    drainUpdates: (token) =>
      drainTelegramTestUpdates(apiRoot, token, {
        sleep,
        stopSignal: stopController.signal,
        assertLeaseHealthy,
      }),
    rejectNextRequest({
      method,
      family,
      skip = 0,
      bodyIncludes,
      times = 1,
      retryAfter,
      reset,
      description,
    }) {
      assertLeaseHealthy();
      if (requestRejection) throw new Error("A Telegram API request rejection is active.");
      requestRejection = {
        method,
        family,
        skip,
        bodyIncludes,
        times,
        retryAfter,
        reset,
        description,
      };
    },
    holdNextResponse({ method, skip = 0 }) {
      assertLeaseHealthy();
      if (responseHold || heldResponse) throw new Error("A Telegram API response hold is active.");
      responseHold = { method, skip };
    },
    waitForHeldResponse(method, timeoutMs) {
      assertLeaseHealthy();
      if (heldResponse?.event.method === method) return Promise.resolve(heldResponse.event);
      return new Promise((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          heldWaiters.delete(waiter);
        };
        const waiter = {
          method,
          resolve(event) {
            done();
            resolve(event);
          },
          reject(error) {
            done();
            reject(error);
          },
        };
        const timer = setTimeout(
          () => waiter.reject(new Error(`Timed out waiting for held Telegram ${method} response.`)),
          timeoutMs,
        );
        heldWaiters.add(waiter);
      });
    },
    releaseHeldResponse() {
      assertLeaseHealthy();
      if (!heldResponse) throw new Error("No Telegram API response is held.");
      const event = heldResponse.event;
      heldResponse.release.resolve();
      return event;
    },
    getResponseHoldEvents: () => holdEvents.map((event) => ({ ...event })),
    getRequestRejectionEvents: () => rejectionEvents.map((event) => ({ ...event })),
    getRequestLog: () => requestLog.map((event) => ({ ...event })),
    close: () => {
      closing ??= (async () => {
        stop(new Error("Telegram Test Server proxy closed."));
        await Promise.all(
          [server, ipv4Listener]
            .filter(Boolean)
            .map((target) => new Promise((resolve) => target.close(() => resolve()))),
        );
        await Promise.allSettled([...requests]);
      })();
      return closing;
    },
  };
}
