import { expect, it } from "vitest";
import { modelDefinition, providerEntry } from "../agents/model-auth.fixtures.test-support.js";
import { pruneAgentConfig } from "../commands/agents.config.js";
import type { AgentModelEntryConfig } from "../config/types.agent-defaults.js";
import type { AgentEntryConfig } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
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
  const selected = { agents: { defaults: { model: "after" } } };
  const bound = { agents: { defaults: { ...named.agents?.defaults, model: "after" } } };
  expect(retains(selected, bound)).toBe(false);
  expect(retains(bound, selected)).toBe(false);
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

function prepareReload(before: OpenClawConfig, after: OpenClawConfig) {
  return createGatewayModelRuntimeReload().prepare(
    buildGatewayReloadPlan(diffConfigPaths(before, after)),
    before,
    after,
  );
}

it("keeps context windows across agent preference edits but not roster or catalog changes", () => {
  const before = agentConfig("provider/model");
  const next = (other: AgentEntryConfig) =>
    prepareReload(before, {
      agents: { entries: { main: {}, other: { model: "provider/model", ...other } } },
    });
  expect(
    next({ description: "New", fastModeDefault: true, toolProgressDetail: "raw" }),
  ).toMatchObject({
    required: false,
    refreshContextWindows: false,
  });
  expect(
    prepareReload({}, { agents: { defaults: { typingIntervalSeconds: 4 } } }).refreshContextWindows,
  ).toBe(false);
  expect(next({ model: "provider/replacement" }).refreshContextWindows).toBe(true);
  expect(next({ workspace: "/new" }).refreshContextWindows).toBe(true);
  expect(next({ agentDir: "/new" }).refreshContextWindows).toBe(true);
  expect(prepareReload(before, { agents: { entries: { main: {} } } }).refreshContextWindows).toBe(
    true,
  );
});

it("refreshes context windows when a display edit also switches the system agent", () => {
  const roster = (agentId: string, description: string): OpenClawConfig => ({
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId } },
      entries: { main: {}, worker: { description } },
    },
  });
  expect(
    prepareReload(roster("main", "first"), roster("worker", "second")).refreshContextWindows,
  ).toBe(true);
});

it.each(["native", "acp"] as const)("uses normalized agent IDs for %s alias changes", (runtime) => {
  const config = (alias: string): OpenClawConfig => ({
    agents: {
      entries: {
        Worker: {
          model: "quick",
          models: { "audit/backup": { alias } },
          ...(runtime === "acp" ? { runtime: { type: "acp" } } : {}),
        },
      },
    },
  });
  const reload = prepareReload(config("quick"), config("renamed"));
  expect(reload.agentIds).toEqual(new Set(["worker"]));
  expect(reload.refreshContextWindows).toBe(true);
  expect(reload.scope.preservePluginGenerations).not.toBe(true);
});

it("refreshes all prepared owners when the shared inheritance owner changes", () => {
  const config = (agentId: string, model = "audit/one"): OpenClawConfig => ({
    agents: {
      ownership: "explicit",
      defaults: { authInheritance: { agentId } },
      entries: { main: {}, worker: { model } },
    },
  });
  const initial = config("main");
  for (const next of [config("worker"), config("worker", "audit/two")]) {
    const reload = prepareReload(initial, next);
    expect(reload.required).toBe(true);
    expect(reload.agentIds).toBeUndefined();
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  }
  expect(prepareReload(initial, config("main", "audit/two")).agentIds).toEqual(new Set(["worker"]));
});

it("invalidates the catalog when a worker loses a profile-qualified alias", () => {
  const worker = (alias: string): OpenClawConfig => ({
    agents: {
      entries: {
        worker: {
          model: "openai/anthropic/small@work",
          models: { "openai/gpt-4o-mini": { alias } },
        },
      },
    },
  });
  const reload = prepareReload(worker("anthropic/small@work"), worker("other"));
  expect(reload.refreshContextWindows).toBe(true);
  expect(reload.scope.preservePluginGenerations).not.toBe(true);
});

