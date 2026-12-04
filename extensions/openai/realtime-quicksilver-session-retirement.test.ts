import { IncomingMessage, ServerResponse } from "node:http";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAIRealtimeHost } from "./realtime-host.js";
import {
  acquireOpenAIQuicksilverBrowserSessionBroker as acquireBroker,
  releaseOpenAIQuicksilverBrowserSessionBroker as releaseBroker,
} from "./realtime-quicksilver-session-owner.js";
import {
  createBroker,
  createRequest,
  createResponseHarness,
  AUDIO_ONLY_SDP,
  requestTarget,
  makeBridge as retirementBridge,
  postOffer,
  reserveGaSession,
  reserveLiveSession,
  type TestBroker,
} from "./realtime-quicksilver.test-helpers.js";

function callResponse(answer = "v=answer\r\n", callId = "rtc_retirement") {
  return new Response(answer, {
    status: 201,
    headers: { Location: `/v1/realtime/calls/${callId}` },
  });
}

function retirementFetch(
  hangup: () => Response | Promise<Response>,
  create: () => Response | Promise<Response> = callResponse,
) {
  return vi.fn<typeof fetch>(async (url) =>
    requestTarget(url).endsWith("/hangup") ? hangup() : create(),
  );
}

function offerRequest(token: string) {
  return createRequest({ token, body: AUDIO_ONLY_SDP });
}

const offer = (realtime: TestBroker, token: string, origin?: string) =>
  postOffer(realtime, { token, body: AUDIO_ONLY_SDP, ...(origin ? { origin } : {}) });

async function expectRetrySchedule(readAttempts: () => number, check: typeof expect.soft = expect) {
  for (const [delay, attempts] of [
    [999, 1],
    [1, 2],
    [4_999, 2],
    [1, 3],
  ] as const) {
    await vi.advanceTimersByTimeAsync(delay);
    check(readAttempts()).toBe(attempts);
  }
}

