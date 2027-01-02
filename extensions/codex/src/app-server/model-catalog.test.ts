import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerModelCatalog } from "./model-catalog.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { listAllCodexAppServerModels, readModelListResult } from "./models.js";
import { probeCodexNativeAuth } from "./native-auth.js";
import { withCodexAppServerJsonClient } from "./request.js";
import {
  CodexAppServerLocalRequestCancellationError,
  CodexAppServerRpcError,
} from "./rpc-error.js";
import { createCodexTestOAuthProfile } from "./test-support.js";

vi.mock("./models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./models.js")>()),
  listAllCodexAppServerModels: vi.fn(),
}));
vi.mock("./native-auth.js", () => ({ probeCodexNativeAuth: vi.fn() }));

const profiles = vi.hoisted((): { store: AuthProfileStore } => ({
  store: { version: 1, profiles: {} },
}));
// mock-isolation: Exercise real profile selection against the catalog fixture, without host credential storage.
vi.mock("./auth-profile.js", async () => {
  const { resolveAuthProfileOrder } = await import("openclaw/plugin-sdk/provider-auth");
  const { createCodexAuthProfileSelection } = await import("./auth-profile-selection.js");
  return createCodexAuthProfileSelection({
    ensureAuthProfileStoreAsync: async () => profiles.store,
    resolveAuthProfileOrder,
  });
});

const rpc = vi.hoisted(() => ({ request: vi.fn(), retire: vi.fn(), epoch: 0, client: {} }));
vi.mock("./request.js", () => ({
  withCodexAppServerJsonClient: vi.fn(
    (_options: unknown, run: (request: unknown, client: unknown) => unknown) =>
      run(rpc.request, rpc.client),
  ),
}));
// mock-isolation: Keep physical clients and shared lease state outside catalog projection tests.
vi.mock("./shared-client.js", () => ({
  retireSharedCodexAppServerClientIfCurrent: rpc.retire,
  captureSharedCodexAppServerCatalogLifetime: () => {
    const epoch = rpc.epoch;
    return () => rpc.epoch === epoch;
  },
}));
let owner: ReturnType<typeof createCodexAppServerModelCatalog>;
const loadCodexAppServerModelCatalog = async (...args: Parameters<typeof owner.load>) =>
  (await owner.load(...args)).entries;
const nativePluginConfig = { appServer: { homeScope: "user" } };
const read = (overrides = {}, pluginConfig?: unknown) =>
  owner.read(
    { ...catalogParams, provider: "openai", modelId: "synthetic-opaque", ...overrides },
    pluginConfig,
  );
const listModelsMock = vi.mocked(listAllCodexAppServerModels);

const catalogParams = {
  config: {},
  agentId: "main",
  agentDir: "/tmp/main-agent",
  workspaceDir: "/tmp/workspace",
};

const catalogProfile = Symbol.for("openclaw.internal.native-catalog-profile.v1");

function mockDiscovery(
  account: () => unknown = () => ({ account: { type: "apiKey" }, requiresOpenaiAuth: true }),
  config: Record<string, unknown> = {},
) {
  rpc.request.mockImplementation(async ({ method }) =>
    method === "config/read" ? { config, origins: {} } : account(),
  );
}

function opaqueCatalog() {
  return {
    models: [
      {
        id: "synthetic-opaque",
        model: "synthetic-opaque",
        inputModalities: ["text"],
        supportedReasoningEfforts: [],
      },
    ],
  };
}