it.each([
  ["fixture/reasoner", "fixture/backup", "reasoner"],
  ["fixture/friendly", "other/backup", "friendly"],
])("keeps the catalog when a losing alias for %s changes", (model, target, previous) => {
  const config = (alias: string): OpenClawConfig => ({
    agents: { defaults: { model, models: { [target]: { alias } } } },
    models: {
      providers: {
        fixture: providerEntry("https://fixture.example/v1", {
          api: "openai-completions",
          models: ["reasoner", "backup"].map((id) => modelDefinition(id)),
        }),
      },
    },
  });
  const reload = prepareReload(config(previous), config("new"));
  expect(reload.scope).toEqual({ retainNativeInventory: true, preservePluginGenerations: true });
  expect(reload.refreshContextWindows).toBe(false);
});

it.each(["explicit", "inherited", "cleared", "image"] as const)(
  "uses the executing provider and scope for %s fallback aliases",
  (mode) => {
    const model = { primary: "audit/main", fallbacks: ["audit/quick"] };
    const config = (alias: string): OpenClawConfig => {
      const models = { backup: { alias } };
      if (mode === "image") {
        return { agents: { defaults: { imageModel: model, models } } };
      }
      const worker: AgentEntryConfig = { models };
      if (mode !== "inherited") {
        worker.model = mode === "cleared" ? { fallbacks: [] } : model;
      }
      return { agents: { defaults: { model }, entries: { worker } } };
    };
    const reload = prepareReload(config("quick"), config("renamed"));
    expect(reload.refreshContextWindows).toBe(mode !== "cleared");
    expect(reload.scope.preservePluginGenerations === true).toBe(mode === "cleared");
  },
);

it.each(["utility", "subagent"] as const)(
  "tracks effective %s routes across an alias rename and recovery",
  (route) => {
    const config = (alias: string, cleared: boolean): OpenClawConfig => ({
      agents: {
        defaults: {
          model: "audit/one",
          ...(route === "utility"
            ? { utilityModel: "audit/quick" }
            : { subagents: { model: { fallbacks: ["audit/quick"] } } }),
        },
        entries: {
          worker: {
            models: { backup: { alias } },
            ...(cleared
              ? route === "utility"
                ? { utilityModel: "" }
                : { subagents: { model: { fallbacks: [] } } }
              : {}),
          },
        },
      },
    });
    const active = config("quick", false);
    const renamed = config("other", false);
    for (const reload of [prepareReload(active, renamed), prepareReload(renamed, active)]) {
      expect(reload.refreshContextWindows).toBe(true);
      expect(reload.scope.preservePluginGenerations).not.toBe(true);
    }
    const inactive = prepareReload(config("quick", true), config("other", true));
    expect(inactive.refreshContextWindows).toBe(false);
    expect(inactive.scope.preservePluginGenerations).toBe(true);
  },
);

it.each(["model", "imageModel", "pdfModel"] as const)(
  "compares the deduplicated %s fallback chain",
  (key) => {
    const config = (target: string): OpenClawConfig => ({
      agents: {
        defaults: {
          [key]: { primary: "audit/main", fallbacks: ["audit/one", "audit/two", "audit/quick"] },
          models: {
            "audit/one": { alias: target === "one" ? "quick" : "other" },
            "audit/two": { alias: target === "two" ? "quick" : "spare" },
          },
        },
      },
    });
    const before = config("one");
    const after = config("two");
    for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
      expect(reload.refreshContextWindows).toBe(false);
      expect(reload.scope.preservePluginGenerations).toBe(true);
    }
    expect(prepareReload(after, config("none")).refreshContextWindows).toBe(true);
  },
);

it.each(["explicit", "auto"] as const)("compares distinct %s utility retries", (mode) => {
  const config = (target: string): OpenClawConfig => ({
    agents: {
      defaults: {
        model: "audit/main",
        utilityModel: {
          ...(mode === "explicit" ? { primary: "audit/helper" } : {}),
          fallbacks: ["audit/one", "audit/two", "audit/quick"],
        },
        models: Object.fromEntries(
          ["helper", "one", "two", "three"].map((id) => [
            `audit/${id}`,
            { alias: id === target ? "quick" : id },
          ]),
        ),
      },
    },
  });
  for (const target of mode === "explicit" ? ["helper", "two"] : ["two"]) {
    const reload = prepareReload(config("one"), config(target));
    expect(reload.refreshContextWindows).toBe(false);
    expect(reload.scope).toEqual({ retainNativeInventory: true, preservePluginGenerations: true });
  }
  expect(prepareReload(config("one"), config("three")).refreshContextWindows).toBe(true);
});

