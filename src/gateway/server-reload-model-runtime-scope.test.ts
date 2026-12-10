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

it.each<[string, boolean]>([
  ["auth.profiles.fixture", true],
  ["agents.defaults.model.primary", true],
  ["agents.defaults.imageModel", true],
  ["agents.defaults.models.acp-test/dynamic.alias", true],
  ["agents.entries.main.model", true],
  ["agents.entries.main.models.demo/model.alias", true],
  ["agents.defaults.models.demo/model.agentRuntime.id", false],
  ["agents.defaults.models.demo/model.v1-beta.alias", true],
  ["agents.defaults.models.demo/model.params.alias", false],
  ["agents.entries.main.skills", false],
  ["acp", false],
  ["acp.backend", false],
  ["agents.defaults.workspace", false],
  ["agents.entries.main.workspace", false],
  ["agents.defaults.cliBackends", false],
  ["agents.list", false],
  ["skills.entries.fixture", false],
  ["plugins.entries.fixture.enabled", false],
  ["", false],
  ["<root>", false],
])("retains plugin generations alongside an alias edit for %j: %s", (path, preserve) => {
  const models = {
    "test/model": {},
    "acp-test/dynamic": {},
    "demo/model": {},
    "demo/model.v1-beta": {},
  };
  const config = { agents: { defaults: { models }, entries: { main: { models } } } };
  const plan = createHotTailPlan({
    changedPaths: ["agents.defaults.models.test/model.alias", path],
  });
  const reload = createGatewayModelRuntimeReload().prepare(plan, config, config);
  expect(reload.scope.preservePluginGenerations === true).toBe(preserve);
});

it.each([
  { entry: { alias: "Old" }, preserve: true },
  { entry: { alias: "Old", agentRuntime: { id: "fixture" } }, preserve: false },
])(
  "prunes a model entry without replacing plugins only for an alias: $preserve",
  ({ entry, preserve }) => {
    const key = "fixture/model.v2";
    const previous = { agents: { defaults: { models: { [key]: entry } } } };
    const next = { agents: { defaults: { models: {} } } };
    const plan = buildGatewayReloadPlan([
      ...diffConfigPaths(previous, next),
      `agents.defaults.models.${key}.alias`,
    ]);
    const runtime = createGatewayModelRuntimeReload();
    const reload = runtime.prepare(plan, previous, next);
    expect(reload.scope.preservePluginGenerations === true).toBe(preserve);
    reload.defer();
    const retry = runtime.prepare(buildGatewayReloadPlan([]), next, next);
    expect(retry.scope.preservePluginGenerations === true).toBe(preserve);
  },
);

it("scopes alias edits and bare adds and deletes to the full dotted agent key", () => {
  const config = (alias: string): OpenClawConfig => ({
    agents: { entries: { team: {}, "team.alpha": { models: { "fixture/model": { alias } } } } },
  });
  const previous = config("Old");
  const reload = (before: OpenClawConfig, after: OpenClawConfig) =>
    createGatewayModelRuntimeReload().prepare(
      buildGatewayReloadPlan(diffConfigPaths(before, after)),
      before,
      after,
    );
  expect(reload(previous, config("New"))).toMatchObject({
    required: true,
    agentIds: new Set(["team-alpha"]),
    scope: { preservePluginGenerations: true },
  });
  const absent = { agents: { entries: { team: {} } } };
  for (const [before, after] of [
    [absent, previous],
    [previous, absent],
  ] as const) {
    expect(diffConfigPaths(before, after)).toEqual(["agents.entries.team.alpha"]);
    const prepared = reload(before, after);
    expect(prepared).toMatchObject({ required: true, agentIds: new Set(["team-alpha"]) });
    expect(prepared.scope.preservePluginGenerations).toBeUndefined();
  }
});

it("refreshes the changed owner when a dotted agent ID is also a model field path", () => {
  const before = { agents: { entries: { team: { model: "old" }, "team.model": {} } } };
  const after = { agents: { entries: { team: { model: "new" }, "team.model": {} } } };
  const withoutDotted = { agents: { entries: { team: { model: "old" } } } };
  const reload = (previous: OpenClawConfig, next: OpenClawConfig) =>
    createGatewayModelRuntimeReload().prepare(
      buildGatewayReloadPlan(diffConfigPaths(previous, next)),
      previous,
      next,
    );
  expect(reload(before, after)).toMatchObject({
    required: true,
    agentIds: new Set(["team"]),
    scope: { preservePluginGenerations: true },
  });
  expect(reload(before, withoutDotted).agentIds).toEqual(new Set(["team-model"]));
  expect(reload(withoutDotted, after).agentIds).toBeUndefined();
});

it("does not rebuild model runtime for a skill-only toggle", () => {
  const config = (enabled: boolean) => ({ skills: { entries: { fixture: { enabled } } } });
  const before = config(false);
  const after = config(true);
  const plan = buildGatewayReloadPlan(diffConfigPaths(before, after));
  expect(createGatewayModelRuntimeReload().prepare(plan, before, after).required).toBe(false);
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
    expect(prepared.scope.preservePluginGenerations).toBeUndefined();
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
