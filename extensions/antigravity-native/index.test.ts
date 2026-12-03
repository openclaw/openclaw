import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./index.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("registers only an explicitly selected native account route", () => {
  const runtime = "antigravity-native";
  const registerAgentHarness = vi.fn<(harness: AgentHarnessV2) => void>();
  const registerProvider = vi.fn<ReturnType<typeof createTestPluginApi>["registerProvider"]>();
  plugin.register(createTestPluginApi({ id: runtime, registerAgentHarness, registerProvider }));
  expect(registerAgentHarness).toHaveBeenCalledTimes(1);
  expect(registerProvider).toHaveBeenCalledOnce();
  expect(registerProvider.mock.lastCall?.[0].auth.map((method) => method.id)).toEqual([
    "oauth-personal",
    "oauth-business",
  ]);
  const harness = registerAgentHarness.mock.calls[0]?.[0];
  expect(harness).toMatchObject({
    id: runtime,
    autoSelection: { providerIds: [] },
    authBootstrap: "harness",
    loadModelCatalog: expect.any(Function),
    executionEnvironment: "host-only",
  });
  expect(harness?.supports({ requestedRuntime: runtime, provider: runtime })).toEqual({
    supported: true,
  });
  expect(
    harness?.supports({
      requestedRuntime: runtime,
      provider: runtime,
      modelProvider: { requestTransportOverrides: "present" },
    }),
  ).toMatchObject({ supported: false });
  expect(harness?.supports({ requestedRuntime: runtime, provider: "google" })).toEqual({
    supported: false,
    reason: expect.stringContaining("explicit native account route"),
  });
  expect(
    harness?.supports({ requestedRuntime: "auto", provider: "google-antigravity" }),
  ).toMatchObject({
    supported: false,
  });
});

it.skipIf(process.platform === "win32")(
  "does not discover or launch an ordinary HOME's Antigravity account",
  async () => {
    const root = tempDirs.make("openclaw-agy-unmanaged-test-");
    const home = join(root, "home");
    const bin = join(root, "bin");
    try {
      await mkdir(home, { mode: 0o700 });
      await mkdir(bin, { mode: 0o700 });
      await writeFile(
        join(bin, "agy"),
        [
          "#!/bin/sh",
          'printf observed > "$HOME/ambient-invocation"',
          'echo \'{"command":{"name":"models","data":{"models":[{"id":"unmanaged-model","label":"Unmanaged model"}]}}}\'',
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", bin);
      const registerAgentHarness = vi.fn<(harness: AgentHarnessV2) => void>();
      plugin.register(createTestPluginApi({ id: "antigravity-native", registerAgentHarness }));
      const harness = registerAgentHarness.mock.calls[0]![0];
      const result = await harness.loadModelCatalog!({
        config: {},
        agentId: "fixture-agent",
        agentDir: join(root, "agent"),
        workspaceDir: join(root, "workspace"),
      });
      expect(await readdir(home)).toEqual([]);
      expect(result).toEqual({
        entries: [],
        outcomes: [{ provider: "antigravity-native", status: "unavailable" }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