it("bounds mutable roster reads on a timeout-only save", () => {
  const size = 100;
  let reads = 0;
  const config = (timeoutSeconds: number): OpenClawConfig => {
    const entries: Record<string, AgentEntryConfig> = {};
    for (let i = 0; i < size; i++) {
      const entry = { name: `worker-${i}` };
      Object.defineProperty(entries, entry.name, {
        enumerable: true,
        get() {
          reads++;
          return entry;
        },
      });
    }
    return { agents: { defaults: { timeoutSeconds }, entries } };
  };
  const reload = prepareReload(config(30), config(45));
  expect(reload.refreshContextWindows).toBe(false);
  expect(reads).toBeLessThan(size * 40);
});

it.each(["inherited", "direct chat", "cleared"] as const)(
  "checks ordinary retries independently of the starting model for %s",
  (mode) => {
    const config = (first: boolean): OpenClawConfig => ({
      agents: {
        entries: {
          worker: {
            model: {
              primary: "audit/main",
              fallbacks: mode === "cleared" ? [] : ["audit/one", "audit/quick"],
            },
            ...(mode === "inherited" ? {} : { subagents: { model: { fallbacks: [] } } }),
            models: {
              "audit/main": { alias: first ? "quick" : "left" },
              "audit/one": { alias: first ? "right" : "quick" },
            },
          },
        },
      },
    });
    const before = config(true);
    const after = config(false);
    for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
      expect(reload.refreshContextWindows).toBe(mode !== "cleared");
      expect(reload.scope.preservePluginGenerations === true).toBe(mode === "cleared");
    }
  },
);

it.each(["overridden", "providerless"] as const)(
  "refreshes changed retries with a %s image primary",
  (mode) => {
    const config = (changed: boolean): OpenClawConfig =>
      mode === "overridden"
        ? {
            agents: {
              defaults: {
                imageModel: { primary: "audit/main", fallbacks: ["audit/one", "audit/quick"] },
                models: {
                  "audit/main": { alias: changed ? "old" : "quick" },
                  "audit/one": { alias: changed ? "quick" : "other" },
                },
              },
            },
          }
        : {
            models: {
              providers: {
                fixture: providerEntry("https://fixture.example/v1", {
                  models: [modelDefinition("vision", { input: ["image"] })],
                }),
              },
            },
            agents: {
              defaults: {
                imageModel: { primary: "vision", fallbacks: ["fixture/quick"] },
                models: { backup: { alias: changed ? "other" : "quick" } },
              },
            },
          };
    const before = config(false);
    const after = config(true);
    for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
      expect(reload.refreshContextWindows).toBe(true);
      expect(reload.scope.preservePluginGenerations).not.toBe(true);
    }
  },
);

it("checks a child retry separately from the combined prepared model list", () => {
  const config = (aliasOnOne: boolean, active = true): OpenClawConfig => ({
    agents: {
      entries: {
        worker: {
          model: { primary: "audit/main", fallbacks: ["audit/one", "audit/two"] },
          subagents: {
            model: { primary: "audit/child", fallbacks: active ? ["audit/quick"] : [] },
          },
          models: {
            "audit/one": { alias: aliasOnOne ? "quick" : "left" },
            "audit/two": { alias: aliasOnOne ? "right" : "quick" },
          },
        },
      },
    },
  });
  const before = config(true);
  const after = config(false);
  for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
    expect(reload.refreshContextWindows).toBe(true);
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  }
  expect(prepareReload(config(true, false), config(false, false)).refreshContextWindows).toBe(
    false,
  );
});

