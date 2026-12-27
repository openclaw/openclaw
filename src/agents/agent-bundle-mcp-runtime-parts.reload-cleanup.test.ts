import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { openFixtureReceiptChannel } from "../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { cleanupTempDirs } from "../../test/helpers/temp-dir.js";
import {
  acquireSessionMcpRuntime,
  disposeAllSessionMcpRuntimes,
  refreshSessionMcpRuntimes,
} from "./agent-bundle-mcp-manager-api.js";
import {
  bindSessionMcpRuntimeTestScheduler,
  createSessionMcpRuntimeManager,
  makeManagerRuntime,
  unopenedMcpConfig,
} from "./agent-bundle-mcp-manager.test-support.js";
import { createMcpProbeFixture, probeMcpServer } from "./agent-bundle-mcp-probe.test-support.js";
import { sessionMcpRuntimeOwners } from "./agent-bundle-mcp-runtime-owner.js";
import { createSessionMcpRuntimeParts } from "./agent-bundle-mcp-runtime-parts.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { createEnteredGate } from "./entered-gate.test-support.js";

const tempDirs: string[] = [];
const input = {
  sessionId: "private-session",
  sessionKey: "agent:test:private-session",
  workspaceDir: "/workspace",
  cfg: unopenedMcpConfig,
  manifestRegistry: { plugins: [] },
};
const safe = "MCP runtime cleanup unconfirmed; restart the Gateway before retrying.";

afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  cleanupTempDirs(tempDirs);
});

it("counts detached leases and refuses agent deletion until their release", async () => {
  const manager = createSessionMcpRuntimeManager();
  const lease = await manager.acquire(input);
  const remove = () => manager.retireSessionForAgentDeletion(input.sessionId, "test", () => {});
  try {
    await manager.refreshConnections();
    expect(manager.totalActiveLeasesForSession(input.sessionId)).toBeGreaterThan(0);
    await expect(remove()).rejects.toThrow("active MCP leases");
    lease.releaseLease();
    await remove();
    expect(manager.totalActiveLeasesForSession(input.sessionId)).toBe(0);
  } finally {
    lease.releaseLease();
    await manager.disposeAll();
  }
});

it("lets a session archive while a refreshed connection drains its lease", async () => {
  const manager = createSessionMcpRuntimeManager();
  const lease = await manager.acquire(input);
  try {
    await manager.refreshConnections();
    const capture = manager.captureSessionRetirement(input);
    expect(capture).toBeDefined();
    const retirement = capture?.retire(() => {});
    expect(await Promise.race([retirement, nextTurn("blocked")])).toBeUndefined();
    expect(manager.totalActiveLeasesForSession(input.sessionId)).toBeGreaterThan(0);
  } finally {
    lease.releaseLease();
    await manager.disposeAll();
  }
});

it("joins a queued refresh's physical close on shutdown", async () => {
  const creating = createEnteredGate();
  const closing = createEnteredGate();
  const manager = createSessionMcpRuntimeManager({
    createRuntime: async (params) => {
      await creating.wait();
      const runtime = createSessionMcpRuntime(params);
      const join = runtime.joinCleanup;
      runtime.joinCleanup = async () => {
        await closing.wait();
        await join?.();
      };
      return runtime;
    },
  });
  const acquiring = manager.acquire(input);
  await creating.entered;
  const refresh = manager.refreshConnections();
  let stopped = false;
  const shutdown = manager.disposeAll().then(() => {
    stopped = true;
  });
  creating.release();
  const lease = await acquiring;
  try {
    await refresh;
    lease.releaseLease();
    await closing.entered;
    await nextTurn();
    expect(stopped).toBe(false);
  } finally {
    lease.releaseLease();
    closing.release();
    await shutdown;
  }
});

it("does not time out a repeated refresh while a retired lease is healthy", async () => {
  const manager = createSessionMcpRuntimeManager();
  const lease = await manager.acquire(input);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await manager.refreshConnections();
    const repeated = manager.refreshConnections().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await repeated).toBeUndefined();
  } finally {
    vi.useRealTimers();
    lease.releaseLease();
    await manager.disposeAll();
  }
});

