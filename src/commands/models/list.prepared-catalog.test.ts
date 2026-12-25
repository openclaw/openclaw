import assert from "node:assert/strict";
import { Chalk } from "chalk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { stripAnsi, visibleWidth } from "../../../packages/terminal-core/src/ansi.js";
import * as terminalTheme from "../../../packages/terminal-core/src/theme.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import { createModelRuntimeChoiceOwnerFixture } from "../../agents/model-runtime-choice.test-support.js";
import { reportProviderCatalogSecretFailure } from "../../agents/models-config.providers.catalog-context.js";
import * as catalog from "../../agents/prepared-model-catalog.js";
import { bindPreparedModelRuntimeAuth } from "../../agents/prepared-model-runtime-auth.js";
import { markPreparedModelCatalogFull } from "../../agents/prepared-model-runtime.full-catalog.js";
import type { PreparedModelRuntimeSnapshot } from "../../agents/prepared-model-runtime.types.js";
import * as localStateOwner from "../../cli/local-state-owner.js";
import * as runtimeConfig from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as gateway from "../../gateway/call.js";
import * as gatewayLock from "../../infra/gateway-lock.js";
import * as proxyLifecycle from "../../infra/net/proxy/proxy-lifecycle.js";
import type { ProviderCatalogOutcome } from "../../plugins/provider-catalog-outcome.js";
import { SecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { modelsListCommand } from "./list.list-command.js";
import type { ModelRow } from "./list.types.js";
import * as configLoader from "./load-config.js";

const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
  writeJson: vi.fn(),
  writeStdout: vi.fn(),
};
const model: ModelChoice = {
  provider: "catalog-provider",
  id: "Reader",
  name: "Reader model",
  input: ["text", "image"],
  contextWindow: 128000,
  contextTokens: 64000,
  local: true,
  available: true,
  alias: "work",
  tags: ["default"],
};
const cfg: OpenClawConfig = {
  agents: {
    ownership: "explicit",
    entries: { work: { workspace: "/tmp/published-cli-work" } },
    defaults: { model: { primary: "catalog-provider/Reader" } },
  },
  models: {
    providers: {
      "catalog-provider": {
        api: "anthropic-messages",
        baseUrl: "https://catalog.example.test",
        models: [],
      },
    },
  },
};
function createOwner(
  config: OpenClawConfig = cfg,
  providerOutcomes: ProviderCatalogOutcome[] = [],
): PreparedModelRuntimeSnapshot {
  const entry = {
    ...model,
    api: "anthropic-messages" as const,
    baseUrl: "https://catalog.example.test",
    input: ["text" as const],
  };
  const owner: PreparedModelRuntimeSnapshot = {
    ...createModelRuntimeChoiceOwnerFixture(config),
    catalogOwner: { agentId: "work", workspaceDir: "/tmp/published-cli-work" },
    agentId: "work",
    agentDir: "/tmp/published-cli-agent",
    workspaceDir: "/tmp/published-cli-work",
    authModes: { "catalog-provider": "api_key" },
    modelCatalog: markPreparedModelCatalogFull({
      entries: [entry],
      routeVariants: [entry],
      providerOutcomes,
    }),
    createStores() {
      throw new Error("Inventory must not start model execution");
    },
  };
  bindPreparedModelRuntimeAuth(owner, {
    store: createAuthProfileStoreFixture({
      "catalog-provider:test": createApiKeyCredential("catalog-provider", "synthetic-catalog-key"),
    }),
  });
  return owner;
}
let owner: PreparedModelRuntimeSnapshot;
beforeEach(() => {
  vi.clearAllMocks();
  owner = createOwner();
  vi.spyOn(localStateOwner, "runWithLocalStateOwner").mockImplementation(async ({ runLocal }) =>
    runLocal({
      config: cfg,
      env: process.env,
      signal: new AbortController().signal,
      assertCurrent() {},
    }),
  );
  vi.spyOn(runtimeConfig, "captureRuntimeConfigAsyncReader").mockReturnValue(
    Object.assign(
      async () => {
        runtimeConfig.setRuntimeConfigSnapshot(cfg, cfg);
        return cfg;
      },
      { assertCurrent() {} },
    ),
  );
  vi.spyOn(configLoader, "loadModelsConfig").mockResolvedValue(cfg);
  vi.spyOn(gateway, "isImplicitLocalGatewayTarget").mockResolvedValue(true);
  vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
    pid: 123,
    port: 19001,
    createdAt: "fixture",
  });
  vi.spyOn(gateway, "callGateway").mockResolvedValue({ models: [model] });
  vi.spyOn(proxyLifecycle, "startProxy").mockResolvedValue(null);
  vi.spyOn(proxyLifecycle, "stopProxy").mockResolvedValue();
  vi.spyOn(catalog, "withPreparedModelCatalogOwner").mockImplementation(
    async (_params, read) => await read(owner),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  runtimeConfig.clearRuntimeConfigSnapshot();
});