it("checks prepared fallbacks when an active provider declaration hides an alias", () => {
  const config = (alias: string): OpenClawConfig => ({
    agents: {
      entries: {
        worker: {
          model: { primary: "openai/main", fallbacks: ["acme/small"] },
          utilityModel: "",
          models: { "openai/gpt-4o-mini": { alias } },
        },
      },
    },
  });
  const before = config("acme/small");
  const after = config("renamed");
  const snapshot = createPluginMetadataSnapshotFixture(
    { plugins: [{ id: "acme", providers: ["acme"] }] },
    resolveInstalledPluginIndexPolicyHash(before),
  );
  setCurrentPluginMetadataSnapshot(snapshot, { config: before });
  try {
    for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
      expect(reload.refreshContextWindows).toBe(true);
      expect(reload.scope.preservePluginGenerations).not.toBe(true);
    }
    expect(prepareReload(after, config("unrelated")).refreshContextWindows).toBe(false);
  } finally {
    setCurrentPluginMetadataSnapshot(undefined);
  }
});

it("refreshes a utility fallback whose provider is known only to the session", () => {
  const config = (alias: string, fallbacks = ["fixture/quick"]): OpenClawConfig => ({
    agents: { entries: { worker: { utilityModel: { fallbacks }, models: { backup: { alias } } } } },
  });
  const before = config("quick");
  const after = config("renamed");
  for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
    expect(reload.refreshContextWindows).toBe(true);
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  }
  expect(prepareReload(config("quick", []), config("renamed", [])).refreshContextWindows).toBe(
    false,
  );
});

it.each(["native", "explicit", "automatic"] as const)(
  "refreshes the %s route when a profile-qualified retry still selects the same model",
  (mode) => {
    const config = (alias: string): OpenClawConfig => ({
      agents: {
        defaults: { model: "audit/one" },
        entries: {
          worker: {
            ...(mode === "native"
              ? { model: "audit/quick@work", utilityModel: "" }
              : {
                  utilityModel: {
                    ...(mode === "explicit" ? { primary: "audit/one" } : {}),
                    fallbacks: ["audit/quick@work"],
                  },
                }),
            models: { "audit/backup": { alias }, "audit/pinned": { alias: "quick@work" } },
          },
        },
      },
    });
    const active = config("quick");
    const renamed = config("other");
    for (const reload of [prepareReload(active, renamed), prepareReload(renamed, active)]) {
      expect(reload.refreshContextWindows).toBe(true);
      expect(reload.scope.preservePluginGenerations).not.toBe(true);
    }
  },
);

it("replaces prepared runtimes for provider reordering alone or with a preference edit", () => {
  const first = providerEntry("https://first.example/v1", { models: [modelDefinition("one")] });
  const second = providerEntry("https://second.example/v1", { models: [modelDefinition("two")] });
  const config = (reverse: boolean, timeoutSeconds: number): OpenClawConfig => ({
    models: { providers: reverse ? { second, first } : { first, second } },
    agents: { defaults: { timeoutSeconds } },
  });
  const initial = config(false, 30);
  const reversed = config(true, 30);
  for (const reload of [
    prepareReload(initial, reversed),
    prepareReload(reversed, config(false, 45)),
  ]) {
    expect(reload.required).toBe(true);
    expect(reload.agentIds).toBeUndefined();
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  }
  expect(prepareReload(initial, config(false, 45)).required).toBe(false);
});

it("checks the expanded default spawn when the main agent is implicit", () => {
  const config = (alias: string): OpenClawConfig => ({
    agents: {
      defaults: {
        model: "quick",
        models: { "audit/backup": { alias: "quick" }, "audit/alternate": { alias } },
      },
    },
  });
  const active = config("backup");
  const renamed = config("other");
  for (const reload of [prepareReload(active, renamed), prepareReload(renamed, active)]) {
    expect(reload.refreshContextWindows).toBe(true);
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  }
});

it.each(["configured", "inherited"] as const)(
  "refreshes the expanded model for a %s subagent spawn",
  (mode) => {
    const config = (alias: string): OpenClawConfig => ({
      agents: {
        defaults: { model: mode === "inherited" ? "quick" : "audit/one" },
        entries: {
          worker: {
            ...(mode === "configured" ? { subagents: { model: "quick" } } : {}),
            models: { "audit/backup": { alias: "quick" }, "audit/alternate": { alias } },
          },
        },
      },
    });
    const before = config("backup");
    const after = config("other");
    for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
      expect(reload.refreshContextWindows).toBe(true);
      expect(reload.scope.preservePluginGenerations).not.toBe(true);
    }
  },
);

