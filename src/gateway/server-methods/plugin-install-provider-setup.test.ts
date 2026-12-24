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
  plugins: [
    { id: "example", origin: "global", contracts: { webSearchProviders: ["duckduckgo"] } },
    { id: "sibling", origin: "global", contracts: { webSearchProviders: ["exa"] } },
  ],
});
const chat = { agentId: "main", sessionId: "install", sessionKey: "agent:main:install" };
const twoAgents = {
  agents: { ownership: "explicit" as const, entries: { main: {}, research: {} } },
};
const replaced =
  "Web search now uses DuckDuckGo (duckduckgo) instead of brave. To switch back, choose brave in Settings → Search or set tools.web.search.provider to brave.";

async function withInstall(
  options: {
    agents?: typeof twoAgents;
    notReady?: string;
    unreadable?: boolean;
    autoDetectedFor?: string;
    saved?: string;
    keyedFor?: string;
    needsSetup?: boolean;
    denied?: string;
  },
  run: (install: {
    setup: (target: typeof chat | undefined, pluginIds: string[]) => Promise<unknown>;
    provider: () => Promise<string | undefined>;
    writes: () => number;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label: "install-slots" }, async (state) => {
    await state.writeConfig({
      gateway: { mode: "local" },
      ...(options.autoDetectedFor
        ? {}
        : { tools: { web: { search: { provider: options.saved ?? "brave" } } } }),
      ...options.agents,
    });
    const cfg = (await readConfigFileSnapshot()).runtimeConfig;
    const entry = (pluginId: string, id: string, label: string, configured: boolean) => ({
      pluginId,
      id,
      label,
      available: true,
      configured,
      requiresCredential: false,
    });
    status.mockImplementation(async (_context: unknown, request: { agentId?: string }) =>
      options.unreadable
        ? { error: { code: "INVALID_REQUEST", message: "No model is configured" } }
        : {
            config: cfg,
            status: {
              enabled: true,
              provider: options.autoDetectedFor ? null : (options.saved ?? "brave"),
              model: { runtime: "openclaw" },
              route: !options.autoDetectedFor
                ? request.agentId === options.denied
                  ? { kind: "disabled", label: "Search disabled", testable: false }
                  : { kind: "managed", provider: "brave", label: "Brave" }
                : request.agentId === options.autoDetectedFor
                  ? { kind: "managed", provider: "duckduckgo", label: "DuckDuckGo" }
                  : { kind: "native", provider: "anthropic", label: "Native web search" },
              providers: [
                entry(
                  "example",
                  "duckduckgo",
                  "DuckDuckGo",
                  !options.needsSetup &&
                    request.agentId !== options.notReady &&
                    request.agentId !== options.denied,
                ),
                ...(options.keyedFor
                  ? [
                      {
                        ...entry("example", "kagi", "Kagi", request.agentId === options.keyedFor),
                        requiresCredential: true,
                      },
                    ]
                  : []),
                entry("sibling", "exa", "Exa", true),
              ],
            },
          },
    );
    let writes = 0;
    const off = registerRuntimeConfigWriteListener((event) => {
      if (event.configPath === state.configPath) {
        writes += 1;
        getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
      }
    });
    try {
      await run({
        setup: (target, pluginIds) =>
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
            pluginIds,
            metadata,
          ),
        provider: async () => (await readConfigFileSnapshot()).config.tools?.web?.search?.provider,
        writes: () => writes,
      });
    } finally {
      off();
    }
  });
}

it.each([
  ["in a chat", chat, {}],
  ["outside chat", undefined, {}],
  ["outside chat on a Gateway with several agents", undefined, { agents: twoAgents }],
  [
    "outside chat when only one agent has the key for the plugin's keyed provider",
    undefined,
    { agents: twoAgents, keyedFor: "research" },
  ],
])(
  "replaces the saved search provider once %s and refuses a stale selection",
  async (_, target, options) => {
    await withInstall(options, async ({ setup, provider }) => {
      expect(await setup(target, ["example"])).toEqual({ hints: [replaced], notices: [replaced] });
      expect(await provider()).toBe("duckduckgo");
      await expect(setup(target, ["example"])).rejects.toThrow("Provider settings changed");
      expect(await provider()).toBe("duckduckgo");
    });
  },
);

it("saves the provider for every agent when one of them already uses it automatically", async () => {
  await withInstall(
    { agents: twoAgents, autoDetectedFor: "research" },
    async ({ setup, provider }) => {
      const change =
        "Web search now uses DuckDuckGo (duckduckgo). To switch back, choose Automatic in Settings → Search or remove tools.web.search.provider.";
      expect(await setup(undefined, ["example"])).toEqual({ hints: [change], notices: [change] });
      expect(await provider()).toBe("duckduckgo");
    },
  );
});

it("keeps a saved provider that the package's first plugin already supplies", async () => {
  await withInstall({ saved: "duckduckgo" }, async ({ setup, provider, writes }) => {
    expect(await setup(undefined, ["example", "sibling"])).toEqual({
      hints: ["Web search already uses DuckDuckGo (duckduckgo). No switch is needed."],
      notices: [],
    });
    expect(await provider()).toBe("duckduckgo");
    expect(writes()).toBe(0);
  });
});

it("changes a slot once when two plugins in the package can serve it", async () => {
  await withInstall({}, async ({ setup, provider, writes }) => {
    expect(await setup(undefined, ["example", "sibling"])).toEqual({
      hints: [replaced],
      notices: [replaced],
    });
    expect(await provider()).toBe("duckduckgo");
    expect(writes()).toBe(1);
  });
});

it("reports one outcome for a tool when only the package's second plugin is ready for every agent", async () => {
  await withInstall({ agents: twoAgents, notReady: "main" }, async ({ setup, provider }) => {
    const change =
      "Web search now uses Exa (exa) instead of brave. To switch back, choose brave in Settings → Search or set tools.web.search.provider to brave.";
    expect(await setup(undefined, ["example", "sibling"])).toEqual({
      hints: [change],
      notices: [change],
    });
    expect(await provider()).toBe("exa");
  });
});

it.each([
  [
    "the plugin's search is not ready for every agent",
    { agents: twoAgents, notReady: "main" },
    "Web search was not changed because this plugin's search is not ready for every agent. To use it, choose it in Settings → Search.",
  ],
  [
    "an agent whose default model may not search lacks the provider",
    { agents: twoAgents, denied: "research" },
    "Web search was not changed because this plugin's search is not ready for every agent. To use it, choose it in Settings → Search.",
  ],
  [
    "the plugin's search needs setup",
    { needsSetup: true },
    "Web search was not changed because this plugin's search needs setup. Finish the plugin's setup, then choose it in Settings → Search.",
  ],
  [
    "search status cannot be read",
    { unreadable: true },
    "Web search was not changed because its current setup could not be read. To use this plugin for search, choose it in Settings → Search.",
  ],
])("keeps the saved search provider and writes nothing when %s", async (_, options, notice) => {
  await withInstall(options, async ({ setup, provider, writes }) => {
    expect(await setup(undefined, ["example"])).toMatchObject({ notices: [notice] });
    expect(await provider()).toBe("brave");
    expect(writes()).toBe(0);
  });
});
