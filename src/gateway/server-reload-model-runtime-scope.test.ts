import { expect, it } from "vitest";
import { pruneAgentConfig } from "../commands/agents.config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { diffConfigPaths } from "./config-diff.js";
import { buildGatewayReloadPlan } from "./config-reload-plan.js";
import { doesReloadAffectProviderAuth } from "./config-reload-recovery.js";
import { createHotTailPlan } from "./server-reload-handlers.config.test-support.js";
import { createGatewayModelRuntimeReload } from "./server-reload-model-runtime-scope.js";

const agentConfig = (model?: string): OpenClawConfig => ({
  agents: { entries: { main: {}, other: model ? { model } : {} } },
});

it.each<[paths: string[], agentIds: string[] | undefined]>([
  [["agents.entries.Alpha.model", "agents.entries.beta.name"], ["alpha"]],
  [["agents.entries.alpha.model", "meta.lastTouchedAt"], ["alpha"]],
  [[], []],
  [["logging.level"], []],
  [["agents.entries"], undefined],
  [["agents.entries.alpha.model", "models.providers.openai.api"], undefined],
])("resolves the bounded agent scope for %j", (paths, agentIds) => {
  const plan = createHotTailPlan({ changedPaths: paths });
  const { agentIds: result } = createGatewayModelRuntimeReload().prepare(plan, {}, {});
  expect(result).toEqual(agentIds ? new Set(agentIds) : undefined);
});

it("distinguishes alias creation and removal from other edits under collapsed model paths", () => {
  const ref = "acp-antigravity/model.with.dots";
  const named: OpenClawConfig = { agents: { defaults: { models: { [ref]: { alias: "after" } } } } };
  const retains = (
    before: OpenClawConfig,
    after: OpenClawConfig,
    paths = diffConfigPaths(before, after),
  ) =>
    createGatewayModelRuntimeReload().prepare(
      createHotTailPlan({ changedPaths: paths }),
      before,
      after,
    ).scope.retainNativeInventory === true;
  expect(retains({}, named)).toBe(true);
  expect(retains(named, {})).toBe(true);
  expect(retains({}, { agents: { defaults: { models: { [ref]: {} } } } })).toBe(false);
  expect(
    retains(
      {},
      {
        agents: { defaults: { models: { [ref]: { alias: "after", params: { temperature: 1 } } } } },
      },
    ),
  ).toBe(false);
  expect(
    retains({}, { agents: { ...named.agents, entries: { main: { workspace: "/new" } } } }),
  ).toBe(false);
  expect(retains({}, { ...named, plugins: { enabled: false } })).toBe(false);
  expect(retains({}, named, ["<root>"])).toBe(false);
});

function modelReloadScope(before: OpenClawConfig, after: OpenClawConfig) {
  return createGatewayModelRuntimeReload().prepare(
    buildGatewayReloadPlan(diffConfigPaths(before, after)),
    before,
    after,
  ).scope;
}

it("reuses plugins for an existing model alias alongside a chat preference", () => {
  const ref = "provider/model.with.dots";
  const before: OpenClawConfig = {
    agents: { defaults: { models: { [ref]: { alias: "first" } } } },
  };
  const after: OpenClawConfig = {
    agents: { defaults: { models: { [ref]: { alias: "second" } } } },
    ui: { prefs: { chatShowToolCalls: true } },
  };
  const reuses = (next: OpenClawConfig) =>
    modelReloadScope(before, next).preservePluginGenerations === true;
  expect(modelReloadScope(before, after)).toEqual({ preservePluginGenerations: true });
  expect(
    reuses({ ...after, agents: { ...after.agents, entries: { main: { workspace: "/new" } } } }),
  ).toBe(false);
  expect(reuses({ ...after, models: { mode: "replace" } })).toBe(false);
  expect(
    reuses({
      ...after,
      agents: { defaults: { models: { [ref]: { alias: "second", params: { temperature: 1 } } } } },
    }),
  ).toBe(false);
  expect(
    reuses({
      ...after,
      agents: { defaults: { models: { "provider/other": { alias: "second" } } } },
    }),
  ).toBe(false);
});

it("reuses plugins for streaming edits on existing models without retaining native inventory", () => {
  const model = (streaming: boolean, params?: { temperature: number }): OpenClawConfig => ({
    agents: { defaults: { models: { "provider/model.with.dots": { streaming, params } } } },
  });
  const enabled = model(true);
  expect(modelReloadScope(model(false), enabled)).toEqual({ preservePluginGenerations: true });
  expect(modelReloadScope({}, enabled).preservePluginGenerations).not.toBe(true);
  expect(modelReloadScope(enabled, {}).preservePluginGenerations).not.toBe(true);
  expect(
    modelReloadScope(enabled, model(false, { temperature: 1 })).preservePluginGenerations,
  ).not.toBe(true);
});

