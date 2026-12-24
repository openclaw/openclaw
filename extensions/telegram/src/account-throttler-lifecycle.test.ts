import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  releaseRemovedTelegramAccountThrottler,
  releaseRotatedTelegramAccountThrottler,
  releaseStoppedTelegramAccountResources,
} from "./account-throttler-lifecycle.js";
import { getOrCreateAccountThrottler, releaseAccountThrottler } from "./account-throttler.js";
import { setTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramAccountThrottlersForTest,
} from "./runtime.test-support.js";

// A disabled account keeps a non-env SecretRef for its botToken. Disabled
// accounts are inactive surfaces, so that ref is intentionally absent from the
// runtime snapshot; strict resolution throws. The retirement scan resolves every
// sibling account's token, so a disabled account whose ref throws interrupts an
// enabled sibling's stop/rotation, and a Telegram hot restart escalates to a full
// Gateway restart (#213571, regression of #171367). These cases visit the disabled
// account before the matching token, exercising the real stop/rotation/removal
// hook that a disabled-account credential fix must keep from throwing.
const DISABLED_REF = { source: "file", provider: "local", id: "/off" } as const;

function config(
  accounts: Record<string, unknown>,
  channelDefaults: Record<string, unknown> = {},
): OpenClawConfig {
  return {
    channels: { telegram: { ...channelDefaults, accounts } },
    secrets: { providers: { local: { source: "file", path: "/tmp/telegram-secrets.json" } } },
  } as OpenClawConfig;
}

const ownedTokens = ["111:aaaa", "222:zzzz", "111:shared", "222:bbbb", "333:cccc", "444:dddd"];

beforeEach(() => {
  resetTelegramAccountThrottlersForTest();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
});
afterEach(async () => {
  try {
    await Promise.all(ownedTokens.map((token) => releaseAccountThrottler(token)));
  } finally {
    resetTelegramAccountThrottlersForTest();
    clearTelegramRuntimeForTest();
    vi.unstubAllEnvs();
  }
});

