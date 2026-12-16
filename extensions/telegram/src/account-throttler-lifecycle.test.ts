import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  releaseRotatedTelegramAccountThrottler,
  releaseStoppedTelegramAccountResources,
} from "./account-throttler-lifecycle.js";
import { getOrCreateAccountThrottler } from "./account-throttler.js";
import { setTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
} from "./runtime.test-support.js";

// The runtime snapshot leaves SecretRefs on disabled accounts unresolved (an
// inactive surface), so the retirement scan must not strict-resolve them.
const DISABLED_FILE_REF = { source: "file", provider: "local", id: "/off" } as const;

function config(
  accounts: Record<string, unknown>,
  channel: Record<string, unknown> = {},
): OpenClawConfig {
  return {
    channels: { telegram: { ...channel, accounts } },
    secrets: { providers: { local: { source: "file", path: "/tmp/telegram-secrets.json" } } },
  } as OpenClawConfig;
}

function useRuntimeConfig(cfg: OpenClawConfig) {
  setTelegramRuntime(createPluginRuntimeMock({ config: { current: () => cfg } }));
}

beforeEach(() => resetTelegramAccountThrottlersForTest());
afterEach(() => {
  resetTelegramAccountThrottlersForTest();
  clearTelegramRuntimeForTest();
  delete process.env.TELEGRAM_SHARED_TEST_TOKEN;
});

describe("telegram account throttler retirement with disabled accounts", () => {
  it("stops an account when a disabled account's own SecretRef is unresolved", async () => {
    // `aoff` sorts first, so the scan reaches it before the stopped account.
    useRuntimeConfig(
      config({
        aoff: { enabled: false, botToken: DISABLED_FILE_REF },
        zmain: { botToken: "111:aaaa" },
      }),
    );
    const throttler = getOrCreateAccountThrottler("111:aaaa");

    await expect(
      releaseStoppedTelegramAccountResources({ token: "111:aaaa", accountId: "zmain" }),
    ).resolves.toBeUndefined();
    expect(getOrCreateAccountThrottler("111:aaaa")).toBe(throttler);
  });

  it("stops an account when a disabled account inherits an unresolved channel SecretRef", async () => {
    useRuntimeConfig(
      config(
        {
          default: { botToken: "111:aaaa" },
          middle: { enabled: false },
          zulu: { botToken: "222:zzzz" },
        },
        { botToken: DISABLED_FILE_REF },
      ),
    );
    const throttler = getOrCreateAccountThrottler("222:zzzz");

    await expect(
      releaseStoppedTelegramAccountResources({ token: "222:zzzz", accountId: "zulu" }),
    ).resolves.toBeUndefined();
    expect(getOrCreateAccountThrottler("222:zzzz")).toBe(throttler);
  });

  it("keeps a throttler whose token a disabled account still holds through an env SecretRef", async () => {
    process.env.TELEGRAM_SHARED_TEST_TOKEN = "111:shared";
    const envRef = { source: "env", provider: "default", id: "TELEGRAM_SHARED_TEST_TOKEN" };
    const prevCfg = config({
      a: { botToken: "111:shared" },
      off: { enabled: false, botToken: envRef },
    });
    const nextCfg = config({
      a: { botToken: "999:new" },
      off: { enabled: false, botToken: envRef },
    });
    const throttler = getOrCreateAccountThrottler("111:shared");

    await expect(releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, "a")).resolves.toBe(true);
    expect(getOrCreateAccountThrottler("111:shared")).toBe(throttler);
  });
});