it.each<[string, Pick<OpenClawConfig, "bindings" | "hooks">]>([
  ["binding", { bindings: [{ agentId: "other", match: { channel: "slack" } }] }],
  ["hook", { hooks: { allowedAgentIds: ["main", "other"] } }],
])("keeps deletion of another agent scoped while pruning its %s", (_name, references) => {
  const previous: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: { subagents: { allowAgents: ["other"] } },
        codex: {},
        other: {},
      },
    },
    ...references,
  };
  const next = pruneAgentConfig(previous, "other").config;
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
  const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

  expect(prepared).toMatchObject({ required: true, agentIds: new Set(["other"]) });
});

it("keeps pending recovery scoped when a successor reverts the agent edit", () => {
  const initial = agentConfig();
  const changed = agentConfig("openai/gpt-5.5");
  const reload = createGatewayModelRuntimeReload();
  const plan = createHotTailPlan({ changedPaths: ["agents.entries.other.model"] });
  reload.prepare(plan, initial, changed).defer();
  const successor = reload.prepare(createHotTailPlan({ changedPaths: [] }), changed, initial);

  expect(successor).toMatchObject({ required: true, agentIds: new Set() });
});

it.each(["installedAt", "resolvedAt", "acceptedSurfaceAt"] as const)(
  "does not refresh model runtime for verboseDefault and an install %s update",
  (timestamp) => {
    const previous: OpenClawConfig = {
      agents: { defaults: { verboseDefault: "off" } },
      plugins: {
        installs: { "example.plugin": { source: "npm", [timestamp]: "2026-12-10T00:00:00Z" } },
      },
    };
    const next = structuredClone(previous);
    next.agents!.defaults!.verboseDefault = "on";
    next.plugins!.installs!["example.plugin"]![timestamp] = "2026-12-11T00:00:00Z";
    const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));

    expect(plan.noopPaths).toContain(`plugins.installs.example.plugin.${timestamp}`);
    expect(doesReloadAffectProviderAuth(plan, previous, next)).toBe(false);
    expect(createGatewayModelRuntimeReload().prepare(plan, previous, next)).toMatchObject({
      required: false,
      agentIds: new Set(),
    });
  },
);

it("keeps a model edit scoped when plugin install timestamps change alongside it", () => {
  const previous: OpenClawConfig = {
    ...agentConfig(),
    plugins: { installs: { example: { source: "npm", resolvedAt: "2026-12-10T00:00:00Z" } } },
  };
  const next = structuredClone(previous);
  next.agents!.entries!.other!.model = "openai/gpt-5.5";
  next.plugins!.installs!.example!.resolvedAt = "2026-12-11T00:00:00Z";
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));

  expect(createGatewayModelRuntimeReload().prepare(plan, previous, next)).toMatchObject({
    required: true,
    agentIds: new Set(["other"]),
  });
});

it("still refreshes model runtime for auth changes classified as reload no-ops", () => {
  const previous: OpenClawConfig = { auth: { order: { openai: ["openai:first"] } } };
  const next: OpenClawConfig = { auth: { order: { openai: ["openai:second"] } } };
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
  plan.noopPaths.push(...plan.changedPaths);

  expect(doesReloadAffectProviderAuth(plan, previous, next)).toBe(true);
});

it.each(["plugin replacement", "channel activation"] as const)(
  "retains a full scope for %s alongside an agent edit",
  (change) => {
    const previous = agentConfig();
    const next: OpenClawConfig = {
      ...agentConfig("openai/gpt-5.5"),
      ...(change === "channel activation" ? { channels: { slack: { enabled: true } } } : {}),
    };
    const plan = createHotTailPlan({
      changedPaths: ["agents.entries.other.model"],
      reloadPlugins: change === "plugin replacement",
    });
    const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

    expect(prepared).toMatchObject({ required: true, agentIds: undefined });
  },
);
it.each<[changedPaths: string[], invalidates: boolean, reloadPlugins?: boolean]>([
  [["auth"], true],
  [["env.vars.OPENAI_API_KEY"], true],
  [["models.providers.openai.api"], true],
  [["plugins.entries.openai.enabled"], true],
  [["secrets.providers.default.path"], true],
  [["agents"], true],
  [["agents.list"], true],
  [["agents.defaults"], true],
  [["agents.defaults.model"], true],
  [["agents.defaults.compaction"], false],
  [["agents.defaults.compaction.memoryFlush"], false],
  [["agents.defaults.subagents"], true],
  [["agents.defaults.subagents.model.primary"], true],
  [["agents.entries"], true],
  [["agents.entries.main.model"], true],
  [["agents.defaults.compaction.enabled"], false],
  [["agents.defaults.compaction.memoryFlush.enabled"], false],
  [["agents.entries.main.tools"], false],
  [["agents.defaults.subagents.thinking"], false],
  [["logging.level"], false],
  [["browser.profiles.temporary"], false],
  [[], true, true],
  [["logging.level", "agents.defaults.workspace"], true],
])(
  "classifies provider-auth invalidation for %j",
  (changedPaths, invalidates, reloadPlugins = false) => {
    expect(
      doesReloadAffectProviderAuth(createHotTailPlan({ changedPaths, reloadPlugins }), {}, {}),
    ).toBe(invalidates);
  },
);
