import fs from "node:fs";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { inspectNativeModelCatalog } from "./harness-catalog.js";
import { createAcpAgentHarness } from "./harness.js";

vi.mock("./harness-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-catalog.js")>()),
  inspectNativeModelCatalog: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const catalogInput = {
  config: {},
  agentId: "main",
  agentDir: "/agent",
  workspaceDir: "/workspace",
  configuredModelRefs: [],
};

afterEach(() => {
  vi.mocked(inspectNativeModelCatalog).mockReset();
  vi.unstubAllEnvs();
});

function createHarness(agent: "vibe" | "antigravity", pluginConfig: Record<string, unknown>) {
  return createAcpAgentHarness({
    agent,
    label: agent,
    isEnabled: () => true,
    shutdown: () => {},
    api: createTestPluginApi({
      id: "acpx",
      pluginConfig,
      runtime: createPluginRuntimeMock(),
    }),
    getRuntime: async () => {
      throw new Error("catalog inspection must not start a runtime");
    },
  });
}

it("reports a Vibe sign-in failure only for the Vibe runtime", async () => {
  vi.mocked(inspectNativeModelCatalog).mockRejectedValueOnce(
    Object.assign(new Error("Authentication required"), { name: "RequestError", code: -32000 }),
  );
  const harness = createHarness("vibe", { agents: { vibe: { command: process.execPath } } });

  await expect(harness.loadModelCatalog?.(catalogInput)).resolves.toEqual({
    entries: [],
    outcomes: [{ provider: "acp-vibe", status: "auth-rejected", rejectionScope: "catalog" }],
  });
});

it.each([
  ["disabled", false, process.execPath, false],
  ["not installed", true, path.join(process.execPath, "missing-executable"), false],
  ["enabled and installed", true, process.execPath, true],
] as const)(
  "checks catalog availability when %s without running the CLI",
  (_, enabled, command, expected) => {
    const harness = createAcpAgentHarness({
      agent: "vibe",
      label: "Mistral Vibe",
      isEnabled: () => enabled,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { vibe: { command } } },
        runtime: createPluginRuntimeMock(),
      }),
      getRuntime: async () => {
        throw new Error("availability checks must not start a runtime");
      },
    });
    expect(harness.isModelCatalogRuntimeAvailable?.()).toBe(expected);
  },
);

it.skipIf(process.platform === "win32").each(["missing", "fallback", "configured"] as const)(
  "retries a missing Antigravity launch and keeps a working launch (%s)",
  async (initial) => {
    const dir = fs.realpathSync(tempDirs.make("openclaw-acpx-catalog-refresh-"));
    vi.stubEnv("PATH", dir);
    const writeExecutable = (name: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
      return file;
    };
    const existing = initial === "missing" ? undefined : writeExecutable("agy_acp_server.par");
    const harness = createHarness(
      "antigravity",
      initial === "configured" ? { agents: { antigravity: { command: existing } } } : {},
    );
    const entries = [{ provider: "acp-antigravity", id: "fixture-model", name: "Fixture Model" }];
    const inspect = vi.mocked(inspectNativeModelCatalog).mockResolvedValue(entries);
    const input = { ...catalogInput, workspaceDir: dir };

    await expect(harness.loadModelCatalog?.(input)).resolves.toMatchObject({
      entries: initial === "missing" ? [] : entries,
    });
    inspect.mockClear();
    const agy = writeExecutable("agy");

    await expect(harness.loadModelCatalog?.(input)).resolves.toMatchObject({
      entries,
      outcomes: [{ provider: "acp-antigravity", status: "ready" }],
    });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(
      "antigravity",
      expect.objectContaining({
        agentCommand:
          initial === "missing"
            ? [agy, "acp"]
            : initial === "fallback" && process.platform === "linux"
              ? [existing, "--uid="]
              : [existing],
      }),
      expect.any(Function),
    );
  },
);
