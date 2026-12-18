import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { parseRetryAfterHeaderSeconds } from "./retry-after.js";
import { createChannelApiRetryRunner } from "./retry-policy.js";

it(
  "preserves a server retry floor at the HTTP caller boundary",
  { timeout: 10_000 },
  async ({ signal }) => {
    let phase = "control";
    const requests: Array<{ phase: string; atMs: number }> = [];
    const heldRequest = createDeferred();
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        createServer((_request, response) => {
          requests.push({ phase, atMs: performance.now() });
          if (phase === "cancel") {
            heldRequest.resolve();
            return;
          }
          if (phase === "fault") {
            response.writeHead(429, { "Retry-After": "5", Connection: "close" });
            response.end("rate limited");
            return;
          }
          response.writeHead(200, { Connection: "close" });
          response.end("healthy");
        }),
    });
    const url = `http://127.0.0.1:${reservation.claim.port}/resource`;
    const read = async (requestSignal = signal) => {
      const response = await fetch(url, { signal: requestSignal });
      const body = await response.text();
      if (!response.ok) {
        throw Object.assign(new Error(`HTTP ${response.status}`), {
          response: {
            parameters: {
              retry_after: parseRetryAfterHeaderSeconds(response.headers.get("Retry-After")),
            },
          },
        });
      }
      return body;
    };
    const runner = createChannelApiRetryRunner({
      retry: { attempts: 2, minDelayMs: 1, maxDelayMs: 1_000, jitter: 0 },
      shouldRetry: (error) => error instanceof Error && error.message === "HTTP 429",
      strictShouldRetry: true,
    });
    let cancelAckMs = 0;
    try {
      await runQaGatewayFixture(
        async () => {
          await expect(runner(() => read())).resolves.toBe("healthy");
          phase = "fault";
          await expect(runner(() => read())).rejects.toMatchObject({ message: "HTTP 429" });
          phase = "recovered";
          await expect(runner(() => read())).resolves.toBe("healthy");
          const preAborted = runner(() =>
            read(AbortSignal.abort(new Error("fixture cancelled before arrival"))),
          );
          await expect(
            withinTest(
              awaitGateBeforeSettlement(
                createDeferred().promise,
                preAborted,
                "pre-aborted request unexpectedly completed",
              ),
              signal,
            ),
          ).rejects.toMatchObject({ message: "fixture cancelled before arrival" });
          phase = "cancel";
          const controller = new AbortController();
          const cancelled = runner(() => read(AbortSignal.any([signal, controller.signal])));
          try {
            await withinTest(
              awaitGateBeforeSettlement(
                heldRequest.promise,
                cancelled,
                "request settled before reaching the cancellation gate",
              ),
              signal,
            );
            const cancelledAt = performance.now();
            controller.abort(new Error("fixture cancelled"));
            await expect(cancelled).rejects.toMatchObject({ message: "fixture cancelled" });
            cancelAckMs = performance.now() - cancelledAt;
          } finally {
            controller.abort();
            await Promise.allSettled([cancelled]);
          }
          phase = "after-cancel";
          await expect(runner(() => read())).resolves.toBe("healthy");
          expect(cancelAckMs).toBeLessThan(1_000);
          expect(requests.map((request) => request.phase)).toEqual([
            "control",
            "fault",
            "recovered",
            "cancel",
            "after-cancel",
          ]);
        },
        () => reservation.listener.closeAllConnections(),
        reservation.releaseListener,
        reservation.claim.release,
      );
    } finally {
      process.stdout.write(
        `${JSON.stringify({
          proof: "retry-after-http-boundary",
          serverMinimumMs: 5_000,
          retryCapMs: 1_000,
          requests,
          cancelAckMs,
          listenerClosed: !reservation.listener.listening,
        })}\n`,
      );
    }
    expect(reservation.listener.listening).toBe(false);
  },
);
