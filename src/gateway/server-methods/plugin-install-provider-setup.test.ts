import { expect, it, vi } from "vitest";
import { readConfigFileSnapshot } from "../../config/config.js";
import { registerRuntimeConfigWriteListener } from "../../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { setupInstalledProviderSlots } from "./plugin-install-provider-setup.js";

const status = vi.hoisted(() => vi.fn());
vi.mock("./web-search.js", async (original) => ({
  ...(await original<typeof import("./web-search.js")>()),
  prepareWebSearchStatus: status,
}));
const metadata = createPluginMetadataSnapshotFixture({
  plugins: [{ id: "example", origin: "global", contracts: { webSearchProviders: ["duckduckgo"] } }],
});

it.each([
  ["in a chat", { agentId: "main", sessionId: "install", sessionKey: "agent:main:install" }, {}],
  ["outside chat", undefined, {}],
  [
    "outside chat on a Gateway with several agents",
    undefined,
    { agents: { ownership: "explicit" as const, entries: { main: {}, research: {} } } },
  ],
])(
  "replaces the saved search provider once %s and refuses a stale selection",
  async (_, target, agents) => {
    await withOpenClawTestState({ label: "install-slots" }, async (state) => {
      await state.writeConfig({
        gateway: { mode: "local" },
        tools: { web: { search: { provider: "brave" } } },
        ...agents,
      });
      const cfg = (await readConfigFileSnapshot()).runtimeConfig;
      const ready = {
        config: cfg,
        status: {
          enabled: true,
          provider: "brave",
          model: { runtime: "openclaw" },
          route: { kind: "managed", provider: "brave", label: "Brave" },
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
      };
      status.mockImplementation(async (_context: unknown, request: { agentId?: string }) =>
        request.agentId
          ? ready
          : { error: { code: "INVALID_REQUEST", message: "Choose an agent" } },
      );
      const install = () =>
        setupInstalledProviderSlots(
          {
            req: { type: "req", method: "plugins.install", id: "card" },
            params: {},
            client: null,
            context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
            respond: vi.fn(),
            isWebchatConnect: () => false,
          },
          target,
          "example",
          metadata,
        );
      const off = registerRuntimeConfigWriteListener((event) => {
        if (event.configPath === state.configPath) {
          getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
        }
      });
      try {
        const change =
          "Web search now uses DuckDuckGo (duckduckgo) instead of brave. To switch back, choose brave in Settings → Search or set tools.web.search.provider to brave.";
        expect(await install()).toEqual({ hints: [change], notices: [change] });
        expect((await readConfigFileSnapshot()).config.tools?.web?.search?.provider).toBe(
          "duckduckgo",
        );
        await expect(install()).rejects.toThrow("Provider settings changed");
        expect((await readConfigFileSnapshot()).config.tools?.web?.search?.provider).toBe(
          "duckduckgo",
        );
      } finally {
        off();
      }
    });
  },
);