describe("telegram account retirement skips disabled credentials", () => {
  it("rotates an enabled account without resolving a disabled sibling's SecretRef", async () => {
    const prevCfg = config({
      default: { botToken: "111:aaaa" },
      b: { botToken: "222:bbbb" },
      off: { enabled: false, botToken: DISABLED_REF },
    });
    const nextCfg = config({
      default: { botToken: "111:aaaa" },
      b: { botToken: "333:cccc" },
      off: { enabled: false, botToken: DISABLED_REF },
    });

    // Hold the old token's throttler so the retirement path has work to do.
    const previousThrottler = getOrCreateAccountThrottler("222:bbbb");

    await expect(releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, "b")).resolves.toBe(true);
    // The rotated-out token is no longer configured, so its throttler is retired.
    expect(getOrCreateAccountThrottler("222:bbbb")).not.toBe(previousThrottler);
  });

  it("stops an account without resolving a disabled sibling's SecretRef", async () => {
    // The stopped account keeps its token configured (manual stops keep the
    // limiter). `aoff` sorts before `zmain`, so the retirement scan reaches the
    // disabled account first and would resolve its SecretRef on the old code.
    const cfg = config({
      aoff: { enabled: false, botToken: DISABLED_REF },
      zmain: { botToken: "111:aaaa" },
    });
    setTelegramRuntime(createPluginRuntimeMock({ config: { current: () => cfg } }));
    const stoppedThrottler = getOrCreateAccountThrottler("111:aaaa");

    await expect(
      releaseStoppedTelegramAccountResources({ token: "111:aaaa", accountId: "zmain" }),
    ).resolves.toBeUndefined();
    // The token stays configured by the stopped account, so its limiter is kept.
    expect(getOrCreateAccountThrottler("111:aaaa")).toBe(stoppedThrottler);
  });

  it("stops an account when a disabled sibling inherits the channel-level SecretRef", async () => {
    // `middle` has no botToken of its own, so it falls back to the unresolved
    // channels.telegram.botToken; the scan reaches it before `zulu`.
    const cfg = config(
      {
        default: { botToken: "111:aaaa" },
        middle: { enabled: false },
        zulu: { botToken: "222:zzzz" },
      },
      { botToken: DISABLED_REF },
    );
    setTelegramRuntime(createPluginRuntimeMock({ config: { current: () => cfg } }));
    const stoppedThrottler = getOrCreateAccountThrottler("222:zzzz");

    await expect(
      releaseStoppedTelegramAccountResources({ token: "222:zzzz", accountId: "zulu" }),
    ).resolves.toBeUndefined();
    expect(getOrCreateAccountThrottler("222:zzzz")).toBe(stoppedThrottler);
  });

  it("removes an account without resolving another disabled account's SecretRef", async () => {
    const prevCfg = config({
      default: { botToken: "111:aaaa" },
      gone: { botToken: "444:dddd" },
      off: { enabled: false, botToken: DISABLED_REF },
    });
    const removedThrottler = getOrCreateAccountThrottler("444:dddd");

    await expect(releaseRemovedTelegramAccountThrottler(prevCfg, "gone")).resolves.toBe(true);
    expect(getOrCreateAccountThrottler("444:dddd")).not.toBe(removedThrottler);
  });

  it("still keeps a token whose enabled sibling shares it", async () => {
    const prevCfg = config({
      a: { botToken: "111:shared" },
      b: { botToken: "111:shared" },
      off: { enabled: false, botToken: DISABLED_REF },
    });
    const nextCfg = config({
      a: { botToken: "999:new" },
      b: { botToken: "111:shared" },
      off: { enabled: false, botToken: DISABLED_REF },
    });
    const sharedThrottler = getOrCreateAccountThrottler("111:shared");

    await expect(releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, "a")).resolves.toBe(true);
    // Enabled sibling `b` still uses the token, so its throttler is retained.
    expect(getOrCreateAccountThrottler("111:shared")).toBe(sharedThrottler);
  });

  it.each([false, true])(
    "retains a disabled account's env token only when its provider permits it: %s",
    async (permitted) => {
      vi.stubEnv("TELEGRAM_SHARED_TEST_TOKEN", "111:shared");
      const envRef = {
        source: "env",
        provider: "retired",
        id: "TELEGRAM_SHARED_TEST_TOKEN",
      } as const;
      const prevCfg = config({
        a: { botToken: "111:shared" },
        off: { enabled: false, botToken: envRef },
      });
      const nextCfg = config({
        a: { botToken: "999:new" },
        off: { enabled: false, botToken: envRef },
      });
      for (const cfg of [prevCfg, nextCfg]) {
        cfg.secrets = {
          providers: {
            retired: {
              source: "env",
              allowlist: permitted ? ["TELEGRAM_SHARED_TEST_TOKEN"] : ["OTHER_TOKEN"],
            },
          },
        };
      }
      const throttler = getOrCreateAccountThrottler("111:shared");

      await expect(releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, "a")).resolves.toBe(
        true,
      );
      const current = getOrCreateAccountThrottler("111:shared");
      if (permitted) {
        expect(current).toBe(throttler);
      } else {
        expect(current).not.toBe(throttler);
      }
    },
  );

  it.each(["own", "inherited"] as const)(
    "stops an account beside a disabled %s denied env reference",
    async (source) => {
      vi.stubEnv("TELEGRAM_SHARED_TEST_TOKEN", "111:shared");
      const envRef = {
        source: "env",
        provider: "retired",
        id: "TELEGRAM_SHARED_TEST_TOKEN",
      } as const;
      const cfg =
        source === "own"
          ? config({ aoff: { enabled: false, botToken: envRef }, zmain: { botToken: "111:aaaa" } })
          : config(
              {
                default: { botToken: "111:aaaa" },
                middle: { enabled: false },
                zulu: { botToken: "222:zzzz" },
              },
              { botToken: envRef },
            );
      cfg.secrets = { providers: { retired: { source: "env", allowlist: ["OTHER_TOKEN"] } } };
      setTelegramRuntime(createPluginRuntimeMock({ config: { current: () => cfg } }));
      const token = source === "own" ? "111:aaaa" : "222:zzzz";
      const accountId = source === "own" ? "zmain" : "zulu";
      const throttler = getOrCreateAccountThrottler(token);

      await expect(
        releaseStoppedTelegramAccountResources({ token, accountId }),
      ).resolves.toBeUndefined();
      expect(getOrCreateAccountThrottler(token)).toBe(throttler);
    },
  );
});

describe("telegram account retirement with a stored token", () => {
  const STORED_REF = { source: "store", provider: "default", id: "TELEGRAM_BOT_TOKEN" } as const;

  it("removes an account whose own token is stored", async () => {
    const prevCfg = { channels: { telegram: { botToken: STORED_REF } } } as OpenClawConfig;

    await expect(releaseRemovedTelegramAccountThrottler(prevCfg, "default")).resolves.toBe(false);
  });

  it.each(["removes", "stops"] as const)(
    "%s an account but keeps its limiter while an enabled account's token is unknown",
    async (action) => {
      const token = "444:dddd";
      const work = { botToken: STORED_REF };
      const throttler = getOrCreateAccountThrottler(token);

      if (action === "removes") {
        const prevCfg = config({ gone: { botToken: token }, work });
        await expect(releaseRemovedTelegramAccountThrottler(prevCfg, "gone")).resolves.toBe(false);
      } else {
        const cfg = config({ work });
        setTelegramRuntime(createPluginRuntimeMock({ config: { current: () => cfg } }));
        await releaseStoppedTelegramAccountResources({ token, accountId: "gone" });
      }

      expect(getOrCreateAccountThrottler(token)).toBe(throttler);
    },
  );

  it("disables an account whose token is stored", async () => {
    const prevCfg = config({ work: { botToken: STORED_REF } });
    const nextCfg = config({ work: { enabled: false, botToken: STORED_REF } });

    await expect(releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, "work")).resolves.toBe(
      false,
    );
  });
});