it.each(["fixture/main", "another/main"])(
  "checks provider-declared session routes with primary %s",
  (primary) => {
    const config = (alias: string, disabled = false): OpenClawConfig => ({
      models: {
        providers: {
          fixture: providerEntry("https://fixture.example/v1", {
            api: "openai-completions",
            models: [modelDefinition("main")],
          }),
        },
      },
      agents: {
        defaults: { model: primary },
        entries: {
          worker: {
            ...(disabled ? { utilityModel: "" } : {}),
            models: {
              "fixture/backup": { alias },
              ...(primary === "another/main" ? { backup: { alias: "" } } : {}),
            },
          },
        },
      },
    });
    const before = config("small");
    const after = config("renamed");
    const snapshot = createPluginMetadataSnapshotFixture(
      {
        plugins: [
          {
            id: "fixture",
            providers: ["fixture"],
            modelCatalog: {
              providers: { fixture: { defaultUtilityModel: "small", models: [{ id: "small" }] } },
            },
          },
        ],
      },
      resolveInstalledPluginIndexPolicyHash(before),
    );
    setCurrentPluginMetadataSnapshot(snapshot, { config: before });
    try {
      for (const reload of [prepareReload(before, after), prepareReload(after, before)]) {
        expect(reload.refreshContextWindows).toBe(true);
        expect(reload.scope.preservePluginGenerations).not.toBe(true);
      }
      expect(
        prepareReload(config("small", true), config("renamed", true)).refreshContextWindows,
      ).toBe(false);
      const unrelated = prepareReload(after, config("other"));
      expect(unrelated.refreshContextWindows).toBe(false);
      expect(unrelated.scope.preservePluginGenerations).toBe(true);
    } finally {
      setCurrentPluginMetadataSnapshot(undefined);
    }
  },
);

it.each(["imageModel", "pdfModel"] as const)(
  "retains inventory unless an alias selects a different %s",
  (key) => {
    const config = (model: string, move: boolean): OpenClawConfig => ({
      agents: {
        defaults: {
          [key]: model,
          models: {
            "audit/main": { alias: move ? "old" : "quick" },
            "audit/one": { alias: move ? "quick" : "new" },
          },
        },
      },
    });
    const reload = (model: string) => prepareReload(config(model, false), config(model, true));
    expect(reload("openai/gpt-4o").scope).toEqual({
      retainNativeInventory: true,
      preservePluginGenerations: true,
    });
    expect(reload("audit/quick").refreshContextWindows).toBe(true);
  },
);

it("retains native inventory when a worker shadows the renamed default alias", () => {
  const config = (alias: string): OpenClawConfig => ({
    agents: {
      defaults: { models: { "audit/one": { alias } } },
      entries: { worker: { model: "quick", models: { "audit/one": { alias: "quick" } } } },
    },
  });
  const reload = prepareReload(config("old"), config("new"));
  expect(reload.scope).toEqual({ retainNativeInventory: true, preservePluginGenerations: true });
  expect(reload.refreshContextWindows).toBe(false);
});

it("does not retain native inventory when a selected alias moves to another model", () => {
  const withAlias = (target: string): OpenClawConfig => ({
    agents: {
      defaults: {
        model: "quick",
        models: Object.fromEntries(
          ["provider/one", "provider/two"].map((ref) => [
            ref,
            ref === target ? { alias: "quick" } : {},
          ]),
        ),
      },
    },
  });
  const reload = prepareReload(withAlias("provider/one"), withAlias("provider/two"));
  expect(reload.refreshContextWindows).toBe(true);
  expect(reload.scope).toEqual({});
});