async function list(options: Parameters<typeof modelsListCommand>[0]) {
  return withEnvAsync({ OPENCLAW_GATEWAY_PORT: undefined }, () =>
    modelsListCommand(options, runtime),
  );
}

function expectModelRows(models: Partial<ModelRow>[], details: Record<string, unknown>) {
  expect(runtime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      models: models.map((row) => expect.objectContaining(row)),
      ...details,
    }),
    2,
  );
}

function gatewayModels(...models: ModelChoice[]) {
  vi.mocked(gateway.callGateway).mockResolvedValue({ models });
}

describe("models list published transport", () => {
  it.each([false, true])("keeps exact list keys (reverse=%s)", async (reverse) => {
    const rows = [
      { ...model, provider: "custom", id: "model", alias: "flat", tags: [] },
      { ...model, provider: "custom", id: "custom/model", alias: "nested", tags: [] },
    ];
    if (reverse) {
      rows.reverse();
    }
    gatewayModels(...rows);
    await list({ json: true });
    expectModelRows(
      rows.map(({ id, alias }) => ({ key: `custom/${id}`, tags: [`alias:${alias}`] })),
      { count: 2 },
    );
  });

  it.each(["ready", "unavailable"] as const)(
    "reports configured ids missing from a %s listing without changing availability",
    async (status) => {
      const outcome = {
        provider: model.provider,
        status,
        unlistedConfiguredModelIds: ["Reader", "Absent"],
      };
      vi.mocked(gateway.callGateway).mockResolvedValue({
        models: [model],
        providerOutcomes: [outcome],
      });
      await list({ json: true });
      expectModelRows(
        [{ key: "catalog-provider/Reader", available: true, tags: ["default", "alias:work"] }],
        {
          providerOutcomes: [
            {
              provider: "catalog-provider",
              status,
              ...(status === "ready" ? { unlistedConfiguredModelIds: ["Reader", "Absent"] } : {}),
            },
          ],
        },
      );
      const warnings = runtime.error.mock.calls
        .flat()
        .filter((message) => String(message).includes("last successful server catalog"));
      expect(warnings).toEqual(
        status === "ready"
          ? ["Reader", "Absent"].map((id) =>
              expect.stringContaining(`Configured model "catalog-provider/${id}" is not present`),
            )
          : [],
      );
    },
  );

  it("refreshes the selected Gateway's inventory without resolving local provider secrets", async () => {
    vi.mocked(configLoader.loadModelsConfig).mockRejectedValue(
      new Error("Local provider secret unavailable"),
    );
    gatewayModels(model, { provider: "catalog-provider", id: "reader", name: "Unknown route" });
    await list({ agent: "work", provider: "catalog-provider", json: true, refresh: true });
    expect(configLoader.loadModelsConfig).not.toHaveBeenCalled();
    expect(catalog.withPreparedModelCatalogOwner).not.toHaveBeenCalled();
    expect(proxyLifecycle.startProxy).not.toHaveBeenCalled();
    expect(localStateOwner.runWithLocalStateOwner).not.toHaveBeenCalled();
    expect(gateway.callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        caps: ["model-selection-policy"],
        requiredCapabilities: ["published-model-catalog"],
        localPortOverride: 19001,
        params: expect.objectContaining({
          agentId: "work",
          provider: "catalog-provider",
          refresh: true,
        }),
      }),
    );
    expectModelRows(
      [
        {
          key: "catalog-provider/Reader",
          input: "text+image",
          available: true,
          tags: ["default", "alias:work"],
        },
        { key: "catalog-provider/reader", input: "-", local: null, available: null },
      ],
      { count: 2 },
    );
  });

  it("does not substitute local inventory after Gateway authorization fails", async () => {
    const failure = new Error("Gateway rejected authorization");
    vi.mocked(gateway.callGateway).mockRejectedValue(failure);
    await expect(list({ all: true, json: true })).rejects.toBe(failure);
    expect(catalog.withPreparedModelCatalogOwner).not.toHaveBeenCalled();
    expect(runtime.writeJson).not.toHaveBeenCalled();
  });

  it("treats an explicit Gateway port as a selected target even without a local lock", async () => {
    await withEnvAsync({ OPENCLAW_GATEWAY_PORT: "19002" }, () =>
      modelsListCommand({ json: true }, runtime),
    );
    expect(gatewayLock.readActiveGatewayLockIdentity).not.toHaveBeenCalled();
    expect(catalog.withPreparedModelCatalogOwner).not.toHaveBeenCalled();
    expect(gateway.callGateway).toHaveBeenCalledOnce();
  });

  it("reports rejected discovery with empty provider inventory in text", async () => {
    const outcome = { provider: "xai", profileId: "xai:work", status: "auth-rejected" };
    vi.mocked(gateway.callGateway).mockResolvedValue({
      models: [],
      providerOutcomes: [outcome],
    });

    await list({ provider: "xai", agent: "work", json: false, plain: false });

    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("rejected for xai (profile xai:work)"),
    );
    expect(runtime.log).toHaveBeenCalledExactlyOnceWith("No models found.");
  });

  it.each(["remote", "implicit"] as const)(
    "does not use local endpoints for %s Gateway outcomes",
    async (target) => {
      const localConfig: OpenClawConfig = {
        ...cfg,
        ...(target === "remote"
          ? { gateway: { mode: "remote", remote: { url: "wss://selected-gateway.example" } } }
          : {}),
        models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11599", models: [] } } },
      };
      vi.mocked(runtimeConfig.captureRuntimeConfigAsyncReader).mockReturnValue(
        Object.assign(async () => localConfig, { assertCurrent() {} }),
      );
      vi.mocked(gateway.isImplicitLocalGatewayTarget).mockResolvedValue(target === "implicit");
      vi.mocked(gateway.callGateway).mockResolvedValue({
        models: [],
        providerOutcomes: [{ provider: "ollama", status: "unavailable" }],
      });

      await list({ refresh: true });

      expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
        "Model discovery is unavailable for ollama. Check provider credentials and models.providers.ollama.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
      );
      expect(configLoader.loadModelsConfig).not.toHaveBeenCalled();
    },
  );

  const ollamaFixHint =
    "Check provider credentials and models.providers.ollama.baseUrl (http://127.0.0.1:11599/). If you host the server, make sure it’s running. Then run openclaw models list --refresh.";

  function configureOllamaEndpoint(baseUrl: string) {
    const config: OpenClawConfig = {
      ...cfg,
      models: { providers: { ollama: { baseUrl, models: [] } } },
    };
    vi.mocked(runtimeConfig.captureRuntimeConfigAsyncReader).mockReturnValue(
      Object.assign(async () => config, { assertCurrent() {} }),
    );
    vi.mocked(configLoader.loadModelsConfig).mockResolvedValue(config);
    return config;
  }

  it("preserves published rows without blaming the server when a discovery secret is unavailable", async () => {
    configureOllamaEndpoint("http://127.0.0.1:11599");
    const failure = new SecretSurfaceUnavailableError({
      ownerKind: "provider",
      ownerId: "ollama",
      state: "unavailable",
      paths: ["models.providers.ollama.apiKey"],
      refKeys: ["env:default:FIXTURE_OLLAMA_KEY"],
      reason: "secret reference was not found",
    });
    const providerOutcomes: ProviderCatalogOutcome[] = [];
    await reportProviderCatalogSecretFailure(failure, {
      provider: { id: "ollama" },
      reportCatalogOutcome: (outcome) => providerOutcomes.push(outcome),
    });
    const publishedModel = { ...model, provider: "ollama" };
    vi.mocked(gateway.callGateway).mockResolvedValueOnce({
      models: [publishedModel],
      refreshFailed: true,
      providerOutcomes,
    });

    await list({ json: true, refresh: true });

    expect(runtime.error.mock.calls.flat()).toEqual([
      "Model discovery is unavailable for ollama. Check provider credentials and models.providers.ollama.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
      "Model discovery could not refresh all providers. Showing the available published model list.",
    ]);
    expectModelRows([{ key: "ollama/Reader", available: true }], {
      count: 1,
      providerOutcomes: [{ provider: "ollama", status: "unavailable" }],
    });
    expect(JSON.stringify(runtime.writeJson.mock.calls)).not.toContain(failure.message);

    runtime.error.mockClear();
    runtime.writeJson.mockClear();
    vi.mocked(gateway.callGateway).mockResolvedValueOnce({
      models: [publishedModel],
      providerOutcomes: [{ provider: "ollama", status: "ready" }],
    });
    await list({ json: true, refresh: true });
    expect(runtime.error).not.toHaveBeenCalled();
    expectModelRows([{ key: "ollama/Reader", available: true }], {
      count: 1,
      providerOutcomes: [{ provider: "ollama", status: "ready" }],
    });
  });

  it("names the affected profile and strips private endpoint details from discovery warnings", async () => {
    const localConfig = configureOllamaEndpoint(
      "https://USER:PASS@inner.example/?access_token=fixture-token#fixture-fragment",
    );
    vi.mocked(gatewayLock.readActiveGatewayLockIdentity).mockResolvedValue(undefined);
    owner = createOwner(localConfig, [
      { provider: "ollama", profileId: "ollama:local", status: "unavailable" },
    ]);

    await list({});

    expect(runtime.error.mock.calls.flat()).toEqual([
      "Gateway is not running. Showing the local cached model catalog. Use --refresh to discover provider models.",
      `Model discovery is unavailable for ollama (profile ollama:local). ${ollamaFixHint.replace("http://127.0.0.1:11599/", "https://inner.example/")}`,
    ]);
    const warning = JSON.stringify(runtime.error.mock.calls);
    for (const privatePart of ["USER", "PASS", "fixture-token", "fixture-fragment"]) {
      expect(warning).not.toContain(privatePart);
    }
  });

  it("uses the local catalog owner's resolved configuration for endpoint guidance", async () => {
    const connectionConfig = configureOllamaEndpoint("http://127.0.0.1:11599");
    const localConfig: OpenClawConfig = {
      ...connectionConfig,
      models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11600", models: [] } } },
    };
    vi.mocked(configLoader.loadModelsConfig).mockResolvedValue(localConfig);
    vi.mocked(gatewayLock.readActiveGatewayLockIdentity).mockResolvedValue(undefined);
    owner = createOwner(localConfig, [{ provider: "ollama", status: "unavailable" }]);

    await list({});

    expect(runtime.error.mock.calls.flat()).toEqual([
      "Gateway is not running. Showing the local cached model catalog. Use --refresh to discover provider models.",
      `Model discovery is unavailable for ollama. ${ollamaFixHint.replace("11599", "11600")}`,
    ]);
    expect(catalog.withPreparedModelCatalogOwner).toHaveBeenCalledWith(
      expect.objectContaining({ config: localConfig }),
      expect.any(Function),
    );
  });

  it("does not print an unparseable server URL", async () => {
    const localConfig = configureOllamaEndpoint(
      "http://fixture-user:fixture-password@[bad]?token=fixture-token",
    );
    vi.mocked(gatewayLock.readActiveGatewayLockIdentity).mockResolvedValue(undefined);
    owner = createOwner(localConfig, [{ provider: "ollama", status: "unavailable" }]);

    await list({});

    expect(runtime.error.mock.calls.flat()).toEqual([
      "Gateway is not running. Showing the local cached model catalog. Use --refresh to discover provider models.",
      "Model discovery is unavailable for ollama. Run openclaw models list --refresh; if it still fails, check the provider in Models in the Control UI.",
    ]);
  });

  it("preserves model rows and public discovery facts without printing raw provider errors", async () => {
    const providerOutcomes = [
      { provider: "catalog-provider", status: "ready" },
      { provider: "\u001b[31mxai\u001b[0m", status: "auth-rejected", profileId: "work\nnext" },
      { provider: "offline", status: "unavailable" },
    ];
    vi.mocked(gateway.callGateway).mockResolvedValue({
      models: [model],
      refreshFailed: true,
      providerOutcomes: providerOutcomes.map((outcome) => ({
        ...outcome,
        message: "synthetic-private-provider-response",
      })),
    });

    await list({ json: true });

    expectModelRows([{ key: "catalog-provider/Reader", available: true }], {
      count: 1,
      providerOutcomes,
    });
    const errors = runtime.error.mock.calls.flat().map(String);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("could not refresh all providers"),
        "Model discovery authentication was rejected for xai (profile work\\nnext). Open Models in the Control UI to check sign-in and catalog access, then run openclaw models list --refresh.",
        "Model discovery is unavailable for offline. Check provider credentials and models.providers.offline.baseUrl on the selected Gateway, then run openclaw models list --refresh.",
      ]),
    );
    expect(errors.filter((message) => message.includes("rejected for xai"))).toHaveLength(1);
    expect(errors.filter((message) => message.includes("unavailable for offline"))).toHaveLength(1);
    expect(JSON.stringify(runtime.error.mock.calls)).not.toContain("synthetic-private");
  });

  it.each([false, true])(
    "releases standalone refresh routing (discovery fails=%s)",
    async (fails) => {
      vi.mocked(gatewayLock.readActiveGatewayLockIdentity).mockResolvedValue(undefined);
      const handle = { proxyUrl: "http://proxy.example.test", stop: vi.fn(), kill: vi.fn() };
      vi.mocked(proxyLifecycle.startProxy).mockResolvedValue(handle);
      vi.mocked(catalog.withPreparedModelCatalogOwner).mockImplementation(async (_params, read) => {
        expect(proxyLifecycle.startProxy).toHaveBeenCalledTimes(1);
        expect(proxyLifecycle.stopProxy).not.toHaveBeenCalled();
        if (fails) {
          throw new Error("discovery failed");
        }
        return await read(createOwner());
      });
      const refresh = list({ agent: "work", all: true, json: true, refresh: true });
      if (fails) {
        await expect(refresh).rejects.toThrow("discovery failed");
      } else {
        await refresh;
        expectModelRows([{ key: "catalog-provider/Reader", contextWindow: 128000 }], { count: 1 });
      }
      expect(runtime.error).toHaveBeenCalledWith(
        "Gateway is not running. Refreshing the local model catalog.",
      );
      expect(gateway.callGateway).not.toHaveBeenCalled();
      expect(localStateOwner.runWithLocalStateOwner).toHaveBeenCalledWith(
        expect.objectContaining({ method: "models.list", onForeignOwner: "refuse" }),
      );
      expect(proxyLifecycle.startProxy).toHaveBeenCalledExactlyOnceWith(cfg.proxy);
      expect(proxyLifecycle.stopProxy).toHaveBeenCalledExactlyOnceWith(handle);
    },
  );

  it.each([
    [{ json: true, plain: true }, expect.stringContaining("Choose either --json or --plain")],
    [{ provider: "Example Provider", json: true }, expect.stringContaining("Invalid provider")],
  ] as const)("rejects invalid options %j before reading a catalog", async (options, error) => {
    await expect(list(options)).rejects.toMatchObject({ name: "ExpectedCliError", message: error });
    expect(gateway.callGateway).not.toHaveBeenCalled();
    expect(catalog.withPreparedModelCatalogOwner).not.toHaveBeenCalled();
  });

  it("filters only proven local rows and renders their exact keys in plain output", async () => {
    gatewayModels(
      model,
      { ...model, id: "remote", local: false },
      { provider: "catalog-provider", id: "unknown", name: "Unknown" },
    );
    await list({ local: true, plain: true });
    expect(runtime.writeStdout).toHaveBeenCalledExactlyOnceWith("catalog-provider/Reader");
    expect(runtime.writeJson).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
  });

  it("projects scoped manualSelectionAllowed alongside availability", async () => {
    const blocked: ModelChoice = {
      ...model,
      id: "Writer",
      name: "Writer model",
      alias: undefined,
      tags: [],
      available: true,
      manualSelectionAllowed: false,
    };
    gatewayModels({ ...model, manualSelectionAllowed: true }, blocked);
    await list({ all: true, json: true });
    expect(gateway.callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        caps: ["model-selection-policy"],
        params: expect.objectContaining({ view: "all", includeDetails: true }),
      }),
    );
    expectModelRows(
      [
        {
          key: "catalog-provider/Reader",
          available: true,
          manualSelectionAllowed: true,
        },
        {
          key: "catalog-provider/Writer",
          available: true,
          manualSelectionAllowed: false,
        },
      ],
      { count: 2 },
    );

    runtime.writeJson.mockClear();
    vi.mocked(gatewayLock.readActiveGatewayLockIdentity).mockResolvedValue(undefined);
    const policyConfig: OpenClawConfig = {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: {
          model: { primary: "catalog-provider/Reader" },
          modelPolicy: { allow: ["catalog-provider/Reader"] },
        },
        entries: {
          work: {
            workspace: "/tmp/published-cli-work",
            modelPolicy: { allow: ["catalog-provider/Reader"] },
          },
        },
      },
    };
    vi.mocked(configLoader.loadModelsConfig).mockResolvedValue(policyConfig);
    const readerEntry = {
      ...model,
      api: "anthropic-messages" as const,
      baseUrl: "https://catalog.example.test",
      input: ["text" as const],
    };
    const writerEntry = {
      ...readerEntry,
      id: "Writer",
      name: "Writer model",
      alias: undefined,
      tags: [],
    };
    owner = {
      ...createModelRuntimeChoiceOwnerFixture(policyConfig),
      catalogOwner: { agentId: "work", workspaceDir: "/tmp/published-cli-work" },
      agentId: "work",
      agentDir: "/tmp/published-cli-agent",
      workspaceDir: "/tmp/published-cli-work",
      authModes: { "catalog-provider": "api_key" },
      modelCatalog: markPreparedModelCatalogFull({
        entries: [readerEntry, writerEntry],
        routeVariants: [readerEntry, writerEntry],
      }),
      createStores() {
        throw new Error("Inventory must not start model execution");
      },
    };
    bindPreparedModelRuntimeAuth(owner, {
      store: createAuthProfileStoreFixture({
        "catalog-provider:test": createApiKeyCredential(
          "catalog-provider",
          "synthetic-catalog-key",
        ),
      }),
    });

    await list({ agent: "work", all: true, json: true });
    expectModelRows(
      [
        {
          key: "catalog-provider/Reader",
          available: true,
          manualSelectionAllowed: true,
        },
        {
          key: "catalog-provider/Writer",
          available: true,
          manualSelectionAllowed: false,
        },
      ],
      { count: 2 },
    );
  });
});

