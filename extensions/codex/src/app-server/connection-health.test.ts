import { fileURLToPath } from "node:url";
import type { OpenClawPluginServiceContextV2 } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { readCodexConfigEntry } from "./config-parsing.js";
import { createCodexAppServerConnectionHealthService } from "./connection-health.js";
import { createClientHarness } from "./test-support.js";

const lease = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }));
// mock-isolation: The fixture owns client leases; never acquire the process-shared client.
vi.mock("./shared-client.js", () => ({
  getLeasedSharedCodexAppServerClient: lease.acquire,
  releaseLeasedSharedCodexAppServerClient: lease.release,
}));

let stopService: (() => void | Promise<void>) | undefined;
let plugin: Awaited<ReturnType<typeof loadPluginInstanceForTest>>;
const clients: ReturnType<typeof createClientHarness>["client"][] = [];

beforeAll(async () => {
  // Complete lazy-module fixture preparation before measuring connection and retry behavior.
  await Promise.all([import("./config-runtime.js"), import("./client.js")]);
  plugin = await loadPluginInstanceForTest({
    pluginId: "codex",
    config: {
      plugins: {
        allow: ["codex"],
        load: { paths: [fileURLToPath(new URL("../../", import.meta.url))] },
        entries: { codex: { enabled: true } },
      },
    },
  });
});

afterAll(() => plugin?.dispose());

afterEach(async () => {
  try {
    await stopService?.();
  } finally {
    for (const client of clients.splice(0)) {
      client.close();
    }
    stopService = undefined;
    lease.acquire.mockReset();
    lease.release.mockReset();
    vi.useRealTimers();
  }
});

it.each(["handshake failure", "already-closed lease"])(
  "reconnects after %s without starting a model",
  async (reason) => {
    const closed = reason === "already-closed lease";
    const first = createClient();
    const next = createClient();
    if (closed) {
      vi.useFakeTimers();
      first.client.close();
      lease.acquire.mockResolvedValueOnce(first.client);
    } else {
      lease.acquire.mockRejectedValueOnce(new Error("Opening handshake has timed out"));
    }
    lease.acquire.mockResolvedValueOnce(next.client);
    const ctx = await createService();
    if (closed) {
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.logger.error).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalledWith(first.client);
      const appServer = { transport: "websocket", url: "ws://127.0.0.1:39176" };
      ctx.config = configWith({ appServer });
      await vi.advanceTimersByTimeAsync(1_250);
      expect(lease.acquire).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginConfig: expect.objectContaining({ appServer }) }),
      );
    } else {
      await vi.waitFor(() => expect(ctx.logger.info).toHaveBeenCalledOnce(), { timeout: 3_000 });
    }
    expect(lease.acquire).toHaveBeenCalledTimes(2);
    expect(ctx.logger.info).toHaveBeenCalledTimes(closed ? 2 : 1);
    expect(first.writes).toEqual([]);
    expect(next.writes).toEqual([]);
    await stopService?.();
    expect(lease.release).toHaveBeenCalledTimes(closed ? 2 : 1);
  },
);

it.each([
  { reason: "HTTP 403", error: "Unexpected server response: 403", calls: 1 },
  { reason: "invalid configuration", error: undefined, calls: 0 },
])("does not retry $reason", async ({ error, calls }) => {
  if (error) {
    lease.acquire.mockRejectedValueOnce(new Error(error));
  }
  const ctx = await createService(error ? undefined : { appServer: { transport: "websocket" } });
  await vi.waitFor(() => {
    expect(ctx.logger.error).toHaveBeenCalledWith(
      expect.stringContaining(error ?? "configuration is invalid"),
    );
  });
  expect(lease.acquire).toHaveBeenCalledTimes(calls);
  await stopService?.();
  expect(lease.release).not.toHaveBeenCalled();
});
function createClient() {
  const harness = createClientHarness();
  clients.push(harness.client);
  return harness;
}

function configWith(config: Record<string, unknown>) {
  return { plugins: { entries: { codex: { enabled: true, config } } } };
}

async function createService(
  pluginConfig: Record<string, unknown> = {
    appServer: { transport: "websocket", url: "ws://127.0.0.1:39175" },
  },
) {
  const scheduler = createTestPluginServiceScheduler();
  const ctx: OpenClawPluginServiceContextV2 = {
    scheduler: {
      ...scheduler,
      schedule: (job) => scheduler.schedule({ ...job, run: () => plugin.run(job.run) }),
    },
    config: configWith(pluginConfig),
    stateDir: "/tmp/openclaw-codex-connection-health-test",
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const service = createCodexAppServerConnectionHealthService({
    getPluginConfig: () => readCodexConfigEntry(ctx.config),
    getRuntimeConfig: () => ctx.config,
  });
  stopService = async () => {
    scheduler.beginClose();
    await service.stop?.(ctx);
    await scheduler.stop();
  };
  await plugin.run(() => service.start(ctx));
  return ctx;
}
