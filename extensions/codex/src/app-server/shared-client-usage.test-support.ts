import { expect, it, vi } from "vitest";
import { prepareCodexAppServerAuthBinding } from "./auth-binding.js";
import { resolveCodexAppServerAuthProfileStore } from "./auth-profile.js";
import { CodexAppServerClient } from "./client.js";
import type { JsonObject } from "./protocol.js";
import { readRecentCodexRateLimits, rememberCodexRateLimitsRead } from "./rate-limit-cache.js";
import { resolveCodexUsageLimitResetAtMs } from "./rate-limits.js";
import { readCodexAppServerUsage } from "./request.js";
import { createStartOptions } from "./shared-client-start.test-support.js";
import {
  getSharedCodexAppServerClient,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import { createClientHarness, createCodexTestOAuthProfile } from "./test-support.js";
import { CODEX_APP_SERVER_VERSION, MIN_SUPPORTED_CODEX_APP_SERVER_VERSION } from "./version.js";

export function registerSharedClientUsageTests() {
  it.each([
    ["fresh", 0, 60_000],
    ["configured", 90_000, 120_000],
    ["rolling only", 0, 60_000],
    ["rolling compact", 0, 60_000],
    ["rolling detailed", 0, 60_000],
    ["refresh fails", 0, 60_000],
    ["refresh times out", 0, 60_000],
    ["account read", 0, 60_000],
    ["stale", 60_000, 60_000],
    ["disabled", 0, 0],
    ["account", 0, 60_000],
    ["profile", 0, 60_000],
    ["agent", 0, 60_000],
    ["config", 0, 60_000],
    ["retired", 0, 60_000],
  ] as const)(
    "reads usage from a matching live subscription only when its cache is fresh: %s",
    async (scenario, age, cacheTtlMs) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
      const refreshTimesOut = scenario === "refresh times out";
      const fallsBackToRolling = scenario === "refresh fails" || refreshTimesOut;
      const modernServer = scenario === "rolling compact" || scenario === "rolling detailed";
      const includeResetCreditDetails = scenario === "rolling detailed";
      const refreshesLive = scenario === "rolling only" || modernServer || fallsBackToRolling;
      const requireResetCredits = refreshesLive || scenario === "account read";
      const inventory: JsonObject =
        scenario === "rolling detailed"
          ? { availableCount: 1, credits: [{ id: "reset-1", expiresAt: 1_900_000_000 }] }
          : { availableCount: 0 };
      const readSent = Promise.withResolvers<void>();
      const makeUsageClient = (pooled: boolean) =>
        createClientHarness({
          onWrite: (line, send) => {
            const { id, method, params } = JSON.parse(line);
            if (method === "account/rateLimits/read") {
              if (!modernServer && params != null) {
                send({ id, error: { code: -32602, message: "Unexpected params" } });
                return;
              }
              if (pooled && refreshTimesOut) {
                readSent.resolve();
                return;
              }
              if (pooled && scenario === "refresh fails") {
                send({ id, error: { code: -32603, message: "Unavailable quota" } });
                return;
              }
            }
            const responses: Record<string, unknown> = {
              initialize: {
                userAgent: `codex-cli/${modernServer ? CODEX_APP_SERVER_VERSION : MIN_SUPPORTED_CODEX_APP_SERVER_VERSION}`,
              },
              "account/rateLimits/read": {
                ordinaryUsageAllowed: null,
                rateLimits: { primary: { usedPercent: 80 } },
                rateLimitResetCredits: inventory,
              },
              "account/read": { account: null },
            };
            if (Object.hasOwn(responses, method)) {
              send({ id, result: responses[method] });
            }
          },
        });
      const live = makeUsageClient(true);
      const isolated = makeUsageClient(false);
      const start = vi
        .spyOn(CodexAppServerClient, "start")
        .mockResolvedValueOnce(live.client)
        .mockResolvedValueOnce(isolated.client);
      const profileId = "openai:usage";
      const credential = {
        ...createCodexTestOAuthProfile("account-usage"),
        expires: 999_999_999,
      };
      const store = {
        version: 1 as const,
        profiles: { [profileId]: credential, "openai:another": { ...credential } },
      };
      vi.mocked(resolveCodexAppServerAuthProfileStore).mockResolvedValue(store);
      const agentDir = "/tmp/openclaw-agent";
      const startOptions = createStartOptions();
      const binding = await prepareCodexAppServerAuthBinding({
        authProfileId: profileId,
        authProfileStore: store,
        agentDir,
        config: {},
      });
      await getSharedCodexAppServerClient({
        startOptions,
        agentDir,
        timeoutMs: 1_000,
        preparedAuth: { kind: "profile", profileId, store },
        authRequirement: "subscription",
        authBindingFingerprint: binding?.fingerprint,
      });
      if (scenario === "account read") {
        rememberCodexRateLimitsRead(live.client, {
          rateLimits: { primary: { usedPercent: 10 } },
          rateLimitResetCredits: inventory,
        });
      }
      const observed = new Promise<void>((resolve) => {
        live.client.addNotificationHandler(() => resolve());
      });
      live.send({
        method: "account/rateLimits/updated",
        params: { rateLimits: { primary: { usedPercent: 25 } } },
      });
      await observed;
      now.mockReturnValue(100_000 + age);
      if (scenario === "account") {
        credential.accountId = "another-account";
      }
      if (scenario === "retired") {
        retireSharedCodexAppServerClientIfCurrent(live.client);
      }
      const options = {
        timeoutMs: 1_000,
        agentDir: scenario === "agent" ? "/tmp/another-agent" : agentDir,
        authProfileId: scenario === "profile" ? "openai:another" : profileId,
        startOptions:
          scenario === "config"
            ? { ...startOptions, args: ["app-server", "-c", "different=true"] }
            : startOptions,
        config: { models: { usage: { cacheTtlMs } } },
        ...(requireResetCredits ? { requireResetCredits } : {}),
        ...(includeResetCreditDetails ? { includeResetCreditDetails } : {}),
      };
      if (refreshTimesOut) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      const pending = readCodexAppServerUsage(options);
      if (refreshTimesOut) {
        try {
          await Promise.race([readSent.promise, pending]);
          await vi.advanceTimersByTimeAsync(options.timeoutMs);
          await pending;
        } finally {
          vi.useRealTimers();
        }
      }
      const result = await pending;
      const cacheHit =
        scenario === "fresh" ||
        scenario === "configured" ||
        scenario === "account read" ||
        scenario === "rolling only" ||
        scenario === "rolling compact" ||
        fallsBackToRolling;
      expect(result.rateLimits).toMatchObject({
        rateLimits: { primary: { usedPercent: cacheHit ? 25 : 80 } },
      });
      expect(start).toHaveBeenCalledTimes(cacheHit || refreshesLive ? 1 : 2);
      if (requireResetCredits && !fallsBackToRolling) {
        expect(result.rateLimits).toHaveProperty("rateLimitResetCredits", inventory);
      }
      if (
        scenario === "rolling only" ||
        scenario === "rolling compact" ||
        scenario === "rolling detailed"
      ) {
        await expect(readCodexAppServerUsage(options)).resolves.toEqual(result);
        expect(start).toHaveBeenCalledOnce();
        const futureReset = Math.floor(Date.now() / 1000) + 3600;
        const turnObserved = new Promise<void>((resolve) => {
          live.client.addNotificationHandler(() => resolve());
        });
        live.send({
          method: "account/rateLimits/updated",
          params: { rateLimits: { primary: { usedPercent: 100, resetsAt: futureReset } } },
        });
        await turnObserved;
        expect(resolveCodexUsageLimitResetAtMs(readRecentCodexRateLimits(live.client))).toBe(
          futureReset * 1000,
        );
      }
      const readRequests = (writes: string[]) =>
        writes
          .map((line) => JSON.parse(line))
          .filter(({ method }) => method === "account/rateLimits/read");
      const expectedLiveRead =
        scenario === "rolling compact"
          ? [
              {
                id: expect.any(Number),
                method: "account/rateLimits/read",
                params: { excludeResetCreditDetails: true },
              },
            ]
          : [{ id: expect.any(Number), method: "account/rateLimits/read" }];
      expect(readRequests(live.writes)).toStrictEqual(refreshesLive ? expectedLiveRead : []);
      expect(readRequests(isolated.writes)).toStrictEqual(
        !cacheHit && !refreshesLive
          ? [{ id: expect.any(Number), method: "account/rateLimits/read" }]
          : [],
      );
      isolated.client.close();
    },
  );
}
