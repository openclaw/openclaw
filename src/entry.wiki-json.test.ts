import { Command } from "commander";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { withConsoleLogsRoutedToStderrForJson } from "./cli/json-output-mode.js";
import { runMainOrRootHelp } from "./entry.js";
import { enableConsoleCapture } from "./logging.js";
import { resetLogger, setLoggerOverride } from "./logging/logger.js";
import { buildPluginApi } from "./plugins/api-builder.js";
import { instrumentPluginInstanceApi } from "./plugins/api-facades.js";
import { PluginInstance } from "./plugins/plugin-instance.js";
import type { OpenClawPluginCliRegistrar } from "./plugins/plugin-registration.types.js";
import type { OpenClawPluginApi } from "./plugins/types.js";
import { loadBundledPluginFacade } from "./test-utils/bundled-plugin-public-surface.js";

const { openProvider } = vi.hoisted(() => ({ openProvider: vi.fn() }));
// mock-isolation: Keep the Wiki action and root output formatter real; isolate its provider.
vi.mock("openclaw/plugin-sdk/memory-host-search", () => ({
  getActiveMemoryProvider: openProvider,
  isActiveMemoryProviderNative: async () => true,
  getActiveMemorySearchManager: vi.fn(),
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);
const previousExitCode = process.exitCode;
let instance: PluginInstance | undefined;
afterEach(async () => {
  await instance?.dispose();
  instance = undefined;
  vi.doUnmock("./cli/run-main.js");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLogger();
  process.exitCode = previousExitCode;
});

it.each([false, true])(
  "preserves Wiki search failures at the CLI output boundary (json=%s)",
  async (json) => {
    const vaultPath = dirs.make("openclaw-entry-wiki-json-");
    const config = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
    const runtime = createPluginRuntimeMock({
      config: { current: () => config },
      state: {
        openKeyedStore: () => ({
          register: async () => {},
          registerIfAbsent: async () => true,
          lookup: async () => undefined,
          consume: async () => undefined,
          delete: async () => false,
          entries: async () => [],
          clear: async () => {},
        }),
        openBlobStore: () => ({
          register: async () => {},
          registerIfAbsent: async () => true,
          registerIfAbsentWithReceipt: async () => ({ createdAt: 0 }),
          lookup: async () => undefined,
          entries: async () => [],
          delete: async () => false,
          deleteExpiredKey: async () => undefined,
          deleteExpired: async () => [],
          clear: async () => {},
        }),
      },
    });
    const { default: plugin } = await loadBundledPluginFacade<{
      default: { register: (api: OpenClawPluginApi) => void };
    }>({ pluginId: "memory-wiki", artifactBasename: "index.js" });
    const message = "Synthetic shared search failed";
    const close = vi.fn(async () => {});
    openProvider.mockResolvedValue({
      provider: {
        search: async () => {
          throw new Error(message);
        },
        close,
      },
    });
    const host = new Command().name("openclaw").exitOverride();
    instance = new PluginInstance("memory-wiki");
    let registrar: OpenClawPluginCliRegistrar | undefined;
    const api = instrumentPluginInstanceApi(
      buildPluginApi({
        id: "memory-wiki",
        name: "memory-wiki",
        source: "test",
        registrationMode: "discovery",
        config,
        pluginConfig: {
          vault: { path: vaultPath },
          search: { backend: "shared", corpus: "memory" },
          render: { createDashboards: false },
        },
        runtime,
        resolvePath: (value) => value,
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        handlers: { registerCli: (value) => (registrar = value) },
      }),
      instance,
    );
    plugin.register(api);
    expect(registrar).toBeTypeOf("function");
    await registrar?.({ program: host, parentPath: [], config, logger: api.logger });
    // mock-isolation: Dispatch the real Wiki command through the shipped entry failure handler.
    vi.doMock("./cli/run-main.js", () => ({
      runCli: async (argv: string[]) => {
        await host.parseAsync(argv);
      },
    }));
    vi.stubEnv("OPENCLAW_DEBUG", "0");
    setLoggerOverride({ level: "silent", consoleLevel: "error" });
    enableConsoleCapture();
    let output = "";
    let errors = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors += `${args.map(String).join(" ")}\n`;
    });
    process.exitCode = 0;
    const argv = [
      "node",
      "openclaw",
      "wiki",
      "search",
      "quartz",
      "--agent",
      "main",
      ...(json ? ["--json"] : []),
    ];
    await withConsoleLogsRoutedToStderrForJson(argv, () => runMainOrRootHelp(argv));
    expect(process.exitCode).toBe(1);
    expect(json ? JSON.parse(output) : output).toEqual(
      json ? { ok: false, error: { type: "cli_error", message } } : "",
    );
    expect(errors).toContain(message);
    expect(close).toHaveBeenCalledOnce();
  },
);
