import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { expect, it } from "vitest";
import { MemoryManagerSyncOps } from "./manager-sync-ops.js";

it("clamps oversized batch timeout minutes", () => {
  const batch = { enabled: true, timeoutMinutes: Number.MAX_SAFE_INTEGER };
  const config = MemoryManagerSyncOps.prototype["resolveBatchConfig"].call({
    settings: { remote: { batch } },
  });
  expect(config.timeoutMs).toBe(MAX_TIMER_TIMEOUT_MS);
});