it.each([
  [
    "profile-qualified alias",
    {
      model: "quick@work",
      models: { "provider/one": { alias: "quick@work" }, "provider/two": {} },
    },
    {
      model: "quick@work",
      models: { "provider/one": {}, "provider/two": { alias: "quick@work" } },
    },
  ],
  [
    "disabled inherited alias",
    { model: "quick", models: { "provider/one": {} } },
    { model: "quick", models: { "provider/one": { alias: "" } } },
  ],
  [
    "disabled inherited alias under an equivalent key",
    { model: "quick", models: { "provider/provider/one": {} } },
    { model: "quick", models: { "provider/provider/one": { alias: "" } } },
  ],
  ["cleared fallback chain", {}, { model: { fallbacks: [] } }],
] satisfies [string, AgentEntryConfig, AgentEntryConfig][])(
  "invalidates a worker catalog after a %s change",
  (_, previous, next) => {
    const config = (worker: AgentEntryConfig): OpenClawConfig => ({
      agents: {
        defaults: {
          model: { primary: "provider/one", fallbacks: ["provider/two"] },
          models: { "provider/one": { alias: "quick" } },
        },
        entries: { worker },
      },
    });
    const reload = prepareReload(config(previous), config(next));
    expect(reload.refreshContextWindows).toBe(true);
    expect(reload.scope.preservePluginGenerations).not.toBe(true);
  },
);

it("keeps worker model presentation edits scoped without rebuilding context or plugins", () => {
  const worker = (options: AgentModelEntryConfig): OpenClawConfig => ({
    agents: { entries: { main: {}, worker: { models: { "provider/model.with.dots": options } } } },
  });
  const before = worker({ alias: "old" });
  for (const options of [
    { alias: "new" },
    { alias: "old", streaming: false },
    { alias: "new", streaming: true },
  ]) {
    const reload = prepareReload(before, worker(options));
    expect(reload.required).toBe(true);
    expect(reload.refreshContextWindows).toBe(false);
    expect(reload.scope).toEqual({
      agentIds: new Set(["worker"]),
      preservePluginGenerations: true,
    });
  }
  const byAlias = (alias: string): OpenClawConfig => ({
    agents: { entries: { worker: { model: "old", models: { "provider/model": { alias } } } } },
  });
  const retargeted = prepareReload(byAlias("old"), byAlias("new"));
  expect(retargeted.refreshContextWindows).toBe(true);
  expect(retargeted.scope.preservePluginGenerations).not.toBe(true);
  const changed = prepareReload(before, worker({ alias: "new", agentRuntime: { id: "custom" } }));
  expect(changed.refreshContextWindows).toBe(true);
  expect(changed.scope).toEqual({ agentIds: new Set(["worker"]) });
});

it("reuses plugins for model presentation edits without overlooking changes to the same model or its owners", () => {
  const ref = "provider/model.with.dots";
  const before: OpenClawConfig = {
    agents: { defaults: { models: { [ref]: { alias: "old" } } }, entries: { main: {} } },
  };
  const after: OpenClawConfig = {
    agents: {
      defaults: { models: { [ref]: { alias: "new", streaming: true } }, typingIntervalSeconds: 4 },
      entries: { main: { description: "New", fastModeDefault: true } },
    },
    ui: { prefs: { chatShowToolCalls: true } },
  };
  const reload = (changed: OpenClawConfig) => prepareReload(before, { ...after, ...changed });
  expect(reload({})).toMatchObject({ required: true, refreshContextWindows: false });
  expect(reload({}).scope).toEqual({ preservePluginGenerations: true });
  const models = (options: Record<string, AgentModelEntryConfig>, model?: string) =>
    reload({
      agents: { ...after.agents, defaults: { ...after.agents?.defaults, models: options, model } },
    });
  expect(models({ [ref]: { alias: "new" } }).scope).toEqual({ preservePluginGenerations: true });
  expect(models({ [ref]: { alias: "old", streaming: true } }).scope).toEqual({
    preservePluginGenerations: true,
  });
  for (const changed of [
    models({ [ref]: { streaming: true, params: { temperature: 1 } } }),
    models({ [ref]: { alias: "new", pickerRuntimes: ["custom"] } }),
    models({ [ref]: { alias: "new" } }, "provider/other"),
    models({ "provider/other": { alias: "new" } }),
    models({}),
    reload({ agents: { ...after.agents, entries: { main: { workspace: "/new" } } } }),
    reload({ agents: { ...after.agents, entries: { main: { tts: { provider: "custom" } } } } }),
    reload({ models: { mode: "replace" } }),
    reload({ channels: { slack: { enabled: true } } }),
    reload({ plugins: { enabled: false } }),
    reload({ env: { vars: { CUSTOM: "new" } } }),
  ]) {
    expect(changed.scope.preservePluginGenerations).not.toBe(true);
  }
});

