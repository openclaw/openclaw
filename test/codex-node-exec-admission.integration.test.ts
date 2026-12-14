import fs from "node:fs/promises";
import path from "node:path";
import {
  createPluginRecord,
  createPluginRuntimeMock,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { bundledPluginRoot } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import codexPlugin from "../extensions/codex/index.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../src/config/runtime-snapshot.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { saveExecApprovals } from "../src/infra/exec-approvals-store.test-support.js";
import { invokeRegisteredNodeHostCommand } from "../src/node-host/plugin-node-host.js";
import { loadPluginManifest } from "../src/plugins/manifest.js";
import { createRuntimeTestRegistry } from "../src/plugins/registry-runtime.test-helpers.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../src/state/openclaw-state-db.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const command = "codex.cli.session.resume";
const processRun = vi.hoisted(() => vi.fn<(argv: string[]) => Promise<unknown>>());
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runCommandBuffered: processRun,
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let root: string;

beforeEach(async () => {
  root = tempDirs.make("codex-node-exec-admission-");
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  setRuntimeConfigSnapshot({});
  saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
  processRun.mockReset().mockImplementation(async (argv) => {
    const outputPath = argv[argv.indexOf("--output-last-message") + 1];
    if (!outputPath) {
      throw new Error("missing Codex output path");
    }
    await fs.writeFile(outputPath, "continued");
    return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), termination: "exit" };
  });
  const pluginConfig = { sessionCatalog: { enabled: false } };
  const config = { plugins: { entries: { codex: { enabled: true, config: pluginConfig } } } };
  const registry = createRuntimeTestRegistry(
    createPluginRuntimeMock({ config: { current: () => config } }),
  );
  const manifest = loadPluginManifest(bundledPluginRoot("codex"));
  if (!manifest.ok) {
    throw new Error(manifest.error);
  }
  codexPlugin.register(
    registry.createApi(
      createPluginRecord({
        id: "codex",
        source: path.join(root, "index.js"),
        nativeSessionCatalog: manifest.manifest.setup?.nativeSessionCatalog,
      }),
      { config, pluginConfig },
    ),
  );
  setActivePluginRegistry(registry.registry);
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function resume(sessionKey = "agent:main:chat") {
  return invokeRegisteredNodeHostCommand(
    command,
    JSON.stringify({
      sessionId: "saved-native-session",
      prompt: "continue",
      cwd: root,
    }),
    undefined,
    { sessionKey, sendNodeEvent: async () => undefined },
  );
}

it("uses current node and per-agent policy for every new continuation", async () => {
  const denied: OpenClawConfig[] = [
    { tools: { exec: { mode: "deny" } } },
    { tools: { exec: { mode: "ask" } } },
    { tools: { exec: { security: "allowlist", ask: "off" } } },
    { agents: { entries: { restricted: { tools: { exec: { mode: "deny" } } } } } },
  ];
  for (const config of denied) {
    setRuntimeConfigSnapshot(config);
    await expect(resume("agent:restricted:chat")).rejects.toThrow(
      "execution workflow that supports command approvals",
    );
  }
  expect(processRun).not.toHaveBeenCalled();
  for (const config of [{}, { tools: { exec: { mode: "full" as const } } }]) {
    setRuntimeConfigSnapshot(config);
    await expect(resume()).resolves.toContain('"text":"continued"');
  }
  expect(processRun).toHaveBeenCalledTimes(2);
  setRuntimeConfigSnapshot({ tools: { exec: { mode: "deny" } } });
  await expect(resume()).rejects.toThrow("execution workflow that supports command approvals");
  expect(processRun).toHaveBeenCalledTimes(2);
});

it("honors the node approval store even when config permits Full", async () => {
  saveExecApprovals({ version: 1, defaults: { security: "deny", ask: "off" } });
  await expect(resume()).rejects.toThrow("execution workflow that supports command approvals");
  expect(processRun).not.toHaveBeenCalled();
});

it("applies the admitted launch guard after awaited process setup", async () => {
  const allocate = fs.mkdtemp.bind(fs);
  vi.spyOn(fs, "mkdtemp").mockImplementationOnce(async (prefix, options) => {
    const directory = await allocate(prefix, options);
    setRuntimeConfigSnapshot({ tools: { exec: { mode: "deny" } } });
    return directory;
  });
  await expect(resume()).rejects.toThrow("SYSTEM_RUN_DENIED");
  expect(processRun).not.toHaveBeenCalled();
});