it("reports alpha's failed retirement on config reload while beta survives", async () => {
  const server = unopenedMcpConfig.mcp.servers.fixture;
  const manager = createSessionMcpRuntimeManager({
    createRuntime: async (params) =>
      createSessionMcpRuntimeParts(params, (part) =>
        Object.assign(
          makeManagerRuntime(part, undefined, {
            joinCleanup: async () => {
              if (part.serverName === "alpha") {
                throw new Error(`failed to close ${part.sessionId}`);
              }
            },
          }),
          { pluginOwned: false, resetStartupBackoff: () => {} },
        ),
      ),
  });
  try {
    const cfg = { ...input.cfg, mcp: { servers: { alpha: server, beta: server } } };
    const runtime = await manager.getOrCreate({ ...input, cfg });
    await expect(
      manager.reloadConfig({
        cfg: { ...cfg, mcp: { servers: { beta: server } } },
        manifestRegistry: input.manifestRegistry,
      }),
    ).rejects.toMatchObject({ message: safe });
    expect(sessionMcpRuntimeOwners.get(runtime)?.hasServers()).toBe(true);
  } finally {
    await manager.disposeAll();
  }
});

it.each(["failed", "stalled"])(
  "reports a %s close without exposing the session",
  async (outcome) => {
    const close = Promise.withResolvers<void>();
    const manager = createSessionMcpRuntimeManager({
      createRuntime: async (params) =>
        makeManagerRuntime(params, undefined, {
          joinCleanup: async () => {
            if (outcome === "stalled") {
              await close.promise;
              return;
            }
            throw new Error(`failed to close ${params.sessionId}`);
          },
        }),
    });
    await manager.getOrCreate(input);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = expect(manager.refreshConnections()).rejects.toMatchObject({ message: safe });
      await vi.advanceTimersByTimeAsync(5_000);
      await result;
      close.resolve();
      if (outcome === "failed") {
        await expect(manager.refreshConnections()).rejects.toMatchObject({ message: safe });
      } else {
        await expect(manager.refreshConnections()).resolves.toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
      close.resolve();
      await manager.disposeAll();
    }
  },
);

it("refreshes warm stdio connections while an admitted call finishes on the old transport", async ({
  signal,
}) => {
  await bindSessionMcpRuntimeTestScheduler();
  const receipts = await openFixtureReceiptChannel();
  const { params, config } = await createMcpProbeFixture(tempDirs, receipts.endpoint);
  const probeInput = { ...params, cfg: config() };
  const old = await acquireSessionMcpRuntime(probeInput);
  const warm = await probeMcpServer(old.runtime, "healthy");
  const marker = path.join(params.workspaceDir, "held");
  const pending = probeMcpServer(old.runtime, "healthy", { hold: marker });
  try {
    await withinTest(
      awaitGateBeforeSettlement(receipts.waitFor(marker, "started"), pending, "call did not start"),
      signal,
    );
    await refreshSessionMcpRuntimes();
    const next = await acquireSessionMcpRuntime(probeInput);
    try {
      const fresh = await probeMcpServer(next.runtime, "healthy");
      expect(fresh.label).toBe(warm.label);
      expect(fresh.pid).not.toBe(warm.pid);
      await fs.writeFile(marker, "release");
      expect(await pending).toEqual(warm);
      old.releaseLease();
      expect(await probeMcpServer(next.runtime, "healthy")).toEqual(fresh);
      next.releaseLease();
      await refreshSessionMcpRuntimes();
      expect(() => process.kill(warm.pid, 0)).toThrow();
      expect(() => process.kill(fresh.pid, 0)).toThrow();
    } finally {
      next.releaseLease();
    }
  } finally {
    await fs.writeFile(marker, "release");
    await pending.catch(() => undefined);
    old.releaseLease();
    await receipts.close();
  }
});
