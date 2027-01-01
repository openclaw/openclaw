import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { SessionEntryCohortReader } from "../config/sessions/session-entry-read-runtime.types.js";
import type { WebSearchProviderToolExecutionContext } from "../plugins/web-provider-types.js";
import {
  createOAuthAuthProfileStore,
  createWebSearchTestProvider,
} from "../test-utils/web-provider-runtime.test-helpers.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getRuntimeAuthProfileStoreSnapshotCore,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "./auth-profiles/runtime-snapshots.js";
import * as authSource from "./auth-profiles/source-check.js";
import * as authStore from "./auth-profiles/store-runtime.js";
import { createCodeModeCatalogProjection } from "./code-mode-catalog.js";
import { createOpenClawToolsAsync } from "./openclaw-tools.js";
import { buildConfiguredAgentSystemPrompt } from "./system-prompt-config.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "./tool-search-catalog.js";
import { resolveEffectiveToolInventory } from "./tools-effective-inventory.js";

// mock-isolation: Exercise real assembly without loading external plugins or credentials.
vi.mock("./openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [],
  resolveOpenClawPluginToolsForOptionsAsync: async () => [],
}));
const { resolveProviders } = vi.hoisted(() => ({
  resolveProviders: vi.fn<() => ReturnType<typeof createWebSearchTestProvider>[]>(() => []),
}));
// mock-isolation: Only fixture providers participate in tool availability, not host credentials.
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: resolveProviders,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const unconfigured = "`web_search` is unavailable until web search is configured";
async function expectSearch(
  expected: boolean,
  fact: boolean | undefined,
  options: Parameters<typeof createOpenClawToolsAsync>[0],
  context?: Parameters<typeof createOpenClawToolsAsync>[1],
) {
  const onWebSearchConfiguration = vi.fn();
  const tools = await createOpenClawToolsAsync(
    {
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      ...options,
      onWebSearchConfiguration,
    },
    context,
  );
  expect(tools.some((tool) => tool.name === "web_search")).toBe(expected);
  expect(onWebSearchConfiguration.mock.calls).toEqual(fact === undefined ? [] : [[fact]]);
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  const entries = catalogRef.current?.entries ?? [];
  expect(entries.some((entry) => entry.name === "web_search")).toBe(expected);
  expect(createCodeModeCatalogProjection(entries).byCallableName.has("web_search")).toBe(expected);
  expect(tools.map((tool) => tool.name)).toContain("web_fetch");
}
beforeEach(() => {
  resolveProviders.mockReset().mockReturnValue([]);
  vi.spyOn(authStore, "ensureAuthProfileStoreWithoutExternalProfilesAsync").mockImplementation(
    async (agentDir) =>
      getRuntimeAuthProfileStoreSnapshotCore(agentDir) ?? { version: 1, profiles: {} },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeAuthProfileStoreSnapshots();
});

it.each([
  { model: "gpt-5.4", profile: undefined, expected: "openai:configured" },
  { model: "gpt-5.4", profile: "openai:selected", expected: "openai:selected" },
  { model: "gpt-5.5", profile: undefined, expected: undefined },
])(
  "retains the selected credential owner through search execution ($model, $profile)",
  async ({ model, profile, expected }) => {
    const execute = vi.fn(async () => ({ results: [] }));
    resolveProviders.mockReturnValue([
      createWebSearchTestProvider({
        pluginId: "test-search",
        id: "test-search",
        requiresCredential: false,
        credentialPath: "plugins.entries.test-search.config.apiKey",
        createTool: () => ({ description: "Fixture search", parameters: {}, execute }),
      }),
    ]);
    const tools = await createOpenClawToolsAsync({
      config: {
        agents: { defaults: { model: "openai/gpt-5.4@openai:configured" } },
        tools: { web: { search: { provider: "test-search" } } },
      },
      webSearchModelSelection: { provider: "openai", model, authProfileId: profile },
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
    });
    const search = tools.find((tool) => tool.name === "web_search");
    expect(search).toBeDefined();
    await search?.execute("selected-search", { query: "synthetic query" });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ query: "synthetic query" }),
      expect.objectContaining({
        modelSelection: { provider: "openai", model, authProfileId: expected },
      }),
    );
  },
);

it("carries invocation authority through assembled search preparation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const effect = vi.fn();
  let allowed = true;
  const assertInvocationCurrent = () => {
    if (!allowed) {
      throw new Error("Search invocation retired");
    }
  };
  resolveProviders.mockReturnValue([
    createWebSearchTestProvider({
      pluginId: "test-search",
      id: "test-search",
      requiresCredential: false,
      credentialPath: "plugins.entries.test-search.config.apiKey",
      createTool: () => ({
        description: "Fixture search",
        parameters: {},
        async execute(_args, context?: WebSearchProviderToolExecutionContext) {
          entered.resolve();
          await release.promise;
          context?.assertCurrent?.();
          effect();
          return { results: [] };
        },
      }),
    }),
  ]);
  const tools = await createOpenClawToolsAsync({
    config: { tools: { web: { search: { provider: "test-search" } } } },
    assertInvocationCurrent,
    disableMessageTool: true,
    disablePluginTools: true,
    wrapBeforeToolCallHook: false,
  });
  const search = tools.find((tool) => tool.name === "web_search");
  expect(search).toBeDefined();
  const pending = search!.execute("retired-search", { query: "synthetic query" });
  await entered.promise;
  allowed = false;
  release.resolve();
  await expect(pending).rejects.toThrow("Search invocation retired");
  expect(effect).not.toHaveBeenCalled();
});