describe("model list terminal table", () => {
  const makeModel = (provider: string, id: string): ModelChoice => ({
    provider,
    id,
    name: `${provider}/${id}`,
    input: ["text"],
    contextWindow: 128_000,
    local: false,
    available: true,
    tags: [],
  });
  it("keeps fixed-width rows aligned when model keys contain wide graphemes", async () => {
    const wideKey = `${"a".repeat(39)}表`;
    gatewayModels(makeModel("a", wideKey));
    await list({});

    const [header, row] = runtime.log.mock.calls.map(([line]) => line);
    const headerInputIndex = (header as string).indexOf("Input");
    const rowInputIndex = (row as string).indexOf("text");
    expect(headerInputIndex).toBeGreaterThan(0);
    expect(rowInputIndex).toBeGreaterThan(0);
    expect(visibleWidth((row as string).slice(0, rowInputIndex))).toBe(
      visibleWidth((header as string).slice(0, headerInputIndex)),
    );
  });

  it.each([false, true])("renders sanitized tags and context caps (rich=%s)", async (rich) => {
    const color = new Chalk({ level: 1 });
    const roles = [
      ["success", color.green],
      ["accentBright", color.cyan],
      ["accent", color.blue],
      ["error", color.red],
      ["warn", color.yellow],
      ["accentDim", color.magenta],
      ["muted", color.gray],
    ] as const;
    vi.spyOn(terminalTheme, "isRich").mockReturnValue(rich);
    for (const [role, paint] of roles) {
      vi.spyOn(terminalTheme.theme, role).mockImplementation(paint);
    }
    const tagCases = [
      ["\u001b[31mdefault\u001b[0m", "default", color.green],
      ["image", "image", color.cyan],
      ["configured", "configured", color.blue],
      ["missing", "missing", color.red],
      ["fallback#2", "fallback#2", color.yellow],
      ["img-fallback#1", "img-fallback#1", color.yellow],
      ["alias:a\tb", "alias:a\\tb", color.magenta],
      ["unknown", "unknown", color.gray],
      ["default", "default", color.green],
    ] as const;
    const tags = tagCases.map(([raw]) => raw);
    const originalTags = [...tags];
    gatewayModels({
      ...makeModel("openai", "gpt-5.5"),
      input: ["text", "image"],
      contextWindow: 400_000,
      contextTokens: 272_000,
      tags,
    });
    await list({});
    const [header, row] = runtime.log.mock.calls.map(([line]) => line as string);
    assert(header !== undefined && row !== undefined);
    expect(stripAnsi(header)).toBe(
      "Model                                      Input      Ctx         Local Auth  Tags",
    );
    expect(
      row.endsWith(tagCases.map(([, clean, paint]) => (rich ? paint(clean) : clean)).join(",")),
    ).toBe(true);
    expect(stripAnsi(row)).toBe(
      `openai/gpt-5.5                             text+image 272k/400k   no    yes   ${tagCases.map(([, clean]) => clean).join(",")}`,
    );
    expect(tags).toEqual(originalTags);
  });
});
