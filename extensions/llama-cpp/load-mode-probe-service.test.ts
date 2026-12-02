import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ startDirectIoProbe: vi.fn() }));
// mock-isolation: the service's deferred import must settle within the turns these tests count.
vi.mock("./src/direct-io-default.js", () => ({ startDirectIoProbe: mocks.startDirectIoProbe }));

import plugin from "./index.js";

const provider = {
  baseUrl: "http://127.0.0.1:19439/v1",
  models: [],
  localService: { command: "/opt/llama/llama-server", args: ["--models-preset", "/opt/m.ini"] },
};

describe("llama.cpp load mode probe at Gateway start", () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  beforeEach(() => {
    process.on("unhandledRejection", onRejection);
  });
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    rejections.length = 0;
    vi.resetAllMocks();
  });

  async function startService(
    platform: NodeJS.Platform,
    providers: Record<string, unknown>,
    retired?: AbortController,
  ) {
    const services: OpenClawPluginService[] = [];
    plugin.register(
      createTestPluginApi({ registerService: (service) => services.push(service as never) }),
    );
    expect(services.map(({ id }) => id)).toEqual(["llama-cpp-load-mode-probe"]);
    const started = withMockedPlatform(platform, () =>
      services[0]!.start({
        config: { models: { providers } },
        scheduler: retired && { signal: retired.signal },
      } as never),
    );
    // Not awaited by the Gateway: nothing to wait for is returned, and nothing has run yet.
    expect(started).toBeUndefined();
    expect(mocks.startDirectIoProbe).not.toHaveBeenCalled();
    retired?.abort();
    await setImmediate();
    await setImmediate();
    return services[0]!;
  }

  it("begins the probe once for the configured managed provider on Linux", async () => {
    await startService("linux", { "llama-cpp": provider });
    expect(mocks.startDirectIoProbe.mock.calls).toEqual([[provider, undefined]]);
  });

  it("hands the probe the signal that ends with the service", async () => {
    const services: OpenClawPluginService[] = [];
    plugin.register(
      createTestPluginApi({ registerService: (service) => services.push(service as never) }),
    );
    const { signal } = new AbortController();
    await withMockedPlatform("linux", () =>
      services[0]!.start({
        config: { models: { providers: { "llama-cpp": provider } } },
        scheduler: { signal },
      } as never),
    );
    await vi.waitFor(() =>
      expect(mocks.startDirectIoProbe.mock.calls).toEqual([[provider, signal]]),
    );
  });

  it("is restarted by the Gateway when hot reload changes the router command or the models", async () => {
    const service = await startService("linux", { "llama-cpp": provider });
    const changed = ["localService.command", "localService.env.CUDA_VISIBLE_DEVICES", "models"];
    for (const key of changed) {
      const configPath = `models.providers.llama-cpp.${key}`;
      expect(
        service.reload?.configPrefixes?.filter(
          (prefix) => configPath === prefix || configPath.startsWith(`${prefix}.`),
        ),
      ).toHaveLength(1);
    }
  });

  it("begins none when the service is retired before its deferred start runs", async () => {
    await startService("linux", { "llama-cpp": provider }, new AbortController());
    expect(mocks.startDirectIoProbe).not.toHaveBeenCalled();
  });

  it.each([
    { name: "on macOS", platform: "darwin", providers: { "llama-cpp": provider } },
    { name: "on Windows", platform: "win32", providers: { "llama-cpp": provider } },
    {
      name: "for an external server",
      platform: "linux",
      providers: { "llama-cpp": { ...provider, localService: undefined } },
    },
    { name: "without the provider", platform: "linux", providers: {} },
  ] as const)("begins none $name", async ({ platform, providers }) => {
    await startService(platform, providers);
    expect(mocks.startDirectIoProbe).not.toHaveBeenCalled();
  });

  it("leaves no unhandled rejection when the probe cannot be started", async () => {
    mocks.startDirectIoProbe.mockImplementation(() => {
      throw new Error("test launch identity unreadable");
    });
    await startService("linux", { "llama-cpp": provider });
    expect(mocks.startDirectIoProbe).toHaveBeenCalledTimes(1);
    expect(rejections).toEqual([]);
  });
});
