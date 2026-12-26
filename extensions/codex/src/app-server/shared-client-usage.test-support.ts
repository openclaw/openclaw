import { expect, it, vi } from "vitest";
import { prepareCodexAppServerAuthBinding } from "./auth-binding.js";
import { resolveCodexAppServerAuthProfileStore } from "./auth-profile.js";
import { CodexAppServerClient } from "./client.js";
import { rememberCodexRateLimitsRead } from "./rate-limit-cache.js";
import { readCodexAppServerUsage } from "./request.js";
import { createStartOptions } from "./shared-client-start.test-support.js";
import {
  getSharedCodexAppServerClient,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import { createClientHarness, createCodexTestOAuthProfile } from "./test-support.js";
import { MIN_SUPPORTED_CODEX_APP_SERVER_VERSION } from "./version.js";

export function registerSharedClientUsageTests() {
  it.each([
    ["fresh", 0, 60_000],
    ["configured", 90_000, 120_000],
    ["rolling only", 0, 60_000],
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
      const refreshesLive = scenario === "rolling only" || fallsBackToRolling;
      const requireResetCredits = refreshesLive || scenario === "account read";
      const inventory = { availableCount: 0 };
      const readSent = Promise.withResolvers<void>();
      const makeUsageClient = (pooled: boolean) =>
        createClientHarness({
          onWrite: (line, send) => {
            const { id, method, params } = JSON.parse(line);
            if (method === "account/rateLimits/read") {
              if (params != null) {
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
              initialize: { userAgent: `codex-cli/${MIN_SUPPORTED_CODEX_APP_SERVER_VERSION}` },
              "account/rateLimits/read": {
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
        fallsBackToRolling;
      expect(result.rateLimits).toMatchObject({
        rateLimits: { primary: { usedPercent: cacheHit ? 25 : 80 } },
      });
      expect(start).toHaveBeenCalledTimes(cacheHit || refreshesLive ? 1 : 2);
      if (requireResetCredits && !fallsBackToRolling) {
        expect(result.rateLimits).toHaveProperty("rateLimitResetCredits", inventory);
      }
      if (scenario === "rolling only") {
        await expect(readCodexAppServerUsage(options)).resolves.toEqual(result);
        expect(start).toHaveBeenCalledOnce();
      }
      const readRequests = (writes: string[]) =>
        writes
          .map((line) => JSON.parse(line))
          .filter(({ method }) => method === "account/rateLimits/read");
      const parameterlessRead = [{ id: expect.any(Number), method: "account/rateLimits/read" }];
      expect(readRequests(live.writes)).toStrictEqual(refreshesLive ? parameterlessRead : []);
      expect(readRequests(isolated.writes)).toStrictEqual(
        !cacheHit && !refreshesLive ? parameterlessRead : [],
      );
      isolated.client.close();
    },
  );
}