describe("Codex app-server model catalog", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    profiles.store = { version: 1, profiles: {} };
    vi.mocked(probeCodexNativeAuth).mockReset().mockResolvedValue({
      apiKey: "native-presence",
      source: "native login",
      mode: "api-key",
    });
    listModelsMock.mockReset();
    vi.mocked(withCodexAppServerJsonClient).mockClear();
    rpc.epoch += 1;
    rpc.retire.mockClear();
    rpc.request.mockReset();
    mockDiscovery();
    owner = createCodexAppServerModelCatalog("codex");
  });

  it.each(["chatgpt", "apiKey"])(
    "publishes only explicit caller program metadata for %s discovery",
    async (type) => {
      mockDiscovery(() => ({ account: { type }, requiresOpenaiAuth: true }));
      listModelsMock.mockResolvedValue({
        models: [
          {
            ...opaqueCatalog().models[0]!,
            availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
          },
        ],
      });
      const result = await owner.load(catalogParams, undefined);
      expect(result.outcomes?.[0]?.modelAccessPrograms).toEqual([
        {
          modelId: "synthetic-opaque",
          runtimeId: "codex",
          cyber: ["standard", "daybreak_blue"],
        },
      ]);
      expect(read()).toBeDefined();
      rpc.epoch += 1;
      expect(read()).toBeUndefined();
    },
  );

  it.each([
    { label: "built-in subscription", config: {}, expected: true },
    { label: "unavailable effective config", config: undefined, expected: false },
    { label: "shared app-server", config: {}, shared: true, expected: false },
    {
      label: "custom ChatGPT host",
      config: { chatgpt_base_url: "https://example.test/backend-api/" },
      expected: false,
    },
    {
      label: "custom OpenAI host",
      config: { openai_base_url: "https://example.test/v1" },
      expected: false,
    },
    {
      label: "custom catalog",
      config: { model_catalog_json: "/fixture/models.json" },
      expected: false,
    },
    { label: "custom provider", config: { model_provider: "local" }, expected: false },
  ])("qualifies route evidence for $label", async ({ config, expected, shared }) => {
    vi.stubEnv("OPENAI_BASE_URL", undefined);
    const profileId = "openai:subscription";
    profiles.store = {
      version: 1,
      profiles: { [profileId]: createCodexTestOAuthProfile("catalog-route-account") },
    };
    rpc.request.mockImplementation(async ({ method, requestParams }) => {
      if (method !== "config/read") {
        return { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
      }
      if (requestParams.cwd === ".") {
        return { config: {}, origins: {} };
      }
      if (!config) {
        throw new CodexAppServerRpcError({ code: -32_601, message: "Unknown method" }, method);
      }
      return { config, origins: {} };
    });
    listModelsMock.mockResolvedValue(opaqueCatalog());
    const pluginConfig = {
      appServer: {
        homeScope: "agent",
        ...(shared ? { transport: "websocket", url: "ws://127.0.0.1:12345" } : {}),
      },
    };

    expect((await owner.load(catalogParams, pluginConfig)).entries).toHaveLength(1);
    const { observedRoute } = read({ authProfileId: profileId }, pluginConfig) ?? {};
    expect(observedRoute).toEqual(
      expected
        ? {
            api: "openai-chatgpt-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
          }
        : undefined,
    );
    expect(read({ authProfileId: "openai:other" }, pluginConfig)).toEqual({
      accountType: "chatgpt",
    });
    rpc.epoch += 1;
    expect(read({ authProfileId: profileId }, pluginConfig)).toBeUndefined();
  });

  it.each(["account/read", "config/read"])(
    "retires the client after unanswered %s",
    async (method) => {
      const error = new CodexAppServerLocalRequestCancellationError(method, "aborted", true);
      if (method === "config/read") {
        rpc.request.mockResolvedValueOnce({
          account: { type: "apiKey" },
          requiresOpenaiAuth: true,
        });
      }
      rpc.request.mockRejectedValueOnce(error);
      await expect(owner.load(catalogParams, undefined)).rejects.toBe(error);
      expect(rpc.retire).toHaveBeenCalledExactlyOnceWith(rpc.client);
      expect(listModelsMock).not.toHaveBeenCalled();
    },
  );

  it("keeps native picker models independent of a host transport", async () => {
    listModelsMock.mockResolvedValue({
      models: [
        {
          id: "synthetic-reasoning-model",
          model: "codex-execution-model",
          displayName: "Synthetic reasoning model",
          inputModalities: ["text", "image", "unknown"],
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
        {
          id: "synthetic-basic-model",
          model: "synthetic-basic-model",
          displayName: "Synthetic basic model",
          inputModalities: ["text"],
          supportedReasoningEfforts: [],
        },
      ],
    });
    const catalog = await loadCodexAppServerModelCatalog(catalogParams, undefined);
    expect(catalog).toEqual([
      {
        provider: "openai",
        nativeRuntime: "codex",
        id: "synthetic-reasoning-model",
        name: "Synthetic reasoning model",
        providerOrder: 0,
        reasoning: true,
        input: ["text", "image"],
        params: { codexAppServerRuntimeModel: "codex-execution-model" },
        compat: {
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
      },
      {
        provider: "openai",
        nativeRuntime: "codex",
        id: "synthetic-basic-model",
        name: "Synthetic basic model",
        providerOrder: 1,
        reasoning: false,
        input: ["text"],
        compat: {
          supportsReasoningEffort: false,
          supportedReasoningEfforts: [],
        },
      },
    ]);
    expect(probeCodexNativeAuth).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "Unix",
      appServer: { transport: "unix", url: "unix:///tmp/native-catalog.sock", homeScope: "user" },
      envArgs: undefined,
    },
    {
      name: "WebSocket",
      appServer: { transport: "websocket", url: "ws://127.0.0.1:12345", homeScope: "agent" },
      envArgs: undefined,
    },
    {
      name: "configured stdio proxy",
      appServer: {
        transport: "stdio",
        args: ["app-server", "proxy", "--sock", "/fixture/server.sock"],
      },
      envArgs: undefined,
    },
  ])(
    "uses the $name server account without probing a local login",
    async ({ appServer, envArgs }) => {
      vi.stubEnv("OPENCLAW_CODEX_APP_SERVER_ARGS", envArgs);
      vi.mocked(probeCodexNativeAuth).mockResolvedValue(undefined);
      listModelsMock.mockResolvedValue(opaqueCatalog());
      const pluginConfig = { appServer };
      expect((await owner.load(catalogParams, pluginConfig)).entries).toContainEqual(
        expect.objectContaining({ id: "synthetic-opaque", nativeRuntime: "codex" }),
      );
      expect(
        owner.read(
          { ...catalogParams, provider: "openai", modelId: "synthetic-opaque" },
          pluginConfig,
        ),
      ).toEqual({ accountType: "apiKey", authMode: "api_key" });
      expect(probeCodexNativeAuth).not.toHaveBeenCalled();
    },
  );

  it.each([
    [[], undefined],
    [["-c", 'model_catalog_json="/fixture/models.json"'], []],
    [['--config=model_catalog_json = "/fixture/models.json"'], []],
  ] as const)("publishes a tier ceiling only for pinned catalogs: %j", async (args, expected) => {
    mockDiscovery(undefined, args.length ? { model_catalog_json: "/fixture/models.json" } : {});
    listModelsMock.mockResolvedValue({
      models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
    });
    const catalog = await loadCodexAppServerModelCatalog(catalogParams, {
      appServer: { args: ["app-server", ...args] },
    });
    expect(catalog[0]?.compat?.supportedServiceTiers).toEqual(expected);
  });

  it.each([
    { type: "apiKey", config: {}, expected: undefined },
    { type: "chatgpt", config: {}, expected: undefined },
    { type: "apiKey", config: { model_catalog_json: "/fixture/models.json" }, expected: [] },
    { type: "apiKey", config: null, expected: undefined },
    { type: "apiKey", config: null, localPin: true, expected: [] },
  ])(
    "keeps $type audio and tier scope separate for $config (local pin: $localPin)",
    async ({ type, config, localPin, expected }) => {
      const account = () => ({ account: { type }, requiresOpenaiAuth: true });
      mockDiscovery(account, config ?? {});
      if (!config) {
        rpc.request
          .mockResolvedValueOnce(account())
          .mockRejectedValueOnce(
            new CodexAppServerRpcError(
              { code: -32603, message: "invalid project TOML" },
              "config/read",
            ),
          );
      }
      listModelsMock.mockResolvedValue({
        models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
      });
      const [row] = await loadCodexAppServerModelCatalog(catalogParams, {
        appServer: localPin
          ? { args: ["app-server", "-c", 'model_catalog_json="/fixture/models.json"'] }
          : { transport: "websocket", url: "ws://127.0.0.1:12345" },
      });
      expect(row?.input).toEqual(["text"]);
      expect(Reflect.get(row!, catalogProfile)).toBeUndefined();
      expect(rpc.request.mock.calls.map(([call]) => call.method)).toEqual([
        "account/read",
        "config/read",
        "account/read",
      ]);
      expect(listModelsMock).toHaveBeenCalledOnce();
      expect(row?.compat?.supportedServiceTiers).toEqual(expected);
    },
  );

  it.each([
    { transport: "websocket", url: "ws://127.0.0.1:12345" },
    { transport: "stdio", args: ["app-server", "proxy", "--sock", "/fixture/server.sock"] },
  ])("does not infer $transport API-key identity from the requested login", async (appServer) => {
    const order = ["openai:work", "openai:personal"];
    profiles.store = {
      version: 1,
      profiles: {
        "openai:work": { type: "api_key", provider: "openai", key: "synthetic-work-key" },
        "openai:personal": { type: "api_key", provider: "openai", key: "synthetic-personal-key" },
      },
    };
    const params = { ...catalogParams, config: { auth: { order: { openai: order } } } };
    const pluginConfig = { appServer: { ...appServer, homeScope: "agent" } };
    listModelsMock.mockResolvedValue(opaqueCatalog());
    for (const profile of ["openai:work", "openai:personal"]) {
      const [row] = await loadCodexAppServerModelCatalog(params, pluginConfig);
      expect(row?.input).toEqual(["text"]);
      expect(Reflect.get(row!, catalogProfile)).toBeUndefined();
      expect(withCodexAppServerJsonClient).toHaveBeenLastCalledWith(
        expect.objectContaining({ authProfileId: profile, authProfileStore: profiles.store }),
        expect.any(Function),
      );
      order.reverse();
    }
    expect(listModelsMock).toHaveBeenCalledTimes(2);
    expect(probeCodexNativeAuth).not.toHaveBeenCalled();
  });

  it("scopes a shared catalog to a unique observed workspace, not the requested login", async () => {
    profiles.store = {
      version: 1,
      profiles: {
        "openai:work": createCodexTestOAuthProfile("work"),
        "openai:personal": createCodexTestOAuthProfile("personal"),
        "openai:one": createCodexTestOAuthProfile("shared"),
        "openai:two": createCodexTestOAuthProfile("shared"),
      },
    };
    const params = { ...catalogParams, config: { auth: { order: { openai: ["openai:work"] } } } };
    const pluginConfig = { appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" } };
    listModelsMock.mockResolvedValue(opaqueCatalog());
    for (const [accountId, expected] of [
      ["work", "openai:work"],
      ["personal", "openai:personal"],
      [undefined, undefined],
      ["unknown", undefined],
      ["shared", undefined],
      ["work", "openai:work"],
    ] as const) {
      mockDiscovery(() => ({
        requiresOpenaiAuth: true,
        account: { type: "chatgpt", email: "shared@example.test", planType: "plus" },
        workspaceRouting: accountId ? { chatgptAccountId: accountId } : null,
      }));
      const [row] = await loadCodexAppServerModelCatalog(params, pluginConfig);
      expect(row?.input).toEqual(["text"]);
      expect(Reflect.get(row!, catalogProfile)).toBe(expected);
    }
  });

  it("only attributes shared restrictions to a matching workspace and user", async () => {
    profiles.store = {
      version: 1,
      profiles: {
        "openai:one": createCodexTestOAuthProfile("shared", "alice"),
        "openai:two": createCodexTestOAuthProfile("shared", "bob"),
        "openai:work": createCodexTestOAuthProfile("work", "alice"),
      },
    };
    const params = { ...catalogParams, config: { auth: { order: { openai: ["openai:work"] } } } };
    const config = { appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" } };
    listModelsMock.mockResolvedValue(opaqueCatalog());
    for (const [workspace, userId, expected] of [
      ["shared", "alice", "openai:one"],
      ["shared", "bob", "openai:two"],
      ["work", "bob", undefined],
      ["shared", null, undefined],
      ["work", null, undefined],
      ["work", "alice", "openai:work"],
    ] as const) {
      mockDiscovery(() => ({
        requiresOpenaiAuth: true,
        userId,
        account: { type: "chatgpt", email: "shared@example.test", planType: "plus" },
        workspaceRouting: { chatgptAccountId: workspace },
      }));
      const [row] = await loadCodexAppServerModelCatalog(params, config);
      expect(row?.input).toEqual(["text"]);
      expect.soft(Reflect.get(row!, catalogProfile), `${workspace}/${userId}`).toBe(expected);
    }
  });

  it.each([
    { name: "managed OpenAI API key", config: {}, bound: true, expected: true },
    { name: "unbound API key", config: {}, bound: false, expected: false },
    {
      name: "managed OpenAI API key without tiers",
      config: {},
      bound: true,
      empty: true,
      expected: false,
    },
    {
      name: "pinned catalog",
      config: { model_catalog_json: "/fixture/models.json" },
      bound: true,
      expected: false,
    },
    {
      name: "custom upstream",
      config: { openai_base_url: "https://example.test/v1" },
      bound: true,
      expected: false,
    },
    {
      name: "inherited upstream override",
      config: {},
      envBaseUrl: "https://example.test/v1",
      bound: true,
      expected: false,
    },
    {
      name: "custom model provider",
      config: { model_provider: "fixture" },
      bound: true,
      expected: false,
    },
    {
      name: "OpenAI provider override",
      config: { model_providers: { openai: { base_url: "https://example.test/v1" } } },
      bound: true,
      expected: false,
    },
  ])(
    "records native speed tiers only for a bound platform account ($name)",
    async ({ config, bound, empty, envBaseUrl, expected }) => {
      vi.stubEnv("OPENAI_BASE_URL", envBaseUrl);
      if (bound) {
        profiles.store.profiles["openai:work"] = {
          type: "api_key",
          provider: "openai",
          key: "synthetic-work-key",
        };
      }
      mockDiscovery(undefined, config);
      listModelsMock.mockResolvedValue(
        readModelListResult({
          data: [
            {
              ...createModelFixture("synthetic-sol"),
              additionalSpeedTiers: empty ? [] : ["fast", "ultrafast"],
              serviceTiers: empty
                ? []
                : [
                    { id: "priority", name: "Fast", description: "Fixture" },
                    { id: "ultrafast", name: "Ultrafast", description: "Fixture" },
                  ],
            },
          ],
          nextCursor: null,
        }),
      );
      const result = await createCodexAppServerModelCatalog("codex").load(catalogParams, undefined);
      const outcome = result.outcomes?.[0];
      if (expected) {
        expect(outcome).toMatchObject({
          status: "ready",
          profileId: "openai:work",
          modelServiceTiers: [
            {
              modelId: "synthetic-sol",
              runtimeId: "codex",
              api: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              serviceTiers: ["priority", "ultrafast"],
            },
          ],
        });
      } else {
        expect(outcome?.status).toBe("ready");
        expect(outcome?.profileId).toBeUndefined();
        expect(outcome?.modelServiceTiers).toBeUndefined();
      }
    },
  );

  it("keeps a pinned text-only catalog independent of the account used to read it", async () => {
    profiles.store = {
      version: 1,
      profiles: {
        "openai:work": { type: "api_key", provider: "openai", key: "synthetic-work-key" },
      },
    };
    listModelsMock.mockResolvedValue(opaqueCatalog());
    const params = { ...catalogParams, config: { auth: { order: { openai: ["openai:work"] } } } };
    const live = await loadCodexAppServerModelCatalog(params, undefined);
    expect(Reflect.get(live[0]!, catalogProfile)).toBe("openai:work");
    rpc.epoch += 1;
    rpc.request.mockImplementation(async ({ method, requestParams }) =>
      method === "config/read"
        ? {
            config: requestParams.cwd === "." ? { model_catalog_json: "/fixture/models.json" } : {},
          }
        : { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    );
    const pinned = await loadCodexAppServerModelCatalog(params, undefined);
    expect(pinned[0]?.input).toEqual(["text"]);
    expect(Object.getOwnPropertySymbols(pinned[0] ?? {})).not.toContain(catalogProfile);
    expect(await loadCodexAppServerModelCatalog(params, undefined)).toEqual(pinned);
    expect(rpc.request.mock.calls.filter(([call]) => call.method === "config/read")).toEqual([
      [{ method: "config/read", requestParams: { includeLayers: false, cwd: "." } }],
      [{ method: "config/read", requestParams: { includeLayers: false, cwd: "." } }],
    ]);
  });

  it.each([true, false])(
    "retains the server catalog scope across uncached discovery until invalidation (pinned: %s)",
    async (pinned) => {
      profiles.store.profiles["openai:work"] = createCodexTestOAuthProfile("work");
      const plugin = { appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" } };
      const project = { model_catalog_json: "/fixture/models.json" };
      const account = () => ({
        account: { type: "chatgpt", email: "work@example.test", planType: "plus" },
        requiresOpenaiAuth: true,
        workspaceRouting: { chatgptAccountId: "work" },
      });
      mockDiscovery(account, pinned ? project : {});
      listModelsMock.mockResolvedValue({
        models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
      });
      const check = async (params: typeof catalogParams, expectedPin: boolean) => {
        const [row] = await loadCodexAppServerModelCatalog(params, plugin);
        expect(row?.input).toEqual(["text"]);
        expect(Reflect.get(row!, catalogProfile)).toBe(expectedPin ? undefined : "openai:work");
        expect(row?.compat?.supportedServiceTiers).toEqual(expectedPin ? [] : undefined);
      };
      await check(catalogParams, pinned);
      mockDiscovery(account, pinned ? {} : project);
      await check({ ...catalogParams, config: {} }, pinned);
      rpc.epoch += 1;
      await check(catalogParams, !pinned);
      await check(catalogParams, !pinned);
      expect(listModelsMock).toHaveBeenCalledTimes(3);
      expect(rpc.request.mock.calls.filter(([call]) => call.method === "config/read")).toHaveLength(
        2,
      );
    },
  );

  it("keeps audio restrictions without imposing a global Fast limit for an unidentified catalog", async () => {
    mockDiscovery(() => ({ account: null, requiresOpenaiAuth: true }));
    listModelsMock.mockResolvedValue({
      models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
    });
    const [row] = await loadCodexAppServerModelCatalog(catalogParams, {
      appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" },
    });
    expect(row?.input).toEqual(["text"]);
    expect(Reflect.get(row!, catalogProfile)).toBeUndefined();
    expect(row?.compat?.supportedServiceTiers).toBeUndefined();
  });

  it("publishes the native user-home catalog when config/read returns an empty result", async () => {
    rpc.request.mockImplementation(async ({ method }) =>
      method === "config/read" ? {} : { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    );
    listModelsMock.mockResolvedValue({
      models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
    });
    const [row] = await loadCodexAppServerModelCatalog(catalogParams, {
      appServer: { transport: "unix", url: "unix:///tmp/catalog.sock", homeScope: "user" },
    });
    expect(row?.input).toEqual(["text"]);
    expect(row?.compat?.supportedServiceTiers).toBeUndefined();
    expect(Object.getOwnPropertySymbols(row ?? {})).not.toContain(catalogProfile);
    expect(listModelsMock).toHaveBeenCalledTimes(1);
  });

  it("rechecks unknown catalog scope after expiry without an account change", async () => {
    const account = { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    let reads = 0;
    rpc.request.mockImplementation(async ({ method }) => {
      if (method !== "config/read") {
        return account;
      }
      if (++reads === 1) {
        throw new CodexAppServerRpcError(
          { code: -32603, message: "temporary failure" },
          "config/read",
        );
      }
      return { config: { model_catalog_json: "/fixture/models.json" } };
    });
    listModelsMock.mockResolvedValue({
      models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
    });
    const first = await owner.load(catalogParams, undefined);
    expect(first.entries[0]?.compat?.supportedServiceTiers).toBeUndefined();
    expect(await owner.load(catalogParams, undefined)).toEqual(first);
    expect(reads).toBe(1);
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now + 300_001);
    try {
      const next = await owner.load(catalogParams, undefined);
      expect(next.entries[0]?.compat?.supportedServiceTiers).toEqual([]);
      expect(reads).toBe(2);
      expect(listModelsMock).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps model/list available without profile exemptions when config/read fails", async () => {
    profiles.store.profiles["openai:work"] = {
      type: "api_key",
      provider: "openai",
      key: "synthetic-work-key",
    };
    const params = { ...catalogParams, config: { auth: { order: { openai: ["openai:work"] } } } };
    listModelsMock.mockResolvedValue({
      models: [{ ...opaqueCatalog().models[0]!, serviceTiers: [] }],
    });
    rpc.request
      .mockResolvedValueOnce({ account: { type: "apiKey" }, requiresOpenaiAuth: true })
      .mockRejectedValueOnce(
        new CodexAppServerRpcError(
          { code: -32603, message: "invalid project TOML" },
          "config/read",
        ),
      );
    const [row] = await loadCodexAppServerModelCatalog(params, undefined);
    expect(row?.input).toEqual(["text"]);
    expect(Reflect.get(row!, catalogProfile)).toBeUndefined();
    expect(row?.compat?.supportedServiceTiers).toBeUndefined();
    expect(read({ config: params.config })).toEqual({ accountType: "apiKey", authMode: "api_key" });
    rpc.epoch += 1;
    const [recovered] = await loadCodexAppServerModelCatalog(params, undefined);
    expect(Reflect.get(recovered!, catalogProfile)).toBe("openai:work");
    expect(recovered?.compat?.supportedServiceTiers).toBeUndefined();
  });

  it("uses the SIWC provider catalog after switching from a native API-key profile", async () => {
    const authOrder = ["openai:work", "openai:sharing"];
    profiles.store = {
      version: 1,
      profiles: {
        "openai:work": { type: "api_key", provider: "openai", key: "synthetic-work-key" },
        "openai:sharing": {
          type: "oauth",
          provider: "openai",
          authFlow: "chatgpt-token-sharing",
          access: "synthetic-scoped-access",
          refresh: "synthetic-refresh",
          expires: Date.now() + 60_000,
        },
      },
    };
    const params = {
      ...catalogParams,
      config: { auth: { order: { openai: authOrder } } },
    };
    listModelsMock.mockResolvedValue({
      models: [
        {
          id: "synthetic-native-only",
          model: "synthetic-native-only",
          inputModalities: ["text"],
          supportedReasoningEfforts: [],
        },
      ],
    });

    const catalog = await owner.load(params, undefined);
    expect(catalog.entries).toContainEqual(
      expect.objectContaining({
        id: "synthetic-native-only",
        nativeRuntime: "codex",
        [catalogProfile]: "openai:work",
      }),
    );
    expect(JSON.stringify(catalog)).not.toContain("openai:work");
    expect(
      owner.read({ ...params, provider: "openai", modelId: "synthetic-native-only" }, undefined),
    ).toEqual({ accountType: "apiKey", authMode: "api_key" });

    authOrder.reverse();
    expect(await owner.load(params, undefined)).toEqual({ entries: [] });
    expect(listModelsMock).toHaveBeenCalledOnce();
    expect(withCodexAppServerJsonClient).toHaveBeenCalledOnce();
    expect(
      owner.read({ ...params, provider: "openai", modelId: "synthetic-native-only" }, undefined),
    ).toBeUndefined();
  });

  it.each(["token"] as const)(
    "retains the observed native %s mode through discovery",
    async (mode) => {
      vi.mocked(probeCodexNativeAuth).mockResolvedValue({
        apiKey: "native-presence",
        source: "native login",
        mode,
      });
      mockDiscovery(() => ({ account: { type: "chatgpt" }, requiresOpenaiAuth: true }));
      listModelsMock.mockResolvedValue(opaqueCatalog());
      await owner.load(catalogParams, nativePluginConfig);
      expect(read({}, nativePluginConfig)).toEqual({ accountType: "chatgpt", authMode: mode });
      rpc.epoch += 1;
      expect(read({}, nativePluginConfig)).toBeUndefined();
    },
  );

  it("discovers configured hidden models without exposing other hidden models or readiness", async () => {
    const models = ["visible", "configured", "other-agent", "unconfigured", "other-provider"].map(
      (name) => ({
        id: `synthetic-${name}`,
        model: `synthetic-${name}`,
        hidden: name !== "visible",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["high", "ultra"],
      }),
    );
    listModelsMock.mockImplementation(async (options) => ({
      models: models.filter((model) => options?.includeHidden || !model.hidden),
    }));
    const params = {
      ...catalogParams,
      configuredModelRefs: [
        { provider: "openai", model: "synthetic-configured" },
        { provider: "another", model: "synthetic-other-provider" },
      ],
    };
    const { entries: catalog } = await owner.load(params, undefined);
    expect(catalog.map((model) => model.id)).toEqual(["synthetic-visible", "synthetic-configured"]);
    expect(catalog[1]).toMatchObject({
      nativeRuntime: "codex",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["high", "ultra"] },
    });
    expect(catalog[1]?.api).toBeUndefined();
    for (const model of models) {
      expect(read({ modelId: model.id })).toEqual(
        model.id === "synthetic-visible" || model.id === "synthetic-configured"
          ? { accountType: "apiKey", authMode: "api_key" }
          : undefined,
      );
    }
    await owner.load({ ...params, configuredModelRefs: [] }, undefined);
    expect(read({ modelId: "synthetic-configured" })).toBeUndefined();
  });

  it("bounds the live call with the configured discovery timeout", async () => {
    listModelsMock.mockResolvedValue({ models: [] });
    await loadCodexAppServerModelCatalog(catalogParams, { discovery: { timeoutMs: 750 } });
    expect(withCodexAppServerJsonClient).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ timeoutMs: 750 }),
      expect.any(Function),
    );
  });
  it.each([
    {
      account: { type: "apiKey" },
      mode: "apiKey",
      readiness: { accountType: "apiKey", authMode: "api_key" },
    },
    { account: null, mode: undefined, readiness: undefined },
  ])(
    "preserves account mode $mode without importing credentials",
    async ({ account, mode, readiness }) => {
      vi.mocked(probeCodexNativeAuth).mockResolvedValue({
        apiKey: "native-presence",
        source: "native login",
        mode: mode === "chatgpt" ? "oauth" : "api-key",
      });
      listModelsMock.mockResolvedValue(opaqueCatalog());
      mockDiscovery(() => ({ account, requiresOpenaiAuth: true }));
      const result = await owner.load(catalogParams, nativePluginConfig);
      expect(result.entries).toContainEqual(expect.objectContaining({ id: "synthetic-opaque" }));
      expect(result.outcomes).toEqual([
        {
          provider: "openai",
          status: account ? "ready" : "unavailable",
          ...(account ? { modelAccessPrograms: [] } : {}),
        },
      ]);
      expect(read({}, nativePluginConfig)).toEqual(readiness);
      expect(read({ agentId: "another" }, nativePluginConfig)).toBeUndefined();
      expect(read({ agentDir: "/tmp/another-agent" }, nativePluginConfig)).toBeUndefined();
      expect(read({ workspaceDir: "/tmp/another-workspace" }, nativePluginConfig)).toBeUndefined();
      expect(read({ config: { ...catalogParams.config } }, nativePluginConfig)).toBeUndefined();
      expect(read({ modelId: "unlisted" }, nativePluginConfig)).toBeUndefined();
      expect(read({ provider: "another" }, nativePluginConfig)).toBeUndefined();
      expect(
        owner.read({ ...catalogParams, provider: "openai", modelId: "synthetic-opaque" }, {}),
      ).toBeUndefined();
      rpc.epoch += 1;
      expect(read({}, nativePluginConfig)).toBeUndefined();
    },
  );

  it("discovers once per catalog app-server, account revision, scope and Codex cache TTL", async () => {
    listModelsMock.mockResolvedValue(opaqueCatalog());
    const first = await owner.load(catalogParams, undefined);
    expect(first.entries).toHaveLength(1);
    expect(await owner.load(catalogParams, undefined)).toEqual(first);
    expect(read()).toEqual({ accountType: "apiKey", authMode: "api_key" });
    expect(listModelsMock).toHaveBeenCalledTimes(1);
    await owner.load({ ...catalogParams, workspaceDir: "/tmp/other-workspace" }, undefined);
    expect(listModelsMock).toHaveBeenCalledTimes(2);
    rpc.epoch += 1;
    await owner.load(catalogParams, undefined);
    expect(listModelsMock).toHaveBeenCalledTimes(3);
    const now = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(now + 300_001);
    try {
      await owner.load(catalogParams, undefined);
    } finally {
      clock.mockRestore();
    }
    expect(listModelsMock).toHaveBeenCalledTimes(4);
  });

  it("lists again for each account an unowned app-server switches to without notifying", async () => {
    const accounts = {
      a: { account: { type: "chatgpt", email: "a@example.test" }, requiresOpenaiAuth: true },
      b: { account: { type: "apiKey" }, requiresOpenaiAuth: true },
    };
    const listed: string[] = [];
    let current: keyof typeof accounts = "a";
    mockDiscovery(() => accounts[current]);
    listModelsMock.mockImplementation(async () => {
      listed.push(current);
      return opaqueCatalog();
    });
    for (const account of ["a", "a", "b", "b", "a"] as const) {
      current = account;
      await owner.load(catalogParams, undefined);
    }
    expect(listed).toEqual(["a", "b", "a"]);
  });

  it("revokes prior readiness on failed or disabled refresh", async () => {
    listModelsMock.mockResolvedValue(opaqueCatalog());
    await owner.load(catalogParams, undefined);
    expect(read()).toEqual({ accountType: "apiKey", authMode: "api_key" });
    rpc.epoch += 1;
    rpc.request.mockRejectedValueOnce(new Error("synthetic account failure"));
    await expect(owner.load(catalogParams, undefined)).rejects.toThrow("synthetic account failure");
    expect(read()).toBeUndefined();
    await owner.load(catalogParams, undefined);
    await owner.load(catalogParams, { discovery: { enabled: false } });
    expect(read()).toBeUndefined();
  });

  it("cannot publish superseded or disposed asynchronous observations", async () => {
    listModelsMock.mockResolvedValue(opaqueCatalog());
    const pending = createDeferred<unknown>();
    const pendingStarted = createDeferred<void>();
    rpc.request.mockImplementationOnce(() => {
      pendingStarted.resolve();
      return pending.promise;
    });
    const older = owner.load(catalogParams, undefined);
    await pendingStarted.promise;
    expect(read()).toBeUndefined();
    await owner.load(catalogParams, undefined);
    pending.resolve({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
    expect(await older).toEqual({ entries: [] });
    expect(read()).toEqual({ accountType: "apiKey", authMode: "api_key" });
    const disposed = createDeferred<unknown>();
    const disposedStarted = createDeferred<void>();
    rpc.request.mockImplementationOnce(() => {
      disposedStarted.resolve();
      return disposed.promise;
    });
    rpc.epoch += 1;
    const late = owner.load(catalogParams, undefined);
    await disposedStarted.promise;
    owner.dispose();
    disposed.resolve({ account: { type: "apiKey" }, requiresOpenaiAuth: true });
    expect(await late).toEqual({ entries: [] });
    expect(read()).toBeUndefined();
  });
});