it.each<[string, Pick<OpenClawConfig, "bindings" | "hooks">]>([
  ["binding", { bindings: [{ agentId: "other", match: { channel: "slack" } }] }],
  ["hook", { hooks: { allowedAgentIds: ["main", "other"] } }],
])(
  "skips model runtime refresh for removal-only deletion while pruning its %s",
  (_name, references) => {
    const previous: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: {
          main: { subagents: { allowAgents: ["other"] } },
          codex: {},
          other: { model: "openai/gpt-5.4" },
        },
      },
      ...references,
    };
    const next = pruneAgentConfig(previous, "other").config;
    const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
    const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

    expect(prepared).toMatchObject({
      required: false,
      refreshContextWindows: false,
      agentIds: new Set(),
      removedAgentIds: new Set(["other"]),
    });
  },
);

it("skips model runtime refresh for batch agent detachment in an explicit fleet", () => {
  const previous: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: { model: "anthropic/claude-sonnet-4-6" },
        "user-a": { model: "openai/gpt-5.4" },
        "user-b": {},
      },
    },
  };
  const next: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: { model: "anthropic/claude-sonnet-4-6" },
      },
    },
  };
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
  const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

  expect(prepared).toMatchObject({
    required: false,
    refreshContextWindows: false,
    agentIds: new Set(),
    removedAgentIds: new Set(["user-a", "user-b"]),
  });
});

it("keeps surviving agent edits scoped when combined with agent removal", () => {
  const previous: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: {},
        alpha: { model: "openai/gpt-5.4" },
        removed: { model: "openai/gpt-5.5" },
      },
    },
  };
  const next: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: {},
        alpha: { model: "openai/gpt-5.5" },
      },
    },
  };
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
  const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

  expect(prepared).toMatchObject({
    required: true,
    agentIds: new Set(["alpha"]),
    removedAgentIds: new Set(["removed"]),
  });
});

it.each([
  {
    name: "default agent changes",
    previous: {
      agents: {
        ownership: "explicit" as const,
        entries: {
          primary: { default: true },
          secondary: {},
        },
      },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        entries: {
          secondary: {},
        },
      },
    },
  },
  {
    name: "inherited auth owner is removed",
    previous: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "other" } },
        entries: { main: {}, other: {} },
      },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "other" } },
        entries: { main: {} },
      },
    },
  },
  {
    name: "inherited auth owner shifts to another surviving agent while removing the old owner",
    previous: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "other" } },
        entries: { main: {}, bystander: {}, other: {} },
      },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "main" } },
        entries: { main: {}, bystander: {} },
      },
    },
  },
  {
    name: "inherited auth owner shifts between surviving agents without agent removal",
    previous: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "other" } },
        entries: { main: {}, bystander: {}, other: {} },
      },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        defaults: { authInheritance: { agentId: "main" } },
        entries: { main: {}, bystander: {}, other: {} },
      },
    },
  },
  {
    name: "a non-agent model ref changes alongside agent removal",
    previous: {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {}, other: {} },
      },
      hooks: { gmail: { model: "openai/gpt-5.4" } },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {} },
      },
      hooks: { gmail: { model: "openai/gpt-5.5" } },
    },
  },
  {
    name: "agent ownership mode changes alongside agent removal",
    previous: {
      agents: {
        entries: { main: {}, other: {} },
      },
    },
    next: {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {} },
      },
    },
  },
])("keeps full model runtime refresh when $name", ({ previous, next }) => {
  const plan = buildGatewayReloadPlan(diffConfigPaths(previous, next));
  const prepared = createGatewayModelRuntimeReload().prepare(plan, previous, next);

  expect(prepared).toMatchObject({ required: true, agentIds: undefined });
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
  [["agents.defaults.authInheritance.agentId"], true],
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
