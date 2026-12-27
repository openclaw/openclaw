import { createRequire } from "node:module";
import { setImmediate as waitForPostFetchCleanup } from "node:timers/promises";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMattermostClient,
  createMattermostDirectChannelWithRetry,
  fetchMattermostMe,
} from "./client.js";

const undiciTimers: { reset: () => void } = createRequire(import.meta.url)(
  "undici/lib/util/timers.js",
);

function expectTimeout(request: Promise<unknown>) {
  return Promise.all([
    expect(request).rejects.toBeInstanceOf(Error),
    expect(request).rejects.toHaveProperty(
      "name",
      expect.stringMatching(/^(AbortError|TimeoutError)$/),
    ),
  ]);
}

const clientDefaults = { botToken: "bot-token", allowPrivateNetwork: true };

async function withHangingServer(
  run: (server: {
    client: ReturnType<typeof createMattermostClient>;
    received: Promise<void>;
  }) => Promise<void>,
  cfg?: Parameters<typeof createMattermostClient>[0]["cfg"],
): Promise<void> {
  const received = Promise.withResolvers<void>();
  await withServer(
    (request) => {
      received.resolve();
      request.resume();
    },
    async (baseUrl) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const client = createMattermostClient({ ...clientDefaults, baseUrl, cfg });
        await run({
          client,
          received: received.promise,
        });
      } finally {
        undiciTimers.reset();
        vi.useRealTimers();
      }
    },
  );
}

describe("Mattermost REST client fetch timeout", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    [false, undefined, 30_000],
    [true, undefined, 30_000],
    [false, 500, 500],
    [false, 65_000, 65_000],
    [false, -1, 30_000],
  ] as const)(
    "rejects a hanging request (caller cancellation: %s, configured: %s)",
    async (cancel, configured, expected) => {
      await withHangingServer(
        async ({ client, received }) => {
          const controller = new AbortController();
          const request = cancel
            ? client.request("/users/me", { signal: controller.signal })
            : fetchMattermostMe(client);
          const settled = vi.fn();
          const outcome = expectTimeout(
            raceWithTimeout(request.finally(settled), expected + 1, () => undefined),
          );
          await Promise.race([received, request]);
          if (cancel) {
            controller.abort();
          } else {
            await vi.advanceTimersByTimeAsync(expected - 1);
            expect(settled).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
          }
          await outcome;
        },
        configured === undefined
          ? {}
          : { timeouts: { "plugin.mattermost.api-request": configured } },
      );
    },
  );

  it("preserves caller cancellation through a guarded response body", async () => {
    const fetchResolved = Promise.withResolvers<void>();
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"id":"partial');
      },
      async (baseUrl) => {
        const guardedFetch = ssrfRuntime.fetchWithSsrFGuard;
        vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async (params) => {
          const result = await guardedFetch(params);
          fetchResolved.resolve();
          return result;
        });
        const client = createMattermostClient({ ...clientDefaults, baseUrl });
        const controller = new AbortController();
        const reason = new Error("caller stopped after headers");
        const request = client.request("/users/me", { signal: controller.signal });

        await fetchResolved.promise;
        await waitForPostFetchCleanup();
        controller.abort(reason);
        await expect(raceWithTimeout(request, 750, () => undefined)).rejects.toBe(reason);
      },
    );
  });

  it.each([
    [500, 60_000],
    [60_000, undefined],
  ] as const)(
    "honors DM creation budget %s and more specific override %s through the REST client",
    async (configured, override) => {
      await withHangingServer(async ({ client, received }) => {
        const request = createMattermostDirectChannelWithRetry(client, ["bot-user", "dm-user"], {
          maxRetries: 0,
          cfg: { timeouts: { "plugin.mattermost.dm-channel-create": configured } },
          timeoutMs: override,
        });
        const settled = vi.fn();
        const outcome = expectTimeout(
          raceWithTimeout(request.finally(settled), 60_002, () => undefined),
        );

        await Promise.race([received, request]);
        await vi.advanceTimersByTimeAsync(30_001);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_001);
        await outcome;
      });
    },
  );
});
