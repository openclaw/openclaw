import { Command } from "commander";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "./api.js";
import * as wikiConfig from "./src/config.js";

const mocks = vi.hoisted(() => ({ registerWikiCli: vi.fn() }));
vi.mock("./src/cli.js", () => ({
  registerWikiCli: mocks.registerWikiCli,
}));

import plugin from "./cli-metadata.js";

describe("memory-wiki cli metadata entry", () => {
  it("uses the registrar context config instead of reloading global config", async () => {
    const registerCli = vi.fn<OpenClawPluginApi["registerCli"]>();
    const api = createTestPluginApi({
      id: "memory-wiki",
      name: "Memory Wiki",
      registerCli,
    });
    api.runtime = {} as typeof api.runtime;
    const program = new Command();
    const config = { vaultMode: "bridge", vault: { path: "/vault" } };
    const appConfig = { plugins: { entries: { "memory-wiki": { config } } } };
    using resolveConfig = vi.spyOn(wikiConfig, "resolveMemoryWikiConfig");

    plugin.register(api);

    expect(registerCli).toHaveBeenCalledTimes(1);
    const [register] = registerCli.mock.calls[0]!;

    await register({
      program,
      parentPath: [],
      config: appConfig,
      workspaceDir: "/tmp/openclaw",
      logger: api.logger,
    });

    expect(resolveConfig).toHaveBeenCalledWith(config);
    expect(mocks.registerWikiCli).toHaveBeenCalledWith(
      program,
      expect.objectContaining({
        config: resolveConfig.mock.results[0]?.value,
        getAppConfig: expect.any(Function),
        resolveConfig: expect.any(Function),
      }),
    );
  });
});