it.each([
  ["unconfigured", undefined, false, false],
  ["configured", { provider: "brave" }, true, true],
  ["explicit key-free", { provider: "duckduckgo" }, true, true],
  ["disabled", { enabled: false }, false, undefined],
] as const)(
  "prepares %s search in the async runtime factory",
  async (_label, search, expected, fact) => {
    await expectSearch(expected, fact, {
      config: search ? { tools: { web: { search } } } : {},
    });
  },
);

it("constructs tools when excluded search providers cannot initialize", async () => {
  resolveProviders.mockImplementation(() => {
    throw new Error("Search provider failed to initialize");
  });
  await expectSearch(false, undefined, { config: { tools: { allow: ["automations"] } } });
});

it.each([
  { label: "restricted allowlist", tools: { allow: ["session_status"] }, allowed: false },
  { label: "web group", tools: { allow: ["session_status", "group:web"] }, allowed: true },
  { label: "wildcard", tools: { allow: ["session_status", "web_*"] }, allowed: true },
  { label: "deny over wildcard", tools: { allow: ["*"], deny: ["web_search"] }, allowed: false },
  { label: "alsoAllow alone", tools: { alsoAllow: ["session_status"] }, allowed: true },
  {
    label: "session opt-out",
    tools: { allow: ["session_status", "web_search"] },
    allowed: false,
    disabled: true,
  },
])(
  "applies $label before discovering search providers in a session inventory",
  async ({ tools, allowed, disabled }) => {
    const agentDir = tempDirs.make("openclaw-search-inventory-");
    resolveProviders.mockReturnValue([
      createWebSearchTestProvider({
        pluginId: "fixture-search",
        id: "fixture-search",
        credentialPath: "plugins.entries.fixture-search.config.webSearch.apiKey",
        getConfiguredCredentialValue: () => "synthetic",
      }),
    ]);
    const inventory = await resolveEffectiveToolInventory({
      cfg: { tools },
      agentId: "main",
      sessionKey: "agent:main:inventory",
      workspaceDir: agentDir,
      agentDir,
      modelApi: null,
      webSearchEnabled: !disabled,
    });
    const ids = inventory.groups.flatMap((group) => group.tools.map((tool) => tool.id));
    expect(ids).toContain("session_status");
    expect(ids.includes("web_search")).toBe(allowed);
    expect(resolveProviders.mock.calls.length > 0).toBe(allowed);
  },
);

it.each([true, false])(
  "uses the prepared auth owner (available=%s) without standalone admission",
  async (prepared) => {
    const agentDir = tempDirs.make("openclaw-search-source-");
    const reader: SessionEntryCohortReader = {
      database: { agentId: "main", path: agentDir, env: {} },
      identity: { key: "file:1:1", canonicalPath: agentDir },
      sessionKey: "agent:main:test",
      logicalAgentId: "main",
      storePaths: [agentDir],
      assertCurrent: () => {},
      readEntry: unexpectedRead,
      withRead: unexpectedRead,
    };
    const store = createOAuthAuthProfileStore({
      provider: "test-search-auth",
      profileId: "test-search-auth:test",
      access: "test-access",
      refresh: "test-refresh",
    });
    replaceRuntimeAuthProfileStoreSnapshots(prepared ? [{ agentDir, store }] : []);
    resolveProviders.mockReturnValue([
      {
        ...createWebSearchTestProvider({
          pluginId: "test-search",
          id: "test-search",
          authProviderId: "test-search-auth",
          credentialPath: "plugins.entries.test-search.config.webSearch.apiKey",
        }),
        envVars: [],
      },
    ]);
    using sourceProbe = vi
      .spyOn(authSource, "hasAnyAuthProfileStoreSourceAsync")
      .mockResolvedValue(false);
    await expectSearch(prepared, prepared, { config: {}, agentDir }, { reader });
    expect(
      authStore.ensureAuthProfileStoreWithoutExternalProfilesAsync,
    ).toHaveBeenCalledExactlyOnceWith(agentDir, { allowKeychainPrompt: false });
    expect(sourceProbe).not.toHaveBeenCalled();
  },
);

it("gives missing-setup context in minimal prompts without a callable", async () => {
  const render = (
    webSearchUnconfigured: boolean,
    capabilityToolNames: string[] = [],
    publicOrigin?: string,
    enabled = true,
  ) =>
    buildConfiguredAgentSystemPrompt({
      config: { gateway: { publicOrigin, controlUi: { basePath: "/control/", enabled } } },
      workspaceDir: "/workspace",
      tools: [],
      capabilityToolNames,
      webSearchUnconfigured,
      promptMode: "minimal",
    });
  const prompt = await render(true);
  expect(prompt).toContain(unconfigured);
  expect(prompt).toContain("openclaw configure --section web");
  const disabled = await render(true, [], "https://gateway.example", false);
  expect(disabled).toContain("openclaw configure --section web");
  expect(disabled).not.toContain("Control UI Plugins page");
  expect(disabled).not.toContain("/plugins?");
  expect(prompt).toContain("Control UI Plugins page");
  expect(prompt).not.toContain("/plugins?");
  expect(await render(true, [], "https://gateway.example")).toContain(
    "https://gateway.example/control/plugins?category=web&capabilities=web-search",
  );
  expect(await render(true, [], "http://127.0.0.1:18789")).not.toContain("127.0.0.1");
  expect(prompt).not.toContain("- web_search:");
  expect(await render(false)).not.toContain(unconfigured);
  expect(await render(true, ["web_search"])).not.toContain(unconfigured);
});

async function unexpectedRead(): Promise<never> {
  throw new Error("The auth owner is isolated by the source probe");
}
