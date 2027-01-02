// oxfmt-ignore
import {
  cleanupPreparedModelRuntimeHarness,
  getPreparedModelRuntimeMocks,
  resetPreparedModelRuntimeHarness,
} from "../agents/prepared-model-runtime.test-harness.js";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as agentScope from "../agents/agent-scope-config.js";
import * as authProfiles from "../agents/auth-profiles.js";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import { refreshPreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { publishOperatorRoleConfigChange } from "./operator-role-policy.js";
import { createMetadataConfig, model } from "./server-chat-metadata-lifecycle.auth.test-support.js";
import { createGatewayChatMetadataLifecycle } from "./server-chat-metadata-lifecycle.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import * as modelRoutes from "./server-methods/models-list-result.openai-routes.test-support.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";

const mocks = getPreparedModelRuntimeMocks();
const config = createMetadataConfig();
config.plugins = { allow: [] };
const providerOwners = mocks.pluginMetadataSnapshot.owners.providers;
const signedIn = {
  version: 1,
  profiles: { "openai:default": { type: "api_key", provider: "openai", key: "sk-test" } },
} as const;
let state: OpenClawTestState;
let sidecars = createGatewaySidecarStopOwner();

beforeEach(async () => {
  const actual = await vi.importActual<typeof agentScope>("../agents/agent-scope-config.js");
  vi.spyOn(agentScope, "resolveAgentWorkspaceDir").mockImplementation(
    actual.resolveAgentWorkspaceDir,
  );
  vi.stubEnv("OPENAI_API_KEY", "");
  state = await createOpenClawTestState({ label: "metadata-rebuild" });
  await resetPreparedModelRuntimeHarness(state);
  mocks.configuredAgentIds = ["main"];
  mocks.pluginMetadataSnapshot.owners.providers = new Map([["openai", ["openai"]]]);
  mocks.authStorage.getAll.mockReturnValue({ openai: { type: "api_key", key: "sk-test" } });
  mocks.preparedAuthStore = structuredClone(signedIn);
  const solo = { provider: "studio", id: "solo", name: "Solo" };
  const shared = { provider: "studio", id: "shared", name: "Shared" };
  const entries = [model, solo, shared, { ...shared, provider: "other" }];
  mocks.buildPreparedModelCatalogSnapshot.mockResolvedValue({ entries, routeVariants: entries });
  sidecars = createGatewaySidecarStopOwner();
});

afterEach(async ({ task }) => {
  await sidecars.stop();
  vi.mocked(agentScope.resolveAgentWorkspaceDir).mockRestore();
  mocks.pluginMetadataSnapshot.owners.providers = providerOwners;
  await cleanupPreparedModelRuntimeHarness(state, task.result?.state === "fail");
  vi.unstubAllEnvs();
});

const publishOwner = (cfg = config) =>
  refreshPreparedModelRuntimeSnapshots(cfg, {
    gatewayLifecycle: true,
    catalogMode: "live",
    allowGatewaySubagentBinding: true,
  });

async function attach(getConfig: () => OpenClawConfig) {
  const context = createDirectChatContext({ getRuntimeConfig: getConfig });
  const lifecycle = await createGatewayChatMetadataLifecycle({
    getConfig,
    log: context.logGateway,
  });
  context.readPreparedModelsList = lifecycle.readModelsList;
  await lifecycle.attachContext(context, sidecars.publish);
  return { context, lifecycle };
}

it("drops removed agents but keeps a pinned workspace when the default moves", async () => {
  const main = { agentDir: state.agentDir("main") };
  const pinned = { workspace: state.path("caf\u00e9"), agentDir: state.agentDir("pinned") };
  let active: OpenClawConfig = {
    ...config,
    agents: { ...config.agents, entries: { main, second: {}, pinned, evicted: {} } },
  };
  mocks.configuredAgentIds = ["main", "second", "pinned", "evicted"];
  await publishOwner(active);
  const { context, lifecycle } = await attach(() => active);
  const read = (agentId: string, retainedOnly = false) =>
    lifecycle.readModelsList(
      { agentId, params: { view: "configured" }, includeManualSelection: false },
      { retainedOnly },
    );
  const expectWithdrawn = (id: string) =>
    expect(read(id, true)).rejects.toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
  const selected = expect.objectContaining({ provider: "openai", id: "gpt-5.4" });
  expect((await read("evicted"))?.models).toContainEqual(selected);
  for (let i = 0; i < 64; i++) {
    await lifecycle.readModelsList({
      agentId: "pinned",
      params: { view: "configured" },
      includeManualSelection: false,
      readScope: { agentId: "pinned", sessionKey: "agent:pinned:chat:" + i },
    });
  }
  for (const agentId of ["main", "second", "pinned"]) {
    expect((await read(agentId))?.models).toContainEqual(selected);
  }
  const discovery = createDeferredCore<{ entries: (typeof model)[]; routeVariants: [] }>();
  mocks.buildPreparedModelCatalogSnapshot.mockImplementationOnce(() => discovery.promise);
  const rebuild = publishOwner(active);
  try {
    vi.mocked(context.broadcast).mockClear();
    active = { ...active, agents: { ...active.agents, entries: { main, pinned } } };
    publishOperatorRoleConfigChange(context);
    await expectWithdrawn("second");
    expect(await read("evicted", true)).toBeUndefined();
    active = { ...active, agents: { ...active.agents, entries: { main, second: {}, pinned } } };
    publishOperatorRoleConfigChange(context);
    await expectWithdrawn("second");
    active = {
      ...active,
      agents: {
        ...active.agents,
        defaults: { ...active.agents?.defaults, workspace: state.path("moved") },
      },
    };
    publishOperatorRoleConfigChange(context);
    const changes = () =>
      vi
        .mocked(context.broadcast)
        .mock.calls.filter(([event]) => event === "chat.metadata.changed")
        .map(([, payload]) => payload);
    expect.soft(changes()).toEqual(
      ["second", "evicted", "main"].map((agentId) => ({
        agentId,
        modelCatalogChanged: true,
        authChanged: true,
        commandsChanged: false,
      })),
    );
    await expectWithdrawn("main");
    const expectKept = async () => {
      publishOperatorRoleConfigChange(context);
      expect.soft((await read("pinned", true))?.models ?? []).toContainEqual(selected);
    };
    await expectKept();
    pinned.workspace += "/.";
    await expectKept();
    pinned.agentDir += "/.";
    await expectKept();
    main.agentDir += "/.";
    await expectKept();
    pinned.workspace = path.relative(process.cwd(), pinned.workspace);
    await expectKept();
    pinned.agentDir = path.relative(process.cwd(), pinned.agentDir);
    main.agentDir = path.relative(process.cwd(), main.agentDir);
    await expectKept();
    active = {
      ...active,
      agents: { ...active.agents, entries: { main: {}, pinned: { workspace: pinned.workspace } } },
    };
    await expectKept();
    expect.soft(changes()).toHaveLength(3);
    if (process.platform === "linux") {
      const changed = { workspace: pinned.workspace.normalize("NFD") };
      active = { ...active, agents: { ...active.agents, entries: { main: {}, pinned: changed } } };
      publishOperatorRoleConfigChange(context);
      await expectWithdrawn("pinned");
    }
  } finally {
    discovery.resolve({ entries: [model], routeVariants: [] });
    await rebuild;
  }
});

it("retains unchanged providers during discovery and immediately applies auth and config removals", async () => {
  let activeConfig = structuredClone(config);
  const workspace = state.path("effective-workspace");
  vi.stubEnv("OPENCLAW_WORKSPACE_DIR", workspace);
  await publishOwner(activeConfig);
  const { context, lifecycle } = await attach(() => activeConfig);
  const request = {
    agentId: "main",
    params: { view: "configured" as const },
    includeManualSelection: false,
  };
  const withinBudget = async <T>(operation: Promise<T>) => {
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("models.list waited for the rebuild")), 1_000);
    });
    try {
      return await Promise.race([operation, budget]);
    } finally {
      clearTimeout(timer);
    }
  };
  const read = async () => {
    const result = await withinBudget(lifecycle.readModelsList(request));
    return result?.models.map(({ provider, id }) => `${provider}/${id}`);
  };
  const rpc = () => modelRoutes.requestModelsList(context, request.params);
  const retry = async () => {
    const response = await withinBudget(rpc());
    const [ok, result, error] = expectDefined(response.mock.calls[0], "models.list reply");
    expect({ ok, result, error }).toMatchObject({
      ok: false,
      result: undefined,
      error: { code: "UNAVAILABLE", retryable: true, retryAfterMs: 0 },
    });
  };
  const initial = await rpc();
  expect(initial.mock.calls[0]?.[1]).toMatchObject({
    models: expect.arrayContaining([expect.objectContaining({ id: model.id })]),
  });
  const published = await read();
  expect(published).toContain("openai/gpt-5.4");
  expect(published).not.toContain("studio/solo");
  const discovery = createDeferredCore<{ entries: (typeof model)[]; routeVariants: [] }>();
  mocks.buildPreparedModelCatalogSnapshot.mockImplementationOnce(() => discovery.promise);
  const rebuild = publishOwner(activeConfig).catch((error: unknown) => error);
  const firstFiltered = modelRoutes.requestModelsList(context, {
    view: "configured",
    provider: "openai",
  });
  try {
    expect(await read()).toContain("openai/gpt-5.4");
    const expectWithdrawal = () =>
      expect(lifecycle.readModelsList(request, { retainedOnly: true })).rejects.toBeInstanceOf(
        PreparedModelRuntimePublicationSupersededError,
      );
    const main = expectDefined(activeConfig.agents?.entries?.main, "main agent");
    main.agentDir = state.agentDir("main");
    publishOperatorRoleConfigChange(context);
    expect.soft((await read()) ?? []).toContain("openai/gpt-5.4");
    main.agentDir = state.path("replacement-agent");
    await expectWithdrawal();
    delete main.agentDir;
    main.workspace = workspace;
    publishOperatorRoleConfigChange(context);
    expect.soft((await read()) ?? []).toContain("openai/gpt-5.4");
    main.workspace = state.path("replacement-workspace");
    publishOperatorRoleConfigChange(context);
    await expectWithdrawal();
    await retry();
    delete main.workspace;
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", state.path("moved-workspace"));
    await expectWithdrawal();
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", workspace);
    publishOperatorRoleConfigChange(context);
    const defaults = expectDefined(activeConfig.agents?.defaults, "agent defaults");
    defaults.authInheritance = { agentId: "other" };
    await expectWithdrawal();
    delete defaults.authInheritance;
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    vi.stubEnv("OPENCLAW_STATE_DIR", state.path("replacement-state"));
    await expectWithdrawal();
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_TEST_UNRELATED", "enabled");
    expect.soft(await lifecycle.readModelsList(request, { retainedOnly: true })).toBeDefined();
    vi.stubEnv("OPENCLAW_TEST_UNRELATED", undefined);
    const lookup = vi.spyOn(authProfiles, "getPreparedRuntimeAuthProfileStoreSnapshot");
    expect(await read()).toContain("openai/gpt-5.4");
    expect.soft(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
    mocks.preparedAuthStore = undefined;
    await expectWithdrawal();
    await retry();
    mocks.preparedAuthStore = structuredClone(signedIn);
    activeConfig = { ...config, plugins: { allow: ["other-plugin"] } };
    expect(await read()).not.toContain("openai/gpt-5.4");
    activeConfig = config;
    expect(await read()).toContain("openai/gpt-5.4");
    activeConfig = { ...config, plugins: {} };
    expect(await read()).toContain("openai/gpt-5.4");
    activeConfig = config;
    mocks.preparedAuthStore = { version: 1, profiles: {} };
    expect(await read()).not.toContain("openai/gpt-5.4");
    mocks.preparedAuthStore = structuredClone(signedIn);
    expect(await read()).toContain("openai/gpt-5.4");
    activeConfig = {
      ...config,
      agents: {
        ...config.agents,
        defaults: { ...config.agents?.defaults, modelPolicy: { allow: [] } },
      },
    };
    expect(await read()).not.toContain("openai/gpt-5.4");
    activeConfig = { ...config, env: { vars: { OPENAI_API_KEY: "" } } };
    expect(await read()).not.toContain("openai/gpt-5.4");
  } finally {
    activeConfig = config;
    discovery.resolve({ entries: [model], routeVariants: [] });
    await Promise.all([rebuild, firstFiltered]);
  }
  const filtered = await firstFiltered;
  expect(filtered.mock.calls[0]?.slice(0, 2)).toMatchObject([
    true,
    { models: expect.arrayContaining([expect.objectContaining({ id: model.id })]) },
  ]);
});
