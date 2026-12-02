import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { ensureManagedLlamaServerForChat } from "./src/managed-server.js";

const launches = vi.hoisted(() => [] as AbortSignal[]);
vi.mock("node:child_process", async (get) => ({
  ...(await get<object>()),
  execFile: (_file: string, _args: string[], options: { signal: AbortSignal }) => {
    launches.push(options.signal);
    return { kill: () => true };
  },
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);

// The service's first lookup starts no probe, or one for another launch context. A chat request
// then starts a probe, which the retiring Gateway service must end too.
it.each([
  { scenario: "restored working directory", probes: 1 },
  { scenario: "retargeted working directory link", probes: 2 },
  { scenario: "model outside an empty inventory", probes: 1 },
])(
  "retiring the Gateway service ends a probe that a request started ($scenario)",
  async ({ scenario, probes }) => {
    launches.length = 0;
    const root = dirs.make("probe-lifetime-");
    const cwd = path.join(root, "service");
    const command = path.join(root, "fixture");
    const modelPath = path.join(root, "chat.gguf");
    await fs.writeFile(command, "non-executable mocked fixture");
    await fs.writeFile(modelPath, "GGUF");
    if (scenario === "retargeted working directory link") {
      await fs.mkdir(path.join(root, "release1"));
      await fs.mkdir(path.join(root, "release2"));
      await fs.symlink("release1", cwd);
    } else if (scenario === "model outside an empty inventory") {
      await fs.mkdir(cwd);
    }
    const provider = {
      baseUrl: "http://127.0.0.1:31975/v1",
      params: { modelCacheDir: root },
      localService: { command, cwd, args: ["--models-preset", path.join(root, "models.ini")] },
      models: scenario === "model outside an empty inventory" ? [] : [{ id: "chat" }],
    };
    const services: OpenClawPluginService[] = [];
    plugin.register(
      createTestPluginApi({ registerService: (service) => services.push(service as never) }),
    );
    const owner = new AbortController();
    const checked = vi.spyOn(provider.models, "map");
    try {
      const registered = services.find((service) => service.id === "llama-cpp-load-mode-probe");
      expect(registered).toBeDefined();
      void registered?.start({
        config: { models: { providers: { "llama-cpp": provider } } },
        scheduler: { signal: owner.signal },
      } as never);
      await vi.waitFor(() => expect(checked).toHaveBeenCalled());
      if (scenario === "restored working directory") {
        await fs.mkdir(cwd);
      }
      if (scenario === "retargeted working directory link") {
        await fs.symlink("release2", path.join(root, "next"));
        await fs.rename(path.join(root, "next"), cwd);
      }
      await ensureManagedLlamaServerForChat({
        provider,
        model: { id: "chat", params: { modelPath } },
      } as never);
      expect(launches).toHaveLength(probes);
      owner.abort();
      expect(launches.map((signal) => signal.aborted)).toEqual(launches.map(() => true));
    } finally {
      checked.mockRestore();
    }
  },
);
