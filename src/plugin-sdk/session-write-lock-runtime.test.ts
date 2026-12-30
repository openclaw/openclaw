import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../packages/normalization-core/src/timeout-defaults.js";
import {
  acquireSessionWriteLock,
  resolveSessionWriteLockAcquireTimeoutMs,
  resolveSessionWriteLockOptions,
} from "./session-write-lock-runtime.js";

describe("Plugin SDK session write-lock compatibility stubs", () => {
  it("returns an inert owned handle for legacy file and session-key calls", async () => {
    const fileLock = await acquireSessionWriteLock({
      sessionFile: "/retired/session.jsonl",
      targetKind: "file",
    });
    const sessionLock = await acquireSessionWriteLock({
      sessionFile: "agent:main:main",
      targetKind: "session-key",
      signal: AbortSignal.abort(),
    });

    for (const lock of [fileLock, sessionLock]) {
      expect(() => lock.assertOwned()).not.toThrow();
      await expect(lock.release()).resolves.toBeUndefined();
      expect(() => lock.assertOwned()).not.toThrow();
      await expect(lock.release()).resolves.toBeUndefined();
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setRuntimeTimeoutDefaults(undefined);
  });

  it.each(["no override", "explicit config", "caller env", "process env", "installed map"])(
    "retains the historical resolver defaults with %s",
    (source) => {
      const timeouts = { "plugin-sdk.session-write-lock.acquire": 250 };
      const config = source === "explicit config" ? { timeouts } : undefined;
      const env =
        source === "caller env"
          ? {
              OPENCLAW_TIMEOUTS: JSON.stringify(timeouts),
              OPENCLAW_SESSION_WRITE_LOCK_ACQUIRE_TIMEOUT_MS: "1",
              OPENCLAW_SESSION_WRITE_LOCK_STALE_MS: "1",
              OPENCLAW_SESSION_WRITE_LOCK_MAX_HOLD_MS: "1",
            }
          : undefined;
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        source === "process env" ? JSON.stringify(timeouts) : undefined,
      );
      setRuntimeTimeoutDefaults(source === "installed map" ? timeouts : undefined);

      expect({
        acquireTimeoutMs: resolveSessionWriteLockAcquireTimeoutMs(config, env),
        options: resolveSessionWriteLockOptions(config, { env, maxHoldMsFallback: 1 }),
      }).toEqual({
        acquireTimeoutMs: 60_000,
        options: { timeoutMs: 60_000, staleMs: 1_800_000, maxHoldMs: 300_000 },
      });
    },
  );
});
