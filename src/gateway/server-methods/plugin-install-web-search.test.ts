import { expect, it, vi } from "vitest";
import { readConfigFileSnapshot } from "../../config/config.js";
import { registerRuntimeConfigWriteListener } from "../../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { setupInstalledWebSearch } from "./plugin-install-web-search.js";

const status = vi.hoisted(() => vi.fn());
vi.mock("./web-search.js", async (original) => ({
  ...(await original<typeof import("./web-search.js")>()),
  prepareWebSearchStatus: status,
}));

it("saves the installed search provider only while the default is still unset", async () => {
  await withOpenClawTestState({ label: "install-search" }, async (state) => {
    await state.writeConfig({ gateway: { mode: "local" } });
    const cfg = (await readConfigFileSnapshot()).runtimeConfig;
    const target = { agentId: "main", sessionId: "install", sessionKey: "agent:main:install" };
    status.mockResolvedValue({
      config: cfg,
      status: {
        enabled: true,
        provider: null,
        model: { runtime: "openclaw" },
        route: { kind: "unavailable" },
        providers: [
          {
            pluginId: "example",
            id: "duckduckgo",
            label: "DuckDuckGo",
            available: true,
            configured: true,
            requiresCredential: false,
          },
        ],
      },
    });
    const install = (signal?: AbortSignal) =>
      setupInstalledWebSearch(
        {
          req: { type: "req", method: "plugins.install", id: "card" },
          params: {},
          signal,
          client: null,
          context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
          respond: vi.fn(),
          isWebchatConnect: () => false,
        },
        target,
        "example",
        true,
      );
    const off = registerRuntimeConfigWriteListener((event) => {
      if (event.configPath === state.configPath) {
        getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
      }
    });
    try {
      await expect(install(AbortSignal.abort(new Error("Install cancelled")))).rejects.toThrow(
        "Install cancelled",
      );
      expect((await readConfigFileSnapshot()).config.tools?.web?.search?.provider).toBeUndefined();
      expect(await install()).toContain("DuckDuckGo");
      expect((await readConfigFileSnapshot()).config.tools?.web?.search?.provider).toBe(
        "duckduckgo",
      );
      await state.writeConfig({ tools: { web: { search: { provider: "brave" } } } });
      await expect(install()).rejects.toThrow("Search settings changed");
      expect((await readConfigFileSnapshot()).config.tools?.web?.search?.provider).toBe("brave");
    } finally {
      off();
    }
  });
});