describe("GA Realtime call retirement", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("refreshes broker config and logger without replacing its native operations or reservations", async () => {
    const originalHeaders = vi.fn(openAIRealtimeHost.resolveProviderRequestHeaders);
    const replacementHeaders = vi.fn(openAIRealtimeHost.resolveProviderRequestHeaders);
    const originalConfig = vi.fn(() => undefined);
    const nextConfig = vi.fn(() => ({
      gateway: { controlUi: { allowedOrigins: ["https://updated.example"] } },
    }));
    const originalLogger = { debug: vi.fn(), warn: vi.fn() };
    const nextLogger = { debug: vi.fn(), warn: vi.fn() };
    vi.stubGlobal(
      "fetch",
      retirementFetch(() => new Response(null, { status: 204 })),
    );
    const first = acquireBroker(
      { getConfig: originalConfig, logger: originalLogger },
      { ...openAIRealtimeHost, resolveProviderRequestHeaders: originalHeaders },
    );
    try {
      const reservation = await reserveGaSession(first, () => retirementBridge());
      const retained = acquireBroker(
        { getConfig: nextConfig, logger: nextLogger },
        { ...openAIRealtimeHost, resolveProviderRequestHeaders: replacementHeaders },
      );
      expect(retained).toBe(first);
      const response = await offer(retained, reservation.clientSecret, "https://updated.example");
      expect(response.res.statusCode).toBe(201);
      expect(originalConfig).not.toHaveBeenCalled();
      expect(nextConfig).toHaveBeenCalledOnce();
      expect(originalLogger.debug).not.toHaveBeenCalled();
      expect(nextLogger.debug).toHaveBeenCalledOnce();
      expect(originalHeaders).toHaveBeenCalledOnce();
      expect(replacementHeaders).not.toHaveBeenCalled();
      await releaseBroker(retained);
      expect(originalHeaders).toHaveBeenCalledTimes(2);
      expect(replacementHeaders).not.toHaveBeenCalled();
    } finally {
      await releaseBroker(first);
    }
  });

  it.each([
    "throwing error callback",
    "terminal during construction",
    "empty answer",
    "shutdown during creation",
    "cancel during creation",
  ])("retries GA retirement after %s without a client retry", async (failure) => {
    vi.useFakeTimers();
    const bridge = retirementBridge();
    let creations = 0;
    let hangups = 0;
    let failHangup = true;
    const creation = createDeferred<void>();
    const firstHangup = createDeferred<void>();
    let cancelSettled = false;
    const fetchImpl = retirementFetch(
      async () => {
        hangups += 1;
        if (failure === "cancel during creation" && hangups === 1) {
          await firstHangup.promise;
        }
        return new Response(null, { status: failHangup && hangups < 3 ? 503 : 204 });
      },
      async () => {
        creations += 1;
        await creation.promise;
        return callResponse(failure === "empty answer" ? "" : "v=answer\r\n");
      },
    );
    const { realtime } = createBroker({ fetchImpl });
    try {
      const onClose = vi.fn();
      const reservation = await reserveGaSession(
        realtime,
        ({ onTerminal }) => {
          if (failure === "terminal during construction") {
            onTerminal();
          }
          if (failure === "throwing error callback") {
            vi.mocked(bridge.connect).mockRejectedValue(new Error("connect failed"));
          }
          return bridge;
        },
        failure === "throwing error callback"
          ? {
              bindBridge: vi.fn(),
              onError: () => {
                throw new Error("error callback failed");
              },
              onClose,
            }
          : undefined,
      );
      const response = createResponseHarness();
      const handling = realtime.handler(offerRequest(reservation.clientSecret), response.res);
      await vi.waitFor(() => expect(creations).toBe(1));
      const stopping =
        failure === "shutdown during creation"
          ? realtime.cleanup().catch((error: unknown) => error)
          : failure === "cancel during creation"
            ? Promise.resolve(realtime.broker.cancelBrowserSession(reservation))
                .catch((error: unknown) => error)
                .finally(() => {
                  cancelSettled = true;
                })
            : undefined;
      creation.resolve();
      if (failure === "cancel during creation") {
        await vi.waitFor(() => expect(hangups).toBe(1));
        expect.soft(cancelSettled).toBe(false);
        firstHangup.resolve();
      }
      await expect.soft(handling).resolves.toBe(true);
      if (failure === "throwing error callback") {
        expect.soft(onClose).toHaveBeenCalledOnce();
      }
      expect(hangups).toBe(1);
      if (stopping) {
        const stopError = await stopping;
        if (failure === "cancel during creation") {
          expect(response.res.statusCode).toBe(502);
          expect(stopError).toMatchObject({ message: "OpenAI Realtime call hangup failed (503)" });
        } else {
          expect(stopError).toBeInstanceOf(Error);
        }
      }
      await expectRetrySchedule(() => hangups);
      expect(creations).toBe(1);
      expect(bridge.close).toHaveBeenCalledTimes(
        ["shutdown during creation", "cancel during creation", "empty answer"].includes(failure)
          ? 0
          : 1,
      );
      const replay = await offer(realtime, reservation.clientSecret);
      expect(replay.res.statusCode).toBe(401);
      await realtime.cleanup();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(hangups).toBe(3);
    } finally {
      failHangup = false;
      creation.resolve();
      firstHangup.resolve();
      await realtime.cleanup();
    }
  });

  it("joins the first failed retirement when delayed answer delivery finishes", async () => {
    vi.useFakeTimers();
    const bridge = retirementBridge();
    let hangups = 0;
    let failHangup = true;
    const delivering = createDeferred<void>();
    const fetchImpl = retirementFetch(() => {
      hangups += 1;
      return new Response(null, { status: failHangup ? 503 : 204 });
    });
    const { realtime, logger } = createBroker({ fetchImpl });
    const request = createRequest({ body: AUDIO_ONLY_SDP });
    const response = new ServerResponse(request);
    const end = vi.spyOn(response, "end").mockImplementationOnce(() => {
      response.writeHead(response.statusCode);
      delivering.resolve();
      return response;
    });
    let handling: Promise<boolean> | undefined;
    try {
      const reservation = await reserveGaSession(realtime, () => bridge);
      request.headers.authorization = `Bearer ${reservation.clientSecret}`;
      handling = realtime.handler(request, response);
      await delivering.promise;
      expect(response.headersSent).toBe(true);
      await expect(realtime.broker.cancelBrowserSession(reservation)).rejects.toThrow(
        "OpenAI Realtime call hangup failed (503)",
      );
      expect(hangups).toBe(1);
      response.emit("finish");
      await expect(handling).resolves.toBe(true);
      expect(end).toHaveBeenCalledOnce();
      expect.soft(hangups).toBe(1);
      await expectRetrySchedule(() => hangups, expect.soft);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect.soft(hangups).toBe(3);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("INCOMPLETE"));
      expect(bridge.close).toHaveBeenCalledOnce();
    } finally {
      failHangup = false;
      response.emit("finish");
      await handling?.catch(() => undefined);
      await realtime.cleanup();
    }
  });

  it.each(["rejected sideband", "reentrant HTTP 404"])(
    "joins cancellation and cleanup during %s retirement",
    async (phase) => {
      const bridge = retirementBridge();
      const retiring = createDeferred<void>();
      const reentrant = phase === "reentrant HTTP 404";
      if (reentrant) {
        vi.useFakeTimers();
      }
      const hangup = vi.fn(async () => {
        if (reentrant) {
          await retiring.promise;
        }
        return new Response(null, { status: reentrant ? 404 : 204 });
      });
      const { realtime } = createBroker({ fetchImpl: retirementFetch(hangup) });
      let reentered: Promise<void> | undefined;
      try {
        const reservation = await reserveGaSession(realtime, ({ onTerminal }) => {
          vi.mocked(bridge.close).mockImplementation(() => {
            if (!reentrant) {
              return retiring.promise;
            }
            onTerminal();
            reentered = Promise.resolve(realtime.broker.cancelBrowserSession(reservation));
            return undefined;
          });
          return bridge;
        });
        await offer(realtime, reservation.clientSecret);
        const first = realtime.broker.cancelBrowserSession(reservation);
        const concurrent = realtime.cleanup();
        expect(bridge.close).toHaveBeenCalledOnce();
        if (reentrant) {
          retiring.resolve();
        } else {
          expect(realtime.getSessionCounts()).toMatchObject({ active: 0, reservations: 1 });
          expect(hangup).not.toHaveBeenCalled();
          retiring.reject(new Error("sideband disposal failed"));
        }
        await Promise.all([first, concurrent, reentered]);
        expect(realtime.getSessionCounts()).toMatchObject({ active: 0, reservations: 0 });
        expect(hangup).toHaveBeenCalledOnce();
        if (reentrant) {
          await vi.advanceTimersByTimeAsync(30 * 60_000);
          await realtime.cleanup();
          expect(hangup).toHaveBeenCalledOnce();
        }
      } finally {
        retiring.resolve();
        await realtime.cleanup();
      }
    },
  );

  it("retains exhausted old broker calls and per-client native capacity across replacement", async () => {
    const count = 2;
    const ownerConnId = "conn-retiring";
    vi.useFakeTimers();
    let failHangup = true;
    let hangups = 0;
    let callId = 0;
    vi.stubGlobal(
      "fetch",
      retirementFetch(
        () => {
          hangups += 1;
          return new Response(null, { status: failHangup ? 503 : 204 });
        },
        () => callResponse("v=answer\r\n", `rtc_retirement_${++callId}`),
      ),
    );
    const params = { getConfig: () => undefined, logger: { debug: vi.fn(), warn: vi.fn() } };
    const old = acquireBroker(params, openAIRealtimeHost);
    let replacement: typeof old | undefined;
    const reserveNext = (current: typeof old, clientOwner = ownerConnId) =>
      reserveLiveSession(current, {
        ownerConnId: clientOwner,
        clientControl: { owner: "gateway" },
        gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn() },
      });
    try {
      for (let index = 0; index < count; index += 1) {
        const reservation = await reserveGaSession(
          old,
          () => retirementBridge(),
          undefined,
          ownerConnId,
        );
        await offer(old, reservation.clientSecret);
      }
      await expect(releaseBroker(old)).rejects.toThrow();
      replacement = acquireBroker(params, openAIRealtimeHost);
      expect(replacement).not.toBe(old);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(hangups).toBe(count * 3);
      expect(params.logger.warn).toHaveBeenCalledWith(expect.stringContaining("INCOMPLETE"));
      await expect(reserveNext(replacement)).rejects.toThrow("Too many concurrent");
      await expect(reserveNext(replacement, "conn-other")).resolves.toMatchObject({
        transport: "webrtc",
      });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(hangups).toBe(count * 3);
      const disabledReplacement = replacement;
      await expect(releaseBroker(disabledReplacement)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(hangups).toBe(count * 6);
      replacement = acquireBroker(params, openAIRealtimeHost);
      expect(replacement).not.toBe(disabledReplacement);
      failHangup = false;
      await releaseBroker(disabledReplacement);
      expect(hangups).toBe(count * 7);
      expect(acquireBroker(params, openAIRealtimeHost)).toBe(replacement);
      await expect(reserveNext(replacement)).resolves.toMatchObject({ transport: "webrtc" });
      await releaseBroker(old);
      expect(acquireBroker(params, openAIRealtimeHost)).toBe(replacement);
    } finally {
      failHangup = false;
      await releaseBroker(old);
      if (replacement) {
        await releaseBroker(replacement);
      }
    }
  });
});

describe("plugin reload generation binding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const pluginInstanceUnavailable = () => {
    const error = new Error("Plugin openai was reloaded or disabled; use its current tools.");
    error.name = "PluginInstanceUnavailableError";
    return error;
  };

  const retiredHostContext = (retiredHeaders?: () => void): typeof openAIRealtimeHost => {
    const retired: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(openAIRealtimeHost)) {
      retired[key] =
        typeof value === "function"
          ? key === "resolveProviderRequestHeaders" && retiredHeaders
            ? retiredHeaders
            : () => {
                throw pluginInstanceUnavailable();
              }
          : value;
    }
    return retired as typeof openAIRealtimeHost;
  };

  const postOfferThrough = async (
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean,
    token: string,
  ) => {
    const response = createResponseHarness();
    await handler(createRequest({ token, body: AUDIO_ONLY_SDP }), response.res);
    return response;
  };

  it("binds new browser offers to the serving plugin generation after a reload", async () => {
    const servingHeaders = vi.fn(openAIRealtimeHost.resolveProviderRequestHeaders);
    const servingContext = {
      ...openAIRealtimeHost,
      resolveProviderRequestHeaders: servingHeaders,
    };
    const retiredHeaders = vi.fn(() => {
      throw pluginInstanceUnavailable();
    });
    const params = { getConfig: () => undefined, logger: { debug: vi.fn(), warn: vi.fn() } };
    vi.stubGlobal(
      "fetch",
      retirementFetch(() => new Response(null, { status: 204 })),
    );
    const first = acquireBroker(params, retiredHostContext(retiredHeaders));
    try {
      // plugins reload openai re-registers the offer route from the new generation.
      const second = acquireBroker(params, servingContext);
      expect(second).toBe(first);
      const reloadHandler = second.bindHandler(servingContext);
      const reservation = await reserveGaSession(second, () => retirementBridge());
      const response = await postOfferThrough(reloadHandler, reservation.clientSecret);
      expect(response.res.statusCode).toBe(201);
      expect(servingHeaders).toHaveBeenCalled();
      expect(retiredHeaders).not.toHaveBeenCalled();
    } finally {
      await releaseBroker(first);
    }
  });

  it("keeps the previous generation serving when a reload registration is discarded", async () => {
    const servingHeaders = vi.fn(openAIRealtimeHost.resolveProviderRequestHeaders);
    const servingContext = {
      ...openAIRealtimeHost,
      resolveProviderRequestHeaders: servingHeaders,
    };
    const params = { getConfig: () => undefined, logger: { debug: vi.fn(), warn: vi.fn() } };
    vi.stubGlobal(
      "fetch",
      retirementFetch(() => new Response(null, { status: 204 })),
    );
    const first = acquireBroker(params, servingContext);
    try {
      const servingHandler = first.bindHandler(servingContext);
      // A refused reload's registration ran far enough to bind its own generation
      // before being discarded; that binding must not affect live offers.
      const discardedHandler = first.bindHandler(retiredHostContext());
      const reservation = await reserveGaSession(first, () => retirementBridge());
      const response = await postOfferThrough(servingHandler, reservation.clientSecret);
      expect(response.res.statusCode).toBe(201);
      expect(servingHeaders).toHaveBeenCalledOnce();

      const discardedReservation = await reserveGaSession(first, () => retirementBridge());
      const discardedResponse = await postOfferThrough(
        discardedHandler,
        discardedReservation.clientSecret,
      );
      expect(discardedResponse.res.statusCode).toBe(502);
      expect(servingHeaders).toHaveBeenCalledOnce();
    } finally {
      await releaseBroker(first);
    }
  });
});
